import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgoraState } from '../shared/protocol.js';
import { AgoraMonitor, agoraEnv, type AgoraConfig, type AgoraNodeRef, type ExecResult } from './agora.js';

/** Agora's status testdata (internal/daemon/testdata/status.json), plus session s-now (origin s-origin) holding SymmakOS/bus#21. */
const FIXTURE = readFileSync(new URL('./agora.fixture.json', import.meta.url), 'utf8');
const NOW = Date.parse('2026-11-01T12:00:00Z');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A PATH holding a fake `agora`: it is only looked up, never run, since exec is injected. */
function binDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tl-agora-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'agora'), ''); chmodSync(join(dir, 'agora'), 0o755);
  return dir;
}

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '' });
const fail = (stderr: string): ExecResult => ({ stdout: '', stderr, error: Object.assign(new Error('Command failed'), { code: 1 }) });
/** A card as `agora card --json` prints it (app.ItemCard from CardFold.CardAt): `needs` holds the open needs only; settled,
 * approved and changes-requested needs are in their own lists and must not be counted. */
const card = (needs: number) => ok(JSON.stringify({
  item: {}, needs: Array.from({ length: needs }, (_, i) => ({ text: `need ${i}` })),
  settled: [{ need: { text: 'answered' }, at: '2026-11-01T11:00:00Z' }], approved: [{ text: 'approved' }], changes: [{ text: 'changes asked' }],
}));

function setup({ path = binDir(), nodes = [] as AgoraNodeRef[], config = { enabled: 'auto', pollSeconds: 5 } as AgoraConfig } = {}) {
  let status = ok(FIXTURE);
  let cardResult = card(2);
  const clock = { now: NOW };
  const states: AgoraState[] = [], changed: string[] = [], logs: string[] = [];
  const exec = vi.fn(async (_file: string, args: string[]) => (args[0] === 'card' ? cardResult : status));
  const monitor = new AgoraMonitor({
    path, config: () => config, nodes: () => nodes, exec, now: () => clock.now, log: (l) => logs.push(l),
    onState: (s) => states.push(s), onNode: (id) => changed.push(id),
  });
  monitor.viewers = () => true;
  return {
    monitor, exec, states, changed, logs, clock, config,
    setStatus: (r: ExecResult) => { status = r; },
    setCard: (r: ExecResult) => { cardResult = r; },
    cardCalls: () => exec.mock.calls.filter(([, args]) => args[0] === 'card').length,
  };
}

const node = (id: string, sessionId: string, live = true, previousSessions?: string[]): AgoraNodeRef => ({ id, sessionId, live, ...(previousSessions ? { previousSessions } : {}) });

it('maps agora status to the bus state and each node\'s session', async () => {
  const nodes = [
    node('heron', 's-now', true, ['s-origin']), // Conversation and Origin both match
    node('resumed', 'after-clear', true, ['c1']), // an older session id matches
    node('ended', 'c2'), // its only session ended (and was unwatched)
    node('stranger', 'not-on-bus'), // live, on neither list
    node('gone', 'not-on-bus-either', false), // not live, on neither list
  ];
  const t = setup({ nodes });
  await t.monitor.poll();
  expect(t.exec).toHaveBeenCalledWith(expect.stringMatching(/agora$/), ['status', '--json']);
  expect(t.monitor.state).toEqual({ available: true, member: 'kevin', connected: true });
  // PROJ-7's hold expired at 11:00, so the held item is the next one.
  expect(t.monitor.node('heron')).toEqual({ onBus: true, alias: 'kevin/heron', item: 'SymmakOS/bus#21', idle: false, queued: 3, needs: 2 });
  expect(t.monitor.node('resumed')).toEqual({ onBus: true, alias: 'kevin/otter', idle: true, queued: 0 });
  expect(t.monitor.node('ended')).toEqual({ onBus: false });
  expect(t.monitor.node('stranger')).toEqual({ onBus: false });
  expect(t.monitor.node('gone')).toBeUndefined();
  expect(t.exec).toHaveBeenCalledWith(expect.anything(), ['card', '--json', '--', 'SymmakOS/bus#21']);
});

