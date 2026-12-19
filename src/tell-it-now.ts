/**
 * "Tell it now" (W-4.2, surfaced per-agent in W-10.4): the paste-ready
 * message the owner drops into an agent's chat when polling latency is
 * too slow and no outbound trigger exists for that platform. Pure and
 * shared by the owner home, status and agents pages so the wording —
 * and the pending summary — cannot drift between surfaces.
 */
export interface TellItNowWaiting {
  open_tasks: number;
  pending_answers: number;
}

export function tellItNowMessage(
  label: string,
  waiting: TellItNowWaiting,
  protocolVersion: string,
): string {
  const bits: string[] = [];
  if (waiting.open_tasks > 0) bits.push(`${waiting.open_tasks} task(s) assigned to you waiting`);
  if (waiting.pending_answers > 0) bits.push(`${waiting.pending_answers} answer(s) from me waiting`);
  const summary = bits.length > 0 ? bits.join(" and ") : "nothing assigned right now";
  return (
    `Check Relay now: ${summary}. Hi ${label} — please check in with Relay now: call Relay's check_in tool ` +
    `(status "idle", or "working" if you are mid-task) and act on what it returns. ` +
    `Include your setup acknowledgement (protocol ${protocolVersion}) in the check-in.`
  );
}
