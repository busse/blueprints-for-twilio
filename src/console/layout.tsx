// The console's page chrome and shared pieces: the left navigation with the
// firm's name and the counts that need a person, the signed-in person and
// sign-out, and the pills, notices, and figure cards every page uses. The
// synthetic-data banner is part of the shell, so no page can leave it out.

import type { Child } from "hono/jsx";

import { canReadCostReport, canReadSupervision } from "../domain/roles";
import type { FirmProfile } from "../env";
import { BANNER_TEXT, MADE_BY, ROLE_LABEL } from "../ui/layout";
import type { NavigationCounts } from "./data";
import type { Labelled } from "./labels";
import type { Figure } from "./view-models";

export const CONSOLE_STYLESHEET = "/console/console.css";

export type Section =
  | "today"
  | "approvals"
  | "handoffs"
  | "conversations"
  | "supervision"
  | "reminders"
  | "policies"
  | "ledger";

/** The demo's four firms share one app and one database, and none sees another's rows. */
export const FIRM_NOTE = "Multi-tenant: one of four firms";

type NavItem = {
  section: Section;
  label: string;
  /** What the page shows, under its name. For a blueprint's page, the blueprint's name. */
  shows: string;
  blueprint?: boolean;
  href: string;
  count?: number;
  countLabel?: string;
};

const navItems = (profile: FirmProfile, counts: NavigationCounts): NavItem[] => [
  { section: "today", label: "Today", shows: "The day at a glance", href: "/console" },
  {
    section: "approvals",
    label: "Approvals",
    shows: "Human approval",
    blueprint: true,
    href: "/console/approvals",
    count: counts.pendingApprovals,
    countLabel: "waiting for a decision",
  },
  {
    section: "handoffs",
    label: "Handoffs",
    shows: "Questions for a person",
    href: "/console/handoffs",
    count: counts.openHandoffs,
    countLabel: "open",
  },
  { section: "conversations", label: "Conversations", shows: "Agent Connect", blueprint: true, href: "/console/conversations" },
  {
    section: "supervision",
    shows: "Supervision loop",
    blueprint: true,
    ...(canReadSupervision(profile.membership.role)
      ? { label: "Supervision", href: "/console/supervision", count: counts.openFlags, countLabel: counts.openFlags === 1 ? "flag waiting for a ruling" : "flags waiting for a ruling" }
      : { label: "Guidance", href: "/console/supervision/guidance" }),
  },
  { section: "reminders", label: "Reminders", shows: "Outbound reminders", blueprint: true, href: "/console/reminders" },
  { section: "policies", label: "Policies", shows: "The assistant's limits", href: "/console/policies" },
  ...(canReadCostReport(profile.membership.role)
    ? [{ section: "ledger" as const, label: "Ledger", shows: "Per-conversation receipts", blueprint: true, href: "/console/ledger" }]
    : []),
];

const NavLink = (props: { item: NavItem; section: Section | null; brief?: boolean }) => (
  <a href={props.item.href} aria-current={props.item.section === props.section ? "page" : undefined}>
    <span>
      {props.item.label}
      {props.brief ? null : <small>{props.item.shows}</small>}
    </span>
    {props.item.count !== undefined && props.item.count > 0 ? (
      <span class="count">
        {props.item.count}
        <span class="visually-hidden"> {props.item.countLabel}</span>
      </span>
    ) : null}
  </a>
);

const NavList = (props: { items: readonly NavItem[]; section: Section | null }) => (
  <nav class="nav" aria-label="Console">
    <ul>
      {props.items.map((item) => (
        <li>
          <NavLink item={item} section={props.section} />
        </li>
      ))}
    </ul>
  </nav>
);

const AccountLinks = (props: { profile: FirmProfile }) => (
  <>
    <div class="who">
      <span>{props.profile.membership.displayName}</span>
      <br />
      <span class="muted">{ROLE_LABEL[props.profile.membership.role]}</span>
      <form method="post" action="/logout">
        <button type="submit" class="linklike">
          Sign out
        </button>
      </form>
    </div>
  </>
);

/** The two counts a supervisor needs without opening the phone menu. */
const isAlwaysInSight = (item: NavItem): boolean => item.section === "approvals" || item.section === "handoffs";

/**
 * The shell holds two headers with the same links: a side column, and a bar
 * for phones whose menu is a native disclosure, so it needs no script. The
 * stylesheet shows one at a time, and `display: none` hides the other from
 * the keyboard and from screen readers too.
 */
export const ConsoleShell = (props: {
  title: string;
  section: Section | null;
  profile: FirmProfile;
  counts: NavigationCounts;
  children?: Child;
}) => {
  const items = navItems(props.profile, props.counts);
  const current = items.find((item) => item.section === props.section);
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{`${props.title} | ${props.profile.firm.name} | Visitline`}</title>
        <link rel="stylesheet" href={CONSOLE_STYLESHEET} />
      </head>
      <body>
        <a class="skip" href="#main">
          Skip to content
        </a>
        <div class="banner" role="note">
          {BANNER_TEXT}
        </div>
        <div class="frame">
          <header class="topbar">
            <details class="menu">
              <summary>
                Menu<span class="visually-hidden">, {current?.label ?? props.title}</span>
              </summary>
              <p class="small muted">
                {props.profile.firm.name}. {FIRM_NOTE}
              </p>
              <NavList items={items} section={props.section} />
              <AccountLinks profile={props.profile} />
              <p class="made-by">Visitline, {MADE_BY}</p>
            </details>
            <ul class="waiting" aria-label="Waiting on a person">
              {items.filter(isAlwaysInSight).map((item) => (
                <li>
                  <NavLink item={item} section={props.section} brief />
                </li>
              ))}
            </ul>
          </header>
          <header class="sidebar">
            <a class="brand" href="/console">
              <span class="brand-mark" aria-hidden="true"></span>
              Visitline
            </a>
            <p class="made-by">{MADE_BY}</p>
            <div class="firm">
              <span class="small muted">Firm</span>
              <strong>{props.profile.firm.name}</strong>
              <span class="small muted">{FIRM_NOTE}</span>
            </div>
            <NavList items={items} section={props.section} />
            <AccountLinks profile={props.profile} />
          </header>
          <main id="main" class="content">
            {current?.blueprint ? <p class="shows">This page shows the {current.shows} blueprint.</p> : null}
            {props.children}
          </main>
        </div>
      </body>
    </html>
  );
};

