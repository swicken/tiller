import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeManager, type NotifyEvent } from './manager.js';
import { ack, deliver, HUMAN, inbox, messageStatus } from './messaging.js';

let home = '', m: NodeManager | undefined;
afterEach(async () => { await m?.shutdown(); m = undefined; vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); });

/** A manager whose claude is a shell that sleeps, with `limits` in the home config. */
function setup(limits: object) {
  home = mkdtempSync(join(tmpdir(), 'tl-cap-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nsleep 5\n');
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ limits }));
  const mgr = new NodeManager({ home, shell: '/bin/sh', path: `${bin}:/usr/bin:/bin` });
  m = mgr;
  const notices: NotifyEvent[] = [];
  mgr.on('notify', (n: NotifyEvent) => notices.push(n));
  /** Daemon messages each node was sent. */
  const sent = (to: string) => readSends(mgr, to);
  const spawn = async (parentId: string | null, capUsd?: number) =>
    (await mgr.spawn({ kind: 'claude', title: parentId ? 'child' : 'root', cwd: home, parentId, byHuman: !parentId, capUsd })).id;
  const measure = (id: string, usd: number, incomplete = false) => mgr.applyModEvent(id, { event: 'session.measure', payload: { cost: { usd, incomplete } } });
  return { mgr, notices, sent, spawn, measure, opts: { home, shell: '/bin/sh', path: `${bin}:/usr/bin:/bin` } };
}

const sends = new WeakMap<NodeManager, [string, string][]>();
function readSends(mgr: NodeManager, to: string): string[] {
  if (!sends.has(mgr)) {
    const log: [string, string][] = [];
    sends.set(mgr, log);
    const orig = mgr.logEvent.bind(mgr);
    vi.spyOn(mgr, 'logEvent').mockImplementation((id, type, data = {}) => {
      if (type === 'send' && data.from === 'tiller') log.push([id, String(data.text)]);
      return orig(id, type, data);
    });
  }
  return sends.get(mgr)!.filter(([id]) => id === to).map(([, text]) => text);
}

describe('node spend cap', () => {
  it('warns the parent once at 80 percent, stops at the cap, refuses spawns, and resumes when raised', async () => {
    const { mgr, notices, sent, spawn, measure } = setup({ nodeCapUsd: 1 });
    const root = await spawn(null), child = await spawn(root);
    sent(root); // start recording
    measure(child, 0.5);
    expect(sent(root)).toEqual([]);
    expect(mgr.view(child)!.budget).toEqual({ node: { usd: 0.5, incomplete: false, cap: 1 } });
    measure(child, 0.85);
    measure(child, 0.9);
    await vi.waitFor(() => expect(sent(root)).toEqual([expect.stringContaining(`${child} "child" has passed 80 percent of its spend cap: $0.85 of $1`)]));
    expect(mgr.capStop(child)).toBeUndefined();
    measure(child, 1.0);
    measure(child, 1.2);
    await vi.waitFor(() => expect(sent(root)).toHaveLength(2));
    expect(sent(root)[1]).toContain(`${child} "child" reached its spend cap: $1.00 of $1. Tiller now holds messages to it`);
    expect(mgr.capStop(child)).toContain('its spend cap is reached ($1.20 of $1)');
    await expect(spawn(child)).rejects.toThrow(`refused: ${child} gets no new work because its spend cap is reached`);
    expect(notices.filter((n) => n.body?.includes('spend cap'))).toEqual([]); // a child's parent hears, not the human

    expect(mgr.setCap(child, 3)).toBe(true);
    expect(mgr.capStop(child)).toBeUndefined();
    expect(mgr.view(child)!.budget).toEqual({ node: { usd: 1.2, incomplete: false, cap: 3 } });
    await spawn(child); // spawns again
    await new Promise((r) => setTimeout(r, 50));
    expect(sent(root)).toHaveLength(2); // 40 percent of the new cap: nothing to say
  });

  it('tells the human about a root, and marks a lower bound', async () => {
    const { notices, spawn, measure } = setup({ nodeCapUsd: 1 });
    const root = await spawn(null);
    measure(root, 1.1, true);
    expect(notices).toEqual([expect.objectContaining({ id: root, kind: 'needsYou', body: expect.stringContaining('$1.10+ of $1 (a lower bound: some usage had no price)') })]);
  });

  it('holds a capped node\'s queued message and delivers it once the cap is raised', async () => {
    const { mgr, spawn, measure } = setup({ nodeCapUsd: 1 });
    const root = await spawn(null), child = await spawn(root);
    inbox(mgr, child); // the child's mod polls, so messages wait in its inbox
    measure(child, 1);
    const r = await deliver(mgr, HUMAN, child, 'next task');
    expect(r).toMatchObject({ outcome: 'queued', detail: expect.stringContaining('held: its spend cap is reached') });
    expect(inbox(mgr, child)).toEqual([]);
    mgr.setCap(child, 2);
    expect(inbox(mgr, child).map((x) => x.id)).toEqual([r.messageId]);
    expect(ack(mgr, child, r.messageId!)).toBe(true);
    expect(messageStatus(mgr, HUMAN, r.messageId!)?.outcome).toBe('delivered');
  });

  it('lowers a spawn\'s requested cap to the config\'s', async () => {
    const { mgr, spawn } = setup({ nodeCapUsd: 2 });
    const root = await spawn(null);
    expect(mgr.registry.get(await spawn(root, 5))!.capUsd).toBe(2);
    expect(mgr.registry.get(await spawn(root, 0.5))!.capUsd).toBe(0.5);
  });
});

