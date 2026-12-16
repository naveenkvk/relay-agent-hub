/**
 * Shared owner-page rendering helpers: plain-language leads,
 * relative/local times, risk badges, agent status dots, auto-refresh —
 * and the owner UI design system (SHARED_CSS + pageShell) used by every
 * owner-facing page (/owner/, /owner/agents, /owner/results,
 * /spike/status, and the OAuth consent screen) so they read as one
 * product. Design tokens and principles live in docs/DESIGN.md.
 */

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** "just now" / "10 min ago" / "3 hr ago" / "2 days ago" (or "in …" for the future). */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return iso;
  const diffMs = now.getTime() - then;
  const future = diffMs < 0;
  const abs = Math.abs(diffMs);
  const mins = Math.floor(abs / 60_000);
  let text: string;
  if (abs < 45_000) text = "just now";
  else if (mins < 60) text = `${Math.max(mins, 1)} min`;
  else if (mins < 60 * 24) text = `${Math.floor(mins / 60)} hr`;
  else text = `${Math.floor(mins / (60 * 24))} days`;
  if (text === "just now") return text;
  return future ? `in ${text}` : `${text} ago`;
}

/**
 * A <time> element whose server-rendered text is the relative time; the
 * shared client script (TIME_SCRIPT) re-renders it in the viewer's local
 * timezone as "10 min ago · Dec 9, 2:41 PM" and keeps it fresh.
 */
export function timeTag(iso: string, now: Date = new Date()): string {
  return `<time datetime="${esc(iso)}" data-rel title="${esc(iso)}">${esc(relativeTime(iso, now))}</time>`;
}

const RISK_RULES: { badge: string; re: RegExp }[] = [
  { badge: "spends money", re: /\b(spend|spends|pay|pays|payment|buy|buys|purchase|charge|charges|checkout|order|price|cost|refund)\b|\$/i },
  { badge: "sends a message", re: /\b(send|sends|email|emails|message|messages|post|posts|publish|reply|forward|notify)\b/i },
  { badge: "deletes data", re: /\b(delete|deletes|remove|removes|erase|drop|destroy|wipe|trash)\b/i },
];

/** Risk badges for anything that spends, sends or deletes (W-2.3). */
export function riskBadges(...texts: (string | null | undefined)[]): string {
  const hay = texts.filter(Boolean).join("\n");
  const found = RISK_RULES.filter((r) => r.re.test(hay));
  if (found.length === 0) return "";
  return (
    ` <span class="badges">` +
    found.map((r) => `<span class="badge risk">⚠ ${esc(r.badge)}</span>`).join(" ") +
    `</span>`
  );
}

/**
 * The plain-language lead for an approval card (W-2.1): who wants to do
 * what, in one sentence, before any raw payload is shown.
 */
export function plainLead(agentLabel: string, kind: string, prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, " ");
  if (kind === "question") return `${agentLabel} asks: ${clean}`;
  return `${agentLabel} wants to: ${clean}`;
}

/** Agent freshness dot (W-2.6): green fresh, amber stale, red missing/very old. */
export function agentDot(lastCheckInAt: string | null, stale: boolean, now: Date = new Date()): { cls: string; word: string } {
  if (!lastCheckInAt) return { cls: "red", word: "offline — never checked in" };
  const ageMs = now.getTime() - new Date(lastCheckInAt).getTime();
  if (ageMs > 24 * 3_600_000) return { cls: "red", word: "offline" };
  if (stale) return { cls: "amber", word: "STALE" };
  return { cls: "green", word: "online" };
}

/**
 * Agent avatar: initials on a muted tint derived deterministically from
 * the agent id, so each agent keeps its colour across pages and visits.
 * Tints are desaturated on purpose — identity, not decoration.
 */
const AVATAR_TINTS = [
  ["#e0e7ff", "#3730a3"],
  ["#dcfce7", "#166534"],
  ["#fef3c7", "#92400e"],
  ["#fce7f3", "#9d174d"],
  ["#e0f2fe", "#075985"],
  ["#ede9fe", "#5b21b6"],
  ["#ffedd5", "#9a3412"],
  ["#ccfbf1", "#115e59"],
] as const;

