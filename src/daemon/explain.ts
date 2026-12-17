// tl explain: why a node shows its state, from what the daemon already holds about it.
import { fmtAge } from '../shared/format.js';
import type { NodeView } from '../shared/protocol.js';
import { loadConfig } from './config.js';
import type { NodeManager, RecentEvent } from './manager.js';
import { messagesFor, type MessageReceipt, type PendingMessage } from './messaging.js';

/** Events shown in the text report; --json carries all the runtime keeps. */
const TEXT_EVENTS = 15;
const PREVIEW = 80;

export interface Explanation {
  id: string;
  title: string;
  kind: NodeView['kind'];
  harness?: string;
  state: NodeView['status']['state'];
  activity?: string;
  exited: boolean;
  doneSource?: NodeView['status']['doneSource'];
  errored?: boolean;
  interrupted?: boolean;
  stale?: boolean;
  /** When the state last changed. */
  changedAt: number;
  statusLine?: NodeView['statusLine'];
  /** The latest hook and lifecycle events, oldest first; empty after a daemon restart until new ones arrive. */
  events: RecentEvent[];
  /** The stall timer: set while the node is working. */
  stall?: { limitMinutes: number; quietMs: number; stalled: boolean };
  pending?: NodeView['pending'];
  messages: { pending: PendingMessage[]; receipts: MessageReceipt[]; modPolledAt?: number };
  gate?: { state: NonNullable<NodeView['gate']>; command?: string };
  outcome?: NodeView['outcome'];
  trustWatchSince?: number;
  worktree?: NodeView['worktree'] & { git?: NodeView['status']['git'] };
  /** Set while its last turn stopped on a usage limit or an API throttle. */
  limit?: NodeView['limit'];
  /** Why a spend cap stops it from getting new work. */
  capStopped?: string;
}

export function explain(m: NodeManager, id: string, now = Date.now()): Explanation {
  const v = m.view(id);
  if (!v) throw new Error(`no such node: ${id}`);
  const rt = m.runtimes.get(id)!, s = v.status;
  const limitMinutes = loadConfig(m.projectDir(v), m.home).limits.stallMinutes;
  return {
    id, title: v.title, kind: v.kind, ...(v.harness ? { harness: v.harness } : {}), state: s.state, activity: s.activity, exited: !!s.exited,
    doneSource: s.doneSource, errored: s.errored, interrupted: s.interrupted, stale: s.stale, changedAt: s.changedAt, statusLine: v.statusLine,
    events: rt.events ?? [],
    ...(s.state === 'working' && !s.exited ? { stall: { limitMinutes, quietMs: now - s.changedAt, stalled: !!s.stalled } } : {}),
    ...(v.pending ? { pending: v.pending } : {}),
    messages: messagesFor(m, id),
    ...(v.gate ? { gate: { state: v.gate, command: rt.gate?.command } } : {}),
    ...(v.outcome ? { outcome: v.outcome } : {}),
    ...(rt.trustWatchSince ? { trustWatchSince: rt.trustWatchSince } : {}),
    ...(v.worktree ? { worktree: { ...v.worktree, git: s.git } } : {}),
    ...(v.limit ? { limit: v.limit } : {}),
    ...(v.budget?.stopped ? { capStopped: v.budget.stopped } : {}),
  };
}