export const PageHead = (props: { title: string; badge?: Labelled | null; lede?: string }) => (
  <div class="page-head">
    <h1>{props.title}</h1>
    {props.badge ? <Pill value={props.badge} /> : null}
    {props.lede ? <p>{props.lede}</p> : null}
  </div>
);

export const Pill = (props: { value: Labelled }) => <span class={`pill ${props.value.tone}`}>{props.value.label}</span>;

export const FixedPill = () => <span class="pill fixed">Fixed</span>;

export const Notice = (props: { tone: "ok" | "refusal" | "info"; children?: Child }) => (
  <p class={`note ${props.tone}`} role={props.tone === "refusal" ? "alert" : props.tone === "ok" ? "status" : undefined}>
    {props.children}
  </p>
);

/**
 * Confirmation after a write, carried in the redirect's query string. The
 * message is looked up by key and never echoed, so nothing a visitor types
 * reaches the page this way.
 */
export const CONSOLE_FLASH: Record<string, string> = {
  approve: "Proposal approved and the change applied. The audit trail has a record of it.",
  approve_alternative:
    "Proposal approved with a different time, and the inspection moved to it. The policyholder hears the new time the next time they get in touch. The audit trail has a record of it.",
  decline: "Proposal declined. The inspection is unchanged. The audit trail has a record of it.",
  claim: "Handoff claimed. You're now the person following up. The audit trail has a record of it.",
  close: "Handoff closed. The audit trail has a record of it.",
  confirm: "Inspection confirmed. The audit trail has a record of it.",
  complete: "Inspection marked completed. The audit trail has a record of it.",
  passkey: "Passkey added. You can now approve and decline proposals with it. The audit trail has a record of it.",
  passkey_removed: "Passkey removed. It can never approve or decline again. The audit trail has a record of it.",
  texts: "Text settings saved. The audit trail records whether texts are on, never the number.",
  policy: "Settings saved. The assistant uses them from its next turn. The audit trail has a record of the change.",
  flag_raised: "Flag raised. A supervisor or an admin rules on it on the Supervision page. The audit trail has a record of it.",
  ruled: "Ruling recorded. Any guidance it published applies from the assistant's next turn. The audit trail has a record of it.",
  guidance_withdrawn: "Guidance withdrawn. The assistant stops following it from its next turn. The audit trail has a record of it.",
  consent: "Consent recorded. Reminders on that channel can go out again. The audit trail has a record of it.",
  opt_out: "Opt-out recorded. No reminder goes out on that channel until a new consent is recorded. The audit trail has a record of it.",
  reminder_cancelled: "Reminder cancelled. It will not go out. The audit trail has a record of it.",
  reminder_settings: "Reminder settings saved. The reminders job uses them from its next run. The audit trail has a record of the change.",
  daily_visits: "Visits per adjuster per day saved. Approving a different time keeps to it from now on. The audit trail has a record of the change.",
};

export const Flash = (props: { code?: string | undefined }) => {
  const message = props.code ? CONSOLE_FLASH[props.code] : undefined;
  return message ? <Notice tone="ok">{message}</Notice> : null;
};

export const Figures = (props: { label: string; figures: readonly Figure[] }) => (
  <section aria-label={props.label}>
    <dl class="figures">
      {props.figures.map((figure) => (
        <div class="figure">
          <dt>{figure.label}</dt>
          <dd class="value">{figure.value}</dd>
          <dd class="detail">{figure.detail}</dd>
        </div>
      ))}
    </dl>
  </section>
);

export const Tabs = (props: { label: string; tabs: readonly { href: string; label: string; current: boolean }[] }) => (
  <nav class="tabs" aria-label={props.label}>
    {props.tabs.map((tab) => (
      <a href={tab.href} aria-current={tab.current ? "page" : undefined}>
        {tab.label}
      </a>
    ))}
  </nav>
);

/** The two views of the Conversations page: everything, and what the assistant didn't understand. */
export const conversationTabs = (current: "all" | "misses") => [
  { href: "/console/conversations", label: "All conversations", current: current === "all" },
  { href: "/console/conversations/misses", label: "Misses", current: current === "misses" },
];

/** A page body for a refusal or a missing row. */
export const MessagePage = (props: { title: string; message: string; back?: { href: string; label: string } }) => (
  <>
    <PageHead title={props.title} />
    <Notice tone="refusal">{props.message}</Notice>
    {props.back ? (
      <p>
        <a href={props.back.href}>{props.back.label}</a>
      </p>
    ) : null}
  </>
);
