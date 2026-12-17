// Pull request and CI status for nodes' branches, read with the `gh` CLI. Strictly read-only: nothing here writes to GitHub.
// A node's branch counts only when it has an upstream on a GitHub remote; results are cached per remote branch, so every
// node on one task branch shares one `gh` call.
import { execFile } from 'node:child_process';
import { z } from 'zod';
import type { PrCheck, PrStatus } from '../shared/protocol.js';
import { logError } from './util.js';
import * as wt from './worktree.js';

export interface ExecResult { stdout: string; stderr: string; error?: Error & { code?: unknown } }
export type Exec = (file: string, args: string[], cwd: string) => Promise<ExecResult>;
/** What PR status needs of a node: the directory to run git and gh in, and its branch when it is fixed (a worktree's). */
export interface PrNodeRef { id: string; dir: string; branch?: string }
export interface PrConfig { enabled: boolean; pollMinutes: number }

const GH_TIMEOUT_MS = 20_000;
/** A turn ending re-reads a branch at most this often, so a burst of turns on one branch costs one call. */
export const MIN_AGE_MS = 60_000;
/** The failing-checks message carries at most this many checks, each with at most this much log. */
export const MAX_CHECKS = 5;
export const LOG_LINES = 40;
export const LOG_CHARS = 3000;
const FIELDS = 'number,url,title,state,isDraft,reviewDecision,statusCheckRollup,headRefName';

const execGh = (path: string): Exec => (file, args, cwd) => new Promise((resolve) => {
  execFile(file, args, { cwd, env: { ...process.env, PATH: path, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }, timeout: GH_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 16 << 20 },
    (error, stdout, stderr) => resolve({ stdout, stderr, ...(error ? { error } : {}) }));
});

const Check = z.union([
  z.object({ __typename: z.literal('CheckRun'), name: z.string(), status: z.string(), conclusion: z.string().nullish(), detailsUrl: z.string().nullish() }),
  z.object({ __typename: z.literal('StatusContext'), context: z.string(), state: z.string(), targetUrl: z.string().nullish() }),
]);
const Pr = z.object({
  number: z.number(), url: z.string(), title: z.string(), state: z.string(), isDraft: z.boolean(), headRefName: z.string(),
  reviewDecision: z.string().nullish(), statusCheckRollup: z.array(z.unknown()).nullish(),
});
const FAILED = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'];
const REVIEW: Record<string, PrStatus['review']> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' };

/** One check's state; checks of a kind gh adds later are skipped. */
function checkState(raw: unknown): { check: PrCheck; state: 'passing' | 'failing' | 'pending' } | undefined {
  const r = Check.safeParse(raw);
  if (!r.success) return undefined;
  const c = r.data;
  if (c.__typename === 'CheckRun') {
    const state = c.status !== 'COMPLETED' ? 'pending' : FAILED.includes(c.conclusion ?? '') ? 'failing' : 'passing';
    return { check: { name: c.name, ...(c.detailsUrl ? { url: c.detailsUrl } : {}) }, state };
  }
  const state = ['PENDING', 'EXPECTED'].includes(c.state) ? 'pending' : FAILED.includes(c.state) ? 'failing' : 'passing';
  return { check: { name: c.context, ...(c.targetUrl ? { url: c.targetUrl } : {}) }, state };
}

/** `gh pr list --json` output (newest first) as the status of its newest PR; null when the branch has none, undefined when the output is not what gh prints. */
export function parsePrList(stdout: string, at: number): PrStatus | null | undefined {
  let data: unknown;
  try { data = JSON.parse(stdout); } catch { return undefined; }
  if (!Array.isArray(data)) return undefined;
  if (!data.length) return null;
  const r = Pr.safeParse(data[0]);
  if (!r.success) return undefined;
  const p = r.data;
  const checks = (p.statusCheckRollup ?? []).map(checkState).filter((c) => !!c);
  const failing = checks.filter((c) => c.state === 'failing').map((c) => c.check);
  const state = p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : p.isDraft ? 'draft' : 'open';
  const review = REVIEW[p.reviewDecision ?? ''];
  return {
    number: p.number, url: p.url, title: p.title, branch: p.headRefName, state,
    checks: failing.length ? 'failing' : checks.some((c) => c.state === 'pending') ? 'pending' : checks.length ? 'passing' : 'none',
    ...(failing.length ? { failing } : {}), ...(review ? { review } : {}), at,
  };
}

