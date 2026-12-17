// The models each Claude account can use, from Claude Code's SDK `initialize` control request: the same list the Agent
// SDK's supportedModels() reads. The handshake sends no user message, so no model is called. Cached in
// <home>/claude-models.json by account (its CLAUDE_CONFIG_DIR, '' for Claude's default home) and Claude Code version.
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findClaudeModel as findModel, type ClaudeModelInfo, type ClaudeModelList, type ProviderModelInfo, type ProviderModelList } from '../shared/protocol.js';
import { buildChildEnv } from './pty.js';

/** signal: aborting it stops the child at once (ClaudeModels.shutdown). */
export interface DiscoverInput { path: string; configDir?: string; timeoutMs: number; signal?: AbortSignal }
export interface Discovery {
  /** `claude --version`'s version; rejects when claude is missing or fails. */
  version(i: DiscoverInput): Promise<string>;
  /** The handshake's models and version; rejects on a timeout, an early exit or a reply without models. */
  handshake(i: DiscoverInput): Promise<{ version?: string; models: ClaudeModelInfo[] }>;
}

/** The cache, in the daemon's home. */
export const CLAUDE_MODELS_FILE = 'claude-models.json';
const TIMEOUT_MS = 20_000;
/** How long a check (version, then the handshake only when the version changed) is reused before the next one. */
const RECHECK_MS = 10 * 60_000;

/**
 * The child's environment: the daemon's own CLAUDE* variables go (buildChildEnv), and so does every TL_* variable, so the
 * tiller mod inside the child never acts as a node.
 */
function discoveryEnv(i: DiscoverInput): Record<string, string> {
  const env = buildChildEnv({ PATH: i.path, ...(i.configDir ? { CLAUDE_CONFIG_DIR: i.configDir } : {}) });
  for (const k of Object.keys(env)) if (k.startsWith('TL_')) delete env[k];
  return env;
}

const ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--bare', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];

/** Only the fields tiller uses, so nothing else from the reply (its `account` field above all) is kept. */
function modelInfo(m: unknown): ClaudeModelInfo | undefined {
  if (!m || typeof m !== 'object' || typeof (m as { value?: unknown }).value !== 'string') return undefined;
  const o = m as Record<string, unknown>, str = (k: string) => (typeof o[k] === 'string' ? { [k]: o[k] as string } : {});
  return {
    value: o.value as string, ...str('resolvedModel'), ...str('displayName'), ...str('description'),
    ...(typeof o.supportsEffort === 'boolean' ? { supportsEffort: o.supportsEffort } : {}),
    ...(Array.isArray(o.supportedEffortLevels) ? { supportedEffortLevels: o.supportedEffortLevels.filter((l): l is string => typeof l === 'string') } : {}),
  };
}

const STOPPED = 'stopped: the daemon is shutting down';