it('marks a session without approvals as not on the bus', async () => {
  const status = JSON.parse(FIXTURE);
  status.sessions[2].NoApprovals = true;
  const t = setup({ nodes: [node('heron', 's-now')] });
  t.setStatus(ok(JSON.stringify(status)));
  await t.monitor.poll();
  expect(t.monitor.node('heron')).toEqual({ onBus: false });
});

it.each([
  ['the CLI is not on PATH', { path: '' }, undefined, { reason: 'not-installed' }],
  ['the daemon is down', {}, fail('agora: daemon not running'), { reason: 'no-daemon', detail: 'agora: daemon not running' }],
  ['no team is attached (error)', {}, fail('agora: no team configured (run agora attach)'), { reason: 'no-team' }],
  ['no team is attached (null team)', {}, ok(JSON.stringify({ ...JSON.parse(FIXTURE), team: null })), { reason: 'no-team' }],
  ['agora lacks status --json', {}, fail('flag provided but not defined: -json\nUsage of status:'), { reason: 'error', detail: 'agora too old: needs status --json' }],
  ['agora ignores --json and prints text', {}, ok('team: connected to https://bus.example/ as kevin\nsessions:\n'), { reason: 'error', detail: 'agora too old: needs status --json' }],
  ['the output is not the expected shape', {}, ok('{"team": {"member": 7}}'), { reason: 'error', detail: 'unexpected agora status output' }],
] as const)('is unavailable when %s, and gives no node an agora field', async (_name, opts, result, expected) => {
  const t = setup({ ...opts, nodes: [node('heron', 's-now')] });
  if (result) t.setStatus(result);
  await t.monitor.poll();
  expect(t.monitor.state).toEqual({ available: false, ...expected });
  expect(t.monitor.node('heron')).toBeUndefined();
  expect(t.cardCalls()).toBe(0);
});

it.each([false, 'off'] as const)('runs nothing when enabled is %s', async (enabled) => {
  const t = setup({ nodes: [node('heron', 's-now')], config: { enabled, pollSeconds: 5 } });
  await t.monitor.poll();
  expect(t.monitor.state).toEqual({ available: false, reason: 'disabled' });
  expect(t.exec).not.toHaveBeenCalled();
  expect(t.monitor.node('heron')).toBeUndefined();
});

/** The fixture plus an ended session old-conv whose board entry kevin/old-conv (alias kevin/ghost) still holds an item. */
function withEndedSession(extra: object[] = []) {
  const status = JSON.parse(FIXTURE);
  status.sessions.push({ ...status.sessions[2], Name: 'ghost', Conversation: 'old-conv', Origin: 'old-conv', Ended: true, Queued: 7 }, ...extra);
  status.team.board.push({ id: 'kevin/old-conv', alias: 'kevin/ghost', holds: [{ item: 'PROJ-9', until: '2026-11-01T16:00:00Z' }] });
  return ok(JSON.stringify(status));
}

it('joins a restarted node to its new session, not the ended one its previous id matches', async () => {
  const t = setup({ nodes: [node('restarted', 'new-conv', true, ['old-conv'])] });
  t.setStatus(withEndedSession([{ ...JSON.parse(FIXTURE).sessions[2], Name: 'wren', Conversation: 'new-conv', Origin: 'new-conv', Queued: 0, Listening: true }]));
  await t.monitor.poll();
  expect(t.monitor.node('restarted')).toEqual({ onBus: true, alias: 'kevin/wren', idle: true, queued: 0 });
});

it('shows a node whose harness changed off the bus as not on it, not as its ended session', async () => {
  // A Pi or Codex node keeps its old Claude session id in previousSessions; Agora lists only that, ended.
  const t = setup({ nodes: [node('switched', 'pi-session', true, ['old-conv']), node('exited', 'pi-2', false, ['old-conv'])] });
  t.setStatus(withEndedSession());
  await t.monitor.poll();
  expect(t.monitor.node('switched')).toEqual({ onBus: false });
  expect(t.monitor.node('exited')).toBeUndefined();
  expect(t.cardCalls()).toBe(0);
});