describe('spend cap across a restart', () => {
  it('keeps a message held for longer than the queue TTL through a restart without a drain, and delivers it once the cap is raised', async () => {
    const { mgr, spawn, measure, opts } = setup({ nodeCapUsd: 1 });
    const root = await spawn(null), child = await spawn(root);
    inbox(mgr, child);
    measure(child, 1);
    const r = await deliver(mgr, HUMAN, child, 'next task');
    expect(r.outcome).toBe('queued');
    await mgr.shutdown(); // tl stop, an app quit or a crash: no drain, so the file is not marked held
    // The message has waited 10 minutes, twice the queue TTL.
    const file = join(home, 'inbox.json'), data = JSON.parse(readFileSync(file, 'utf8'));
    expect(data.held).toBeUndefined();
    for (const i of data.items) i.msg.enqueuedAt -= 10 * 60_000;
    writeFileSync(file, JSON.stringify(data));
    const next = m = new NodeManager(opts);
    expect(inbox(next, child)).toEqual([]); // still capped: still held
    expect(messageStatus(next, HUMAN, r.messageId!)?.outcome).toBe('queued');
    next.setCap(child, 2);
    expect(inbox(next, child).map((x) => x.id)).toEqual([r.messageId]);
  });
});

describe('caps from config', () => {
  it('reads a changed config within a few seconds, not on every view', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { mgr, spawn } = setup({ nodeCapUsd: 1 });
    const root = await spawn(null);
    expect(mgr.view(root)!.budget?.node?.cap).toBe(1);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ limits: { nodeCapUsd: 3 } }));
    expect(mgr.view(root)!.budget?.node?.cap).toBe(1);
    vi.setSystemTime(Date.now() + 2500);
    expect(mgr.view(root)!.budget?.node?.cap).toBe(3);
  });

  it('caps a child of a node with its own cap at what that node has left', async () => {
    const { mgr, spawn, measure } = setup({});
    const root = await spawn(null), worker = await spawn(root, 2);
    expect(mgr.registry.get(await spawn(root))!.capUsd).toBeUndefined(); // no caps anywhere: none
    measure(worker, 0.5);
    expect(mgr.registry.get(await spawn(worker))!.capUsd).toBe(1.5);
    expect(mgr.registry.get(await spawn(worker, 1))!.capUsd).toBe(1);
  });
});

describe('tree spend cap', () => {
  it('sums the tree with its closed nodes, stops every node in it, and tells the human once', async () => {
    const { mgr, notices, spawn, measure } = setup({ treeCapUsd: 1 });
    const root = await spawn(null), c1 = await spawn(root), c2 = await spawn(root);
    measure(c1, 0.6);
    await mgr.close(c1);
    expect(mgr.view(root)!.budget).toEqual({ tree: { usd: 0.6, incomplete: false, cap: 1 } });
    const later = (await mgr.spawn({ kind: 'claude', title: 'later', cwd: home, parentId: root, afterSuccess: [c2] })).id;
    measure(c2, 0.45);
    expect(notices).toEqual([expect.objectContaining({ id: root, body: expect.stringContaining(`The tree of ${root} "root" reached its spend cap: $1.05 of $1`) })]);
    for (const id of [root, c2]) expect(mgr.capStop(id)).toContain(`its tree's spend cap is reached ($1.05 of $1); the human can raise it with tl cap ${root} <usd> --tree`);
    await expect(spawn(c2)).rejects.toThrow('gets no new work');
    mgr.setOutcome(c2, { outcome: 'succeeded', at: Date.now() }); // its dependency is met, but the cap holds its launch
    await expect.poll(() => mgr.view(later)!.status).toMatchObject({ state: 'queued', activity: expect.stringContaining("queued: its tree's spend cap is reached") });
    expect(mgr.session(later)).toBeUndefined();

    mgr.setCap(c2, 2, true); // on the root, whichever node names the tree
    expect(mgr.registry.get(root)!.treeCapUsd).toBe(2);
    expect(mgr.capStop(c2)).toBeUndefined();
    await expect.poll(() => !!mgr.session(later)).toBe(true);
    // A child never gets a cap above the tree's remaining budget.
    expect(mgr.registry.get(await spawn(root, 5))!.capUsd).toBeCloseTo(0.95);
  });
});
