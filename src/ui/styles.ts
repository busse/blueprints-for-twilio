// The stylesheet, served at /app.css so the Content-Security-Policy can
// forbid inline style and script outright (src/index.tsx). The app ships
// no client-side JavaScript.

export const APP_CSS = `
:root {
  --font-sans: -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, "Segoe UI", Roboto, sans-serif;
  --font-mono: "SF Mono", ui-monospace, "Menlo", "Consolas", monospace;
  --space-1: 0.25rem; --space-2: 0.5rem; --space-3: 0.75rem; --space-4: 1rem; --space-6: 2rem;
  --ground: #FFFFFF; --ground-alt: #FAFAF8; --ink: #1A1A1A; --ink-soft: #565656; --hairline: #D9D9D6;
  --action: #0B6E4F; --action-on: #FFFFFF;
  --info: #0055A4; --info-surface: #EAF1F8;
  --alert-text: #A85410; --alert-surface: #FDF1E6;
  --radius: 4px;
  --container: 64rem;
}

*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0; font-family: var(--font-sans); line-height: 1.55;
  color: var(--ink); background: var(--ground);
}
h1, h2, p { margin: 0; }
a { color: var(--info); }
:focus-visible { outline: 2px solid var(--info); outline-offset: 2px; }
.mono { font-family: var(--font-mono); }
.muted { color: var(--ink-soft); }

.skip { position: absolute; left: -999px; }
.skip:focus { left: var(--space-4); top: var(--space-4); background: var(--ground); padding: var(--space-2); }

.banner { background: var(--info-surface); border-bottom: 1px solid var(--hairline); font-size: 0.875rem; }
.topbar, footer { border-bottom: 1px solid var(--hairline); }
footer { border-top: 1px solid var(--hairline); border-bottom: 0; margin-top: var(--space-6); font-size: 0.875rem; color: var(--ink-soft); }
.inner { max-width: var(--container); margin: 0 auto; padding: var(--space-3) var(--space-4); display: flex; gap: var(--space-4); align-items: center; justify-content: space-between; flex-wrap: wrap; }
.brand { font-weight: 600; color: var(--ink); text-decoration: none; }
.nav { display: flex; gap: var(--space-4); align-items: center; }
ul.plain { margin: 0; padding-left: var(--space-4); }
.whoami { display: flex; gap: var(--space-3); align-items: center; }

main { max-width: var(--container); margin: 0 auto; padding: var(--space-6) var(--space-4) 0; }
.page-head { margin-bottom: var(--space-4); }
.page-head p { color: var(--ink-soft); margin-top: var(--space-1); }

table { width: 100%; border-collapse: collapse; }
.demo td, .demo p { overflow-wrap: anywhere; }
th, td { text-align: left; padding: var(--space-2); border-bottom: 1px solid var(--hairline); vertical-align: middle; }
th { font-size: 0.875rem; color: var(--ink-soft); font-weight: 600; }

.field { display: flex; flex-direction: column; gap: var(--space-1); margin-bottom: var(--space-3); max-width: 24rem; }
input { font: inherit; padding: var(--space-2); border: 1px solid var(--hairline); border-radius: var(--radius); }
button { font: inherit; cursor: pointer; padding: var(--space-2) var(--space-3); border-radius: var(--radius); border: 1px solid var(--action); background: var(--action); color: var(--action-on); }
button.secondary { background: var(--ground); color: var(--action); }
button.linklike { background: none; border: 0; color: var(--info); padding: 0; text-decoration: underline; }
form.inline { display: inline; }
section { margin-top: var(--space-6); }

.note { padding: var(--space-3); border-radius: var(--radius); margin-bottom: var(--space-4); }
.note.ok { background: var(--info-surface); }
.note.refusal { background: var(--alert-surface); color: var(--alert-text); }
.empty { color: var(--ink-soft); padding: var(--space-4) 0; }

form.range { display: flex; gap: var(--space-3); align-items: flex-end; flex-wrap: wrap; margin-bottom: var(--space-4); }
form.range .field { margin-bottom: 0; }
h2 { font-size: 1.125rem; margin-bottom: var(--space-2); }
th.number, td.number { text-align: right; }
.method { margin-top: var(--space-4); max-width: 48rem; }
`;
