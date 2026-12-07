import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findClaudeModel, type ClaudeModelList } from '../shared/protocol.js';
import { claudeDiscovery, ClaudeModels, discoverProvider, effortSupport, launchEffort, providerEffortSupport, ProviderModels, type Discovery } from './claude-models.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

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
    const go = (effort: string | undefined, builtin: boolean, l: ClaudeModelList | undefined, model: string) => launchEffort(effort, builtin, effort ? effortSupport(l, model, effort) : undefined, model);
    expect(go('low', true, list, 'haiku')).toEqual({ effort: 'low' });
    expect(go('high', true, list, 'haiku')).toEqual({});
    expect(go('low', true, list, 'nope')).toEqual({});
    expect(go('low', true, undefined, 'haiku')).toEqual({});
    expect(go('high', false, list, 'haiku')).toMatchObject({ effort: 'high', warning: expect.stringContaining('does not support effort high') });
    expect(go('high', false, undefined, 'haiku')).toEqual({ effort: 'high' });
    expect(go(undefined, true, list, 'haiku')).toEqual({});
  });

  it('reads a provider model\'s support from its reasoning efforts', () => {
    expect(providerEffortSupport({ id: 'q', reasoningEfforts: ['low', 'high'] }, 'high')).toBe(true);
    expect(providerEffortSupport({ id: 'q', reasoningEfforts: ['low', 'high'] }, 'medium')).toBe(false);
    expect(providerEffortSupport({ id: 'q', reasoningEfforts: [] }, 'low')).toBe(false); // the model has no effort setting
    expect(providerEffortSupport({ id: 'q' }, 'low')).toBeUndefined();
    expect(providerEffortSupport(undefined, 'low')).toBeUndefined();
  });
});

describe('provider discovery against a fake server', () => {
  /** A local HTTP server answering each path with routes[path] (a JSON value, a raw string, or 'hang'). */
  async function serve(routes: Record<string, unknown>): Promise<{ url: string; hits: string[]; close: () => void }> {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      const r = routes[req.url!];
      if (r === 'hang') return;
      if (r === undefined) return void res.writeHead(404).end('{}');
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(typeof r === 'string' ? r : JSON.stringify(r));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const close = () => { server.closeAllConnections(); server.close(); };
    closers.push(close);
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, close };
  }
  const closers: (() => void)[] = [];
  afterEach(() => { for (const c of closers.splice(0)) c(); });
  const signal = () => new AbortController().signal;

  it('reads ids, windows, efforts and load state from /v1/models/status', async () => {
    const s = await serve({ '/v1/models/status': { models: [
      { id: 'Qwen4', loaded: true, max_context_window: 1048576, reasoning_efforts: ['low', 'high', 'xhigh'], model_type: 'llm' },
      { id: 'plain', loaded: false, max_context_window: null, reasoning_efforts: null },
      { id: 'undetected', reasoning_efforts: [] }, { name: 'no id' },
    ] } });
    expect(await discoverProvider(`${s.url}/`, 2000, signal())).toEqual([
      { id: 'Qwen4', loaded: true, contextWindow: 1048576, reasoningEfforts: ['low', 'high', 'xhigh'] },
      { id: 'plain', loaded: false, reasoningEfforts: [] },
      { id: 'undetected' },
    ]);
    expect(s.hits).toEqual(['/v1/models/status']);
  });

  it('falls back to /v1/models when the status endpoint is missing or malformed', async () => {
    const missing = await serve({ '/v1/models': { object: 'list', data: [{ id: 'a' }, { id: 'b' }] } });
    expect(await discoverProvider(missing.url, 2000, signal())).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(missing.hits).toEqual(['/v1/models/status', '/v1/models']);
    const malformed = await serve({ '/v1/models/status': 'not json{', '/v1/models': { data: [{ id: 'a' }] } });
    expect(await discoverProvider(malformed.url, 2000, signal())).toEqual([{ id: 'a' }]);
  });

  it('rejects with both reasons when neither endpoint gives models, and on a timeout', async () => {
    const bad = await serve({ '/v1/models/status': 'not json{', '/v1/models': { data: 'nope' } });
    await expect(discoverProvider(bad.url, 2000, signal())).rejects.toThrow(/status: the reply is not JSON; .*has no data list/);
    const slow = await serve({ '/v1/models/status': 'hang', '/v1/models': 'hang' });
    const started = Date.now();
    await expect(discoverProvider(slow.url, 200, signal())).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('caches by base URL, records a failure and never throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await serve({ '/v1/models/status': { models: [{ id: 'm', max_context_window: 65536 }, { id: 'none', reasoning_efforts: null }] } });
    const file = join(tmp(), 'provider-models.json'), p = new ProviderModels(file);
    const models = [{ id: 'm', contextWindow: 65536 }, { id: 'none', reasoningEfforts: [] }];
    expect(p.list(s.url)).toBeUndefined(); // never waits: the first check runs in the background
    await vi.waitFor(() => expect(p.get(s.url)?.models).toEqual(models));
    expect(await p.refresh('http://127.0.0.1:1')).toMatchObject({ error: expect.any(String) });
    const reloaded = new ProviderModels(file);
    expect(reloaded.get(s.url)?.models).toEqual(models); // "no effort setting" stays so, not unknown
    expect(reloaded.get('http://127.0.0.1:1')?.error).toBeTruthy();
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