/** Colour codes, as escape bytes or as gh prints them in its logs, in caret notation (`^[[31m`). */
// eslint-disable-next-line no-control-regex
const ANSI = /(?:\x1b|\^\[)\[[0-9;]*[A-Za-z]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

/**
 * The useful end of `gh run view --log-failed` output: the job and step columns, timestamps and colour codes removed, cut
 * after the last `##[error]` line (what follows is the runner's cleanup), blank runs collapsed, then the last LOG_LINES
 * lines and LOG_CHARS characters.
 */
export function trimLog(raw: string): string {
  let lines = raw.split('\n').map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, '')).map((l) => l.replace(TIMESTAMP, '').replace(ANSI, '').replace(CONTROL, '').trimEnd());
  const lastError = lines.findLastIndex((l) => l.includes('##[error]'));
  if (lastError >= 0) lines = lines.slice(0, lastError + 1);
  lines = lines.filter((l, i) => l || lines[i - 1]);
  while (lines.length && !lines.at(-1)) lines.pop();
  const text = lines.slice(-LOG_LINES).join('\n');
  return text.length > LOG_CHARS ? text.slice(-LOG_CHARS) : text;
}

/** The message that asks a node to fix its PR's failing checks, with each check's log tail (or why it is missing). */
export function failingMessage(pr: PrStatus, logs: (string | undefined)[]): string {
  const checks = (pr.failing ?? []).slice(0, MAX_CHECKS).map((c, i) => {
    const log = logs[i];
    return `- ${c.name}${c.url ? `: ${c.url}` : ''}\n${log ? `  Log tail:\n\`\`\`\n${log}\n\`\`\`` : '  (no log available; open the link)'}`;
  });
  const more = (pr.failing?.length ?? 0) - checks.length;
  return [
    `CI checks are failing on PR #${pr.number} (${pr.url}), branch ${pr.branch}. Please find the cause, fix it on that branch and commit.`,
    '',
    ...checks,
    ...(more > 0 ? [`- and ${more} more; see the PR`] : []),
  ].join('\n');
}

/** A GitHub Actions job's id from a check's details link. */
const jobId = (url?: string) => url?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1];
const isGitHub = (url: string) => /^(https:\/\/|ssh:\/\/git@|git@)github\.com[:/]/.test(url);

interface Entry { dir: string; branch: string; status?: PrStatus | null; at?: number; reading?: Promise<void>; /** The last failed read's reason, so a repeat is not logged again. */ error?: string }

export interface PrOptions {
  path: string;
  config: () => PrConfig;
  nodes: () => PrNodeRef[];
  /** A node's shown status changed. */
  onNode: (id: string) => void;
  exec?: Exec;
  git?: (cwd: string, args: string[]) => Promise<string>;
  now?: () => number;
  log?: (line: string) => void;
}

