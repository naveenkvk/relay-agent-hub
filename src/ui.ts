/**
 * Shared owner-page rendering helpers (Phase 5, W-2): plain-language
 * leads, relative/local times, risk badges, dark mode, agent status
 * dots and auto-refresh — used by both the owner approvals page
 * (/owner/, src/owner.ts) and the status page (/spike/status,
 * src/server.ts) so the two pages read the same way.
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

/** CSS shared by both owner pages: layout bits + dark mode (W-2.4). */
export const SHARED_CSS = `
.badge{display:inline-block;padding:.05rem .45rem;border-radius:1rem;font-size:.78rem;border:1px solid #94a3b8}
.badge.risk{background:#fef3c7;color:#92400e;border-color:#f59e0b;font-weight:600}
.dot{display:inline-block;width:.65rem;height:.65rem;border-radius:50%;margin-right:.4rem}
.dot.green{background:#22c55e}.dot.amber{background:#f59e0b}.dot.red{background:#ef4444}
.agent-card{border:1px solid #cbd5e1;border-radius:.6rem;padding:.7rem .9rem;margin:0 .6rem .6rem 0;display:inline-block;min-width:11rem;vertical-align:top}
.summary-strip{display:flex;flex-wrap:wrap;gap:.6rem;margin:0 0 1.2rem}
.summary-strip .stat{border:1px solid #cbd5e1;border-radius:.6rem;padding:.6rem .9rem;min-width:9rem}
.summary-strip .stat .num{font-size:1.35rem;font-weight:700;display:block}
.chip{padding:.35rem .8rem;border-radius:1rem;border:1px solid #94a3b8;background:#f8fafc;cursor:pointer;font-size:.9rem}
.chip.active{background:#1e293b;color:#fff}
details{margin:.4rem 0}summary{cursor:pointer;color:#475569}
.goal-tree{list-style:none;padding-left:1.1rem}.goal-tree>li{margin:.25rem 0}
/* Relevance-first owner pages: attention on top, reference material
   (settings, trust, audit) collapsed at the bottom. */
.summary-strip .stat.attention{border-color:#f59e0b;background:#fffbeb}
.summary-strip .stat.attention .num{color:#92400e}
.banner{border:1px solid #f59e0b;background:#fffbeb;border-radius:.6rem;padding:.8rem 1rem;margin:0 0 1rem}
.banner.danger{border-color:#dc2626;background:#fef2f2}
details.section{border:1px solid #cbd5e1;border-radius:.6rem;padding:.7rem 1rem;margin:0 0 .8rem}
details.section>summary{font-weight:600;font-size:1.05rem;color:inherit}
.table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
@media (max-width:40rem){
  .agent-card{display:block;margin-right:0;min-width:0}
  .summary-strip .stat{flex:1 1 40%;min-width:0}
}
@media (prefers-color-scheme: dark){
  body{background:#0f172a;color:#e2e8f0}
  .card,.agent-card,.summary-strip .stat,details.section{border-color:#334155;background:#1e293b}
  .summary-strip .stat.attention{border-color:#b45309;background:#451a03}
  .summary-strip .stat.attention .num{color:#fcd34d}
  .banner{border-color:#b45309;background:#451a03}
  .banner.danger{border-color:#dc2626;background:#450a0a}
  pre{background:#0f172a;color:#e2e8f0}
  button,.chip{background:#1e293b;color:#e2e8f0;border-color:#475569}
  button.approve{background:#16a34a;color:#fff;border-color:#16a34a}
  button.deny{background:#dc2626;color:#fff;border-color:#dc2626}
  .chip.active{background:#e2e8f0;color:#0f172a}
  td,th{border-color:#334155}
  .badge.risk{background:#451a03;color:#fcd34d;border-color:#b45309}
  summary{color:#94a3b8}
  a{color:#7dd3fc}
}`;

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
