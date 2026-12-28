// The Worker's bindings and the session-shaped types that ride them.
// Nothing here is a secret. SUPABASE_ANON_KEY is public by design because
// row-level security is the authorization boundary.

import type { MemberRole } from "./domain/roles";

export interface Env {
  SUPABASE_URL: string;
  /** Public by design. RLS is the authorization boundary. */
  SUPABASE_ANON_KEY: string;
  APP_BUILD_ID: string;
  /**
   * The HMAC key passkey sign-off shares with the database
   * (src/approvals/signoff.ts). A secret. Without it, passkey sign-off is
   * off and the Approvals page says so.
   */
  PASSKEY_VERIFIER_KEY?: string;
  /** The app's public origin, for passkeys and approval links. Optional locally. */
  APP_ORIGIN?: string;
}

/**
 * The voice channel's one binding of its own: the Durable Object namespace
 * that holds one object per phone call (src/channels/voice/). Optional, so
 * a Worker without it refuses calls instead of failing to start.
 */
export interface VoiceBindings {
  CALL_SESSIONS?: DurableObjectNamespace;
  /**
   * The public demo line's one counter object (src/channels/voice/demo-line-counter.ts).
   * Optional, so a Worker without it runs. With DEMO_LINE="true" and no
   * counter, the line refuses every call.
   */
  DEMO_LINE_COUNTER?: DurableObjectNamespace;
}

/**
 * Who the request is, resolved through the user's own JWT. The firm is
 * read from the database (the user's active membership) and never from
 * anything the request carries. That is what makes firm scoping part of
 * the data layer instead of a route-parameter check.
 *
 * A session binds to one firm. The seeded accounts each hold exactly one
 * membership. A user with several would need a firm switcher, which is not
 * built, so this resolves the oldest active membership (src/auth.ts).
 */
export interface FirmProfile {
  userId: string;
  email: string | null;
  /** The firm's IANA time zone, used to show times as the firm reads them. */
  firm: { id: string; slug: string; name: string; timeZone: string };
  membership: { id: string; role: MemberRole; displayName: string };
}