const ago = (now: number, at: number) => { const a = fmtAge(now - at); return a === 'now' ? 'just now' : `${a} ago`; };
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour12: false });
const preview = (t: string) => { const one = t.replace(/\s+/g, ' ').trim(); return one.length > PREVIEW ? `${one.slice(0, PREVIEW - 1)}…` : one; };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Why the node is in its state, in a sentence or two. */
function stateReason(e: Explanation, now: number): string {
  const since = `since ${clock(e.changedAt)} (${ago(now, e.changedAt)})`;
  if (e.exited) return `Its process has exited${e.errored ? ' with an error' : ''}; it has been ${e.state} ${since}.${e.activity ? ` Last activity: ${e.activity}.` : ''}`;
  switch (e.state) {
    case 'working': return `It is working ${since}: a turn began and has not ended.${e.activity ? ` Current activity: ${e.activity}.` : ''}`;
    case 'blocked': return `It is blocked ${since}, waiting for the human to approve something.${e.activity ? ` It shows: ${e.activity}.` : ''}`;
    case 'waiting': return `It is waiting for the human ${since}.${e.activity ? ` It shows: ${e.activity}.` : ''}`;
    case 'done': {
      const how = { stop: 'its turn ended normally (Stop)', idle_prompt: 'the harness reported it idle at its prompt', sweep: 'no hook arrived for 20 minutes, so the stale sweep marked it done', interrupt: 'its turn was interrupted (Esc or Ctrl-C)', exit: 'its process exited' }[e.doneSource ?? 'stop'];
      return `It is idle ${since}: ${how}${e.errored ? ', with an error' : ''}.`;
    }
    case 'unknown': return `Its state is unknown ${since}: no hook event has arrived since it launched.`;
    case 'armed': return `It is armed ${since}: it has no process yet and waits on its dependencies${e.activity ? ` (${e.activity})` : ''}.`;
    case 'queued': return `It is queued ${since}: it waits for a slot under daemon.maxWorking${e.activity ? ` (${e.activity})` : ''}.`;
    case 'none': return `It is a terminal with no agent state; it has been running ${since}.`;
  }
}

function messageLines(e: Explanation, now: number): string[] {
  const { pending, receipts, modPolledAt } = e.messages;
  const out: string[] = [];
  if (!pending.length) out.push('No messages are waiting for it.');
  else {
    const idle = e.state === 'done' && e.doneSource === 'stop' && !e.stale;
    const why = e.capStopped ? '; they are held until the human raises its spend cap'
      : idle ? '' : `; a queued message is delivered once it is idle after a normal turn end, and it is ${e.exited ? 'exited' : e.state} now`;
    out.push(`${plural(pending.length, 'message')} ${pending.length === 1 ? 'is' : 'are'} waiting for it${why}:`);
    for (const p of pending) {
      const when = p.enqueuedAt ? ` queued ${ago(now, p.enqueuedAt)}` : '';
      const how = p.via === 'inbox' ? (p.claimed ? ', claimed by its plugin and being submitted' : ', in its plugin\'s inbox') : ', to be pasted at its prompt';
      out.push(`  ${p.messageId} from ${p.from}${when}${how}${p.steer ? ' (steer)' : ''}: ${preview(p.text)}`);
    }
  }
  if (modPolledAt !== undefined) out.push(`Its plugin last polled the inbox ${ago(now, modPolledAt)}.`);
  else if (e.kind !== 'terminal') out.push('Its plugin has not polled the inbox since the daemon started, so messages to it are pasted at its prompt.');
  if (receipts.length) {
    out.push('Recent receipts (last hour, newest first):');
    for (const r of receipts.slice(0, 5)) out.push(`  ${r.messageId} from ${r.from} sent ${ago(now, r.at)}: ${r.result.outcome}${r.result.detail ? ` (${r.result.detail})` : ''}`);
  }
  return out;
}

/**
 * Control and invisible format characters other than the layout's newlines. Titles, activity, message bodies and
 * summaries come from agents, and an escape sequence among them would run in the terminal of whoever reads the report.
 */
const UNSAFE = /(?!\n)[\p{Cc}\p{Cf}]/gu;

/** The report for a person: one paragraph per topic, plain sentences. */
export function explainText(e: Explanation, now = Date.now()): string {
  return report(e, now).replace(UNSAFE, '');
}

