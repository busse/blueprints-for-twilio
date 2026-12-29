// Every database call the loop makes, under a signed-in account and never
// the service role. The agent account reads its own firm's rows through
// row-level security and writes only through functions that check its role.
// The supervisor account rules on flags. If this code asked for another
// firm's row, the database would answer as if the row didn't exist.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { FlagRule, RaisedFlag, SupervisionVerdict } from "./flags";
import { readGuidanceParameters, type ActiveGuidance, type GuidanceKind, type GuidanceSnapshot } from "./guidance";
import { candidateSlots } from "./slots";
import type { ConversationContext, SchedulingPort, WriteResult } from "./turn";

export type Credentials = { email: string; password: string };
export type Session = { client: SupabaseClient; firmId: string; slug: string; role: "agent" | "supervisor"; expiresAtMs: number };

const one = <Row>(value: Row | Row[] | null | undefined): Row | null => (Array.isArray(value) ? (value[0] ?? null) : (value ?? null));

/**
 * Signs in with the public anon key and checks, in the database, that the
 * account holds exactly one active membership, in the expected firm, with
 * the expected role. A credential pasted under the wrong firm can't act for it.
 */
export const signIn = async (
  supabaseUrl: string,
  anonKey: string,
  credentials: Credentials,
  expected: { slug: string; role: Session["role"] },
): Promise<Session> => {
  const client = createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.signInWithPassword(credentials);
  if (error || !data.session || !data.user) throw new Error("the account could not sign in");
  const memberships = await client.from("memberships").select("role, firm_id, firms(slug)").eq("user_id", data.user.id).eq("active", true);
  const rows = (memberships.data ?? []) as unknown as { role: string; firm_id: string; firms: { slug: string } | { slug: string }[] | null }[];
  const [row] = rows;
  if (memberships.error || rows.length !== 1 || !row || row.role !== expected.role || one(row.firms)?.slug !== expected.slug) {
    throw new Error(`the account is not ${expected.slug}'s ${expected.role}`);
  }
  return { client, firmId: row.firm_id, slug: expected.slug, role: expected.role, expiresAtMs: (data.session.expires_at ?? 0) * 1000 };
};

// ------------------------------------------------------------ the agent

/** The scheduling port for one policyholder of the agent's firm, chosen by the host, never by the model. */
export const createAgentPort = (session: Session, policyholderPhone: string): SchedulingPort & { recordConversation: (conversationId: string) => Promise<void> } => {
  const { client, firmId } = session;
  let policyholderId: string | null = null;

  const loadContext = async (): Promise<ConversationContext | null> => {
    const { data, error } = await client
      .from("appointments")
      .select("id, kind, starts_at, ends_at, contractor_phone, adjuster_id, adjusters(name), policyholders!inner(id, name, phone), firms(name, time_zone, opens_at, closes_at)")
      .eq("firm_id", firmId)
      .eq("policyholders.phone", policyholderPhone)
      .in("status", ["scheduled", "confirmed"])
      .order("starts_at")
      .limit(1);
    if (error) throw new Error(`the appointment could not be read (${error.code ?? "unknown"})`);
    type Row = {
      id: string; kind: "inspection" | "policy_review"; starts_at: string; ends_at: string; contractor_phone: string | null; adjuster_id: string;
      adjusters: { name: string } | null; policyholders: { id: string; name: string } | null;
      firms: { name: string; time_zone: string; opens_at: string; closes_at: string } | null;
    };
    const row = one((data ?? []) as unknown as Row[]);
    const holder = one(row?.policyholders);
    const firm = one(row?.firms);
    if (!row || !holder || !firm) return null;
    policyholderId = holder.id;
    return {
      firm: { id: firmId, name: firm.name, timeZone: firm.time_zone, opensAt: firm.opens_at, closesAt: firm.closes_at },
      policyholder: { id: holder.id, name: holder.name },
      appointment: {
        id: row.id, kind: row.kind, startsAt: new Date(row.starts_at).toISOString(), endsAt: new Date(row.ends_at).toISOString(),
        adjusterId: row.adjuster_id, adjusterName: one(row.adjusters)?.name ?? "your adjuster", contractorPhone: row.contractor_phone,
      },
    };
  };

  return {
    loadContext,

    // Active guidance and the appointment's contractor windows. The staff
    // note is in guidance_notes, which the agent can't read and this never asks for.
    readGuidance: async (context): Promise<GuidanceSnapshot> => {
      const entries = await client.from("guidance_entries").select("id, kind, parameters, version").eq("firm_id", firmId).eq("status", "active");
      if (entries.error) throw new Error("guidance could not be read");
      const guidance = ((entries.data ?? []) as { id: string; kind: string; parameters: unknown; version: number }[]).flatMap((row): ActiveGuidance[] => {
        const parsed = readGuidanceParameters(row.kind, row.parameters);
        return parsed ? [{ ...parsed, id: row.id, version: row.version }] : [];
      });
      const phone = context.appointment.contractorPhone;
      if (guidance.length === 0 || phone === null) return { guidance, contractorWindows: [] };
      const windows = await client.from("contractor_availability").select("weekday, starts_at, ends_at").eq("firm_id", firmId).eq("contractor_phone", phone);
      if (windows.error) throw new Error("contractor availability could not be read");
      return {
        guidance,
        contractorWindows: ((windows.data ?? []) as { weekday: number; starts_at: string; ends_at: string }[]).map((window) => ({
          weekday: window.weekday, startsAt: window.starts_at, endsAt: window.ends_at,
        })),
      };
    },

    listOpenSlots: async (context, request, now) => {
      const busy = await client
        .from("appointments")
        .select("starts_at, ends_at")
        .eq("firm_id", firmId)
        .eq("adjuster_id", context.appointment.adjusterId)
        .neq("id", context.appointment.id)
        .in("status", ["scheduled", "confirmed"]);
      if (busy.error) throw new Error("the adjuster's appointments could not be read");
      return candidateSlots({
        appointment: context.appointment,
        firm: context.firm,
        busy: ((busy.data ?? []) as { starts_at: string; ends_at: string }[]).map((row) => ({ startsAt: row.starts_at, endsAt: row.ends_at })),
        partOfDay: request.partOfDay,
        ...(request.fits ? { fits: request.fits } : {}),
        now,
        limit: 6,
      });
    },

    reschedule: async (context, slot): Promise<WriteResult> => {
      const { error } = await client.rpc("appointment_reschedule", { p_appointment_id: context.appointment.id, p_starts_at: slot.startsAt, p_ends_at: slot.endsAt });
      if (!error) return { kind: "done" };
      if (error.code === "VL010") return { kind: "guidance_refused" };
      if (error.code === "VL002") return { kind: "slot_taken" };
      if (error.code === "VL016") return { kind: "too_soon" };
      return { kind: "refused", reason: error.code ?? "unknown" };
    },

    recordConversation: async (conversationId) => {
      if (policyholderId === null && (await loadContext()) === null) throw new Error("no upcoming inspection for this number");
      const { error } = await client.rpc("channel_conversation_record", { p_firm_id: firmId, p_conversation_id: conversationId, p_policyholder_id: policyholderId });
      if (error) throw new Error(`the conversation could not be recorded (${error.code ?? "unknown"})`);
    },
  };
};