export function avatar(label: string, id: string): string {
  const initials = label
    .split(/[\s_-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "?";
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const [bg, fg] = AVATAR_TINTS[hash % AVATAR_TINTS.length];
  return `<span class="avatar" style="--avatar-bg:${bg};--avatar-fg:${fg}" aria-hidden="true">${esc(initials)}</span>`;
}

/** A quiet, human empty state. */
export function emptyState(title: string, hint?: string): string {
  return `<div class="empty"><p class="empty-title">${esc(title)}</p>${hint ? `<p class="empty-hint">${esc(hint)}</p>` : ""}</div>`;
}

/**
 * The owner UI design system. One stylesheet for every owner page:
 * neutral grays, a single indigo accent, semantic status colours,
 * hairline borders, light + dark via prefers-color-scheme (dark is the
 * primary treatment, light is equally deliberate). No webfonts, no
 * external requests — the pages live on the tailnet. See docs/DESIGN.md.
 */
export const SHARED_CSS = `
:root{
  color-scheme:light;
  --bg:#f7f8f8; --surface:#ffffff; --surface-2:#f2f3f4; --surface-3:#eceef0;
  --border:#e3e5e8; --border-strong:#d2d6db;
  --text:#1c1e21; --text-2:#5f656d; --text-3:#8a8f98;
  --accent:#5e6ad2; --accent-hover:#4c58c4; --accent-soft:#eef0fc;
  --green:#1a7f4b; --green-bg:#e7f6ee;
  --amber:#9a6700; --amber-bg:#fdf3e0; --amber-border:#ecd9ac;
  --red:#c62f3b; --red-bg:#fdeeee; --red-border:#f3c2c6;
  --shadow:0 1px 2px rgba(16,24,40,.05),0 1px 3px rgba(16,24,40,.04);
  --shadow-pop:0 4px 16px rgba(16,24,40,.10);
  --radius:10px; --radius-sm:7px;
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Inter,Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
}
@media (prefers-color-scheme: dark){
  :root{
    color-scheme:dark;
    --bg:#08090a; --surface:#101112; --surface-2:#17181a; --surface-3:#1e1f21;
    --border:rgba(255,255,255,.08); --border-strong:rgba(255,255,255,.14);
    --text:#f2f3f4; --text-2:#a8adb5; --text-3:#6e747d;
    --accent:#7c86e0; --accent-hover:#8f98e8; --accent-soft:rgba(94,106,210,.16);
    --green:#4cc38a; --green-bg:rgba(46,160,90,.13);
    --amber:#e5b45a; --amber-bg:rgba(214,158,46,.12); --amber-border:rgba(214,158,46,.35);
    --red:#f0767f; --red-bg:rgba(220,70,80,.12); --red-border:rgba(220,70,80,.35);
    --shadow:0 1px 2px rgba(0,0,0,.35);
    --shadow-pop:0 8px 28px rgba(0,0,0,.5);
  }
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;background:var(--bg);color:var(--text);
  font-family:var(--font);font-size:15px;line-height:1.55;
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
  font-feature-settings:"cv11","ss01";
}
::selection{background:var(--accent);color:#fff}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:3px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
code{font-family:var(--mono);font-size:.86em;background:var(--surface-2);border:1px solid var(--border);border-radius:5px;padding:.08em .35em}
time{font-variant-numeric:tabular-nums;white-space:nowrap}

/* --- Shell: sticky header, wordmark, nav --- */
.topbar{
  position:sticky;top:0;z-index:20;
  background:color-mix(in srgb,var(--bg) 82%,transparent);
  backdrop-filter:saturate(1.4) blur(12px);-webkit-backdrop-filter:saturate(1.4) blur(12px);
  border-bottom:1px solid var(--border);
}
.topbar-inner{max-width:64rem;margin:0 auto;padding:0 1.25rem;height:52px;display:flex;align-items:center;gap:1.5rem}
.wordmark{display:flex;align-items:center;gap:.55rem;color:var(--text);font-weight:600;font-size:.95rem;letter-spacing:-.01em}
.wordmark:hover{text-decoration:none}
.wordmark .mark{
  width:22px;height:22px;border-radius:6px;flex:none;
  background:linear-gradient(140deg,#6d78e0,#4c58c4);
  color:#fff;display:grid;place-items:center;font-size:12px;font-weight:700;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.25),var(--shadow);
}
.topnav{display:flex;gap:.25rem;margin-left:.25rem}
.topnav a{
  color:var(--text-2);font-size:.9rem;font-weight:500;
  padding:.32rem .65rem;border-radius:6px;line-height:1.3;
}
.topnav a:hover{background:var(--surface-2);color:var(--text);text-decoration:none}
.topnav a.active{background:var(--surface-2);color:var(--text)}
.topbar .spacer{flex:1}
.protocol-pill{
  font-family:var(--mono);font-size:.72rem;color:var(--text-3);
  border:1px solid var(--border);border-radius:999px;padding:.18rem .55rem;white-space:nowrap;
}
.page{max-width:64rem;margin:0 auto;padding:2rem 1.25rem 4rem}
.page.narrow{max-width:46rem}
.page-head{margin:0 0 1.5rem}
.page-head h1{margin:0}
.page-head .lede{margin:.4rem 0 0;color:var(--text-2);max-width:38rem}

/* --- Type --- */
h1{font-size:1.55rem;font-weight:650;letter-spacing:-.022em;line-height:1.2;margin:0 0 1rem}
h2{font-size:1.02rem;font-weight:600;letter-spacing:-.012em;margin:2.2rem 0 .8rem}
h3{font-size:.95rem;font-weight:600;letter-spacing:-.008em;margin:.2rem 0 .5rem}
p{margin:.5rem 0}
.meta{color:var(--text-3);font-size:.83rem}
.context{white-space:pre-wrap;color:var(--text-2)}
.label{font-size:.8rem;font-weight:600;color:var(--text-2);margin:1rem 0 .35rem}
.eyebrow{font-size:.72rem;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--text-3)}

/* --- Surfaces --- */
.card{
  background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:1.1rem 1.2rem;margin:0 0 .9rem;box-shadow:var(--shadow);
}
.card h3:first-child{margin-top:0}
.empty{
  border:1px dashed var(--border-strong);border-radius:var(--radius);
  padding:1.6rem 1.2rem;text-align:center;margin:0 0 .9rem;background:var(--surface);
}
.empty-title{margin:0;font-weight:550;color:var(--text-2)}
.empty-hint{margin:.3rem 0 0;color:var(--text-3);font-size:.88rem}
.banner{
  border:1px solid var(--amber-border);background:var(--amber-bg);color:var(--text);
  border-radius:var(--radius);padding:.85rem 1.05rem;margin:0 0 .9rem;
  display:flex;align-items:center;gap:1rem;flex-wrap:wrap;
}
.banner.danger{border-color:var(--red-border);background:var(--red-bg)}
.banner form{margin-left:auto}

/* --- Summary strip --- */
.summary-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:.7rem;margin:0 0 1.4rem}
.summary-strip .stat{
  background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:.85rem 1rem;box-shadow:var(--shadow);
  color:var(--text-3);font-size:.82rem;font-weight:500;
}
.summary-strip .stat .num{
  display:block;font-size:1.6rem;font-weight:650;letter-spacing:-.02em;
  color:var(--text);font-variant-numeric:tabular-nums;line-height:1.15;margin-bottom:.1rem;
}
.summary-strip .stat.attention{border-color:var(--amber-border);background:var(--amber-bg)}
.summary-strip .stat.attention .num{color:var(--amber)}

/* --- Badges, dots, avatars --- */
.badges{display:inline-flex;flex-wrap:wrap;gap:.3rem;vertical-align:middle}
.badge{
  display:inline-flex;align-items:center;gap:.35rem;
  padding:.12rem .55rem;border-radius:999px;font-size:.75rem;font-weight:550;
  border:1px solid var(--border);background:var(--surface-2);color:var(--text-2);
  font-variant-numeric:tabular-nums;white-space:nowrap;
}
.badge.risk{background:var(--amber-bg);color:var(--amber);border-color:var(--amber-border)}
.badge.ok{background:var(--green-bg);color:var(--green);border-color:transparent}
.badge.bad{background:var(--red-bg);color:var(--red);border-color:var(--red-border)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none}
.dot.green{background:#2ea05a;box-shadow:0 0 0 3px var(--green-bg)}
.dot.amber{background:#d69e2e;box-shadow:0 0 0 3px var(--amber-bg)}
.dot.red{background:#dc4650;box-shadow:0 0 0 3px var(--red-bg)}
.avatar{
  display:inline-grid;place-items:center;width:30px;height:30px;border-radius:50%;flex:none;
  background:var(--avatar-bg);color:var(--avatar-fg);
  font-size:.72rem;font-weight:650;letter-spacing:.01em;user-select:none;
}
@media (prefers-color-scheme: dark){.avatar{filter:saturate(.55) brightness(.82)}}

/* --- Agent cards --- */
.agent-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(17.5rem,1fr));gap:.8rem;margin:0 0 .5rem}
.agent-card{
  background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:1rem 1.1rem;box-shadow:var(--shadow);display:flex;flex-direction:column;gap:.55rem;
}
.agent-card .agent-head{display:flex;align-items:center;gap:.65rem}
.agent-card .agent-name{font-weight:600;letter-spacing:-.01em;line-height:1.25}
.agent-card .agent-id{color:var(--text-3);font-size:.8rem;font-family:var(--mono)}
.agent-card .agent-status{display:flex;align-items:center;gap:.45rem;color:var(--text-2);font-size:.86rem}
.agent-card .agent-flags{display:flex;flex-wrap:wrap;gap:.3rem}
.agent-card .agent-actions{display:flex;gap:.45rem;flex-wrap:wrap;margin-top:auto;padding-top:.35rem}
.agent-card details{margin:0}

/* --- Buttons & chips --- */
button,.btn{
  appearance:none;font-family:inherit;font-size:.9rem;font-weight:550;line-height:1.3;
  padding:.48rem .95rem;border-radius:var(--radius-sm);
  border:1px solid var(--border-strong);background:var(--surface);color:var(--text);
  cursor:pointer;box-shadow:var(--shadow);
  transition:background .12s ease,border-color .12s ease,transform .05s ease;
  display:inline-flex;align-items:center;gap:.4rem;text-decoration:none;
}
button:hover,.btn:hover{background:var(--surface-2);text-decoration:none}
button:active,.btn:active{transform:translateY(1px)}
button.primary,.btn.primary,button.approve{background:var(--accent);border-color:transparent;color:#fff}
button.primary:hover,.btn.primary:hover,button.approve:hover{background:var(--accent-hover)}
button.danger,button.deny{background:var(--surface);border-color:var(--red-border);color:var(--red)}
button.danger:hover,button.deny:hover{background:var(--red-bg)}
button.ghost,.btn.ghost{border-color:transparent;background:transparent;box-shadow:none;color:var(--text-2)}
button.ghost:hover,.btn.ghost:hover{background:var(--surface-2);color:var(--text)}
button.small,.btn.small{padding:.32rem .7rem;font-size:.84rem}
.btn-row{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin:.8rem 0}
.chip{
  padding:.34rem .8rem;border-radius:999px;border:1px solid var(--border);
  background:var(--surface);color:var(--text-2);cursor:pointer;font-size:.86rem;font-weight:500;box-shadow:none;
}
.chip:hover{background:var(--surface-2);color:var(--text)}
.chip.active{background:var(--text);color:var(--bg);border-color:var(--text)}

/* --- Forms --- */
label{display:block;margin:.85rem 0 .3rem;font-size:.88rem;font-weight:550;color:var(--text-2)}
label .hint{font-weight:400;color:var(--text-3)}
input[type=text],input[type=password],select,textarea{
  width:100%;padding:.55rem .7rem;margin:.3rem 0 0;box-sizing:border-box;
  font-family:inherit;font-size:.94rem;color:var(--text);
  background:var(--surface);border:1px solid var(--border-strong);border-radius:var(--radius-sm);
  transition:border-color .12s ease,box-shadow .12s ease;
}
input[type=text]:focus,input[type=password]:focus,select:focus,textarea:focus{
  outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft);
}
textarea{font-family:var(--mono);font-size:.82rem;line-height:1.5;resize:vertical}
textarea[readonly]{background:var(--surface-2);color:var(--text-2)}
.opt{display:inline-flex;align-items:center;gap:.45rem;padding:.3rem .9rem .3rem 0;font-weight:450;color:var(--text);cursor:pointer}
.opt input{accent-color:var(--accent);width:16px;height:16px;margin:0;flex:none}
fieldset{border:1px solid var(--border);border-radius:var(--radius);padding:.6rem 1rem 1rem;margin:1rem 0}
legend{font-size:.85rem;font-weight:600;color:var(--text-2);padding:0 .4rem}

/* --- Code / setup blocks --- */
pre{
  white-space:pre-wrap;word-break:break-word;
  background:var(--surface-2);border:1px solid var(--border);border-radius:var(--radius-sm);
  padding:.75rem .9rem;font-family:var(--mono);font-size:.82rem;line-height:1.55;color:var(--text-2);
  margin:.4rem 0;
}
.copy-block{position:relative}
.copy-block textarea{padding-right:5.5rem}
.copy-block .copy-btn{position:absolute;top:.55rem;right:.55rem}

/* --- Tables --- */
.table-wrap{
  overflow-x:auto;-webkit-overflow-scrolling:touch;
  border:1px solid var(--border);border-radius:var(--radius);
  background:var(--surface);box-shadow:var(--shadow);margin:0 0 1rem;
}
table{border-collapse:collapse;width:100%;font-size:.9rem}
th{
  text-align:left;font-size:.74rem;font-weight:600;letter-spacing:.05em;text-transform:uppercase;
  color:var(--text-3);padding:.6rem .85rem;border-bottom:1px solid var(--border);
  background:var(--surface-2);white-space:nowrap;
}
td{padding:.6rem .85rem;border-bottom:1px solid var(--border);vertical-align:top}
tbody tr:last-child td,tr:last-child td{border-bottom:none}
tbody tr{transition:background .1s ease}
tbody tr:hover{background:var(--surface-2)}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
tr.status-pending td:first-child{box-shadow:inset 3px 0 0 #d69e2e}
tr.status-retired{opacity:.55}

/* --- Collapsible sections --- */
details{margin:.5rem 0}
summary{cursor:pointer;color:var(--text-2);font-size:.9rem;font-weight:550;list-style:none;display:flex;align-items:center;gap:.45rem}
summary::-webkit-details-marker{display:none}
summary::before{
  content:"";width:7px;height:7px;flex:none;
  border-right:1.6px solid var(--text-3);border-bottom:1.6px solid var(--text-3);
  transform:rotate(-45deg);transition:transform .15s ease;margin-left:.15rem;
}
details[open]>summary::before{transform:rotate(45deg)}
summary:hover{color:var(--text)}
details.section{
  background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:.95rem 1.15rem;margin:0 0 .7rem;box-shadow:var(--shadow);
}
details.section>summary{font-size:.98rem;font-weight:600;color:var(--text);letter-spacing:-.01em}
details.section[open]>summary{margin-bottom:.6rem}

/* --- Tiles (agent onboarding) --- */
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(13.5rem,1fr));gap:.8rem;margin:0 0 1.4rem}
.tile{
  display:flex;flex-direction:column;gap:.3rem;
  background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);
  padding:1rem 1.05rem;text-decoration:none;color:inherit;box-shadow:var(--shadow);
  transition:border-color .12s ease,transform .12s ease,box-shadow .12s ease;
}
.tile:hover{border-color:var(--border-strong);transform:translateY(-1px);box-shadow:var(--shadow-pop);text-decoration:none}
.tile strong{font-size:.98rem;font-weight:600;letter-spacing:-.01em}
.tile .tile-meta{margin-top:auto;padding-top:.5rem;display:flex;flex-wrap:wrap;gap:.3rem}
.status-pending{border-color:var(--amber-border)!important}
.status-active{border-color:transparent}
.status-retired{opacity:.65}

/* --- Goal tree / misc --- */
.goal-tree{list-style:none;padding-left:1.15rem;margin:.3rem 0;border-left:1px solid var(--border)}
.goal-tree>li{margin:.35rem 0}
.goal-tree>li::marker{color:var(--text-3)}
ul.plain{list-style:none;padding:0;margin:.4rem 0}
ul.plain li{padding:.45rem 0;border-bottom:1px solid var(--border)}
ul.plain li:last-child{border-bottom:none}
ol.steps{padding-left:1.3rem;margin:.4rem 0}
ol.steps li{margin:.45rem 0;color:var(--text-2)}
ol.steps li::marker{color:var(--text-3);font-variant-numeric:tabular-nums}
hr.sep{border:none;border-top:1px solid var(--border);margin:1.6rem 0}
.footer{margin-top:3rem;padding-top:1rem;border-top:1px solid var(--border);color:var(--text-3);font-size:.82rem}

/* --- Phone --- */
@media (max-width:40rem){
  .page{padding:1.4rem 1rem 3rem}
  .topbar-inner{padding:0 1rem;gap:.9rem}
  .topnav{overflow-x:auto;scrollbar-width:none}
  .topnav::-webkit-scrollbar{display:none}
  .protocol-pill{display:none}
  .summary-strip{grid-template-columns:1fr 1fr}
  .agent-grid{grid-template-columns:1fr}
  h1{font-size:1.35rem}
  button,.btn{min-height:40px}
}
/* --- Motion layer (GSAP micro-interactions + ambient header) --- */
.ambient{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:0}
.ambient canvas{width:100%;height:100%;display:block;opacity:.5}
.ambient-pause{position:absolute;top:0;right:0;z-index:2;font-size:.72rem;padding:.2rem .55rem;border-radius:999px;opacity:.75}
.page-head{position:relative}
.page-head>*{position:relative;z-index:1}
.page-head>.ambient{position:absolute;z-index:0}
@media (prefers-reduced-motion: reduce){
  *{transition:none!important}
  .ambient{display:none}
}
`;

export type OwnerNav = "approvals" | "agents" | "results" | "status" | null;

const NAV_ITEMS: { key: Exclude<OwnerNav, null>; label: string; href: string }[] = [
  { key: "approvals", label: "Approvals", href: "/owner/" },
  { key: "agents", label: "Agents", href: "/owner/agents" },
  { key: "results", label: "Results", href: "/owner/results" },
  { key: "status", label: "Status", href: "/spike/status" },
];

/** Inline SVG favicon: the wordmark tile, no extra request. */
const FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6d78e0"/><stop offset="1" stop-color="#4c58c4"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><text x="32" y="44" font-family="-apple-system,sans-serif" font-size="36" font-weight="700" fill="#fff" text-anchor="middle">R</text></svg>`,
  );

/**
 * The page shell every owner page shares: head (tokens + SHARED_CSS),
 * sticky top bar with wordmark and nav, content column, footer.
 * `headExtra` carries page-specific head tags (manifest, refresh meta);
 * `scripts` are appended before </body>.
 */
export function pageShell(args: {
  title: string;
  active: OwnerNav;
  protocolVersion?: string;
  narrow?: boolean;
  headExtra?: string;
  body: string;
  scripts?: string;
}): string {
  const nav = NAV_ITEMS.map(
    (n) => `<a href="${n.href}"${n.key === args.active ? ' class="active" aria-current="page"' : ""}>${n.label}</a>`,
  ).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Relay — ${esc(args.title)}</title>
<link rel="icon" href="${FAVICON}">
<meta name="color-scheme" content="light dark">
${args.headExtra ?? ""}
<style>${SHARED_CSS}</style></head><body>
<header class="topbar"><div class="topbar-inner">
<a class="wordmark" href="/owner/"><span class="mark" aria-hidden="true">R</span>Relay</a>
<nav class="topnav" aria-label="Owner pages">${nav}</nav>
<span class="spacer"></span>
${args.protocolVersion ? `<span class="protocol-pill" title="Relay protocol version">protocol ${esc(args.protocolVersion)}</span>` : ""}
</div></header>
<main class="page${args.narrow ? " narrow" : ""}">
${args.body}
<p class="footer">Relay owner console · tailnet only</p>
</main>
${args.scripts ?? ""}
<script src="/owner/assets/gsap.min.js" defer></script>
${MOTION_SCRIPT}
</body></html>`;
}


/**
 * Motion layer: GSAP micro-interactions + a subtle ambient canvas in
 * the page head. Motion communicates state, never decorates data:
 * staggered card entry, count-up summary numbers, gentle highlight on
 * attention items. Hard guardrails: prefers-reduced-motion disables
 * everything, ambient pauses when the tab is hidden, no animation
 * exceeds 450ms, and the page is fully usable if GSAP fails to load.
 * No smooth-scroll hijacking (Lenis deliberately not adopted) — ops
 * lists scroll natively.
 */
export const MOTION_SCRIPT = `<script>
(function () {
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) return;
  function ambient() {
    var head = document.querySelector(".page-head");
    if (!head || window.innerWidth < 640) return;
    var wrap = document.createElement("div");
    wrap.className = "ambient"; wrap.setAttribute("aria-hidden", "true");
    var canvas = document.createElement("canvas");
    wrap.appendChild(canvas); head.prepend(wrap);
    var pauseBtn = document.createElement("button");
    pauseBtn.type = "button"; pauseBtn.className = "ambient-pause ghost small";
    pauseBtn.textContent = "Pause background motion";
    pauseBtn.setAttribute("aria-pressed", "false");
    head.appendChild(pauseBtn);
    var ctx = canvas.getContext("2d");
    var dots = [], raf = null;
    function size() {
      canvas.width = head.clientWidth; canvas.height = head.clientHeight;
      dots = [];
      var n = Math.min(42, Math.floor(canvas.width / 28));
      for (var i = 0; i < n; i++) dots.push({
        x: Math.random() * canvas.width, y: Math.random() * canvas.height,
        vx: (Math.random() - .5) * .18, vy: (Math.random() - .5) * .18, r: Math.random() * 1.6 + .6
      });
    }
    function frame() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "rgba(124,134,224,.55)";
      ctx.strokeStyle = "rgba(124,134,224,.14)";
      for (var i = 0; i < dots.length; i++) {
        var d = dots[i];
        d.x += d.vx; d.y += d.vy;
        if (d.x < 0 || d.x > canvas.width) d.vx *= -1;
        if (d.y < 0 || d.y > canvas.height) d.vy *= -1;
        ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 6.283); ctx.fill();
        for (var j = i + 1; j < dots.length; j++) {
          var e = dots[j], dx = d.x - e.x, dy = d.y - e.y;
          if (dx * dx + dy * dy < 8100) { ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(e.x, e.y); ctx.stroke(); }
        }
      }
      raf = requestAnimationFrame(frame);
    }
    var userPaused = false;
    try { userPaused = sessionStorage.getItem("relay-ambient-paused") === "1"; } catch (e) {}
    function syncPause() {
      pauseBtn.textContent = userPaused ? "Resume background motion" : "Pause background motion";
      pauseBtn.setAttribute("aria-pressed", userPaused ? "true" : "false");
      if (userPaused) { if (raf) cancelAnimationFrame(raf); raf = null; ctx.clearRect(0, 0, canvas.width, canvas.height); }
      else if (!raf && !document.hidden) frame();
    }
    pauseBtn.addEventListener("click", function () {
      userPaused = !userPaused;
      try { sessionStorage.setItem("relay-ambient-paused", userPaused ? "1" : "0"); } catch (e) {}
      syncPause();
    });
    size(); syncPause();
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) { if (raf) cancelAnimationFrame(raf); raf = null; }
      else if (!raf && !userPaused) frame();
    });
    window.addEventListener("resize", size);
  }
  function animate() {
    if (!window.gsap) return;
    var seen = false;
    try { seen = sessionStorage.getItem("relay-motion-seen") === "1"; sessionStorage.setItem("relay-motion-seen", "1"); } catch (e) {}
    var cards = document.querySelectorAll(".card,.agent-card,.summary-strip .stat,.banner,.empty,details.section");
    if (!seen && cards.length) gsap.from(cards, { y: 10, autoAlpha: 0, duration: .38, stagger: .045, ease: "power2.out", clearProps: "transform,opacity,visibility" });
    if (!seen) document.querySelectorAll(".summary-strip .num").forEach(function (el) {
      var raw = el.textContent.trim();
      if (!/^\d+$/.test(raw)) return; // compound values like "4 / 5" stay untouched
      var target = parseInt(raw, 10);
      if (target <= 0) return;
      el.setAttribute("aria-label", raw);
      var obj = { v: 0 };
      gsap.to(obj, { v: target, duration: .45, ease: "power1.out",
        onUpdate: function () { el.textContent = Math.round(obj.v); },
        onComplete: function () { el.textContent = raw; el.removeAttribute("aria-label"); } });
    });
    var attn = document.querySelectorAll(".summary-strip .stat.attention,.banner");
    if (attn.length) gsap.fromTo(attn, { boxShadow: "0 0 0 0 rgba(214,158,46,.45)" }, { boxShadow: "0 0 0 6px rgba(214,158,46,0)", duration: .45, ease: "power1.out", clearProps: "boxShadow" });
  }
  function init() { ambient(); animate(); }
  if (document.readyState === "complete") init();
  else window.addEventListener("load", init);
})();
</script>`;

/**
 * Client script shared by both owner pages (W-2.2 + W-2.9): re-render
 * every [data-rel] time as relative + local time, and auto-refresh the
 * page every 10 seconds — unless the owner is mid-interaction (typing in
 * a field or a details toggle is open), so a refresh never loses work.
 */
export const TIME_AND_REFRESH_SCRIPT = `<script>
function fmtRel(el) {
  const d = new Date(el.getAttribute("datetime"));
  if (isNaN(d)) return;
  const diff = Date.now() - d.getTime();
  const abs = Math.abs(diff);
  const mins = Math.floor(abs / 60000);
  let rel;
  if (abs < 45000) rel = "just now";
  else if (mins < 60) rel = Math.max(mins, 1) + " min";
  else if (mins < 1440) rel = Math.floor(mins / 60) + " hr";
  else rel = Math.floor(mins / 1440) + " days";
  if (rel !== "just now") rel = diff < 0 ? "in " + rel : rel + " ago";
  el.textContent = rel + " · " + d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
function refreshTimes() { document.querySelectorAll("time[data-rel]").forEach(fmtRel); }
refreshTimes();
setInterval(refreshTimes, 30000);
setInterval(() => {
  const typing = document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
  const detailsOpen = document.querySelector("details[open]");
  if (!typing && !detailsOpen) location.reload();
}, 10000);
</script>`;

/** Copy-to-clipboard helper for setup messages and tokens. */
export const COPY_SCRIPT = `<script>
function copyText(id, btn) {
  const el = document.getElementById(id);
  if (!el) return;
  const done = () => { if (btn) { const t = btn.textContent; btn.textContent = "Copied"; setTimeout(() => { btn.textContent = t; }, 1500); } };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(el.value).then(done).catch(() => { el.select(); document.execCommand("copy"); done(); });
  } else { el.select(); document.execCommand("copy"); done(); }
}
</script>`;