it('drops bad board and session entries one by one, and leaves idle out for a board-only match', async () => {
  const status = JSON.parse(FIXTURE);
  status.sessions.unshift({ Name: 'broken', Conversation: 42 });
  status.team.board.unshift('not an entry');
  status.team.board.push({ id: 'kevin/board-only', alias: '', holds: null });
  const t = setup({ nodes: [node('heron', 's-now'), node('boardonly', 'board-only')] });
  t.setStatus(ok(JSON.stringify(status)));
  await t.monitor.poll();
  expect(t.monitor.state).toMatchObject({ available: true });
  expect(t.monitor.node('heron')).toMatchObject({ onBus: true, alias: 'kevin/heron', queued: 3 });
  expect(t.monitor.node('boardonly')).toEqual({ onBus: true, alias: 'kevin/board-only', queued: 0 });
});

it('passes the item after --, so an item key cannot be read as a flag', async () => {
  const status = JSON.parse(FIXTURE);
  status.team.board.find((b: { id: string }) => b.id === 'kevin/s-origin').holds = [{ item: '-json', until: '2026-11-01T16:00:00Z' }];
  const t = setup({ nodes: [node('heron', 's-now')] });
  t.setStatus(ok(JSON.stringify(status)));
  await t.monitor.poll();
  expect(t.exec).toHaveBeenCalledWith(expect.anything(), ['card', '--json', '--', '-json']);
  expect(t.monitor.node('heron')).toMatchObject({ item: '-json', needs: 2 });
});

it('runs agora as the person, not as an agent session', () => {
  const env = agoraEnv('/bin', { HOME: '/h', PATH: '/x', BUS_SESSION: 'conv', CODEX_SESSION_ID: 'codex', COPILOT_AGENT_SESSION_ID: 'copilot' });
  expect(env).toEqual({ HOME: '/h', PATH: '/bin' });
});

it('drops every node field when the bus goes away', async () => {
  const t = setup({ nodes: [node('heron', 's-now'), node('stranger', 'nope')] });
  await t.monitor.poll();
  t.changed.length = 0;
  t.setStatus(fail('agora: daemon not running'));
  await t.monitor.poll();
  expect(t.changed.sort()).toEqual(['heron', 'stranger']);
  expect(t.monitor.node('heron')).toBeUndefined();
  expect(t.monitor.node('stranger')).toBeUndefined();
});

it('broadcasts and logs only on change', async () => {
  const t = setup({ nodes: [node('heron', 's-now'), node('otter', 'c1')] });
  await t.monitor.poll();
  expect(t.states).toHaveLength(1);
  expect(t.changed.sort()).toEqual(['heron', 'otter']);
  t.clock.now += 5000;
  await t.monitor.poll();
  expect(t.states).toHaveLength(1);
  expect(t.changed).toHaveLength(2);

  const status = JSON.parse(FIXTURE);
  status.sessions[0].Queued = 4;
  t.setStatus(ok(JSON.stringify(status)));
  await t.monitor.poll();
  expect(t.changed.slice(2)).toEqual(['otter']);
  expect(t.monitor.node('otter')).toMatchObject({ queued: 4 });

  t.setStatus(fail('agora: daemon not running'));
  await t.monitor.poll();
  await t.monitor.poll();
  expect(t.states).toHaveLength(2);
  expect(t.logs).toEqual(['agora: on the bus as kevin', 'agora: unavailable (no-daemon: agora: daemon not running)']);
});

