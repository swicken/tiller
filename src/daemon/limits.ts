import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { NodeLimit, RateLimit } from '../shared/protocol.js';
import type { HookEvent } from './status.js';
import { logError } from './util.js';

/**
 * Claude's turns that end on an API limit (docs/sessions.md, "Usage limits and throttling"). Claude Code sends StopFailure
 * with error "rate_limit" for both a plan usage limit and a 429, and "server_error" for a 529 overloaded or other 5xx. A
 * usage limit's last_assistant_message reads "You've hit your 5-hour limit · resets 2pm (America/Toronto)", and the
 * transcript entry it writes carries the exact reset (quotaLimits.resetsAt, epoch seconds).
 */

/** After the reset, so Claude Code's own automatic continue (about a minute after it) goes first. */
export const USAGE_MARGIN_MS = 3 * 60_000;
/** Claude Code also stops continuing by itself after three repeated hits. */
export const MAX_USAGE_RESUMES = 3;
/** When no reset time is known, try again this often. */
export const UNKNOWN_RESET_MS = 30 * 60_000;
/** Throttled turns: continue after 1, 2, 4 and 8 minutes, then give up. */
export const THROTTLE_BACKOFF_MS = [1, 2, 4, 8].map((m) => m * 60_000);
const TRANSCRIPT_TAIL = 256 * 1024;
/** setTimeout's largest delay (about 24.8 days); a later resume is re-armed in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export function classifyStopFailure(event: HookEvent): NodeLimit['kind'] | undefined {
  const error = str(event.error), text = `${str(event.last_assistant_message) ?? ''} ${str(event.error_details) ?? ''}`;
  if (error === 'rate_limit') return /hit your .*limit|usage limit|out of (extra )?usage/i.test(text) ? 'usage' : 'throttle';
  if (error === 'server_error') return 'throttle';
  return undefined;
}

/**
 * The reset of the last usage-limit error in a Claude transcript, in ms; undefined when its tail holds none. The path can
 * come from a hook payload, so it is opened non-blocking (a FIFO must not wait for a writer) and read only if a regular file.
 */
export async function resetFromTranscript(path: string | undefined): Promise<number | undefined> {
  if (!path) return undefined;
  let text: string;
  try {
    const fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile()) return undefined;
      const len = Math.min(st.size, TRANSCRIPT_TAIL), buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, st.size - len);
      text = buf.toString('utf8');
    } finally { await fh.close(); }
  } catch { return undefined; }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"isApiErrorMessage":true')) continue;
    try {
      const e = JSON.parse(line);
      const at = e.quotaLimits?.resetsAt ?? e.apiErrorParams?.rate_limit_info?.resetsAt;
      return typeof at === 'number' && Number.isFinite(at) ? at * 1000 : undefined;
    } catch { return undefined; } // the cut first line
  }
  return undefined;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "resets 2pm", "resets 2:50pm" or "resets Dec 6 at 6am", read in the daemon's local time zone (Claude shows the machine's). */
export function resetFromText(text: string | undefined, now: number): number | undefined {
  const m = text && /resets (?:([a-z]{3})[a-z]* (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text);
  if (!m) return undefined;
  const hour = (Number(m[3]) % 12) + (m[5]!.toLowerCase() === 'pm' ? 12 : 0), minute = Number(m[4] ?? 0);
  const today = new Date(now);
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].toLowerCase());
    if (month < 0) return undefined;
    const at = new Date(today.getFullYear(), month, Number(m[2]), hour, minute).getTime();
    return at < now - 86_400_000 ? new Date(today.getFullYear() + 1, month, Number(m[2]), hour, minute).getTime() : at;
  }
  const at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute).getTime();
  return at <= now ? new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, hour, minute).getTime() : at;
}

/** The latest future reset among the account's windows at 100%: the one that frees the account. */
export function resetFromReadings(limits: readonly RateLimit[], now: number): number | undefined {
  const resets = limits.filter((l) => l.percentUsed >= 100 && l.resetsAt).map((l) => Date.parse(l.resetsAt!)).filter((t) => t > now);
  return resets.length ? Math.max(...resets) : undefined;
}

/** The limit a StopFailure of `kind` leaves, continuing `prev`'s count when it is the same kind of episode. */
export function nextLimit(prev: NodeLimit | undefined, kind: NodeLimit['kind'], now: number, resetsAt: number | undefined, autoResume: boolean): NodeLimit {
  const resumes = prev?.kind === kind ? prev.resumes : 0;
  const base: NodeLimit = { kind, resumes, ...(resetsAt !== undefined ? { resetsAt } : {}) };
  if (!autoResume) return base;
  if (kind === 'usage') {
    if (resumes >= MAX_USAGE_RESUMES) return { ...base, gaveUp: true };
    return { ...base, resumeAt: resetsAt !== undefined && resetsAt > now ? resetsAt + USAGE_MARGIN_MS : now + (resetsAt !== undefined ? USAGE_MARGIN_MS : UNKNOWN_RESET_MS) };
  }
  if (resumes >= THROTTLE_BACKOFF_MS.length) return { ...base, gaveUp: true };
  return { ...base, resumeAt: now + THROTTLE_BACKOFF_MS[resumes]! };
}

