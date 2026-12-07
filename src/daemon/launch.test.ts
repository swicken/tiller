import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../shared/protocol.js';
import { codexAdapter, piAdapter } from './harness.js';
import { claudeLaunch, launchArgs, providerEnv, resolveProviderModel, projectMcpServerNames, promptPath, systemPrompt, terminalBundleFor, terminalLaunch, writeNodeFiles } from './launch.js';

describe('terminalBundleFor', () => {
  it('maps known TERM_PROGRAM values', () => {
    expect(terminalBundleFor('ghostty')).toBe('com.mitchellh.ghostty');
    expect(terminalBundleFor('iTerm.app')).toBe('com.googlecode.iterm2');
    expect(terminalBundleFor('WezTerm')).toBe('com.github.wez.wezterm');
  });
  it('returns undefined for unknown or missing values', () => {
    expect(terminalBundleFor('xterm')).toBeUndefined();
    expect(terminalBundleFor(undefined)).toBeUndefined();
  });
});

describe('launchArgs', () => {
  const base = { nodeId: 'n', nodeDir: '/tmp/n', endpoint: 'http://x', path: '', title: 't', parentId: null, home: '/nonexistent', cwd: '/nonexistent', sessionId: 's' };
  it('passes the permission mode only when set', () => {
    const i = launchArgs({ ...base, permissionMode: 'auto' }).indexOf('--permission-mode');
    expect(launchArgs({ ...base, permissionMode: 'auto' }).slice(i, i + 2)).toEqual(['--permission-mode', 'auto']);
    expect(launchArgs(base)).not.toContain('--permission-mode');
  });
  it('passes --strict-mcp-config only when inheritMcpServers is false, and always the node mcp.json', () => {
    expect(launchArgs({ ...base, inheritMcpServers: false })).toContain('--strict-mcp-config');
    expect(launchArgs({ ...base, inheritMcpServers: true })).not.toContain('--strict-mcp-config');
    expect(launchArgs(base)).not.toContain('--strict-mcp-config');
    expect(launchArgs(base)).toContain('/tmp/n/mcp.json');
  });
  it('loads the mod and its tiller-rows plugin as separate plugin dirs', () => {
    const args = launchArgs(base);
    const dirs = args.flatMap((a, i) => a === '--plugin-dir' ? [args[i + 1]] : []);
    expect(dirs).toHaveLength(2);
    expect(dirs[1]).toBe(join(dirs[0], '../mod-rows'));
  });
});

