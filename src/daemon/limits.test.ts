import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeLimit, RateLimit } from '../shared/protocol.js';
import { classifyStopFailure, LimitResumer, limitActivity, nextLimit, resetFromReadings, resetFromText, resetFromTranscript, resumeText, type LimitHost } from './limits.js';

const MIN = 60_000;
// A StopFailure as Claude Code 2.1.341 sent it for a plan usage limit: the transcript entry for the same turn carries
// error "rate_limit", apiError "usage_limit_reached", and this text as the assistant message.
const usageEvent = { hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: "You've hit your 5-hour limit · resets 2pm (America/Toronto)" };
// The transcript line itself, trimmed to the fields that matter (recorded 2026-12-10).
const usageLine = JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: usageEvent.last_assistant_message }] },
  apiError: 'usage_limit_reached', apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1796929200, rateLimitType: 'five_hour' } },
  quotaLimits: { status: 'rejected', resetsAt: 1796929200, rateLimitType: 'five_hour' }, error: 'rate_limit', isApiErrorMessage: true, apiErrorStatus: 429 });

describe('classifyStopFailure', () => {
  it.each([
    [usageEvent, 'usage'],
    [{ ...usageEvent, last_assistant_message: "You've hit your Fable limit · resets Dec 6 at 6am (America/Toronto)" }, 'usage'],
    [{ hook_event_name: 'StopFailure', error: 'rate_limit', error_details: '429 Too Many Requests', last_assistant_message: 'API Error: Rate limit reached' }, 'throttle'],
    [{ hook_event_name: 'StopFailure', error: 'server_error', last_assistant_message: 'API Error: 529 Overloaded' }, 'throttle'],
    [{ hook_event_name: 'StopFailure', error: 'authentication_failed' }, undefined],
    [{ hook_event_name: 'StopFailure', error: 'billing_error' }, undefined],
    [{ hook_event_name: 'StopFailure' }, undefined],
  ])('%j -> %s', (event, want) => expect(classifyStopFailure(event)).toBe(want));
});

describe('reset time', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tl-limits-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads the last usage-limit entry of the transcript', async () => {
    const path = join(dir, 't.jsonl');
    writeFileSync(path, [JSON.stringify({ type: 'user' }), usageLine, JSON.stringify({ type: 'queue-operation' }), ''].join('\n'));
    expect(await resetFromTranscript(path)).toBe(1796929200_000);
    expect(await resetFromTranscript(join(dir, 'missing.jsonl'))).toBeUndefined();
    expect(await resetFromTranscript(dir)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ type: 'user' }));
    expect(await resetFromTranscript(path)).toBeUndefined();
  });

  it('does not wait on a FIFO given as the transcript path', async () => {
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    const started = Date.now();
    expect(await resetFromTranscript(fifo)).toBeUndefined(); // a blocking open would wait for a writer forever
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('parses the reset from the message in local time, rolling a past time to the next day', () => {
    const now = new Date(2026, 11, 10, 13, 46).getTime();
    expect(resetFromText(usageEvent.last_assistant_message, now)).toBe(new Date(2026, 11, 10, 14, 0).getTime());
    expect(resetFromText('resets 2:50pm', now)).toBe(new Date(2026, 11, 10, 14, 50).getTime());
    expect(resetFromText('resets 9am', now)).toBe(new Date(2026, 11, 11, 9, 0).getTime());
    expect(resetFromText('resets 12am', now)).toBe(new Date(2026, 11, 11, 0, 0).getTime());
    expect(resetFromText("You've hit your Fable limit · resets Dec 16 at 6am (America/Toronto)", now)).toBe(new Date(2026, 11, 16, 6, 0).getTime());
    expect(resetFromText('resets Jan 2 at 6am', now)).toBe(new Date(2027, 0, 2, 6, 0).getTime());
    expect(resetFromText('API Error: Rate limit reached', now)).toBeUndefined();
  });

  it('takes the latest exhausted window from the measured readings', () => {
    const now = Date.parse('2026-12-10T18:00:00Z');
    const limits: RateLimit[] = [{ kind: 'five_hour', percentUsed: 100, resetsAt: '2026-12-10T19:00:00Z' }, { kind: 'seven_day', percentUsed: 40, resetsAt: '2026-12-14T00:00:00Z' }];
    expect(resetFromReadings(limits, now)).toBe(Date.parse('2026-12-10T19:00:00Z'));
    expect(resetFromReadings([{ kind: 'five_hour', percentUsed: 80, resetsAt: '2026-12-10T19:00:00Z' }], now)).toBeUndefined();
  });
});

