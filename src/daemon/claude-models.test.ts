import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findClaudeModel, type ClaudeModelList } from '../shared/protocol.js';
import { claudeDiscovery, ClaudeModels, effortSupport, launchEffort, type Discovery } from './claude-models.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'tl-models-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const list: ClaudeModelList = { version: '1', checkedAt: 0, models: [
  { value: 'default', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: levels },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium'] },
  { value: 'old', resolvedModel: 'claude-old-1', supportsEffort: false },
] };

describe('effort rule', () => {
  it('finds a model by alias, resolved ID or without a context suffix, and the default for none', () => {
    expect(findClaudeModel(list, 'haiku')?.value).toBe('haiku');
    expect(findClaudeModel(list, 'claude-haiku-5-5')?.value).toBe('haiku');
    expect(findClaudeModel(list, 'claude-haiku-5-5[1m]')?.value).toBe('haiku');
    expect(findClaudeModel(list, undefined)?.value).toBe('default');
    expect(findClaudeModel(list, 'nope')).toBeUndefined();
  });

  it('reads support from the entry', () => {
    expect(effortSupport(list, 'haiku', 'low')).toBe(true);
    expect(effortSupport(list, 'haiku', 'high')).toBe(false);
    expect(effortSupport(list, 'old', 'low')).toBe(false);
    expect(effortSupport(list, 'nope', 'low')).toBeUndefined();
    expect(effortSupport(undefined, 'haiku', 'low')).toBeUndefined();
  });

  it('passes a built-in effort only when supported, and a chosen one always, warning when unsupported', () => {
    expect(launchEffort('low', true, list, 'haiku')).toEqual({ effort: 'low' });
    expect(launchEffort('high', true, list, 'haiku')).toEqual({});
    expect(launchEffort('low', true, list, 'nope')).toEqual({});
    expect(launchEffort('low', true, undefined, 'haiku')).toEqual({});
    expect(launchEffort('high', false, list, 'haiku')).toMatchObject({ effort: 'high', warning: expect.stringContaining('does not support effort high') });
    expect(launchEffort('high', false, undefined, 'haiku')).toEqual({ effort: 'high' });
    expect(launchEffort(undefined, true, list, 'haiku')).toEqual({});
  });
});

describe('ClaudeModels cache', () => {
  const models = [{ value: 'opus', resolvedModel: 'claude-opus-5-5' }];
  const fake = (version = '1'): Discovery & { calls: number } => {
    const d = { calls: 0, version: vi.fn(async () => version), handshake: vi.fn(async () => { d.calls++; return { version, models }; }) };
    return d;
  };

  it('runs the handshake once per account and version, shares concurrent checks and persists the result', async () => {
    const file = join(tmp(), 'claude-models.json'), d = fake();
    const c = new ClaudeModels(file, '/bin', d);
    const [a, b] = await Promise.all([c.refresh('/acct'), c.refresh('/acct')]);
    expect(a).toBe(b);
    expect(d.calls).toBe(1);
    await c.refresh('/acct'); // same version: the list is kept
    expect(d.calls).toBe(1);
    await c.refresh(); // another account (Claude's default home)
    expect(d.calls).toBe(2);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual(['/acct', '']);
    const reloaded = new ClaudeModels(file, '/bin', fake('2'));
    expect(reloaded.get('/acct')).toMatchObject({ version: '1', models });
    await reloaded.refresh('/acct'); // a new Claude Code version reruns it
    expect(reloaded.get('/acct')?.version).toBe('2');
  });

  it('records a failure instead of throwing, without models', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const c = new ClaudeModels(join(tmp(), 'm.json'), '/bin', { version: async () => { throw new Error('ENOENT'); }, handshake: async () => { throw new Error('no initialize reply'); } });
    expect(await c.refresh()).toMatchObject({ error: 'no initialize reply' });
    expect(c.get()?.models).toBeUndefined();
  });

  it('drops cache entries of the wrong shape when loading, and a top-level non-object entirely', () => {
    const file = join(tmp(), 'm.json');
    writeFileSync(file, JSON.stringify({
      good: { version: '1', checkedAt: 5, models: [{ value: 'opus', supportsEffort: true, supportedEffortLevels: ['low'] }] },
      failed: { checkedAt: 5, error: 'timeout' },
      notArray: { checkedAt: 5, models: { value: 'opus' } }, noCheckedAt: { models: [] }, badModel: { checkedAt: 5, models: [{ value: 3 }] }, scalar: 7,
    }));
    const c = new ClaudeModels(file, '/bin', fake());
    expect(c.get('good')).toEqual({ version: '1', checkedAt: 5, models: [{ value: 'opus', supportsEffort: true, supportedEffortLevels: ['low'] }] });
    expect(c.get('failed')).toEqual({ checkedAt: 5, error: 'timeout' });
    for (const key of ['notArray', 'noCheckedAt', 'badModel', 'scalar']) expect(c.get(key)).toBeUndefined();
    writeFileSync(file, JSON.stringify([{ checkedAt: 5 }]));
    expect(new ClaudeModels(file, '/bin', fake()).get('0')).toBeUndefined();
  });

  it('list never waits: undefined until a first check ends, which it starts in the background', async () => {
    let release!: () => void;
    const d = { version: async () => '1', handshake: () => new Promise<{ models: { value: string }[] }>((r) => { release = () => r({ models }); }) };
    const c = new ClaudeModels(join(tmp(), 'm.json'), '/bin', d);
    expect(c.list()).toBeUndefined();
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await vi.waitFor(() => expect(c.list()?.models).toEqual(models));
  });

  it('refreshes in the background only when the last check is stale', async () => {
    const d = fake(), c = new ClaudeModels(join(tmp(), 'm.json'), '/bin', d);
    await c.refresh();
    c.refreshIfStale(undefined, Date.now());
    expect(d.version).toHaveBeenCalledTimes(1);
    c.refreshIfStale(undefined, Date.now() + 11 * 60_000);
    expect(d.version).toHaveBeenCalledTimes(2);
  });
});