/** Polls PR status for nodes' branches: on a timer, when a node's turn ends, and when the human asks. */
export class PrMonitor {
  /** By `<remote url> <remote branch>`. */
  private entries = new Map<string, Entry>();
  /** Each node's entry key; absent when its branch has no GitHub upstream. */
  private keys = new Map<string, string>();
  /** Set while gh cannot be used (not installed, not logged in); logged once each time it changes. */
  private problem?: string;
  private timer?: NodeJS.Timeout;
  private stopped = true;
  private readonly exec: Exec;
  private readonly git: (cwd: string, args: string[]) => Promise<string>;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private opts: PrOptions) {
    this.exec = opts.exec ?? execGh(opts.path);
    this.git = opts.git ?? ((cwd, args) => wt.git(cwd, args));
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? console.log;
  }

  /** The node's PR, when its branch has one and PR status is on. */
  status(id: string): PrStatus | undefined {
    const key = this.keys.get(id);
    return (key && this.entries.get(key)?.status) || undefined;
  }

  start(): void { this.stopped = false; this.schedule(0); }
  stop(): void { this.stopped = true; clearTimeout(this.timer); }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.refresh(undefined, true).catch(logError).finally(() => {
        if (!this.stopped) this.schedule(Math.max(0.5, this.opts.config().pollMinutes) * 60_000);
      });
    }, ms);
    this.timer.unref();
  }

  /**
   * Re-read the branches of `ids` (default: every node). Without `force`, a branch read in the last MIN_AGE_MS is not read
   * again. Never throws for a node: a git or gh failure keeps that branch's last status.
   */
  async refresh(ids?: string[], force = false): Promise<void> {
    const shown = new Map<string, string>();
    const nodes = this.opts.nodes().filter((n) => !ids || ids.includes(n.id));
    // A re-read with the same answer is not news: `at` alone changing does not re-emit the node.
    const snapshot = (id: string) => { const { at: _, ...s } = this.status(id) ?? { at: 0 }; return JSON.stringify(s); };
    for (const n of nodes) shown.set(n.id, snapshot(n.id));
    if (!this.opts.config().enabled) {
      this.entries.clear();
      this.keys.clear();
    } else {
      for (const n of nodes) {
        const key = await this.keyOf(n).catch(() => undefined);
        if (key) this.keys.set(n.id, key);
        else this.keys.delete(n.id);
      }
      const wanted = new Set(nodes.map((n) => this.keys.get(n.id)).filter((k): k is string => !!k));
      for (const key of wanted) {
        const e = this.entries.get(key)!;
        if (force || e.at === undefined || this.now() - e.at >= MIN_AGE_MS) await (e.reading ??= this.read(e).finally(() => { e.reading = undefined; }));
      }
      // Forget branches no node shows any more.
      const used = new Set(this.keys.values());
      for (const key of this.entries.keys()) if (!used.has(key)) this.entries.delete(key);
    }
    for (const n of nodes) if (snapshot(n.id) !== shown.get(n.id)) this.opts.onNode(n.id);
  }

  /** A node's turn ended: re-read its branch unless it was read in the last MIN_AGE_MS. Only once started (the daemon, not tests). */
  turnEnded(id: string): void { if (!this.stopped) this.refresh([id]).catch(logError); }

  /** Forget a closed node. */
  drop(id: string): void { this.keys.delete(id); }

  /** The node's branch's entry key, creating the entry; undefined when the branch has no upstream on a GitHub remote. */
  private async keyOf(n: PrNodeRef): Promise<string | undefined> {
    const branch = n.branch ?? (await this.git(n.dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    if (!branch) return undefined;
    const [remote, remoteBranch] = (await this.git(n.dir, ['for-each-ref', '--format=%(upstream:remotename)%09%(upstream:lstrip=3)', `refs/heads/${branch}`])).trim().split('\t');
    if (!remote || !remoteBranch) return undefined;
    const url = (await this.git(n.dir, ['remote', 'get-url', remote])).trim();
    if (!isGitHub(url)) return undefined;
    const key = `${url} ${remoteBranch}`;
    if (!this.entries.has(key)) this.entries.set(key, { dir: n.dir, branch: remoteBranch });
    return key;
  }

  private async read(e: Entry): Promise<void> {
    const r = await this.exec('gh', ['pr', 'list', '--head', e.branch, '--state', 'all', '--limit', '1', '--json', FIELDS], e.dir);
    const problem = r.error && this.ghProblem(r);
    if (problem !== this.problem) this.log(problem ? `pr status: off until gh works: ${problem}` : 'pr status: gh works again');
    this.problem = problem;
    if (problem) {
      for (const x of this.entries.values()) { x.status = undefined; x.at = undefined; }
      return;
    }
    const status = r.error ? undefined : parsePrList(r.stdout, this.now());
    if (status === undefined) {
      const error = (r.stderr.trim().split('\n')[0] || r.error?.message || 'unexpected gh output').slice(0, 200);
      if (error !== e.error) this.log(`pr status: could not read the PR for ${e.branch}: ${error}`);
      e.error = error;
      return; // keeps the last status; the next poll asks again
    }
    e.error = undefined;
    e.status = status;
    e.at = this.now();
  }

  /** Why gh cannot be used at all, as opposed to a failed read of one branch. */
  private ghProblem(r: ExecResult): string | undefined {
    if (r.error?.code === 'ENOENT') return 'gh is not installed (or not on the daemon\'s PATH)';
    if (/gh auth login|not logged in|authentication/i.test(r.stderr)) return 'gh is not logged in (run gh auth login)';
    return undefined;
  }

  /**
   * The message asking a node to fix its PR's failing checks, with the tail of each failed GitHub Actions job's log
   * (`gh run view --job <id> --log-failed`). Re-reads the PR first, so it reflects what GitHub shows now.
   */
  async failingChecksMessage(id: string): Promise<string> {
    await this.refresh([id], true);
    const pr = this.status(id), key = this.keys.get(id);
    if (!pr || !key) throw new Error('no pull request found for this node\'s branch');
    if (pr.checks !== 'failing' || !pr.failing?.length) throw new Error(`PR #${pr.number} has no failing checks`);
    const dir = this.entries.get(key)!.dir;
    const logs = await Promise.all(pr.failing.slice(0, MAX_CHECKS).map(async (c) => {
      const job = jobId(c.url);
      if (!job) return undefined;
      const r = await this.exec('gh', ['run', 'view', '--job', job, '--log-failed'], dir);
      return r.error ? undefined : trimLog(r.stdout) || undefined;
    }));
    return failingMessage(pr, logs);
  }
}
