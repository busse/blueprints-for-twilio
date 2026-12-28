// The health route and the public edge. Everything here runs without a
// database: SUPABASE_URL is empty, so any query would throw.
import { describe, expect, it } from "vitest";

import { app } from "../src/index";

const env = { SUPABASE_URL: "", SUPABASE_ANON_KEY: "", APP_BUILD_ID: "test" };

describe("/healthz", () => {
  it("returns ok, the service name, and the build id", async () => {
    const response = await app.request("/healthz", {}, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "app", build: "test" });
  });
});

describe("the public edge", () => {
  it("sends an anonymous reader to sign-in and remembers the destination", async () => {
    const response = await app.request("/?view=week", {}, env);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login?next=%2F%3Fview%3Dweek");
  });

  it("sends an anonymous reader at the root to sign-in with no query", async () => {
    const response = await app.request("/", {}, env);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/login");
  });

  it("renders the sign-in page with the synthetic-data banner", async () => {
    const response = await app.request("/login", {}, env);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Sign in to Visitline");
    expect(html).toContain("Synthetic data.");
  });

  it("serves the stylesheet as a route so the CSP can forbid inline style", async () => {
    const response = await app.request("/app.css", {}, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/css");
  });

  it("sends security headers on every response", async () => {
    const response = await app.request("/login", {}, env);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    // `no-referrer` would make browsers send `Origin: null` on form posts.
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("has no sign-up route", async () => {
    for (const path of ["/signup", "/register", "/sign-up"]) {
      const response = await app.request(path, {}, env);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/login");
    }
  });

  it("refuses a cross-origin form post before reading it", async () => {
    const response = await app.request(
      "/login",
      {
        method: "POST",
        headers: {
          origin: "https://elsewhere.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "email=a%40b.example&password=x",
      },
      env,
    );
    expect(response.status).toBe(403);
  });

  it("refuses a literal null origin", async () => {
    const response = await app.request(
      "/login",
      { method: "POST", headers: { origin: "null" }, body: "" },
      env,
    );
    expect(response.status).toBe(403);
  });

  it("refuses multipart bodies and oversized bodies", async () => {
    const multipart = await app.request(
      "/login",
      { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: "" },
      env,
    );
    expect(multipart.status).toBe(415);
    const oversized = await app.request(
      "/login",
      { method: "POST", headers: { "content-length": "5000" }, body: "" },
      env,
    );
    expect(oversized.status).toBe(413);
  });

  it("asks for both fields before contacting the database", async () => {
    const response = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "email=&password=",
      },
      env,
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("Enter an email address and a password.");
  });
});
