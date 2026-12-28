// The console's stylesheet, served at /console/console.css so the
// Content-Security-Policy can keep forbidding inline style and script. The
// console's only JavaScript is the passkey ceremony at /console/passkey.js.
//
// Contrast: every text color below meets WCAG AA (4.5:1) on the surface it
// sits on. Pills pair a tinted surface with dark text in the same hue, and
// every pill carries its meaning in words.

export const CONSOLE_CSS = `
:root {
  --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, "Segoe UI", Roboto, sans-serif;
  --font-mono: "SF Mono", ui-monospace, "Menlo", "Consolas", monospace;
  --page: #F3F5F5;
  --surface: #FFFFFF;
  --surface-muted: #F7F9F9;
  --ink: #17201F;
  --ink-soft: #4D5958;
  --hairline: #DCE2E1;
  --accent: #0E5754;
  --accent-strong: #0A4340;
  --accent-surface: #E2EFEE;
  --accent-on: #FFFFFF;
  --focus: #1B66C9;
  --ok-text: #1F5F33; --ok-surface: #E3F1E6;
  --wait-text: #7A4A06; --wait-surface: #FBEFD9;
  --attention-text: #9B2C21; --attention-surface: #FBE6E3;
  --person-text: #4B3A8C; --person-surface: #ECE8F8;
  --neutral-text: #3F4A49; --neutral-surface: #E9EDEC;
  --radius: 10px;
  --radius-small: 6px;
  --space-1: 0.25rem; --space-2: 0.5rem; --space-3: 0.75rem; --space-4: 1rem; --space-5: 1.5rem; --space-6: 2rem;
}

*, *::before, *::after { box-sizing: border-box; }
html { background: var(--page); }
body { margin: 0; font-family: var(--font-sans); font-size: 0.9375rem; line-height: 1.55; color: var(--ink); background: var(--page); }
h1, h2, h3, p, dl, dd, ul, ol { margin: 0; }
ul, ol { padding: 0; list-style: none; }
a { color: var(--accent); text-underline-offset: 2px; }
a:hover { color: var(--accent-strong); }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; border-radius: 4px; }
.mono { font-family: var(--font-mono); font-size: 0.875em; }
.muted { color: var(--ink-soft); }
.small { font-size: 0.8125rem; }
[hidden] { display: none !important; }
.signoff-status { margin: var(--space-3) 0; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

.skip { position: absolute; left: -999px; top: 0; }
.skip:focus { left: var(--space-4); top: var(--space-4); z-index: 10; background: var(--surface); padding: var(--space-2) var(--space-3); }

.banner { background: var(--accent-surface); color: var(--accent-strong); font-size: 0.8125rem; padding: var(--space-2) var(--space-4); text-align: center; }

.frame { display: grid; grid-template-columns: 15rem minmax(0, 1fr); min-height: calc(100vh - 2.25rem); }

.sidebar { background: var(--surface); border-right: 1px solid var(--hairline); padding: var(--space-5) var(--space-4); display: flex; flex-direction: column; gap: var(--space-5); }
.made-by { margin: 0; font-size: 0.75rem; line-height: 1.4; color: var(--ink-muted); }
.sidebar .made-by { margin-top: calc(var(--space-4) * -1); }
.brand { display: flex; align-items: center; gap: var(--space-2); font-weight: 700; font-size: 1.0625rem; color: var(--ink); text-decoration: none; }
.brand-mark { width: 1.25rem; height: 1.25rem; border-radius: 5px; background: var(--accent); display: inline-block; }
.firm { border: 1px solid var(--hairline); border-radius: var(--radius-small); padding: var(--space-2) var(--space-3); }
.firm .small { display: block; }
.firm strong { display: block; font-weight: 600; }
.topbar { display: none; }
.nav ul { display: flex; flex-direction: column; gap: 2px; }
.nav a { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-radius: var(--radius-small); color: var(--ink); text-decoration: none; }
.nav a:hover { background: var(--surface-muted); }
.nav small { display: block; font-size: 0.75rem; font-weight: 400; color: var(--ink-soft); }
.shows { font-size: 0.8125rem; color: var(--ink-soft); margin-bottom: var(--space-2); }
.nav a[aria-current="page"] { background: var(--accent-surface); color: var(--accent-strong); font-weight: 600; }
.count { min-width: 1.5rem; padding: 0 var(--space-2); border-radius: 999px; background: var(--wait-text); color: #FFFFFF; font-size: 0.75rem; font-weight: 700; text-align: center; }
.not-built { font-size: 0.8125rem; color: var(--ink-soft); border-top: 1px solid var(--hairline); padding-top: var(--space-3); }
.who { margin-top: auto; border-top: 1px solid var(--hairline); padding-top: var(--space-3); font-size: 0.875rem; }
.who form { margin-top: var(--space-2); }

.content { padding: var(--space-6) var(--space-6) var(--space-6); max-width: 76rem; width: 100%; }
.content.solo { max-width: 40rem; margin: 0 auto; }
.break { overflow-wrap: anywhere; }
.page-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-3); margin-bottom: var(--space-5); }
.page-head h1 { font-size: 1.625rem; line-height: 1.25; letter-spacing: -0.01em; }
.page-head p { flex-basis: 100%; color: var(--ink-soft); }

.figures { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: var(--space-3); margin-bottom: var(--space-5); }
.figure { background: var(--surface); border: 1px solid var(--hairline); border-radius: var(--radius); padding: var(--space-3) var(--space-4); }
.figure dt { font-size: 0.8125rem; color: var(--ink-soft); }
.figure dd.value { font-size: 1.75rem; font-weight: 700; line-height: 1.3; }
.figure dd.detail { font-size: 0.8125rem; color: var(--ink-soft); }

.grid { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: var(--space-4); align-items: start; }
.grid.even { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.grid.list-detail { grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); }
.stack { display: flex; flex-direction: column; gap: var(--space-4); }
ul.bulleted { list-style: disc; padding-left: var(--space-5); margin: var(--space-2) 0; }
.card ul.bulleted > li + li { margin-top: var(--space-1); }
.content > p.small { margin: var(--space-3) 0; }
.content > .card + .card, .content > .card + .grid, .content > .grid + .card, .content > .grid + .grid { margin-top: var(--space-4); }

.card { background: var(--surface); border: 1px solid var(--hairline); border-radius: var(--radius); padding: var(--space-4) var(--space-5); }
.card > h2, .card-head h2 { font-size: 1.0625rem; line-height: 1.35; }
.card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: var(--space-2); margin-bottom: var(--space-3); }
.card > h2 { margin-bottom: var(--space-3); }
.card h3 { font-size: 0.9375rem; margin: var(--space-4) 0 var(--space-2); }
.card p + p { margin-top: var(--space-2); }
.card.callout { background: var(--accent-surface); border-color: #BFD8D6; }

table { width: 100%; border-collapse: collapse; }
caption { text-align: left; font-weight: 600; padding-bottom: var(--space-2); }
th, td { text-align: left; padding: var(--space-2) var(--space-2); border-bottom: 1px solid var(--hairline); vertical-align: top; }
th { font-size: 0.8125rem; color: var(--ink-soft); font-weight: 600; }
td.number, th.number { text-align: right; white-space: nowrap; }
tr:last-child td { border-bottom: 0; }
.table-scroll { overflow-x: auto; }
pre.json { font-family: var(--font-mono); font-size: 0.8125rem; background: var(--surface-muted); border: 1px solid var(--hairline); border-radius: var(--radius-small); padding: var(--space-3); overflow-x: auto; white-space: pre; max-width: 100%; }

.pill { display: inline-block; padding: 1px var(--space-2); border-radius: 999px; font-size: 0.75rem; font-weight: 600; white-space: nowrap; border: 1px solid transparent; }
.pill.ok { color: var(--ok-text); background: var(--ok-surface); }
.pill.wait { color: var(--wait-text); background: var(--wait-surface); }
.pill.attention { color: var(--attention-text); background: var(--attention-surface); }
.pill.person { color: var(--person-text); background: var(--person-surface); }
.pill.neutral { color: var(--neutral-text); background: var(--neutral-surface); }
.pill.fixed { color: var(--neutral-text); background: var(--surface); border-color: var(--hairline); }

.visits li { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr); gap: var(--space-3); padding: var(--space-3) 0; border-top: 1px solid var(--hairline); }
.visits li:first-child { border-top: 0; }
.visits .when { font-weight: 600; white-space: nowrap; }
.visits .change { font-size: 0.8125rem; color: var(--ink-soft); }
.visit-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; align-items: start; margin-top: var(--space-2); }

.list a.item { display: block; padding: var(--space-3); border-radius: var(--radius-small); text-decoration: none; color: var(--ink); border: 1px solid transparent; }
.list a.item:hover { background: var(--surface-muted); }
.list a.item[aria-current="page"] { background: var(--accent-surface); border-color: #BFD8D6; }
.list .item strong { display: block; }

dl.facts { display: grid; grid-template-columns: 13rem minmax(0, 1fr); gap: var(--space-2) var(--space-3); }
dl.facts dt { color: var(--ink-soft); }
dl.facts dd { font-weight: 500; }

.rule { background: var(--wait-surface); color: var(--wait-text); border-radius: var(--radius-small); padding: var(--space-3); }
.rule + .rule { margin-top: var(--space-2); }
.recommendation { background: var(--surface-muted); border-radius: var(--radius-small); padding: var(--space-3); margin-top: var(--space-3); }
blockquote { margin: 0; padding-left: var(--space-3); border-left: 3px solid var(--hairline); }

.actions { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; }
.actions + p, .note + .actions { margin-top: var(--space-3); }
.card ul > li + li { margin-top: var(--space-3); }
.card ul.visits > li + li { margin-top: 0; }
.load li { display: grid; grid-template-columns: minmax(0, 10rem) minmax(4rem, 1fr) auto; gap: var(--space-3); align-items: center; padding: var(--space-2) 0; border-top: 1px solid var(--hairline); }
.load li:first-child { border-top: 0; }
.load meter { width: 100%; height: 0.75rem; }
.load .load-count { white-space: nowrap; }
.times label { display: flex; gap: var(--space-2); align-items: baseline; padding: var(--space-2) 0; border-top: 1px solid var(--hairline); }
.times label:first-of-type { border-top: 0; }
.times fieldset { border: 0; margin: 0 0 var(--space-3); padding: 0; }
.times legend { font-weight: 600; margin-bottom: var(--space-2); }
button, .button { font: inherit; font-weight: 600; cursor: pointer; padding: var(--space-2) var(--space-4); border-radius: var(--radius-small); border: 1px solid var(--accent); background: var(--accent); color: var(--accent-on); text-decoration: none; display: inline-block; }
button:hover, .button:hover { background: var(--accent-strong); color: var(--accent-on); }
button.secondary, .button.secondary { background: var(--surface); color: var(--accent); }
button.secondary:hover, .button.secondary:hover { background: var(--accent-surface); color: var(--accent-strong); }
button.danger { background: var(--surface); color: var(--attention-text); border-color: var(--attention-text); }
button.danger:hover { background: var(--attention-surface); }
button.small, .button.small { padding: 2px var(--space-3); font-size: 0.8125rem; white-space: nowrap; }
button.linklike { background: none; border: 0; padding: 0; color: var(--accent); font-weight: 500; text-decoration: underline; }
form.inline { display: inline; }

.tabs { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-4); }
.tabs a { padding: var(--space-2) var(--space-3); border-radius: var(--radius-small); border: 1px solid var(--hairline); background: var(--surface); color: var(--ink); text-decoration: none; }
.tabs a[aria-current="page"] { border-color: var(--accent); background: var(--accent-surface); color: var(--accent-strong); font-weight: 600; }

.note { border-radius: var(--radius-small); padding: var(--space-3) var(--space-4); margin-bottom: var(--space-4); }
.note.ok { background: var(--ok-surface); color: var(--ok-text); }
.note.refusal { background: var(--attention-surface); color: var(--attention-text); }
.note.info { background: var(--accent-surface); color: var(--accent-strong); }
.empty { color: var(--ink-soft); padding: var(--space-3) 0; }

.field { display: flex; flex-direction: column; gap: var(--space-1); }
.field label { font-weight: 600; font-size: 0.875rem; }
.field .hint { font-size: 0.8125rem; color: var(--ink-soft); }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: var(--space-4); margin: var(--space-3) 0 var(--space-4); }
fieldset { border: 1px solid var(--hairline); border-radius: var(--radius-small); padding: var(--space-3) var(--space-4); margin: 0 0 var(--space-4); }
legend { font-weight: 600; padding: 0 var(--space-2); }
input, select { font: inherit; padding: var(--space-2); border: 1px solid #768382; border-radius: var(--radius-small); background: var(--surface); color: var(--ink); }
.check { display: flex; gap: var(--space-2); align-items: flex-start; }
.check input { margin-top: 0.3rem; }

ul.conversations > li { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.2fr) minmax(0, 1.4fr); gap: var(--space-2) var(--space-4); padding: var(--space-3) 0; border-top: 1px solid var(--hairline); margin: 0; }
ul.conversations > li:first-child { border-top: 0; }
.conversation-who { display: flex; flex-direction: column; }
.conversation-figures { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-2); }
.conversation-figures dt { font-size: 0.75rem; color: var(--ink-soft); }
.conversation-figures dd { font-weight: 600; }
.conversation-figures dd .muted { font-weight: 400; }
.conversation-turns { grid-column: 1 / -1; }
.conversation-turns ol { list-style: decimal; padding-left: var(--space-5); margin-top: var(--space-2); }
.conversation-turns ol li + li { margin-top: var(--space-1); }
details { border-top: 1px solid var(--hairline); padding-top: var(--space-2); margin-top: var(--space-2); }
summary { cursor: pointer; color: var(--accent); font-weight: 500; }

.check + .check { margin-top: var(--space-1); }

@media (max-width: 60rem) {
  .grid, .grid.even, .grid.list-detail { grid-template-columns: minmax(0, 1fr); }
}

@media (max-width: 48rem) {
  .frame { grid-template-columns: minmax(0, 1fr); align-content: start; }
  .sidebar { display: none; }
  .topbar { display: grid; grid-template-columns: minmax(0, 1fr); background: var(--surface); border-bottom: 1px solid var(--hairline); padding: var(--space-2) var(--space-4); }
  .menu, .waiting { grid-area: 1 / 1; }
  .menu { border-top: 0; margin-top: 0; padding-top: 0; }
  .menu > summary { width: fit-content; min-height: 2.75rem; line-height: 2.75rem; padding-right: var(--space-3); font-weight: 600; }
  .menu .nav { margin: var(--space-2) 0 var(--space-3); }
  .menu .nav a { min-height: 2.75rem; }
  .waiting { display: flex; justify-self: end; align-self: start; list-style: none; margin: 0; padding: 0; gap: var(--space-1); }
  .waiting a { display: flex; align-items: center; gap: var(--space-1); min-height: 2.75rem; padding: 0 var(--space-2); font-size: 0.875rem; color: var(--ink); text-decoration: none; }
  .waiting a[aria-current="page"] { color: var(--accent-strong); font-weight: 600; }
  .who { margin-top: 0; }
  .content { padding: var(--space-4); }
  .page-head { margin-bottom: var(--space-4); }
  .visits li { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
  .load li { grid-template-columns: minmax(0, 1fr) auto; }
  .load meter { grid-column: 1 / -1; grid-row: 2; }
  dl.facts { grid-template-columns: minmax(0, 1fr); gap: 0 var(--space-3); }
  dl.facts dd { margin-bottom: var(--space-2); }
  .card { padding: var(--space-3) var(--space-4); }
  .figures { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  ul.conversations > li { grid-template-columns: minmax(0, 1fr); }
  .visits li { grid-template-columns: minmax(0, 1fr); }
  table.responsive thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  table.responsive, table.responsive tbody, table.responsive tr, table.responsive td { display: block; }
  table.responsive tr { padding: var(--space-3) 0; border-bottom: 1px solid var(--hairline); }
  table.responsive tr:last-child { border-bottom: 0; }
  table.responsive td { border: 0; padding: 2px 0; text-align: left; }
}
`;