describe('Claude account environment', () => {
  let dir = '';
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  it('sets CLAUDE_CONFIG_DIR only for a Claude launch with an account dir, never from the daemon or for other harnesses', () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/daemon/own');
    dir = mkdtempSync(join(tmpdir(), 'tl-acct-env-'));
    const i = { nodeId: 'n', nodeDir: join(dir, 'n'), endpoint: 'http://x', path: '', title: 't', parentId: null, home: dir, cwd: dir, sessionId: 's', sessionDir: join(dir, 's') };
    expect(claudeLaunch({ ...i, claudeConfigDir: '/acct/work' }).env.CLAUDE_CONFIG_DIR).toBe('/acct/work');
    expect(claudeLaunch(i).env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    const withDir = { ...i, claudeConfigDir: '/acct/work' };
    expect(terminalLaunch(withDir, '/bin/sh').env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(piAdapter.launch(withDir).env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(codexAdapter.launch(withDir).env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });
});

describe('role prompts', () => {
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'tl-roles-')); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const prompt = (home: string, cwd: string, parentId: string | null, role?: Role) => systemPrompt({ nodeId: 'n', title: 't', parentId, home, cwd, role });

  it('picks orchestrator for a root, worker for a child, and honours an explicit role', () => {
    const home = tmp();
    expect(prompt(home, home, null)).toContain('You are the orchestrator');
    expect(prompt(home, home, 'p')).toContain('You are a worker');
    expect(prompt(home, home, 'p', 'orchestrator')).toContain('You are the orchestrator');
    expect(prompt(home, home, null, 'none')).not.toContain('# Role');
  });
  it('uses the built-in default until the user creates a home override, and writes no file', () => {
    const home = tmp();
    expect(promptPath(home, home, 'worker').path).toBeUndefined();
    expect(prompt(home, home, 'p')).toContain('You are a worker');
    mkdirSync(join(home, 'prompts'));
    writeFileSync(join(home, 'prompts', 'worker.md'), 'custom');
    expect(promptPath(home, home, 'worker')).toEqual({ path: join(home, 'prompts', 'worker.md'), override: false });
    expect(prompt(home, home, 'p')).toContain('# Role\ncustom'); // read fresh, not cached
  });
  it('lets a repo override beat the home file', () => {
    const home = tmp(), repo = tmp();
    mkdirSync(join(repo, '.tiller'));
    writeFileSync(join(repo, '.tiller', 'worker.md'), 'repo worker');
    expect(prompt(home, repo, 'p')).toContain('repo worker');
    expect(promptPath(home, repo, 'worker').override).toBe(true);
    expect(prompt(home, repo, null)).toContain('You are the orchestrator'); // no override for that role
  });
  it('tells only a node with a parent to report_outcome', () => {
    const home = tmp();
    expect(prompt(home, home, 'p')).toContain('call report_outcome');
    expect(prompt(home, home, null)).not.toContain('call report_outcome');
  });
  it('keeps the external-changes rule in the preamble even when a preset replaces the role', () => {
    const home = tmp();
    const preset = { name: 'x', body: 'preset body', source: 'x.md' };
    const sp = systemPrompt({ nodeId: 'n', title: 't', parentId: 'p', home, cwd: home, preset });
    expect(sp).toContain('# Role\npreset body');
    expect(sp).toContain('Never run anything that changes infrastructure');
    expect(sp).toContain('ask your parent with send');
    expect(prompt(home, home, null)).toContain('stop and ask the human first');
  });
  it('puts the role text in --append-system-prompt and stays compact', () => {
    const home = tmp();
    const args = launchArgs({ nodeId: 'n', nodeDir: '/tmp/n', endpoint: 'http://x', path: '', title: 't', parentId: null, home, cwd: home, sessionId: 's' });
    const sp = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(sp).toContain('You are the orchestrator for this repository');
    // Was 600; raised to 625 for the suggest_command sentence (docs/design/node-shell.md), which took it to 609.
    expect(sp.split(/\s+/).length).toBeLessThan(625);
  });
});

describe('task profile prompts', () => {
  const base = { nodeId: 'n', title: 't', parentId: 'p', home: '/nonexistent', cwd: '/nonexistent' };
  it('adds portable task guidance independently of coordination role and honors none', () => {
    expect(systemPrompt(base)).toContain('Implement the assigned change');
    expect(systemPrompt({ ...base, parentId: null })).toContain('Coordinate the task');
    expect(systemPrompt({ ...base, role: 'orchestrator' })).toContain('Coordinate the task');
    expect(systemPrompt({ ...base, parentId: null, role: 'worker' })).toContain('Implement the assigned change');
    expect(systemPrompt({ ...base, profile: 'mechanical' })).toContain('narrowly specified mechanical task');
    for (const profile of ['reviewer', 'explorer'] as const) {
      const prompt = systemPrompt({ ...base, profile });
      expect(prompt).toContain('read-only');
      expect(prompt).toContain('You are a worker');
      expect(prompt).not.toContain('disallowedTools');
      expect(systemPrompt({ ...base, role: 'none', profile })).not.toContain('# Task profile');
    }
  });
  it('preserves a preset body replacing default task and role guidance', () => {
    const p = systemPrompt({ ...base, profile: 'reviewer', preset: { name: 'custom', body: 'Custom behavior', source: 'x' } });
    expect(p).toContain('Custom behavior');
    expect(p).not.toContain('Review the supplied change');
  });
});

it('retains enforced reviewer preset guidance for Claude and Pi and uses the portable review profile for Codex', () => {
  const base = { nodeId: 'n', title: 't', parentId: null, home: '/nonexistent', cwd: '/nonexistent' };
  for (const harness of ['claude', 'codex', 'pi'] as const) {
    const prompt = systemPrompt({ ...base, harness });
    expect(prompt).toContain(harness !== 'codex' ? 'spawn a node with preset "reviewer"' : 'spawn a node with profile "reviewer"');
    expect(prompt).not.toContain(harness !== 'codex' ? 'spawn a node with profile "reviewer"' : 'spawn a node with preset "reviewer"');
  }
});

describe('local providers', () => {
  const omlx = { name: 'omlx', baseUrl: 'http://127.0.0.1:8000', model: 'Qwen4' };
  const bare = { name: 'bare', baseUrl: 'http://127.0.0.1:9000' };

  it('resolves <provider> to its default model and <provider>/<id> to that id; anything else is not a provider', () => {
    expect(resolveProviderModel([omlx], 'omlx')).toEqual({ provider: omlx, id: 'Qwen4' });
    expect(resolveProviderModel([omlx], 'omlx/Other/with-slash')).toEqual({ provider: omlx, id: 'Other/with-slash' });
    expect(resolveProviderModel([omlx, bare], 'bare/m')).toEqual({ provider: bare, id: 'm' });
    for (const m of ['opus', 'claude-opus-4-5', 'other/x', 'omlxx', undefined]) expect(resolveProviderModel([omlx], m)).toBeUndefined();
    expect(() => resolveProviderModel([bare], 'bare')).toThrow(/no default model/);
    expect(resolveProviderModel([{ ...omlx, name: 'Omlx' }], 'OMLX/x')).toMatchObject({ id: 'x' }); // any case, as the alias check
  });

  let dir = '';
  afterEach(() => { vi.unstubAllEnvs(); if (dir) rmSync(dir, { recursive: true, force: true }); });
  const input = () => {
    dir = mkdtempSync(join(tmpdir(), 'tl-prov-'));
    return { nodeId: 'n', nodeDir: join(dir, 'n'), endpoint: 'http://x', path: '/bin', title: 't', parentId: null, home: dir, cwd: dir, sessionId: 's', model: 'omlx', effort: 'high', claudeConfigDir: '/acct/work' };
  };
  const PROVIDER_VARS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'API_TIMEOUT_MS'];

  it('points Claude at the provider: --model is the resolved id, the account is kept, and every tier is the local model', () => {
    const i = { ...input(), provider: { name: 'omlx', baseUrl: 'http://127.0.0.1:8000', model: 'Qwen4', contextWindow: 262144 } };
    const spec = claudeLaunch(i);
    expect(spec.args.slice(spec.args.indexOf('--model'), spec.args.indexOf('--model') + 2)).toEqual(['--model', 'Qwen4']);
    expect(spec.args.slice(spec.args.indexOf('--effort'), spec.args.indexOf('--effort') + 2)).toEqual(['--effort', 'high']);
    expect(spec.env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/acct/work', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8000', ANTHROPIC_AUTH_TOKEN: 'tiller', ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: 'Qwen4', ANTHROPIC_DEFAULT_OPUS_MODEL: 'Qwen4', ANTHROPIC_DEFAULT_SONNET_MODEL: 'Qwen4', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'Qwen4',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'Qwen4', CLAUDE_CODE_SUBAGENT_MODEL: 'Qwen4', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_ATTRIBUTION_HEADER: '0', CLAUDE_CODE_AUTO_MODE_SERVER: '0', API_TIMEOUT_MS: '3000000',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '262144', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '262144',
    });
  });

  it('sets the window variables only when the window is known, and the compact window only within 100k-1M', () => {
    const p = { name: 'omlx', baseUrl: 'http://h', model: 'm' };
    expect(providerEnv(p)).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    expect(providerEnv(p)).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(providerEnv({ ...p, contextWindow: 1048576 })).toMatchObject({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' });
    expect(providerEnv({ ...p, contextWindow: 1048576 })).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(providerEnv({ ...p, contextWindow: 65536 })).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  it('drops the daemon\'s own ANTHROPIC_* variables for a provider node only', () => {
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'X-Secret: 1');
    vi.stubEnv('ANTHROPIC_BETAS', 'some-beta');
    const local = claudeLaunch({ ...input(), provider: { name: 'omlx', baseUrl: 'http://h', model: 'm' } }).env;
    expect(local).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(local).not.toHaveProperty('ANTHROPIC_BETAS');
    expect(local).toMatchObject({ ANTHROPIC_BASE_URL: 'http://h' });
    expect(claudeLaunch({ ...input(), model: 'opus' }).env).toMatchObject({ ANTHROPIC_CUSTOM_HEADERS: 'X-Secret: 1', ANTHROPIC_BETAS: 'some-beta' });
  });

  it('leaves a normal Claude launch unchanged', () => {
    const i = input();
    const spec = claudeLaunch({ ...i, model: 'opus' });
    expect(spec.args.slice(spec.args.indexOf('--model'), spec.args.indexOf('--model') + 2)).toEqual(['--model', 'opus']);
    for (const k of PROVIDER_VARS) expect(spec.env).not.toHaveProperty(k);
    expect(spec.env).not.toHaveProperty('ANTHROPIC_DEFAULT_OPUS_MODEL');
  });

  it('writes plan-mode and LSP settings only for a local model', () => {
    const d = mkdtempSync(join(tmpdir(), 'tl-prov-set-'));
    try {
      writeNodeFiles(d, { nodeId: 'n', endpoint: 'http://x', token: 't', localModel: true });
      const local = JSON.parse(readFileSync(join(d, 'settings.json'), 'utf8'));
      expect(local.useAutoModeDuringPlan).toBe(false);
      expect(local.permissions).toEqual({ allow: ['mcp__tiller'], deny: ['LSP'] });
      writeNodeFiles(d, { nodeId: 'n', endpoint: 'http://x', token: 't' });
      const normal = JSON.parse(readFileSync(join(d, 'settings.json'), 'utf8'));
      expect(normal).not.toHaveProperty('useAutoModeDuringPlan');
      expect(normal.permissions).toEqual({ allow: ['mcp__tiller'] });
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

describe('project MCP servers in a node\'s settings', () => {
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'tl-mcp-')); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const settings = (dir: string, disabledMcpServers?: string[]) => {
    writeNodeFiles(dir, { nodeId: 'n', endpoint: 'http://x', token: 't', disabledMcpServers });
    return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
  };

  it('lists the servers of a .mcp.json in the directory or above it, and writes them as disabledMcpjsonServers', () => {
    const repo = tmp();
    mkdirSync(join(repo, 'sub'));
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { echo: {}, other: {} } }));
    expect(projectMcpServerNames([join(repo, 'sub')])).toEqual(['echo', 'other']);
    expect(settings(tmp(), ['echo', 'other']).disabledMcpjsonServers).toEqual(['echo', 'other']);
  });
  it('makes the session directory a working directory through settings, never --add-dir', () => {
    const dir = tmp(), sessionDir = join(dir, 'sessions', 'r');
    writeNodeFiles(dir, { nodeId: 'n', endpoint: 'http://x', token: 't', sessionDir });
    const { permissions } = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
    expect(permissions).toEqual({ allow: ['mcp__tiller', `Edit(/${sessionDir}/**)`], additionalDirectories: [sessionDir] });
    const args = launchArgs({ nodeId: 'n', nodeDir: dir, endpoint: 'http://x', path: '', title: 't', parentId: null, home: dir, cwd: dir, sessionId: 's', sessionDir });
    expect(args).not.toContain('--add-dir');
  });
  it('writes nothing when there are no servers', () => {
    expect(settings(tmp(), undefined)).not.toHaveProperty('disabledMcpjsonServers');
    expect(settings(tmp(), [])).not.toHaveProperty('disabledMcpjsonServers');
  });
  it('ignores a missing or malformed .mcp.json', () => {
    const repo = tmp();
    expect(projectMcpServerNames([repo])).toEqual([]);
    writeFileSync(join(repo, '.mcp.json'), '{not json');
    expect(projectMcpServerNames([repo])).toEqual([]);
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: 'nope' }));
    expect(projectMcpServerNames([repo])).toEqual([]);
  });
});
