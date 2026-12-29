// Every database call the loop makes, under a signed-in account and never
// the service role. The agent account reads its own firm's rows through
// row-level security and writes only through functions that check its role.
// The supervisor account rules on flags. If this code asked for another
// firm's row, the database would answer as if the row didn't exist.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { FlagRule, RaisedFlag, SupervisionVerdict } from "./flags";
import { readGuidanceParameters, type ActiveGuidance, type AvailabilityWindow, type GuidanceKind, type GuidanceParameters, type GuidanceSnapshot } from "./guidance";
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

export type StaffGuidance = {
  id: string;
  guidance: GuidanceParameters;
  version: number;
  status: "active" | "replaced" | "withdrawn";
  publishedAt: string;
  endedAt: string | null;
  staffNote: string | null;
  /** The flag whose ruling published it. */
  flagId: string | null;
};

export type StaffRuling = { id: string; verdict: SupervisionVerdict; note: string | null; inForce: boolean; decidedBy: string; decidedAt: string; guidance: StaffGuidance | null };

/** A flag as a supervisor's page shows it, with what the database knows about the appointment now. */
export type StaffFlag = OpenFlag & {
  isOpen: boolean;
  operatorName: string;
  /** When the visit was booked for as the flag was raised. Null on a flag from before the database kept it. */
  flaggedTime: { startsAt: string; endsAt: string } | null;
  policyholder: { name: string; phone: string } | null;
  appointment: { id: string; kind: "inspection" | "policy_review"; status: string; startsAt: string; endsAt: string; contractorPhone: string | null; adjusterName: string | null } | null;
  /** The one in force first, then the newest first. */
  rulings: StaffRuling[];
};

const GUIDANCE_COLUMNS = "id, kind, parameters, version, status, published_at, ended_at, guidance_notes(note)";
const FLAG_COLUMNS =
  "id, rule, severity, state, operator_name, operator_result, conversation_id, created_at, flagged_starts_at, flagged_ends_at, policyholders(name, phone), " +
  `appointments(id, kind, status, starts_at, ends_at, contractor_phone, adjusters(name)), supervision_rulings(id, verdict, note, superseded_by, decided_by, decided_at, guidance_entries(${GUIDANCE_COLUMNS}))`;

type GuidanceRow = {
  id: string; kind: string; parameters: unknown; version: number; status: StaffGuidance["status"]; published_at: string; ended_at: string | null;
  guidance_notes: { note: string } | { note: string }[] | null;
};
type RulingRow = {
  id: string; verdict: SupervisionVerdict; note: string | null; superseded_by: string | null; decided_by: string; decided_at: string;
  guidance_entries: GuidanceRow | GuidanceRow[] | null;
};
type AppointmentRow = { id: string; kind: "inspection" | "policy_review"; status: string; starts_at: string; ends_at: string; contractor_phone: string | null; adjusters: { name: string } | null };
type FlagRow = {
  id: string; rule: FlagRule; severity: string; state: string; operator_name: string; operator_result: Record<string, unknown>; conversation_id: string; created_at: string;
  flagged_starts_at: string | null; flagged_ends_at: string | null; policyholders: { name: string; phone: string } | null; appointments: AppointmentRow | null; supervision_rulings: RulingRow[];
};

const staffGuidance = (row: GuidanceRow, flagId: string | null): StaffGuidance | null => {
  const guidance = readGuidanceParameters(row.kind, row.parameters);
  if (!guidance) return null;
  return { id: row.id, guidance, version: row.version, status: row.status, publishedAt: row.published_at, endedAt: row.ended_at, staffNote: one(row.guidance_notes)?.note ?? null, flagId };
};

const staffFlag = (row: FlagRow): StaffFlag => {
  const appointment = one(row.appointments);
  return {
    id: row.id, rule: row.rule, severity: row.severity, operatorName: row.operator_name, operatorResult: row.operator_result, conversationId: row.conversation_id, createdAt: row.created_at,
    isOpen: row.state === "open",
    flaggedTime: row.flagged_starts_at && row.flagged_ends_at ? { startsAt: row.flagged_starts_at, endsAt: row.flagged_ends_at } : null,
    policyholder: one(row.policyholders),
    appointment: appointment && { id: appointment.id, kind: appointment.kind, status: appointment.status, startsAt: appointment.starts_at, endsAt: appointment.ends_at, contractorPhone: appointment.contractor_phone, adjusterName: one(appointment.adjusters)?.name ?? null },
    rulings: [...row.supervision_rulings]
      .sort((left, right) => Number(left.superseded_by !== null) - Number(right.superseded_by !== null) || Date.parse(right.decided_at) - Date.parse(left.decided_at))
      .map((ruling) => {
        const entry = one(ruling.guidance_entries);
        return {
          id: ruling.id, verdict: ruling.verdict, note: ruling.note, inForce: ruling.superseded_by === null, decidedBy: ruling.decided_by, decidedAt: ruling.decided_at,
          guidance: entry && staffGuidance(entry, row.id),
        };
      }),
  };
};

/** The firm's flags in one state, the newest first. Open ones start with the most severe. */
export const staffFlags = async (session: Session, state: "open" | "ruled", limit: number): Promise<StaffFlag[]> => {
  const inState = session.client.from("supervision_flags").select(FLAG_COLUMNS).eq("firm_id", session.firmId).eq("state", state);
  const { data, error } = await (state === "open" ? inState.order("severity", { ascending: false }) : inState).order("created_at", { ascending: false }).limit(limit);
  if (error) throw new Error(`flags could not be read (${error.code ?? "unknown"})`);
  return ((data ?? []) as unknown as FlagRow[]).map(staffFlag);
};

