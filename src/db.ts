import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { Env } from "./env";

const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } };

/**
 * A client that acts as the signed-in user. Every query carries their JWT,
 * so row-level security governs every read and every audited function
 * sees the caller. This is the only client that answers a request for
 * firm data.
 *
 * There is no service-role client in this module. The service role is
 * used only by the seed engine and the reset job, never in a request path.
 */
export const userClient = (env: Env, accessToken: string): SupabaseClient =>
  createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, {
    ...clientOptions,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });

/** The signed-out client, used for sign-in and token refresh only. */
export const anonClient = (env: Env): SupabaseClient =>
  createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, clientOptions);

/**
 * PostgREST embeds a to-one relation as an object, but the JS client types
 * every embed as an array. This normalizes the value instead of casting.
 */
export const toOne = <Embedded>(
  embedded: Embedded | Embedded[] | null | undefined,
): Embedded | null => {
  if (embedded === null || embedded === undefined) return null;
  return Array.isArray(embedded) ? (embedded[0] ?? null) : embedded;
};
