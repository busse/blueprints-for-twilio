// The Worker's one way into the database: a call to a Postgres function
// through Supabase's REST API, with the service role key. Every rule lives
// in those functions (supabase/migrations/), so the Worker reads and writes
// no table directly. No API role but the service role can call them.
//
// An error carries the function's name and Postgres's error code, never
// its message, which can echo a phone number.

export type Database = {
  call: <Result>(functionName: string, parameters?: Record<string, unknown>) => Promise<Result>;
};

/** Thrown when a function refuses. `code` is the Postgres error code, such as VL009. */
export type DatabaseRefusal = Error & { code: string };

export const isRefusal = (error: unknown, code?: string): error is DatabaseRefusal =>
  error instanceof Error && typeof (error as Partial<DatabaseRefusal>).code === "string" && (code === undefined || (error as DatabaseRefusal).code === code);

export const createDatabase = (options: { url: string; serviceRoleKey: string; fetch?: typeof fetch }): Database => ({
  call: async <Result>(functionName: string, parameters: Record<string, unknown> = {}): Promise<Result> => {
    const response = await (options.fetch ?? fetch)(`${options.url}/rest/v1/rpc/${functionName}`, {
      method: "POST",
      headers: { apikey: options.serviceRoleKey, authorization: `Bearer ${options.serviceRoleKey}`, "content-type": "application/json" },
      body: JSON.stringify(parameters),
    });
    const text = await response.text();
    if (!response.ok) {
      let code = `http_${response.status}`;
      try {
        code = String((JSON.parse(text) as { code?: unknown }).code ?? code);
      } catch {
        // Not JSON. The status is the code.
      }
      throw Object.assign(new Error(`${functionName} refused (${code})`), { code });
    }
    return (text === "" ? null : JSON.parse(text)) as Result;
  },
});

/** The database from the Worker's bindings, or null when it isn't configured. */
export const databaseFrom = (bindings: Readonly<Record<string, unknown>>): Database | null => {
  const url = bindings["SUPABASE_URL"];
  const serviceRoleKey = bindings["SUPABASE_SERVICE_ROLE_KEY"];
  if (typeof url !== "string" || url === "" || typeof serviceRoleKey !== "string" || serviceRoleKey === "") return null;
  return createDatabase({ url: url.replace(/\/+$/, ""), serviceRoleKey });
};
