// The pages' one stylesheet, served at /styles.css so the content security
// policy can forbid inline styles. The colors are the ones Visitline's
// console uses. Each text color has a contrast of at least 4.5 to 1 on the
// surface it sits on, and every label says in words what its color means.

export const STYLES = `:root{color-scheme:light;--page:#F3F5F5;--surface:#FFFFFF;--ink:#17201F;--soft:#4D5958;--line:#DCE2E1;--accent:#0E5754;--accent-strong:#0A4340;--accent-surface:#E2EFEE;
--ok:#1F5F33;--ok-surface:#E3F1E6;--wait:#7A4A06;--wait-surface:#FBEFD9;--attention:#9B2C21;--attention-surface:#FBE6E3;--neutral:#3F4A49;--neutral-surface:#E9EDEC}
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:1rem/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:var(--ink);background:var(--page);overflow-wrap:anywhere}
h1,h2,h3,p,ul,ol,dl,dd{margin:0}ul,ol{padding:0;list-style:none}
h1{font-size:1.625rem;line-height:1.25}h2{font-size:1.125rem;line-height:1.35}h3{font-size:1rem}
a{color:var(--accent);text-underline-offset:2px}a:hover{color:var(--accent-strong)}
:focus-visible{outline:3px solid #1B66C9;outline-offset:2px;border-radius:4px}
.skip{position:absolute;left:-999px;top:0}.skip:focus{left:1rem;top:.5rem;z-index:1;background:var(--surface);padding:.5rem .75rem}
header,main,footer{max-width:46rem;margin:0 auto;padding:1rem}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.25rem 1rem;border-bottom:1px solid var(--line)}
header p{font-size:.875rem;color:var(--soft)}header strong{color:var(--ink);font-size:1rem}
main{display:grid;grid-template-columns:minmax(0,1fr);gap:1rem;padding-top:1.5rem}
main:focus{outline:none}
footer{font-size:.875rem;color:var(--soft)}
.soft{color:var(--soft)}.small{font-size:.875rem}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:1rem 1.25rem;display:grid;grid-template-columns:minmax(0,1fr);gap:.75rem;justify-items:start}
form.card{justify-items:stretch}form.card>button{justify-self:start}.card>h2:not(:first-child){margin-top:.5rem}
.card>*{max-width:100%}.card>form,.card>ul,.card>ol,.card>dl,.card>details{width:100%}
.items>li{display:grid;gap:.25rem;justify-items:start;padding:.75rem 0;border-top:1px solid var(--line)}.items>li:first-child{border-top:0;padding-top:0}.items>li:last-child{padding-bottom:0}
.items a{font-weight:600;padding:.25rem 0}
.pill{display:inline-block;padding:.0625rem .625rem;border-radius:999px;font-size:.8125rem;font-weight:600}
.ok{color:var(--ok);background:var(--ok-surface)}.wait{color:var(--wait);background:var(--wait-surface)}.attention{color:var(--attention);background:var(--attention-surface)}.neutral{color:var(--neutral);background:var(--neutral-surface)}
.note{border-radius:6px;padding:.75rem 1rem}
.change h3{margin-top:.25rem}.change h3+p{margin-top:-.5rem}
.change{border-color:#BFD8D6;background:var(--accent-surface)}
dl{display:grid;grid-template-columns:12rem minmax(0,1fr);gap:.5rem 1rem}dt{color:var(--soft)}dd{font-weight:500}
fieldset{border:1px solid var(--line);border-radius:6px;padding:.75rem 1rem 1rem;margin:0 0 1rem;min-width:0;display:grid;grid-template-columns:minmax(0,1fr);gap:.75rem}legend{font-weight:600;padding:0 .5rem}
.field{display:grid;grid-template-columns:minmax(0,1fr);gap:.25rem;margin-bottom:1rem}.field label{font-weight:600}fieldset .field{margin-bottom:0}
form:has(#verdict-no-problem:checked) .for-a-problem{display:none}
.choice{display:flex;gap:.75rem;align-items:flex-start;min-height:2.75rem;padding:.5rem 0}.choice+.choice{border-top:1px solid var(--line)}.choice input{flex:none;width:1.25rem;height:1.25rem;margin:.15rem 0 0;accent-color:var(--accent)}.choice label{flex:1}
input:not([type=radio]),select{font:inherit;width:100%;min-height:2.75rem;padding:.5rem;border:1px solid #768382;border-radius:6px;background:var(--surface);color:var(--ink)}
button{font:inherit;font-weight:600;min-height:2.75rem;padding:.5rem 1rem;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}button:hover{background:var(--accent-strong)}
button.quiet{background:var(--surface);color:var(--accent)}button.quiet:hover{background:var(--accent-surface);color:var(--accent-strong)}
summary{color:var(--accent);font-weight:600;cursor:pointer;padding:.625rem 0}details[open] summary{margin-bottom:.5rem}details p{margin-bottom:.75rem}
@media (max-width:36rem){dl{grid-template-columns:minmax(0,1fr);gap:0}dd{margin-bottom:.5rem}.card{padding:1rem}}`;