it('caches the needs count until the card moves or 30 s pass', async () => {
  const t = setup({ nodes: [node('heron', 's-now')] });
  await t.monitor.poll();
  expect(t.cardCalls()).toBe(1);
  t.setCard(card(5));
  t.clock.now += 10_000;
  await t.monitor.poll();
  expect(t.cardCalls()).toBe(1);
  expect(t.monitor.node('heron')).toMatchObject({ needs: 2 });

  // A new post on the item's channel moves its head.
  const status = JSON.parse(FIXTURE);
  status.team.channels[0].head = 4;
  t.setStatus(ok(JSON.stringify(status)));
  await t.monitor.poll();
  expect(t.cardCalls()).toBe(2);
  expect(t.monitor.node('heron')).toMatchObject({ needs: 5 });

  t.setCard(card(1));
  t.clock.now += 30_000;
  await t.monitor.poll();
  expect(t.cardCalls()).toBe(3);
  expect(t.monitor.node('heron')).toMatchObject({ needs: 1 });
});

it('reads no card for a node that is not live', async () => {
  const t = setup({ nodes: [node('heron', 's-now', false)] });
  await t.monitor.poll();
  expect(t.cardCalls()).toBe(0);
  expect(t.monitor.node('heron')).toEqual({ onBus: true, alias: 'kevin/heron', item: 'SymmakOS/bus#21', idle: false, queued: 3 });
});

it('polls only while a UI client is connected or, when available, a node is live', async () => {
  const t = setup({ nodes: [node('heron', 's-now', false)] });
  t.monitor.viewers = () => false;
  await t.monitor.poll(); // the first check always runs
  expect(t.exec).toHaveBeenCalledTimes(1);
  await t.monitor.poll();
  expect(t.exec).toHaveBeenCalledTimes(1);

  const live = setup({ nodes: [node('heron', 's-now')] });
  live.monitor.viewers = () => false;
  await live.monitor.poll();
  await live.monitor.poll();
  expect(live.exec.mock.calls.filter(([, args]) => args[0] === 'status')).toHaveLength(2);

  const down = setup({ nodes: [node('heron', 's-now')] });
  down.setStatus(fail('agora: daemon not running'));
  down.monitor.viewers = () => false;
  await down.monitor.poll();
  await down.monitor.poll();
  expect(down.exec).toHaveBeenCalledTimes(1);
});

describe('scheduling', () => {
  afterEach(() => { vi.useRealTimers(); });
  function scheduled(status: ExecResult, nodes: AgoraNodeRef[] = []) {
    vi.useFakeTimers({ now: NOW });
    let viewers = true;
    const exec = vi.fn(async (_file: string, args: string[]) => (args[0] === 'card' ? card(0) : status));
    const monitor = new AgoraMonitor({ path: binDir(), config: () => ({ enabled: 'auto', pollSeconds: 5 }), nodes: () => nodes, exec, onState: () => {}, onNode: () => {}, log: () => {} });
    monitor.viewers = () => viewers;
    const polls = () => exec.mock.calls.filter(([, args]) => args[0] === 'status').length;
    return { monitor, polls, leave: () => { viewers = false; } };
  }

  it('polls at start, then every pollSeconds while available, and stops once viewers leave and no node is live', async () => {
    const t = scheduled(ok(FIXTURE), [node('heron', 's-now', false)]);
    t.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.polls()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.polls()).toBe(2);
    t.leave();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.polls()).toBe(2);
    t.monitor.stop();
  });

  it('re-checks every 60 s while unavailable and a viewer is connected, and wake does not poll early', async () => {
    const t = scheduled(fail('agora: daemon not running'), [node('heron', 's-now')]);
    t.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.polls()).toBe(1);
    t.monitor.wake(); // a client connecting within the re-check interval
    await vi.advanceTimersByTimeAsync(59_000);
    expect(t.polls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.polls()).toBe(2);
    t.leave(); // a live node alone does not keep an unavailable bus checked
    await vi.advanceTimersByTimeAsync(180_000);
    expect(t.polls()).toBe(2);
    t.monitor.stop();
  });

  it('wake polls at once when the last poll is older than the interval, and stop ends polling', async () => {
    const t = scheduled(fail('agora: daemon not running'));
    t.monitor.start();
    await vi.advanceTimersByTimeAsync(0);
    t.leave();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.polls()).toBe(1);
    t.monitor.viewers = () => true;
    t.monitor.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.polls()).toBe(2);
    t.monitor.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.polls()).toBe(2);
  });
});