export const claudeDiscovery: Discovery = {
  version: (i) => new Promise((resolve, reject) => {
    if (i.signal?.aborted) return reject(new Error(STOPPED));
    execFile('claude', ['--version'], { env: discoveryEnv(i), timeout: i.timeoutMs, maxBuffer: 65_536, signal: i.signal }, (err, stdout) => {
      const v = /^\s*(\S+)/.exec(stdout)?.[1];
      if (err || !v) reject(err ?? new Error('claude --version printed nothing')); else resolve(v);
    });
  }),
  handshake: (i) => new Promise((resolve, reject) => {
    if (i.signal?.aborted) return reject(new Error(STOPPED)); // before anything is spawned or listened for
    const cwd = mkdtempSync(join(tmpdir(), 'tl-claude-models-')); // an empty directory: no project settings or CLAUDE.md
    const child = spawn('claude', ARGS, { cwd, env: discoveryEnv(i), stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', err = '', done = false;
    // Every way out stops the child and removes its directory, the daemon exiting included.
    const finish = (e: Error | undefined, value?: { version?: string; models: ClaudeModelInfo[] }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      i.signal?.removeEventListener('abort', aborted);
      process.off('exit', aborted);
      child.kill('SIGTERM');
      rmSync(cwd, { recursive: true, force: true });
      if (e) reject(e); else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error(`no initialize reply within ${i.timeoutMs / 1000}s`)), i.timeoutMs);
    const aborted = () => finish(new Error(STOPPED));
    i.signal?.addEventListener('abort', aborted);
    process.once('exit', aborted);
    child.on('error', (e) => finish(e));
    child.on('exit', (code) => finish(new Error(`claude exited (${code}) before its initialize reply${err.trim() ? `: ${err.trim().slice(0, 300)}` : ''}`)));
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const line of lines) {
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        if (m?.type !== 'control_response' || m.response?.request_id !== 'tl-models') continue;
        const r = m.response.response ?? m.response, models = Array.isArray(r?.models) ? r.models.map(modelInfo).filter(Boolean) : undefined;
        if (!models?.length) return finish(new Error(m.response.error ? `initialize failed: ${String(m.response.error).slice(0, 300)}` : 'the initialize reply has no models'));
        return finish(undefined, { ...(typeof r.claude_code_version === 'string' ? { version: r.claude_code_version } : {}), models });
      }
    });
    child.stdin.on('error', () => { /* the exit handler reports it */ });
    // The only thing written: no user message follows, so no model is called.
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'tl-models', request: { subtype: 'initialize' } })}\n`);
  }),
};

/** Whether discovery says `model` supports `effort`; undefined when there is no list or the model is not in it. */
export function effortSupport(list: ClaudeModelList | undefined, model: string | undefined, effort: string): boolean | undefined {
  const m = findModel(list, model);
  if (!m) return undefined;
  if (m.supportsEffort === false) return false;
  return m.supportedEffortLevels ? m.supportedEffortLevels.includes(effort) : m.supportsEffort;
}

/** Whether a provider's discovered model takes `effort`; undefined when the model or its efforts are unknown. */
export const providerEffortSupport = (m: ProviderModelInfo | undefined, effort: string): boolean | undefined => m?.reasoningEfforts?.includes(effort);

/**
 * The --effort a Claude node launches with. A built-in default (SETTINGS_PROFILE_DEFAULTS) goes only when discovery says the
 * model supports it, since an unsupported --effort can break the launch. One the user or agent chose (spawn, preset or
 * config) goes as given, with a warning when discovery says the model does not support it.
 */
export function launchEffort(effort: string | undefined, builtin: boolean, support: boolean | undefined, model: string | undefined): { effort?: string; warning?: string } {
  if (!effort) return {};
  if (builtin) return support ? { effort } : {};
  return support === false ? { effort, warning: `discovery reports that model ${model ?? 'default'} does not support effort ${effort}; passing it anyway, since it was set explicitly (spawn argument, preset or config)` } : { effort };
}

/** A cached entry as written by refresh, else undefined: the file is the daemon's, but may be hand-edited or from another version. */
function validList(v: unknown): ClaudeModelList | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.checkedAt !== 'number' || !Number.isFinite(o.checkedAt)) return undefined;
  if (o.models !== undefined && !Array.isArray(o.models)) return undefined;
  const models = (o.models as unknown[] | undefined)?.map(modelInfo);
  if (models?.some((m) => !m)) return undefined;
  return { checkedAt: o.checkedAt, ...(typeof o.version === 'string' ? { version: o.version } : {}), ...(models ? { models: models as ClaudeModelInfo[] } : {}), ...(typeof o.error === 'string' ? { error: o.error } : {}) };
}

export class ClaudeModels {
  private cache: Record<string, ClaudeModelList> = {};
  private loaded = false;
  private inflight = new Map<string, Promise<ClaudeModelList>>();
  private readonly stop = new AbortController();

  constructor(private readonly file: string, private readonly path: string, private readonly discovery: Discovery = claudeDiscovery, private readonly timeoutMs = TIMEOUT_MS) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.file, 'utf8')); } catch { return; } // none yet, or unreadable: discover again
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    for (const [key, entry] of Object.entries(data)) {
      const list = validList(entry);
      if (list) this.cache[key] = list;
    }
  }

  /** Stop every running check (its child is killed and its directory removed); nothing is saved after. */
  shutdown(): void {
    this.stop.abort();
  }

  /** The cached list for an account (undefined configDir: Claude's default home), whatever its age. */
  get(configDir?: string): ClaudeModelList | undefined {
    this.load();
    return this.cache[configDir ?? ''];
  }

  /**
   * Check the account now: rerun the handshake when the Claude Code version differs from the cached one or there is no
   * list, else keep the list. Concurrent callers share one check. A failure is recorded as the account's entry; it never throws.
   */
  refresh(configDir?: string): Promise<ClaudeModelList> {
    const key = configDir ?? '';
    const running = this.inflight.get(key);
    if (running) return running;
    const i = { path: this.path, configDir, timeoutMs: this.timeoutMs, signal: this.stop.signal };
    const check = (async (): Promise<ClaudeModelList> => {
      const prev = this.get(configDir);
      let version: string | undefined;
      try { version = await this.discovery.version(i); } catch { /* the handshake reports why */ }
      if (version && prev?.models && prev.version === version) return { ...prev, checkedAt: Date.now() };
      try {
        const r = await this.discovery.handshake(i);
        return { version: r.version ?? version, models: r.models, checkedAt: Date.now() };
      } catch (e) {
        return { ...(version ? { version } : {}), error: (e as Error).message, checkedAt: Date.now() };
      }
    })().then((entry) => {
      if (this.stop.signal.aborted) return entry;
      this.cache[key] = entry;
      try { writeFileSync(this.file, `${JSON.stringify(this.cache, null, 2)}\n`); } catch (e) { console.error(`tiller: could not save ${this.file}: ${(e as Error).message}`); }
      if (entry.error) console.error(`tiller: Claude model discovery for ${configDir ?? 'the default Claude home'} failed: ${entry.error}`);
      return entry;
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, check);
    return check;
  }

  /** Refresh in the background when the account's last check is older than RECHECK_MS (or there is none). */
  refreshIfStale(configDir?: string, now = Date.now()): void {
    const prev = this.get(configDir);
    if (!this.stop.signal.aborted && !this.inflight.has(configDir ?? '') && (!prev || now - prev.checkedAt >= RECHECK_MS)) void this.refresh(configDir);
  }

  /** The cached list without waiting (undefined until a first check ends), starting a background check when it is stale or missing. */
  list(configDir?: string): ClaudeModelList | undefined {
    this.refreshIfStale(configDir);
    return this.get(configDir);
  }
}

/** The provider cache, in the daemon's home, keyed by base URL. */
export const PROVIDER_MODELS_FILE = 'provider-models.json';
const PROVIDER_TIMEOUT_MS = 3_000;

/** A status or list entry's fields tiller uses; undefined without a string id. */
function providerModel(m: unknown): ProviderModelInfo | undefined {
  if (!m || typeof m !== 'object' || typeof (m as { id?: unknown }).id !== 'string') return undefined;
  // The server's names, or this daemon's own cache's.
  const o = m as Record<string, unknown>, window = o.max_context_window ?? o.contextWindow;
  // oMLX's reasoning_efforts: null means the model has no effort setting and [] that oMLX did not detect which. The
  // cache's reasoningEfforts is already decided: [] means none.
  const efforts = Object.hasOwn(o, 'reasoning_efforts')
    ? (o.reasoning_efforts === null ? [] : Array.isArray(o.reasoning_efforts) && o.reasoning_efforts.length ? o.reasoning_efforts : undefined)
    : o.reasoningEfforts;
  return {
    id: o.id as string,
    ...(typeof window === 'number' && Number.isInteger(window) && window > 0 ? { contextWindow: window } : {}),
    ...(Array.isArray(efforts) ? { reasoningEfforts: efforts.filter((e): e is string => typeof e === 'string') } : {}),
    ...(typeof o.loaded === 'boolean' ? { loaded: o.loaded } : {}),
  };
}

const modelArray = (list: unknown) => (Array.isArray(list) ? list.map(providerModel).filter((m): m is ProviderModelInfo => !!m) : undefined);

/** GET a JSON body, or reject with why. */
async function getJson(url: string, timeoutMs: number, signal: AbortSignal): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  try { return await r.json(); } catch { throw new Error(`${url}: the reply is not JSON`); }
}

/**
 * A provider's models: GET <baseUrl>/v1/models/status (oMLX: id, window, efforts, loaded), else GET <baseUrl>/v1/models
 * (OpenAI shape: ids only). Rejects when neither gives a model list.
 */
export async function discoverProvider(baseUrl: string, timeoutMs: number, signal: AbortSignal): Promise<ProviderModelInfo[]> {
  const base = baseUrl.replace(/\/+$/, '');
  let why: string;
  try {
    const models = modelArray((await getJson(`${base}/v1/models/status`, timeoutMs, signal) as { models?: unknown } | null)?.models);
    if (models) return models;
    why = `${base}/v1/models/status has no models list`;
  } catch (e) { why = (e as Error).message; }
  if (signal.aborted) throw new Error(STOPPED);
  try {
    const models = modelArray((await getJson(`${base}/v1/models`, timeoutMs, signal) as { data?: unknown } | null)?.data);
    if (models) return models;
    throw new Error(`${base}/v1/models has no data list`);
  } catch (e) { throw new Error(signal.aborted ? STOPPED : `${why}; ${(e as Error).message}`); }
}

/** A cached provider entry as written by refresh, else undefined. */
function validProviderList(v: unknown): ProviderModelList | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.checkedAt !== 'number' || !Number.isFinite(o.checkedAt)) return undefined;
  if (o.models !== undefined && !Array.isArray(o.models)) return undefined;
  const models = modelArray(o.models);
  return { checkedAt: o.checkedAt, ...(models ? { models } : {}), ...(typeof o.error === 'string' ? { error: o.error } : {}) };
}

/** Each provider's discovered models, by base URL: cached, refreshed in the background when stale, never awaited by a launch. */
export class ProviderModels {
  private cache: Record<string, ProviderModelList> = {};
  private loaded = false;
  private inflight = new Map<string, Promise<ProviderModelList>>();
  private readonly stop = new AbortController();

  constructor(private readonly file: string, private readonly discover = discoverProvider, private readonly timeoutMs = PROVIDER_TIMEOUT_MS) {}

  /** Stop every running check; nothing is saved after. */
  shutdown(): void {
    this.stop.abort();
  }

  /** The cached list for a provider, whatever its age. */
  get(baseUrl: string): ProviderModelList | undefined {
    if (!this.loaded) {
      this.loaded = true;
      let data: unknown;
      try { data = JSON.parse(readFileSync(this.file, 'utf8')); } catch { /* none yet, or unreadable: discover again */ }
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [key, entry] of Object.entries(data)) {
          const list = validProviderList(entry);
          if (list) this.cache[key] = list;
        }
      }
    }
    return this.cache[baseUrl];
  }

  /** Check the provider now; concurrent callers share one check. A failure is recorded as its entry; it never throws. */
  refresh(baseUrl: string): Promise<ProviderModelList> {
    const running = this.inflight.get(baseUrl);
    if (running) return running;
    const check = this.discover(baseUrl, this.timeoutMs, this.stop.signal).then(
      (models): ProviderModelList => ({ models, checkedAt: Date.now() }),
      (e): ProviderModelList => ({ error: (e as Error).message, checkedAt: Date.now() }),
    ).then((entry) => {
      if (this.stop.signal.aborted) return entry;
      this.get(baseUrl); // load the file first, so this save keeps the other providers' entries
      this.cache[baseUrl] = entry;
      try { writeFileSync(this.file, `${JSON.stringify(this.cache, null, 2)}\n`); } catch (e) { console.error(`tiller: could not save ${this.file}: ${(e as Error).message}`); }
      if (entry.error) console.error(`tiller: model discovery for provider ${baseUrl} failed: ${entry.error}`);
      return entry;
    }).finally(() => this.inflight.delete(baseUrl));
    this.inflight.set(baseUrl, check);
    return check;
  }

  /** The cached list without waiting, starting a background check when it is older than RECHECK_MS or missing. */
  list(baseUrl: string, now = Date.now()): ProviderModelList | undefined {
    const prev = this.get(baseUrl);
    if (!this.stop.signal.aborted && !this.inflight.has(baseUrl) && (!prev || now - prev.checkedAt >= RECHECK_MS)) void this.refresh(baseUrl);
    return prev;
  }
}
