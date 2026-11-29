import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgoraState } from '../shared/protocol.js';
import { AgoraMonitor, agoraEnv, validItem, type AgoraConfig, type AgoraNodeRef, type ExecResult } from './agora.js';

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
  const states: AgoraState[] = [], changed: string[] = [], logs: string[] = [], claimFailed: [string, string][] = [];
  /** What claim, release and link print; status and card have their own setters. */
  const results: Record<string, ExecResult> = { claim: ok('claimed\n'), release: ok('released\n'), link: ok('{"item":"x","url":"https://bus.example/#item:x"}\n') };
  const exec = vi.fn(async (_file: string, args: string[], _opts?: { env?: Record<string, string>; timeoutMs?: number }) =>
    (args[0] === 'card' ? cardResult : results[args[0]!] ?? status));
  const monitor = new AgoraMonitor({
    path, config: () => config, nodes: () => nodes, exec, now: () => clock.now, log: (l) => logs.push(l),
    onState: (s) => states.push(s), onNode: (id) => changed.push(id), onClaimFailed: (id, text) => claimFailed.push([id, text]),
    // As the manager persists it on the node's record.
    onClaim: (id, outcome) => { const n = nodes.find((x) => x.id === id); if (n) n.claim = outcome; },
  });
  monitor.viewers = () => true;
  return {
    monitor, exec, states, changed, logs, clock, config, results, claimFailed,
    calls: (cmd: string) => exec.mock.calls.filter(([, args]) => args[0] === cmd),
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

describe('items', () => {
  const ITEM = 'SymmakOS/agora#424';
  const withItem = (n: AgoraNodeRef, item = ITEM): AgoraNodeRef => ({ ...n, item });

  it('accepts Agora item keys and rejects whitespace, a leading -, other characters and long keys', () => {
    for (const k of [ITEM, 'PROJ-12', 'SymmakOS/bus:fix#2', 'a']) expect(validItem(k)).toBe(true);
    for (const k of ['', '-json', '--', 'a b', 'a\nb', 'a;b', '$(x)', 'x'.repeat(129)]) expect(validItem(k)).toBe(false);
  });

  it('claims a node\'s item once, for its session, once the session is on the bus', async () => {
    const t = setup({ nodes: [withItem(node('otter', 'c1'))] });
    await t.monitor.poll();
    expect(t.calls('claim')).toEqual([[expect.stringMatching(/agora$/), ['claim', '--', ITEM], { env: { BUS_SESSION: 'c1' }, timeoutMs: 15_000 }]]);
    t.clock.now += 5000;
    await t.monitor.poll();
    expect(t.calls('claim')).toHaveLength(1);
    expect(t.claimFailed).toEqual([]);
    expect(t.monitor['opts'].nodes()[0]!.claim).toBe('claimed');
  });

  it('does not claim for a node that closed while the poll read the bus', async () => {
    const nodes = [withItem(node('otter', 'c1'))];
    const t = setup({ nodes });
    t.exec.mockImplementationOnce(async () => { nodes.length = 0; return ok(FIXTURE); }); // the close lands during status
    await t.monitor.poll();
    expect(t.calls('claim')).toEqual([]);
  });

  it('skips a node whose claim already ended, as after a daemon restart', async () => {
    const t = setup({ nodes: [{ ...withItem(node('otter', 'c1')), claim: 'refused' }] });
    await t.monitor.poll();
    expect(t.calls('claim')).toEqual([]);
    expect(t.claimFailed).toEqual([]);
  });

  it('does not claim an item the node already holds, or for a node that is not live', async () => {
    const t = setup({ nodes: [withItem(node('heron', 's-now'), 'SymmakOS/bus#21'), withItem(node('otter', 'c1', false))] });
    await t.monitor.poll();
    expect(t.calls('claim')).toEqual([]);
  });

  it('tells the parent when the claim is refused, and does not retry', async () => {
    const t = setup({ nodes: [withItem(node('otter', 'c1'))] });
    t.results.claim = { ...fail(''), stdout: 'held by ben/otter until 16:00\n' };
    await t.monitor.poll();
    expect(t.claimFailed).toEqual([['otter', `Tiller could not claim ${ITEM} on the bus for otter: it is held by ben/otter until 16:00. Tiller will not retry.`]]);
    t.clock.now += 5000;
    await t.monitor.poll();
    expect(t.calls('claim')).toHaveLength(1);
  });

  it('waits for the session to join the bus, and gives up after five minutes', async () => {
    const nodes = [withItem(node('late', 'late-1')), withItem(node('never', 'never-1'))];
    const status = JSON.parse(FIXTURE);
    const t = setup({ nodes });
    await t.monitor.poll();
    t.clock.now += 60_000;
    status.sessions.push({ ...status.sessions[0], Name: 'late', Conversation: 'late-1', Origin: 'late-1' });
    t.setStatus(ok(JSON.stringify(status)));
    await t.monitor.poll();
    expect(t.calls('claim').map(([, args]) => args)).toEqual([['claim', '--', ITEM]]);
    t.clock.now += 5 * 60_000;
    await t.monitor.poll();
    expect(t.logs).toContain(`agora: never's session did not join the bus; not claiming ${ITEM}`);
    status.sessions.push({ ...status.sessions[0], Name: 'never', Conversation: 'never-1', Origin: 'never-1' });
    t.setStatus(ok(JSON.stringify(status)));
    await t.monitor.poll();
    expect(t.calls('claim')).toHaveLength(1);
  });

  it('runs nothing while Agora is disabled or unavailable', async () => {
    const t = setup({ nodes: [withItem(node('otter', 'c1'))], config: { enabled: 'off', pollSeconds: 5 } });
    await t.monitor.poll();
    await t.monitor.release(withItem(node('otter', 'c1')));
    expect(await t.monitor.card(ITEM)).toEqual({ error: 'agora unavailable' });
    expect(t.exec).not.toHaveBeenCalled();

    const u = setup({ nodes: [withItem(node('otter', 'c1'))] });
    u.setStatus(fail('agora: no team configured'));
    await u.monitor.poll();
    await u.monitor.release(withItem(node('otter', 'c1')));
    expect(await u.monitor.card(ITEM)).toEqual({ error: 'agora unavailable' });
    expect(u.exec.mock.calls.map(([, args]) => args[0])).toEqual(['status']);
  });

  it('releases a closed node\'s item, with a note, only while one of its sessions holds it', async () => {
    const t = setup();
    await t.monitor.poll();
    await t.monitor.release(withItem(node('heron', 's-now', false), 'SymmakOS/bus#21'));
    expect(t.calls('release')).toEqual([[expect.anything(), ['release', '--note', 'node closed by Tiller', '--', 'SymmakOS/bus#21'], { env: { BUS_SESSION: 's-now' }, timeoutMs: 15_000 }]]);
    // PROJ-7's hold expired; PROJ-12 is ben's; otter holds nothing.
    await t.monitor.release(withItem(node('heron', 's-now', false), 'PROJ-7'));
    await t.monitor.release(withItem(node('heron', 's-now', false), 'PROJ-12'));
    await t.monitor.release(withItem(node('otter', 'c1', false), 'SymmakOS/bus#21'));
    expect(t.calls('release')).toHaveLength(1);
  });

  it('maps a card for the inspector, with its link, aliases for session ids and teammates\' text kept plain and short', async () => {
    const t = setup();
    await t.monitor.poll();
    t.setCard(ok(JSON.stringify({
      item: 'SymmakOS/bus#21', goal: { text: 'Ship\u001b[31m the poll', by: 'kevin/s-origin', at: '2026-11-01T10:00:00Z', offset: 1 },
      status: { text: 'x'.repeat(5000), by: 'ben/y1', at: '2026-11-01T11:00:00Z', offset: 2 }, owner: 'kevin', move: 'agent',
      holder: { id: 'kevin/s-origin', since: '2026-11-01T10:00:00Z', at: '2026-11-01T10:00:00Z', until: '2026-11-01T16:00:00Z' },
      plan: { text: 'p', by: 'kevin/s-origin', at: '2026-11-01T10:00:00Z', offset: 3, steps: [{ done: true, text: 'read' }, { done: false, text: 'write' }] },
      needs: [{ text: 'review?', by: 'kevin/s-origin', at: '2026-11-01T11:30:00Z', offset: 4 }, { bad: true }],
      newest: { text: 'wiring the poll', by: 'kevin/s-origin', at: '2026-11-01T11:59:00Z', offset: 5 },
      tokens: { in: 10, out: 20, cache_read: 30, cache_write: 40 }, decisions: null, links: null, done: null,
    })));
    t.results.link = ok('{"item":"SymmakOS/bus#21","url":"https://bus.example/#item:SymmakOS/bus#21"}\n');
    const want = {
      item: 'SymmakOS/bus#21', goal: 'Ship[31m the poll', status: 'x'.repeat(2000), owner: 'kevin', holder: 'kevin/heron', move: 'agent',
      plan: [{ text: 'read', done: true }, { text: 'write', done: false }],
      needs: [{ text: 'review?', by: 'kevin/heron', at: '2026-11-01T11:30:00Z' }],
      newest: { text: 'wiring the poll', by: 'kevin/heron', at: '2026-11-01T11:59:00Z' },
      tokens: { in: 10, out: 20, cacheRead: 30, cacheWrite: 40 }, link: 'https://bus.example/#item:SymmakOS/bus#21',
    };
    // The poll read this card for heron's needs; the version has not moved, so only link runs.
    const before = t.cardCalls();
    t.clock.now += 31_000;
    expect(await t.monitor.card('SymmakOS/bus#21')).toEqual({ card: want });
    expect(t.cardCalls()).toBe(before + 1);
    expect(await t.monitor.card('SymmakOS/bus#21')).toEqual({ card: want });
    expect(t.cardCalls()).toBe(before + 1);
    expect(t.calls('link')).toEqual([[expect.anything(), ['link', '--json', 'SymmakOS/bus#21']]]);
  });

  it('refuses a bad item key without running agora, and reports a failed read', async () => {
    const t = setup();
    await t.monitor.poll();
    const runs = t.exec.mock.calls.length;
    expect(await t.monitor.card('-json')).toEqual({ error: expect.stringContaining('not an Agora item key') });
    expect(t.exec.mock.calls.length).toBe(runs);
    t.setCard(fail('agora card: no item PROJ-99'));
    t.results.link = ok('{"url":"javascript:alert(1)"}');
    expect(await t.monitor.card('PROJ-99')).toEqual({ error: 'agora card: no item PROJ-99' });
    t.setCard(card(0));
    // The failed card and link are remembered for 30 s.
    expect(await t.monitor.card('PROJ-99')).toEqual({ error: 'agora card: no item PROJ-99' });
    expect([t.cardCalls(), t.calls('link').length]).toEqual([1, 1]);
    t.clock.now += 30_000;
    expect(await t.monitor.card('PROJ-99')).toEqual({ card: { item: 'PROJ-99', needs: [] } }); // the javascript: link is dropped
    expect([t.cardCalls(), t.calls('link').length]).toEqual([2, 2]);
  });

  it('runs one card and one link read for concurrent requests', async () => {
    const t = setup();
    await t.monitor.poll();
    const [a, b] = await Promise.all([t.monitor.card('PROJ-99'), t.monitor.card('PROJ-99')]);
    expect(a).toEqual(b);
    expect(a.card?.link).toBe('https://bus.example/#item:x');
    expect([t.cardCalls(), t.calls('link').length]).toEqual([1, 1]);
  });

  it('caches at most 500 items\' cards and links, dropping the oldest', async () => {
    const t = setup();
    await t.monitor.poll();
    for (let i = 0; i <= 500; i++) await t.monitor.card(`PROJ-${i}`);
    expect([t.monitor['cards'].size, t.monitor['links'].size]).toEqual([500, 500]);
    expect(t.monitor['cards'].has('PROJ-0')).toBe(false);
  });
});

describe('scheduling', () => {
  afterEach(() => { vi.useRealTimers(); });
  function scheduled(status: ExecResult, nodes: AgoraNodeRef[] = []) {
    vi.useFakeTimers({ now: NOW });
    let viewers = true;
    const exec = vi.fn(async (_file: string, args: string[]) => (args[0] === 'card' ? card(0) : status));
    const monitor = new AgoraMonitor({ path: binDir(), config: () => ({ enabled: 'auto', pollSeconds: 5 }), nodes: () => nodes, exec, onState: () => {}, onNode: () => {}, onClaim: () => {}, log: () => {} });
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
