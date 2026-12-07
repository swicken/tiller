import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// `tl agora-launch <dir> <prompt>`, as Agora's launcher runs it: one spawn, then exit; never past Agora's 30 s limit.
let home: string;
const argv = process.argv;
const exits: number[] = [];

async function tl(...args: string[]) {
  vi.resetModules();
  process.argv = [process.execPath, 'tl', ...args];
  await import('./cli.js');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tl-agora-launch-'));
  writeFileSync(join(home, 'admin-token'), 'admin\n');
  writeFileSync(join(home, 'port'), '7809\n');
  for (const k of ['TL_PORT', 'TL_NODE_ID', 'TL_TOKEN_FILE', 'TL_ENDPOINT']) vi.stubEnv(k, undefined);
  vi.stubEnv('TL_HOME', home);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => { exits.push(code); throw new Error(`exit ${code}`); }) as never);
});
afterEach(() => { process.argv = argv; exits.length = 0; vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

it('spawns a root Claude node in the folder on the prompt, as the human, and returns', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: { nodeId: 'n-1' } })));
  vi.stubGlobal('fetch', fetch);
  await tl('agora-launch', '--', '/work/repo', 'Fix the poll\nsecond line');
  expect(fetch.mock.calls.map(([url, init]) => [url, (init.headers as Record<string, string>)['X-TL-Node'], JSON.parse(init.body as string)])).toEqual([
    ['http://127.0.0.1:7809/api/spawn', 'human', { kind: 'claude', title: 'Fix the poll', cwd: '/work/repo', prompt: 'Fix the poll\nsecond line', agoraLaunch: true }],
  ]);
  expect(console.log).toHaveBeenCalledWith('started Fix the poll (n-1)');
  expect(exits).toEqual([]);
});

it('takes a prompt that starts with "-" after --', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: { nodeId: 'n-1' } })));
  vi.stubGlobal('fetch', fetch);
  await tl('agora-launch', '--', '/work/repo', '--fix the poll');
  expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toMatchObject({ title: '--fix the poll', prompt: '--fix the poll' });
  expect(exits).toEqual([]);
});

it('reports success once the daemon has answered, even if the timer runs out while its body is read', async () => {
  vi.useFakeTimers();
  let body!: (s: string) => void;
  const reply = { status: 200, ok: true, json: () => new Promise((r) => { body = (s) => r(JSON.parse(s)); }) } as unknown as Response;
  vi.stubGlobal('fetch', vi.fn(async () => reply));
  const run = tl('agora-launch', '--', '/work/repo', 'go');
  await vi.advanceTimersByTimeAsync(25_000);
  body(JSON.stringify({ data: { nodeId: 'n-1' } }));
  await run;
  expect(exits).toEqual([]);
  expect(console.log).toHaveBeenCalledWith('started go (n-1)');
});

it('refuses missing arguments, and gives up within 20 s when the daemon does not answer', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  await expect(tl('agora-launch', '/work/repo')).rejects.toThrow('exit 1');
  vi.useFakeTimers();
  void tl('agora-launch', '/work/repo', 'go').catch(() => {});
  await vi.advanceTimersByTimeAsync(19_000);
  expect(exits).toEqual([1]);
  await expect(vi.advanceTimersByTimeAsync(1000)).rejects.toThrow('exit 1');
  expect(exits).toEqual([1, 1]);
});