const hm = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** The node's activity line while its turn stays stopped on the limit. */
export function limitActivity(l: NodeLimit, now: number): string {
  const what = l.kind === 'usage' ? `usage limit${l.resetsAt ? `, resets ${hm(l.resetsAt)}` : ''}` : 'API throttled';
  if (l.gaveUp) return `${what}; gave up after ${l.resumes} automatic ${l.resumes === 1 ? 'retry' : 'retries'}`;
  if (l.resumeAt === undefined) return `${what}; automatic resume is off`;
  return l.resumeAt <= now ? `${what}; resuming` : `${what}; resumes ${hm(l.resumeAt)}${l.kind === 'throttle' ? ` (retry ${l.resumes + 1} of ${THROTTLE_BACKOFF_MS.length})` : ''}`;
}

export const resumeText = (l: NodeLimit) => l.kind === 'usage'
  ? 'Your Claude usage limit has reset. It stopped your last turn partway through; your conversation is intact. Check where you were, then continue the task where you stopped, without repeating work that is already done.'
  : 'The Claude API was overloaded or throttled, so your last turn stopped partway through; your conversation is intact. Check where you were, then continue the task where you stopped, without repeating work that is already done.';

/** What LimitResumer needs from the manager. */
export interface LimitHost {
  limit(id: string): NodeLimit | undefined;
  /** Store (or with undefined, clear) the node's limit and show the change. */
  setLimit(id: string, limit: NodeLimit | undefined): void;
  /** The node is live and its turn has ended. */
  idle(id: string): boolean;
  transcriptPath(id: string): string | undefined;
  readings(id: string): readonly RateLimit[];
  autoResume(id: string): boolean;
  /** Queue the text to the node through its inbox. */
  send(id: string, text: string, label: string): Promise<{ outcome: string }>;
}

/** Schedules the continue message for nodes stopped on a limit. The due time lives on the node record, so arm() after a restart. */
export class LimitResumer {
  private timers = new Map<string, NodeJS.Timeout>();
  constructor(private host: LimitHost) {}

  /** A Claude hook event: a limit StopFailure records the limit and schedules the resume; a new turn cancels it; a clean Stop ends the episode. */
  onHook(id: string, event: HookEvent, now: number): void {
    const name = event.hook_event_name, prev = this.host.limit(id);
    if (name === 'StopFailure') {
      const kind = classifyStopFailure(event);
      if (!kind) return this.clear(id);
      // Recorded at once from what is at hand, so the event that ends the turn already carries it; the transcript's exact
      // reset, read off the event loop, then corrects it.
      const autoResume = this.host.autoResume(id);
      const resetsAt = kind !== 'usage' ? undefined : resetFromText(str(event.last_assistant_message), now) ?? resetFromReadings(this.host.readings(id), now);
      const limit = nextLimit(prev, kind, now, resetsAt, autoResume);
      this.host.setLimit(id, limit);
      this.arm(id, now);
      if (kind === 'usage') this.refine(id, limit, str(event.transcript_path) ?? this.host.transcriptPath(id), prev, now, autoResume).catch(logError);
    } else if (name === 'Stop') this.clear(id);
    else if (name === 'UserPromptSubmit' && prev?.resumeAt !== undefined) { // a turn started: Claude's own continue, a message, or ours
      this.cancel(id);
      const { resumeAt: _, ...rest } = prev;
      this.host.setLimit(id, rest);
    }
  }

  private async refine(id: string, limit: NodeLimit, path: string | undefined, prev: NodeLimit | undefined, now: number, autoResume: boolean): Promise<void> {
    const exact = await resetFromTranscript(path);
    if (exact === undefined || exact === limit.resetsAt || this.host.limit(id) !== limit) return; // none, the same, or superseded meanwhile
    this.host.setLimit(id, nextLimit(prev, 'usage', now, exact, autoResume));
    this.arm(id);
  }

  /** The human typed into the node: they have taken over. */
  onHumanInput(id: string): void {
    if (this.host.limit(id)) this.clear(id);
  }

  /** Start the node's timer from its record's resumeAt (at once when that has passed). */
  arm(id: string, now = Date.now()): void {
    this.cancel(id);
    const at = this.host.limit(id)?.resumeAt;
    if (at === undefined) return;
    const t = setTimeout(() => {
      this.timers.delete(id);
      if (Date.now() < at) this.arm(id); // past setTimeout's range: another step
      else this.fire(id).catch(logError);
    }, Math.min(MAX_TIMER_MS, Math.max(0, at - now)));
    t.unref();
    this.timers.set(id, t);
  }

  /** The node closed. */
  forget(id: string): void { this.cancel(id); }

  private async fire(id: string): Promise<void> {
    const l = this.host.limit(id);
    if (l?.resumeAt === undefined || !this.host.idle(id)) return; // not live (resumed later by hand) or already working
    this.host.setLimit(id, { ...l, resumes: l.resumes + 1 });
    const label = l.kind === 'usage' ? 'tiller (usage limit reset)' : `tiller (API throttled; retry ${l.resumes + 1} of ${THROTTLE_BACKOFF_MS.length})`;
    const r = await this.host.send(id, resumeText(l), label).catch((err) => { logError(err); return undefined; });
    // Not sent: drop resumeAt, so the row says automatic resume stopped and the parent hears of it.
    if (r?.outcome !== 'delivered' && r?.outcome !== 'queued' && this.host.limit(id)) {
      const { resumeAt: _, ...rest } = this.host.limit(id)!;
      this.host.setLimit(id, { ...rest, gaveUp: true });
    }
  }

  private cancel(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private clear(id: string): void {
    this.cancel(id);
    if (this.host.limit(id)) this.host.setLimit(id, undefined);
  }
}