describe('nextLimit', () => {
  const now = 1_000_000;
  it('resumes a usage limit 3 minutes after its reset, every 30 minutes when the reset is unknown, and gives up after 3', () => {
    expect(nextLimit(undefined, 'usage', now, now + 60 * MIN, true)).toEqual({ kind: 'usage', resumes: 0, resetsAt: now + 60 * MIN, resumeAt: now + 63 * MIN });
    expect(nextLimit(undefined, 'usage', now, undefined, true)).toEqual({ kind: 'usage', resumes: 0, resumeAt: now + 30 * MIN });
    expect(nextLimit({ kind: 'usage', resumes: 3 }, 'usage', now, now + MIN, true)).toEqual({ kind: 'usage', resumes: 3, resetsAt: now + MIN, gaveUp: true });
    expect(nextLimit(undefined, 'usage', now, now + MIN, false)).toEqual({ kind: 'usage', resumes: 0, resetsAt: now + MIN });
  });

  it('backs off a throttle 1, 2, 4, 8 minutes, then gives up; a new kind starts the count over', () => {
    const delays = [0, 1, 2, 3].map((resumes) => nextLimit({ kind: 'throttle', resumes }, 'throttle', now, undefined, true).resumeAt! - now);
    expect(delays).toEqual([1, 2, 4, 8].map((m) => m * MIN));
    expect(nextLimit({ kind: 'throttle', resumes: 4 }, 'throttle', now, undefined, true)).toEqual({ kind: 'throttle', resumes: 4, gaveUp: true });
    expect(nextLimit({ kind: 'usage', resumes: 2 }, 'throttle', now, undefined, true).resumes).toBe(0);
  });

  it('describes each case on the activity line', () => {
    expect(limitActivity({ kind: 'usage', resumes: 0, resetsAt: now, resumeAt: now + MIN }, now)).toMatch(/^usage limit, resets \d\d:\d\d; resumes \d\d:\d\d$/);
    expect(limitActivity({ kind: 'throttle', resumes: 1, resumeAt: now + MIN }, now)).toMatch(/^API throttled; resumes \d\d:\d\d \(retry 2 of 4\)$/);
    expect(limitActivity({ kind: 'throttle', resumes: 1, resumeAt: now }, now)).toBe('API throttled; resuming');
    expect(limitActivity({ kind: 'throttle', resumes: 4, gaveUp: true }, now)).toBe('API throttled; gave up after 4 automatic retries');
    expect(limitActivity({ kind: 'usage', resumes: 0 }, now)).toBe('usage limit; automatic resume is off');
  });
});

