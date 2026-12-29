// What the direct stack's programs get from the shell that starts it.
import { PORTS, STACK_FOLDER } from "./settings";

/**
 * The environment each program gets: these few variables from the shell, and
 * what the stack sets. Nothing else is passed on. Supabase Auth, PostgREST,
 * and Postgres read GOTRUE_*, PGRST_*, and PG* variables, and one left over in
 * the shell would win over the stack's own and could name another database.
 */
export const programEnvironment = (settings: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const { PATH, HOME, TMPDIR } = process.env;
  return { PATH, HOME, TMPDIR, LC_ALL: "C", ...settings };
};

/** The supervisor also needs to know which folder and ports this stack uses. */
export const supervisorEnvironment = (): NodeJS.ProcessEnv =>
  programEnvironment({
    DIRECT_STACK_FOLDER: STACK_FOLDER,
    DIRECT_STACK_API_PORT: String(PORTS.api),
    DIRECT_STACK_DATABASE_PORT: String(PORTS.database),
    DIRECT_STACK_REST_PORT: String(PORTS.rest),
    DIRECT_STACK_AUTH_PORT: String(PORTS.auth),
  });
