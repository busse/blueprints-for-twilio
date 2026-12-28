// Page chrome. Shell is for signed-in pages (banner, identity, sign-out)
// and PublicShell is for signed-out pages (banner only). The synthetic-data
// banner is part of both, so no page can leave it out.

import type { Child } from "hono/jsx";

import type { FirmProfile } from "../env";

export const BANNER_TEXT =
  "Synthetic data. Every firm, person, claim, and appointment in this app is fictional.";

/** Who made the demo. The console and the signed-out pages both show it. */
export const MADE_BY = "by the Bussetech Software Studio";

export const ROLE_LABEL: Record<FirmProfile["membership"]["role"], string> = {
  admin: "Admin",
  supervisor: "Supervisor",
  adjuster: "Adjuster",
  viewer: "Viewer",
  agent: "Scheduling assistant",
};

const Banner = () => (
  <div class="banner" role="note">
    <div class="inner">{BANNER_TEXT}</div>
  </div>
);

const Head = ({ title }: { title: string }) => (
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>{`${title} | Visitline`}</title>
    <link rel="stylesheet" href="/app.css" />
  </head>
);

const Footer = ({ buildId }: { buildId: string }) => (
  <footer>
    <div class="inner">
      <span>Visitline, {MADE_BY}. Synthetic data only.</span>
      <span class="mono">build {buildId}</span>
    </div>
  </footer>
);

export const Shell = (props: {
  title: string;
  profile: FirmProfile;
  buildId: string;
  children?: Child;
}) => (
  <html lang="en">
    <Head title={props.title} />
    <body>
      <a class="skip" href="#main">
        Skip to content
      </a>
      <Banner />
      <div class="topbar">
        <div class="inner">
          <nav class="nav" aria-label="Main">
            <a class="brand" href="/console">
              Visitline
            </a>
          </nav>
          <div class="whoami">
            <span class="firm-name">{props.profile.firm.name}</span>
            <span class="muted">
              {props.profile.membership.displayName} ({ROLE_LABEL[props.profile.membership.role]})
            </span>
            <form method="post" action="/logout" class="inline">
              <button type="submit" class="linklike">
                Sign out
              </button>
            </form>
          </div>
        </div>
      </div>
      <main id="main">{props.children}</main>
      <Footer buildId={props.buildId} />
    </body>
  </html>
);

export const PublicShell = (props: { title: string; buildId: string; children?: Child }) => (
  <html lang="en">
    <Head title={props.title} />
    <body>
      <Banner />
      <main id="main">{props.children}</main>
      <Footer buildId={props.buildId} />
    </body>
  </html>
);

export const PageHead = (props: { title: string; sub?: string }) => (
  <div class="page-head">
    <h1>{props.title}</h1>
    {props.sub ? <p>{props.sub}</p> : null}
  </div>
);

export const Notice = (props: { tone: "ok" | "refusal"; children?: Child }) => (
  <p
    class={props.tone === "refusal" ? "note refusal" : "note ok"}
    role={props.tone === "refusal" ? "alert" : "status"}
  >
    {props.children}
  </p>
);