function report(e: Explanation, now: number): string {
  const kind = e.kind === 'agent' && e.harness ? `${e.harness} agent` : e.kind === 'claude' ? 'Claude node' : `${e.kind} node`;
  const sections: string[][] = [[`${e.id} "${e.title}" is a ${kind}.`, stateReason(e, now)]];
  if (e.statusLine) sections[0].push(`Its own status line, set ${ago(now, e.statusLine.at)}: ${e.statusLine.text}`);

  if (e.limit) {
    const l = e.limit;
    const cause = l.kind === 'usage' ? `Claude's usage limit${l.resetsAt ? `, which resets at ${clock(l.resetsAt)}` : ''}` : 'an API throttle (rate limit or overload)';
    const next = l.resumeAt ? `the next is due at ${clock(l.resumeAt)}` : l.gaveUp ? 'it has given up resuming' : 'automatic resume is off';
    sections.push([`Its last turn stopped on ${cause}. The daemon has sent ${plural(l.resumes, 'continue message')} for it; ${next}.`]);
  }
  if (e.capStopped) sections.push([`It gets no new work because of its spend cap: ${e.capStopped}. Messages to it are held and its spawns refused until the human raises the cap (tl cap).`]);

  if (e.stall) {
    const quiet = fmtAge(e.stall.quietMs), limit = `${e.stall.limitMinutes} minute${e.stall.limitMinutes === 1 ? '' : 's'}`;
    sections.push([e.stall.stalled
      ? `It is flagged stalled: its status has not changed for ${quiet}, past the limit of ${limit} (limits.stallMinutes). The flag clears on the next hook event.`
      : `Stall timer: its status last changed ${ago(now, now - e.stall.quietMs)}; it is flagged stalled after ${limit} without a change (limits.stallMinutes), checked once a minute.`]);
  }

  if (e.pending) {
    const p = e.pending, left = (xs: string[]) => xs.filter((x) => !p.met.includes(x));
    const verb = (xs: string[], one: string, many: string) => `${xs.join(', ')} ${xs.length === 1 ? one : many}`;
    const after = left(p.after), afterSuccess = left(p.afterSuccess);
    sections.push([[
      after.length && `It launches after ${verb(after, 'finishes', 'finish')} a turn.`,
      afterSuccess.length && `It launches after ${verb(afterSuccess, 'reports', 'report')} succeeded.`,
      p.blocked && `It is blocked because a dependency failed: ${p.blocked}.`,
    ].filter(Boolean).join(' ') || 'Its dependencies are met; it waits for a launch slot.']);
  }

  if (e.events.length) {
    const shown = e.events.slice(-TEXT_EVENTS);
    sections.push([`Its last ${plural(shown.length, 'event')} (of ${e.events.length} kept since the daemon started):`,
      ...shown.map((x) => `  ${clock(x.at)} ${x.name}${x.tool ? ` ${x.tool}` : ''} (${ago(now, x.at)})`)]);
  } else if (e.kind !== 'terminal') sections.push(['No hook events have arrived since the daemon started.']);

  if (e.kind !== 'terminal') sections.push(messageLines(e, now));

  if (e.gate) {
    const cmd = e.gate.command ? ` (${e.gate.command})` : '';
    sections.push([e.gate.state === 'running' ? `Its completion gate${cmd} is running now; report_outcome waits for it.` : `Its completion gate last ${e.gate.state}${cmd}.`]);
  }
  if (e.outcome) sections.push([`It reported ${e.outcome.outcome}${e.outcome.gate ? ` (gate ${e.outcome.gate})` : ''} ${ago(now, e.outcome.at)}${e.outcome.summary ? `: ${preview(e.outcome.summary)}` : '.'}`]);
  else if (e.kind !== 'terminal') sections.push(['It has not reported an outcome.']);

  if (e.trustWatchSince) sections.push([`The daemon has been watching its screen for Claude's folder-trust dialog since ${ago(now, e.trustWatchSince)}; the watch ends at the first hook event.`]);

  if (e.worktree) {
    const w = e.worktree, g = w.git;
    const parts = g ? [
      `${plural(g.ahead, 'commit')} ahead of and ${g.behind} behind ${g.base}`,
      g.dirty ? `${plural(g.dirty, 'uncommitted file')}` : 'no uncommitted files',
      g.mergedAt && `merged ${ago(now, g.mergedAt)}`,
      g.conflicts?.length && `would conflict with ${g.base} in ${g.conflicts.join(', ')}`,
    ].filter(Boolean).join(', ') : 'git state not checked yet';
    sections.push([`Its worktree is ${w.path} on branch ${w.branch} from ${w.base}${w.missing ? ' (missing from disk)' : ''}: ${parts}.`]);
  }
  return sections.map((x) => x.join('\n')).join('\n\n');
}