/** Whether this firm's channel handled the conversation, read through row-level security. */
export const holdsConversation = async (session: Session, conversationId: string): Promise<boolean> => {
  const { data, error } = await session.client.from("channel_conversations").select("conversation_id").eq("firm_id", session.firmId).eq("conversation_id", conversationId).limit(1);
  if (error) throw new Error(`channel_conversations could not be read (${error.code ?? "unknown"})`);
  return (data ?? []).length > 0;
};

export type FlagRecord = RaisedFlag & { conversationId: string; eventKey: string };

/** Records one flag under the agent's session. The result holds enums and booleans only. */
export const recordFlag = async (session: Session, flag: FlagRecord): Promise<"recorded" | "duplicate"> => {
  const { data, error } = await session.client.rpc("supervision_flag_record", {
    p_firm_id: session.firmId, p_conversation_id: flag.conversationId, p_event_key: flag.eventKey, p_rule: flag.rule,
    p_operator_name: flag.operatorName, p_operator_result: flag.operatorResult, p_severity: flag.severity,
  });
  if (error) throw new Error(`supervision_flag_record failed (${error.code ?? "unknown"})`);
  if (data === "recorded" || data === "duplicate") return data;
  throw new Error("supervision_flag_record returned an unknown answer");
};

// ------------------------------------------------------------ the supervisor

export type OpenFlag = { id: string; rule: FlagRule; severity: string; operatorResult: Record<string, unknown>; conversationId: string; createdAt: string };

export const openFlags = async (session: Session): Promise<OpenFlag[]> => {
  const { data, error } = await session.client
    .from("supervision_flags")
    .select("id, rule, severity, operator_result, conversation_id, created_at")
    .eq("firm_id", session.firmId)
    .eq("state", "open")
    .order("created_at", { ascending: false });
  if (error) throw new Error(`flags could not be read (${error.code ?? "unknown"})`);
  return ((data ?? []) as { id: string; rule: FlagRule; severity: string; operator_result: Record<string, unknown>; conversation_id: string; created_at: string }[]).map((row) => ({
    id: row.id, rule: row.rule, severity: row.severity, operatorResult: row.operator_result, conversationId: row.conversation_id, createdAt: row.created_at,
  }));
};

/** A ruling as a supervisor picks it: a verdict, and for a problem, optionally a guidance kind with its typed parameters and a note for staff. */
export type Ruling = {
  flagId: string;
  verdict: SupervisionVerdict;
  note?: string;
  guidance?: { kind: GuidanceKind; parameters: Record<string, unknown>; staffNote?: string };
};

export const rule = async (session: Session, ruling: Ruling): Promise<{ rulingId: string } | { refused: string }> => {
  const { data, error } = await session.client.rpc("supervision_rule", {
    p_flag_id: ruling.flagId, p_verdict: ruling.verdict, p_note: ruling.note ?? null,
    p_guidance_kind: ruling.guidance?.kind ?? null, p_guidance_parameters: ruling.guidance?.parameters ?? null, p_guidance_note: ruling.guidance?.staffNote ?? null,
  });
  return error ? { refused: error.code ?? "unknown" } : { rulingId: data as string };
};

export const withdrawGuidance = async (session: Session, guidanceId: string): Promise<{ withdrawn: true } | { refused: string }> => {
  const { error } = await session.client.rpc("guidance_withdraw", { p_guidance_id: guidanceId });
  return error ? { refused: error.code ?? "unknown" } : { withdrawn: true };
};