describe('LimitResumer', () => {
  const NOW = Date.parse('2026-12-10T18:46:30Z'), RESET = 1796929200_000; // the recorded reset, 2026-12-10T19:00:00Z
  let dir = '', transcript = '';
  /** One node's state as the manager would hold it; `records` stands in for state.json. */
  const records = new Map<string, NodeLimit | undefined>();
  let idle = true, autoResume = true, outcome = 'queued';
  const sent: { id: string; text: string; label: string }[] = [];
  const host: LimitHost = {
    limit: (id) => records.get(id), setLimit: (id, l) => { records.set(id, l); }, idle: () => idle,
    transcriptPath: () => transcript, readings: () => [], autoResume: () => autoResume,
    send: async (id, text, label) => { sent.push({ id, text, label }); return { outcome }; },
  };
  /** Let the transcript read (real file I/O, real setImmediate) finish. */
  const settle = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setImmediate(r)); };
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    dir = mkdtempSync(join(tmpdir(), 'tl-limits-'));
    transcript = join(dir, 't.jsonl');
    writeFileSync(transcript, `${usageLine}\n`);
    records.clear(); sent.length = 0; idle = true; autoResume = true; outcome = 'queued';
  });
  afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

  it('sends one continue message 3 minutes after the usage limit resets', async () => {
    const r = new LimitResumer(host);
    r.onHook('a', { ...usageEvent, last_assistant_message: "You've hit your 5-hour limit" }, NOW); // only the transcript has the time
    expect(records.get('a')).toEqual({ kind: 'usage', resumes: 0, resumeAt: NOW + 30 * MIN }); // unknown until the read lands
    await settle(() => records.get('a')?.resetsAt !== undefined);
    expect(records.get('a')).toEqual({ kind: 'usage', resumes: 0, resetsAt: RESET, resumeAt: RESET + 3 * MIN });
    await vi.advanceTimersByTimeAsync(RESET + 3 * MIN - NOW - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([{ id: 'a', text: resumeText({ kind: 'usage', resumes: 0 }), label: 'tiller (usage limit reset)' }]);
    expect(records.get('a')!.resumes).toBe(1);
    r.onHook('a', { hook_event_name: 'UserPromptSubmit' }, Date.now());
    expect(records.get('a')!.resumeAt).toBeUndefined();
    r.onHook('a', { hook_event_name: 'Stop' }, Date.now()); // a clean end closes the episode
    expect(records.get('a')).toBeUndefined();
  });

  it('survives a restart: a new resumer armed from the record fires at the same time, or at once when it is past', async () => {
    new LimitResumer(host).onHook('a', usageEvent, NOW); // the old daemon's timer dies with it
    await settle(() => records.get('a')?.resetsAt === RESET);
    vi.clearAllTimers();
    const r = new LimitResumer(host);
    r.arm('a');
    await vi.advanceTimersByTimeAsync(RESET + 3 * MIN - NOW);
    expect(sent).toHaveLength(1);
    records.set('b', { kind: 'throttle', resumes: 0, resumeAt: Date.now() - 5 * MIN });
    r.arm('b');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map((s) => [s.id, s.label])).toEqual([['a', 'tiller (usage limit reset)'], ['b', 'tiller (API throttled; retry 1 of 4)']]);
  });

  it('cancels when the node starts a turn, the human types, or it closes', async () => {
    const r = new LimitResumer(host);
    r.onHook('turn', usageEvent, NOW);
    r.onHook('turn', { hook_event_name: 'UserPromptSubmit' }, NOW + MIN); // Claude Code's own continue, or any message
    r.onHook('typed', usageEvent, NOW);
    r.onHumanInput('typed');
    r.onHook('closed', usageEvent, NOW);
    r.forget('closed');
    records.delete('closed'); // the manager drops the record with the node
    await settle(() => false);
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(sent).toEqual([]);
    expect(records.get('turn')).toMatchObject({ kind: 'usage', resumes: 0 });
    expect(records.get('turn')!.resumeAt).toBeUndefined();
    expect(records.get('typed')).toBeUndefined();
  });

  it('waits out a resume beyond setTimeout\'s range in steps instead of firing at once', async () => {
    const r = new LimitResumer(host);
    records.set('a', { kind: 'usage', resumes: 0, resetsAt: NOW + 40 * 24 * 60 * MIN, resumeAt: NOW + 40 * 24 * 60 * MIN });
    r.arm('a');
    await vi.advanceTimersByTimeAsync(39 * 24 * 60 * MIN);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(sent).toHaveLength(1);
  });

  it('marks the resume given up when the message cannot be sent, so the parent hears of it', async () => {
    outcome = 'gone';
    const r = new LimitResumer(host);
    records.set('a', { kind: 'throttle', resumes: 0, resumeAt: NOW + MIN });
    r.arm('a');
    await vi.advanceTimersByTimeAsync(MIN);
    expect(records.get('a')).toEqual({ kind: 'throttle', resumes: 1, gaveUp: true });
  });

  it('does not send to a node that is not idle when the time comes', async () => {
    const r = new LimitResumer(host);
    r.onHook('a', usageEvent, NOW);
    idle = false;
    await vi.advanceTimersByTimeAsync(RESET + 3 * MIN - NOW);
    expect(sent).toEqual([]);
  });

  it('retries a throttled node with backoff, then gives up and leaves it errored', async () => {
    const r = new LimitResumer(host);
    const throttled = { hook_event_name: 'StopFailure', error: 'server_error', last_assistant_message: 'API Error: 529 Overloaded' };
    const at: number[] = [];
    for (let i = 0; i < 4; i++) {
      r.onHook('a', throttled, Date.now());
      const before = Date.now();
      await vi.advanceTimersByTimeAsync(records.get('a')!.resumeAt! - before);
      at.push((Date.now() - before) / MIN);
      r.onHook('a', { hook_event_name: 'UserPromptSubmit' }, Date.now());
    }
    expect(at).toEqual([1, 2, 4, 8]);
    expect(sent.map((s) => s.label)).toEqual([1, 2, 3, 4].map((n) => `tiller (API throttled; retry ${n} of 4)`));
    r.onHook('a', throttled, Date.now());
    expect(records.get('a')).toEqual({ kind: 'throttle', resumes: 4, gaveUp: true });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(sent).toHaveLength(4);
  });

  it('records the limit without a timer when automatic resume is off, and drops it on another error', async () => {
    autoResume = false;
    const r = new LimitResumer(host);
    r.onHook('a', usageEvent, NOW);
    await settle(() => records.get('a')?.resetsAt === RESET);
    expect(records.get('a')).toEqual({ kind: 'usage', resumes: 0, resetsAt: RESET });
    r.onHook('a', { hook_event_name: 'StopFailure', error: 'invalid_request' }, NOW);
    expect(records.get('a')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(sent).toEqual([]);
  });
});