export const staffFlagById = async (session: Session, flagId: string): Promise<StaffFlag | null> => {
  const { data, error } = await session.client.from("supervision_flags").select(FLAG_COLUMNS).eq("firm_id", session.firmId).eq("id", flagId).maybeSingle();
  if (error) throw new Error(`the flag could not be read (${error.code ?? "unknown"})`);
  return data ? staffFlag(data as unknown as FlagRow) : null;
};

/** Guidance the assistant follows now, and how many rulings in force ask for it. */
export type GuidanceInForce = StaffGuidance & { askedBy: number };

export const guidanceInForce = async (session: Session): Promise<GuidanceInForce[]> => {
  const { data, error } = await session.client
    .from("guidance_entries")
    .select(`${GUIDANCE_COLUMNS}, scope_key, supervision_rulings!inner(flag_id, superseded_by)`)
    .eq("firm_id", session.firmId)
    .in("status", ["active", "replaced"])
    .is("supervision_rulings.superseded_by", null)
    .order("published_at", { ascending: false });
  if (error) throw new Error(`guidance could not be read (${error.code ?? "unknown"})`);
  type Row = GuidanceRow & { scope_key: string; supervision_rulings: { flag_id: string } | null };
  const rows = (data ?? []) as unknown as Row[];
  return rows.flatMap((row) => {
    const entry = row.status === "active" ? staffGuidance(row, one(row.supervision_rulings)?.flag_id ?? null) : null;
    return entry ? [{ ...entry, askedBy: rows.filter((other) => other.kind === row.kind && other.scope_key === row.scope_key).length }] : [];
  });
};

/** How many rulings a withdrawal ended the guidance for. It ends every version they asked for at one instant. */
export const rulingsEndedWith = async (session: Session, { guidance, endedAt }: StaffGuidance): Promise<number> => {
  const { data, error } = await session.client
    .from("guidance_entries")
    .select("kind, parameters")
    .eq("firm_id", session.firmId)
    .eq("status", "withdrawn")
    .eq("kind", guidance.kind)
    .eq("ended_at", endedAt);
  if (error) throw new Error(`guidance could not be read (${error.code ?? "unknown"})`);
  return ((data ?? []) as { kind: string; parameters: unknown }[]).filter(
    (row) => readGuidanceParameters(row.kind, row.parameters)?.parameters.appointment_kind === guidance.parameters.appointment_kind,
  ).length;
};

/** The weekly hours the firm has on file for each contractor. A phone with none has no key. */
export const contractorHours = async (session: Session, contractorPhones: readonly string[]): Promise<Record<string, AvailabilityWindow[]>> => {
  if (contractorPhones.length === 0) return {};
  const { data, error } = await session.client
    .from("contractor_availability")
    .select("contractor_phone, weekday, starts_at, ends_at")
    .eq("firm_id", session.firmId)
    .in("contractor_phone", [...new Set(contractorPhones)])
    .order("weekday")
    .order("starts_at");
  if (error) throw new Error(`contractor availability could not be read (${error.code ?? "unknown"})`);
  const rows = (data ?? []) as { contractor_phone: string; weekday: number; starts_at: string; ends_at: string }[];
  return rows.reduce<Record<string, AvailabilityWindow[]>>((found, row) => ({
    ...found,
    [row.contractor_phone]: [...(found[row.contractor_phone] ?? []), { weekday: row.weekday, startsAt: row.starts_at, endsAt: row.ends_at }],
  }), {});
};

/** A ruling as a supervisor picks it: a verdict, and for a problem, optionally a guidance kind with its typed parameters and a note for staff. */
export type Ruling = {
  flagId: string;
  verdict: SupervisionVerdict;
  note?: string;
  guidance?: { kind: GuidanceKind; parameters: Record<string, unknown>; staffNote?: string };
};

const rulingArguments = (ruling: Ruling) => ({
  p_flag_id: ruling.flagId, p_verdict: ruling.verdict, p_note: ruling.note ?? null,
  p_guidance_kind: ruling.guidance?.kind ?? null, p_guidance_parameters: ruling.guidance?.parameters ?? null, p_guidance_note: ruling.guidance?.staffNote ?? null,
});

export const rule = async (session: Session, ruling: Ruling): Promise<{ rulingId: string } | { refused: string }> => {
  const { data, error } = await session.client.rpc("supervision_rule", rulingArguments(ruling));
  return error ? { refused: error.code ?? "unknown" } : { rulingId: data as string };
};

/** The same, unless the ruling in force is no longer the one the supervisor saw. Then it's refused with VL017. Null means they saw none. */
export const ruleIfUnchanged = async (session: Session, ruling: Ruling, seenRulingId: string | null): Promise<{ rulingId: string } | { refused: string }> => {
  const { data, error } = await session.client.rpc("supervision_rule_if_unchanged", { ...rulingArguments(ruling), p_seen_ruling_id: seenRulingId });
  return error ? { refused: error.code ?? "unknown" } : { rulingId: data as string };
};

export const withdrawGuidance = async (session: Session, guidanceId: string): Promise<{ withdrawn: true } | { refused: string }> => {
  const { error } = await session.client.rpc("guidance_withdraw", { p_guidance_id: guidanceId });
  return error ? { refused: error.code ?? "unknown" } : { withdrawn: true };
};