describe('claudeDiscovery against a fake claude', () => {
  /** A fake `claude` (node script) in its own bin directory; `reply` is what it does after reading the first stdin line. */
  function fakeBin(reply: string): { path: string; log: string } {
    const dir = tmp(), log = join(dir, 'log.json'), bin = join(dir, 'claude');
    writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  if (!buf.includes('\\n')) return;
  const first = JSON.parse(buf.split('\\n')[0]);
  fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), tl: Object.keys(process.env).filter((k) => k.startsWith('TL_')), configDir: process.env.CLAUDE_CONFIG_DIR, first, rest: buf.split('\\n').slice(1).join('') }));
  ${reply}
});
setInterval(() => {}, 1000);
`);
    chmodSync(bin, 0o755);
    return { path: `${dir}:${process.env.PATH}`, log };
  }

  it('sends only initialize, with the safeguards, and keeps only the models', async () => {
    const { path, log } = fakeBin(`console.log(JSON.stringify({ type: 'control_response', response: { request_id: first.request_id, response: {
      claude_code_version: '9.9.9', account: { email: 'someone@example.com' },
      models: [{ value: 'opus', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: ['low'], extra: 1 }] } } }));`);
    vi.stubEnv('TL_NODE_ID', 'n-test');
    expect(await claudeDiscovery.version({ path, timeoutMs: 5000 })).toBe('9.9.9');
    const r = await claudeDiscovery.handshake({ path, configDir: '/some/account', timeoutMs: 5000 });
    expect(r).toEqual({ version: '9.9.9', models: [{ value: 'opus', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: ['low'] }] });
    expect(JSON.stringify(r)).not.toContain('example.com');
    const seen = JSON.parse(readFileSync(log, 'utf8'));
    expect(seen.first).toEqual({ type: 'control_request', request_id: 'tl-models', request: { subtype: 'initialize' } });
    expect(seen.rest).toBe('');
    expect(seen.tl).toEqual([]);
    expect(seen.configDir).toBe('/some/account');
    expect(seen.argv).toEqual(expect.arrayContaining(['--bare', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']));
    expect(seen.cwd).toContain('tl-claude-models-');
  });

  it('rejects a reply without models, and times out on none', async () => {
    const empty = fakeBin(`console.log(JSON.stringify({ type: 'control_response', response: { request_id: first.request_id, response: { models: [] } } }));`);
    await expect(claudeDiscovery.handshake({ path: empty.path, timeoutMs: 5000 })).rejects.toThrow(/no models/);
    const silent = fakeBin('');
    await expect(claudeDiscovery.handshake({ path: silent.path, timeoutMs: 300 })).rejects.toThrow(/no initialize reply/);
  });

  it('stops a running handshake at shutdown: the child is killed, its directory removed and nothing saved', async () => {
    const { path, log } = fakeBin('fs.writeFileSync(' + JSON.stringify('PIDFILE') + ', String(process.pid));');
    const pidFile = join(tmp(), 'pid');
    writeFileSync(join(path.split(':')[0], 'claude'), readFileSync(join(path.split(':')[0], 'claude'), 'utf8').replace('PIDFILE', pidFile));
    const file = join(tmp(), 'm.json'), c = new ClaudeModels(file, path);
    const check = c.refresh();
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(readFileSync(pidFile, 'utf8')), cwd = JSON.parse(readFileSync(log, 'utf8')).cwd;
    c.shutdown();
    expect(await check).toMatchObject({ error: expect.stringContaining('shutting down') });
    expect(existsSync(cwd)).toBe(false);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
    expect(existsSync(file)).toBe(false);
  });

  it('spawns nothing and leaves no listener when already stopped', async () => {
    const { path, log } = fakeBin('');
    const signal = AbortSignal.abort(), exits = process.listenerCount('exit');
    await expect(claudeDiscovery.version({ path, timeoutMs: 5000, signal })).rejects.toThrow(/shutting down/);
    await expect(claudeDiscovery.handshake({ path, timeoutMs: 5000, signal })).rejects.toThrow(/shutting down/);
    expect(process.listenerCount('exit')).toBe(exits);
    expect(existsSync(log)).toBe(false);
  });

  it('rejects when claude is missing', async () => {
    await expect(claudeDiscovery.handshake({ path: tmp(), timeoutMs: 5000 })).rejects.toThrow();
    await expect(claudeDiscovery.version({ path: tmp(), timeoutMs: 5000 })).rejects.toThrow();
  });
});
