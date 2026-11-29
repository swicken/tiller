// Agora, the team bus: the only module that knows about it. It is optional, so everything here stays quiet and cheap
// unless the `agora` CLI is on PATH, its daemon answers and it is attached to a team (docs/agora.md).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { AgoraCard, AgoraClaimOutcome, AgoraLauncher, AgoraLead, AgoraNode, AgoraNow, AgoraNowRow, AgoraState } from '../shared/protocol.js';
import { disableLauncher, enableLauncher, launchDir, readLauncher, socketDir, type LaunchPaths } from './agora-launcher.js';
import { executable } from './usage.js';
import { logError } from './util.js';

/** A list whose bad entries are dropped one by one, so one odd entry cannot hide the rest. Go writes a nil slice as null. */
const entries = <T extends z.ZodType>(entry: T, max: number) => z.array(z.unknown()).max(max).nullish()
  .transform((list) => (list ?? []).flatMap((x) => { const r = entry.safeParse(x); return r.success ? [r.data as z.infer<T>] : []; }));

/** `agora status --json`. */
const Status = z.object({
  team: z.object({
    member: z.string().min(1).max(128),
    connected: z.boolean(),
    board: entries(z.object({
      id: z.string().max(512),
      alias: z.string().max(256).nullish(),
      holds: entries(z.object({ item: z.string().min(1).max(512), until: z.string().max(64) }), 1000),
      latest: z.object({ item: z.string().max(512).nullish(), at: z.string().max(64).nullish() }).nullish(),
    }), 10_000),
    channels: entries(z.object({ item: z.string().max(512), head: z.number() }), 100_000),
  }).nullish(),
  sessions: entries(z.object({
    Name: z.string().max(256), Conversation: z.string().max(256), Origin: z.string().max(256),
    NoApprovals: z.boolean(), Listening: z.boolean(), Queued: z.number().int().nonnegative(), Watched: z.boolean(), Ended: z.boolean().optional(),
  }), 10_000),
});
type Status = z.infer<typeof Status>;
const Note = z.object({ text: z.string(), by: z.string(), at: z.string() });
/**
 * `agora card --json <item>` (app.ItemCard): `needs` is the open needs only (CardFold.CardAt moves settled, approved and
 * changes-requested ones to their own lists). A malformed optional field is dropped rather than failing the card.
 */
const Card = z.object({
  needs: z.array(z.unknown()).max(10_000).nullish(),
  goal: Note.nullish().catch(undefined), status: Note.nullish().catch(undefined), newest: Note.nullish().catch(undefined),
  owner: z.string().nullish().catch(undefined), move: z.string().nullish().catch(undefined),
  holder: z.object({ id: z.string() }).nullish().catch(undefined),
  plan: z.object({ steps: entries(z.object({ text: z.string(), done: z.boolean() }), 10_000) }).nullish().catch(undefined),
  tokens: z.object({ in: z.number(), out: z.number(), cache_read: z.number(), cache_write: z.number() }).nullish().catch(undefined),
});
/** One `agora now --json` section: its rows and how many more it held back. A malformed section reads as empty. */
const section = <T extends z.ZodType>(row: T) => z.object({ rows: entries(row, 10_000), more: z.number().int().nonnegative().optional().catch(undefined) }).nullish().catch(undefined);
const NowRow = z.object({ item: z.string().min(1).max(512), kind: z.string().max(64), text: z.string(), by: z.string().max(512).nullish(), at: z.string().max(64) });
const NowSection = section(NowRow);
/** `agora now --json`, the person's digest. `names` maps session ids to aliases. */
const Now = z.object({
  member: z.string().max(128), asOf: z.string().max(64),
  needs: NowSection, landed: NowSection, stuck: NowSection, moved: NowSection,
  who: section(z.object({ member: z.string().max(128), sessions: z.number().int().nonnegative(), holds: entries(z.string().max(512), 1000) })),
  names: z.record(z.string(), z.string()).nullish().catch(undefined),
});
/** `agora link --json <item>`. */
const Link = z.object({ url: z.string().max(2048).regex(/^https?:\/\//i) });

/** An Agora work item key as Agora's record.ParseItem allows it, except that it never starts with "-" (it would read as a flag). */
const ITEM_KEY = /^[A-Za-z0-9._/#:][A-Za-z0-9._/#:-]{0,127}$/;
export const validItem = (s: string): boolean => ITEM_KEY.test(s);
export const ITEM_ERROR = 'not an Agora item key: up to 128 letters, digits and ._/#:- characters, not starting with -';

export interface ExecResult { stdout: string; stderr: string; error?: Error & { code?: unknown; killed?: boolean } }
/** `env` is added to the person's environment (agoraEnv). */
export type Exec = (file: string, args: string[], opts?: { env?: Record<string, string>; timeoutMs?: number }) => Promise<ExecResult>;
/**
 * What the monitor needs of a node: its harness session ids, whether its process is running, the item it was spawned for
 * and how Tiller's claim of it ended (NodeRecord.agoraClaim), once it has.
 */
export interface AgoraNodeRef { id: string; sessionId?: string; previousSessions?: string[]; live: boolean; item?: string; claim?: AgoraClaimOutcome; /** May take the lead: a root Claude orchestrator not started by `tl agora-launch` (NodeManager.agoraRef). */ orchestrator?: boolean }
export interface AgoraConfig { enabled: boolean | 'auto' | 'on' | 'off'; pollSeconds: number; lead?: boolean }
/**
 * Tiller's `agora lead` attempt for a node's session, persisted so a restarted daemon neither takes it again nor retries a
 * refusal. `failed` (the server could not answer: an old server, no sign-in, a timeout) is retried after LEAD_RETRY_MS.
 */
interface LeadRecord { nodeId: string; sessionId: string; outcome: 'taken' | 'refused' | 'failed'; holder?: string; at: number }

const TIMEOUT_MS = 3000;
const RECHECK_MS = 60_000;
const CARD_TTL_MS = 30_000;
/** How often the digest (`agora now --json`) is read while a UI client is connected. */
export const NOW_MS = 30_000;
/** Rows kept per digest section; the rest add to its `more`. */
const NOW_ROWS = 50;
/** At most this many items' cards, and as many links, are cached; the oldest goes first. */
const MAX_CACHED_ITEMS = 500;
/** claim and release write to the team server, so they get longer than a local read. */
const WRITE_TIMEOUT_MS = 15_000;
/** How long after Tiller first sees a live node with an item it waits for the node's session to join the bus before giving up the claim. */
export const CLAIM_WINDOW_MS = 5 * 60_000;
export const RELEASE_NOTE = 'node closed by Tiller';
export const UNAVAILABLE = 'agora unavailable';
/** Go's flag package on a flag an older agora lacks. */
const TOO_OLD = 'agora too old: needs status --json';
const UNKNOWN_FLAG = /flag provided but not defined|unknown (shorthand )?flag|unknown command/i;
const NO_TEAM = /no team configured/i;
/** `agora lead` when another session holds the lead. */
const LEAD_HELD = /^the lead is (\S+) until/;
/** A failed `agora lead` (not a refusal) is tried again after this long. */
export const LEAD_RETRY_MS = 2 * 60_000;
/** Whether the installed agora has `lead` is asked again after this long, or as soon as the agora binary changes. */
export const LEAD_RECHECK_MS = 10 * 60_000;

/** The daemon's environment for agora, without the variables that would make it act as one agent session: it must use the person's socket. */
export function agoraEnv(path: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { BUS_SESSION: _bus, CODEX_SESSION_ID: _codex, COPILOT_AGENT_SESSION_ID: _copilot, ...rest } = env;
  return { ...rest, PATH: path };
}

const execAgora = (path: string): Exec => (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, { env: { ...agoraEnv(path), ...opts.env }, timeout: opts.timeoutMs ?? TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 << 20 },
    (error, stdout, stderr) => resolve({ stdout, stderr, ...(error ? { error } : {}) }));
});

/** Set `key`, as the newest entry, dropping the oldest past MAX_CACHED_ITEMS. */
function remember<V>(map: Map<string, V>, key: string, value: V): V {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHED_ITEMS) map.delete(map.keys().next().value!);
  return value;
}

const parseJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
const firstLine = (s: string) => s.trim().split('\n')[0]?.slice(0, 200) || undefined;
/** Text teammates or agents wrote: capped, and without control characters other than newline and tab. */
// eslint-disable-next-line no-control-regex
const plain = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').slice(0, max);

/** The bus state from one `status --json` run; `status` is set only when available. */
function classify(r: ExecResult): { state: AgoraState; status?: Status } {
  if (r.error) {
    if (UNKNOWN_FLAG.test(r.stderr)) return { state: { available: false, reason: 'error', detail: TOO_OLD } };
    if (NO_TEAM.test(r.stderr)) return { state: { available: false, reason: 'no-team' } };
    const detail = r.error.killed ? 'agora status timed out' : firstLine(r.stderr) ?? r.error.message.slice(0, 200);
    return { state: { available: false, reason: 'no-daemon', ...(detail ? { detail } : {}) } };
  }
  const json = parseJson(r.stdout);
  // An agora without status --json may ignore the flag and print its text status.
  if (json === undefined) return { state: { available: false, reason: 'error', detail: TOO_OLD } };
  const parsed = Status.safeParse(json);
  if (!parsed.success) return { state: { available: false, reason: 'error', detail: 'unexpected agora status output' } };
  const team = parsed.data.team;
  if (!team) return { state: { available: false, reason: 'no-team' } };
  return { state: { available: true, member: team.member, connected: team.connected }, status: parsed.data };
}

/**
 * Each node's session on the bus. Ended sessions are skipped: after a restart or harness change a node's old session id
 * still matches one. A live node with no session on the bus gets `{onBus:false}`; the board is consulted by session id
 * only when Agora lists no session for the node at all.
 */
export function joinNodes(status: Status, nodes: AgoraNodeRef[], now: number): Map<string, AgoraNode> {
  const member = status.team!.member, board = status.team!.board ?? [], sessions = status.sessions ?? [];
  const out = new Map<string, AgoraNode>();
  for (const node of nodes) {
    const ids = [node.sessionId, ...[...node.previousSessions ?? []].reverse()].filter((s): s is string => !!s);
    if (!ids.length) continue;
    const matches = (id: string) => (s: (typeof sessions)[number]) => s.Conversation === id || s.Origin === id;
    const session = ids.map((id) => sessions.find((s) => !s.Ended && matches(id)(s))).find(Boolean);
    const listed = ids.some((id) => sessions.some(matches(id)));
    const entry = session ? board.find((b) => b.id === `${member}/${session.Origin}`) : listed ? undefined : board.find((b) => ids.some((id) => b.id === `${member}/${id}`));
    if (!session && !entry) { if (node.live) out.set(node.id, { onBus: false }); continue; }
    if (session && (session.NoApprovals || !session.Watched)) { out.set(node.id, { onBus: false }); continue; }
    const item = entry?.holds?.find((h) => Date.parse(h.until) > now)?.item;
    out.set(node.id, {
      onBus: true, alias: entry?.alias || `${member}/${session?.Name || entry?.id.split('/').at(-1)}`,
      ...(item ? { item } : {}), ...(session ? { idle: session.Listening } : {}), queued: session?.Queued ?? 0,
    });
  }
  return out;
}

/**
 * Whether the board shows one of the node's sessions holding `item` now. Its board entries are `<member>/<Origin>` for
 * each Agora session its ids match (ended ones included) and `<member>/<id>` for each of its ids.
 */
export function heldBy(status: Status, node: AgoraNodeRef, item: string, now: number): boolean {
  const member = status.team!.member, ids = [node.sessionId, ...node.previousSessions ?? []].filter((s): s is string => !!s);
  const origins = new Set(ids);
  for (const s of status.sessions ?? []) if (ids.includes(s.Conversation) || ids.includes(s.Origin)) origins.add(s.Origin);
  const entries = new Set([...origins].map((o) => `${member}/${o}`));
  return (status.team!.board ?? []).some((b) => entries.has(b.id) && !!b.holds?.some((h) => h.item === item && Date.parse(h.until) > now));
}

/** A parsed card as Tiller shows it: session ids as board aliases where known, teammates' text capped. */
function toCard(item: string, c: z.infer<typeof Card>, status: Status | undefined): AgoraCard {
  const board = status?.team?.board ?? [];
  const who = (id: string) => plain(board.find((b) => b.id === id)?.alias || id, 128);
  const note = (n: z.infer<typeof Note>, max = 2000) => ({ text: plain(n.text, max), by: who(n.by), at: plain(n.at, 64) });
  const needs = (c.needs ?? []).slice(0, 20).flatMap((n) => { const r = Note.safeParse(n); return r.success ? [note(r.data, 1000)] : []; });
  return {
    item, needs,
    ...(c.goal ? { goal: plain(c.goal.text, 2000) } : {}),
    ...(c.status ? { status: plain(c.status.text, 2000) } : {}),
    ...(c.owner ? { owner: plain(c.owner, 128) } : {}),
    ...(c.holder ? { holder: who(c.holder.id) } : {}),
    ...(c.move ? { move: plain(c.move, 32) } : {}),
    ...(c.plan ? { plan: c.plan.steps.slice(0, 50).map((s) => ({ text: plain(s.text, 500), done: s.done })) } : {}),
    ...(c.newest ? { newest: note(c.newest) } : {}),
    ...(c.tokens ? { tokens: { in: c.tokens.in, out: c.tokens.out, cacheRead: c.tokens.cache_read, cacheWrite: c.tokens.cache_write } } : {}),
  };
}

/** The digest as the bus panel shows it: rows capped and kept plain, session ids as aliases, and the live node holding each row's item. */
function toNow(n: z.infer<typeof Now>, holders: Map<string, string>): AgoraNow {
  const rows = (s: z.infer<typeof NowSection>): AgoraNowRow[] => (s?.rows ?? []).slice(0, NOW_ROWS).map((r) => {
    const node = holders.get(r.item);
    return { item: r.item, kind: plain(r.kind, 32), text: plain(r.text, 1000), ...(r.by ? { by: plain(n.names?.[r.by] || r.by, 128) } : {}), at: plain(r.at, 64), ...(node ? { node } : {}) };
  });
  const more = (s: { rows: unknown[]; more?: number } | null | undefined) => (s?.more ?? 0) + Math.max(0, (s?.rows.length ?? 0) - NOW_ROWS);
  return {
    member: plain(n.member, 128), asOf: plain(n.asOf, 64),
    needs: rows(n.needs), landed: rows(n.landed), stuck: rows(n.stuck), moved: rows(n.moved),
    who: (n.who?.rows ?? []).slice(0, NOW_ROWS).map((w) => ({ member: plain(w.member, 128), sessions: w.sessions, holds: w.holds.slice(0, 50).map((h) => plain(h, 512)) })),
    more: { needs: more(n.needs), landed: more(n.landed), stuck: more(n.stuck), moved: more(n.moved), who: more(n.who) },
  };
}

interface CardRead { needs?: number; card?: AgoraCard; error?: string }

/** What tells a cached card is stale without reading it: the item's channel head and its holder's newest post on it. */
function cardVersion(status: Status, item: string): string {
  const team = status.team!;
  const head = team.channels?.find((c) => c.item === item)?.head;
  const latest = team.board?.find((b) => b.latest?.item === item)?.latest?.at;
  return `${head ?? ''}|${latest ?? ''}`;
}

export interface AgoraOptions {
  path: string;
  config: () => AgoraConfig;
  /** Every node with harness session ids. */
  nodes: () => AgoraNodeRef[];
  onState: (state: AgoraState) => void;
  onNode: (id: string) => void;
  /** Tiller's claim of a node's item failed (refused, or Agora said why); `text` says so, for the node's parent. */
  onClaimFailed?: (id: string, text: string) => void;
  /** Tiller's one claim attempt for a node ended this way; persisting it keeps a restarted daemon from claiming again. */
  onClaim: (id: string, outcome: AgoraClaimOutcome) => void;
  /** The digest changed; only while a UI client is connected. */
  onNow?: (now: AgoraNow) => void;
  /** Where the lead attempt is persisted (LeadRecord); without it, it is kept in memory only. */
  leadFile?: string;
  /** Where launch.json, its backup and Tiller's record of the replaced command live (default: launchDir() and socketDir(), no record). */
  launch?: () => LaunchPaths;
  /** The launch command enableLauncher writes (tillerCommand). */
  launchCommand?: string[];
  exec?: Exec;
  now?: () => number;
  log?: (line: string) => void;
}

/** Polls `agora status --json`, joins its sessions to nodes and tracks open needs on their held items. */
export class AgoraMonitor {
  state: AgoraState = { available: false, reason: 'not-installed' };
  /** Whether a UI client is connected; set by the server. */
  viewers: () => boolean = () => false;
  private nodeFields = new Map<string, AgoraNode>();
  /** Card reads by item: `needs` is the full open-needs count, `card` the trimmed card; after a failed read, `error` instead. */
  private cards = new Map<string, CardRead & { version: string; at: number }>();
  /** Each item's `agora link`: its url, or none for 30 s after a failed read; pruned with the cards and cleared when the bus state changes. */
  private links = new Map<string, { url?: string; at: number }>();
  /** `agora card` and `agora link` runs in flight, by item, so concurrent requests share one. */
  private cardReads = new Map<string, Promise<CardRead>>();
  private linkReads = new Map<string, Promise<void>>();
  /** The last available status. */
  private status?: Status;
  /** Per node with an item and no claim outcome yet: when Tiller first saw it live off the bus. */
  private claims = new Map<string, number>();
  /** The last digest read, and when it was read; cleared while unavailable. */
  private digest?: AgoraNow;
  private lastNow?: number;
  private nowError?: string;
  /** The digest read in flight, so a refresh and a poll share one `agora now`; resolves to whether onNow was told. */
  private nowRead?: Promise<boolean>;
  /** Whether the installed agora has `lead`: asked once per availability, again after LEAD_RECHECK_MS or when the binary changes (`key`). */
  private leadCheck?: { supported: boolean; at: number; key: string };
  private leadRecord?: LeadRecord;
  private lastPoll?: number;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private stopped = true;
  private readonly exec: Exec;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private opts: AgoraOptions) {
    this.exec = opts.exec ?? execAgora(opts.path);
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? console.log;
    if (opts.leadFile) try { this.leadRecord = JSON.parse(readFileSync(opts.leadFile, 'utf8')) as LeadRecord; } catch { /* none yet */ }
  }

  /** The node's Agora fields, for its view. */
  node(id: string): AgoraNode | undefined { return this.nodeFields.get(id); }

  start(): void { this.stopped = false; this.schedule(0); }
  stop(): void { this.stopped = true; clearTimeout(this.timer); }
  /** A UI client connected: poll now unless the last poll is recent enough. */
  wake(): void { if (!this.stopped && (this.lastPoll === undefined || this.now() - this.lastPoll >= this.interval())) this.schedule(0); }

  /** Available: every pollSeconds while a UI client is connected or a node is live. Otherwise a slow re-check, only while a UI client is connected. */
  private interval(): number { return this.state.available ? Math.max(1, this.opts.config().pollSeconds) * 1000 : RECHECK_MS; }
  private wanted(): boolean { return this.lastPoll === undefined || this.viewers() || (this.state.available && this.opts.nodes().some((n) => n.live)); }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.poll().catch(logError).finally(() => { if (!this.stopped) this.schedule(this.interval()); }); }, ms);
    this.timer.unref();
  }

  /** One poll, if one is wanted now; concurrent calls share it. */
  poll(): Promise<void> {
    if (!this.wanted()) return Promise.resolve();
    return this.polling ??= this.pollOnce().finally(() => { this.polling = undefined; });
  }

  private async pollOnce(): Promise<void> {
    const now = this.now();
    this.lastPoll = now;
    const off = this.off(), file = this.file();
    let { state, status }: { state: AgoraState; status?: Status } = off ? { state: { available: false, reason: 'disabled' } }
      : !file ? { state: { available: false, reason: 'not-installed' } }
      : classify(await this.exec(file, ['status', '--json']));
    const nodes = status ? this.opts.nodes() : [];
    const fields = status ? joinNodes(status, nodes, now) : new Map<string, AgoraNode>();
    if (state.available && file) {
      const lead = await this.leadStep(file, nodes, fields);
      state = { ...state, ...this.launcher(), ...(lead ? { lead } : {}) };
    }
    this.setState(state);
    this.status = status;
    if (status && file) await this.addNeeds(file, status, fields, new Set(nodes.filter((n) => n.live).map((n) => n.id)), now);
    else { this.cards.clear(); this.links.clear(); }
    this.setNodes(fields);
    if (status && file) await this.claimItems(file, status, nodes, now);
    if (status && file && this.viewers() && (this.lastNow === undefined || now - this.lastNow >= NOW_MS)) await this.sharedNow(file);
  }

  private paths(): LaunchPaths { return this.opts.launch?.() ?? { dir: launchDir(), old: socketDir() }; }

  /** The launcher fields of the bus state: whose it is, and for Tiller's, the command it holds and whether its tl is gone. */
  private launcher(): { launcher: AgoraLauncher; launcherCommand?: string[]; launcherMissing?: true } {
    const { launcher, command } = readLauncher(this.paths());
    return { launcher, ...(command ? { launcherCommand: command, ...(existsSync(command[3]!) ? {} : { launcherMissing: true as const }) } : {}) };
  }

  /**
   * Read the digest, `agora now --json`, as the person. Never with `--seen`: only the person reading it marks it seen.
   * onNow hears of it only when it changed (asOf aside); returns whether it did. A failed read keeps the last digest and
   * is logged once.
   */
  private async readNow(file: string): Promise<boolean> {
    this.lastNow = this.now();
    const r = await this.exec(file, ['now', '--json']);
    const parsed = r.error ? undefined : Now.safeParse(parseJson(r.stdout));
    if (!parsed?.success) {
      const error = r.error ? plain(firstLine(r.stderr) ?? (r.error.killed ? 'agora now timed out' : r.error.message), 200) : 'unexpected agora now output';
      if (error !== this.nowError) this.log(`agora: could not read the digest: ${error}`);
      this.nowError = error;
      return false;
    }
    this.nowError = undefined;
    const live = new Set(this.opts.nodes().filter((n) => n.live).map((n) => n.id)), holders = new Map<string, string>();
    for (const [id, f] of this.nodeFields) if (f.onBus && f.item && live.has(id) && !holders.has(f.item)) holders.set(f.item, id);
    const next = toNow(parsed.data, holders), prev = this.digest;
    this.digest = next;
    if (prev && JSON.stringify({ ...prev, asOf: '' }) === JSON.stringify({ ...next, asOf: '' })) return false;
    this.opts.onNow?.(next);
    return true;
  }

  /** readNow, shared with any read already in flight. */
  private sharedNow(file: string): Promise<boolean> {
    return this.nowRead ??= this.readNow(file).finally(() => { this.nowRead = undefined; });
  }

  /**
   * A UI client asked for the digest: read it now, sharing a read in flight. Returns the digest for that client only
   * when onNow did not just send it to everyone; undefined too while Agora is unavailable or disabled, or before a read
   * succeeds.
   */
  async refreshNow(): Promise<AgoraNow | undefined> {
    const file = this.file();
    if (!this.state.available || !file) return undefined;
    return await this.sharedNow(file) ? undefined : this.digest;
  }

  /**
   * Make Tiller Agora's launcher (enable) or give it back. Runs only while Agora is available; enable keeps the replaced
   * launch.json as a backup, and disable refuses a launch.json Tiller did not write.
   */
  setLauncher(enable: boolean): { ok: boolean; launcher?: AgoraLauncher; error?: string } {
    if (!this.state.available || !this.file()) return { ok: false, error: UNAVAILABLE };
    const paths = this.paths();
    try {
      if (!enable) disableLauncher(paths);
      else if (this.opts.launchCommand) enableLauncher(paths, this.opts.launchCommand);
      else throw new Error('no launch command');
    } catch (e) { return { ok: false, launcher: this.launcher().launcher, error: (e as Error).message }; }
    const fields = this.launcher();
    this.log(`agora: launcher is ${fields.launcher} (${paths.dir}); Agora reads it when its daemon restarts`);
    if (this.state.available) {
      const { launcher: _l, launcherCommand: _c, launcherMissing: _m, ...rest } = this.state;
      this.setState({ ...rest, ...fields });
    }
    return { ok: true, launcher: fields.launcher };
  }

  private saveLead(rec: LeadRecord | undefined): undefined | LeadRecord {
    this.leadRecord = rec;
    const path = this.opts.leadFile;
    if (path) {
      if (!rec) rmSync(path, { force: true });
      else { writeFileSync(`${path}.tmp`, JSON.stringify(rec), { mode: 0o600 }); renameSync(`${path}.tmp`, path); }
    }
    return rec;
  }

  /**
   * With `agora.lead` on: the member's lead (ADR 0033). The first live orchestrator node on the bus (AgoraNodeRef.orchestrator)
   * runs `agora lead` once for its session; the attempt is persisted, so it is neither repeated after a restart nor
   * retried after a refusal. A failure that is not a refusal is retried after LEAD_RETRY_MS. The lead is given back when
   * the node's session changes (restart, handoff; it takes it again with the new one on a later poll), when its process
   * exits without a close, and when `agora.lead` turns off. Marks the lead node's fields; returns the state's `lead`, or
   * undefined when the flag is off.
   */
  private async leadStep(file: string, nodes: AgoraNodeRef[], fields: Map<string, AgoraNode>): Promise<AgoraLead | undefined> {
    let rec = this.leadRecord;
    if (!this.opts.config().lead) {
      if (rec?.outcome === 'taken') await this.leadRelease(file, rec);
      if (rec) this.saveLead(undefined);
      return undefined;
    }
    if (!await this.hasLead(file)) return { supported: false };
    const holder = rec && nodes.find((n) => n.id === rec!.nodeId);
    if (rec && !holder) rec = this.saveLead(undefined); // closed while the daemon was down; its session ended with it
    else if (rec && (holder!.sessionId !== rec.sessionId || !holder!.live)) {
      if (rec.outcome === 'taken') await this.leadRelease(file, rec);
      rec = this.saveLead(undefined);
    }
    if (rec?.outcome === 'failed' && this.now() - rec.at >= LEAD_RETRY_MS) rec = undefined;
    if (!rec) {
      const c = nodes.find((n) => n.orchestrator && n.live && n.sessionId && fields.get(n.id)?.onBus);
      if (c) rec = await this.takeLead(file, c, fields);
    }
    const f = rec?.outcome === 'taken' ? fields.get(rec.nodeId) : undefined;
    if (f?.onBus) fields.set(rec!.nodeId, { ...f, lead: true });
    return { supported: true, ...(rec?.holder ? { holder: rec.holder } : {}), ...(rec?.outcome === 'taken' ? { nodeId: rec.nodeId } : {}) };
  }

  /** Whether the installed agora has `lead` (`agora lead --who`), asked again after LEAD_RECHECK_MS or once the agora binary changes. */
  private async hasLead(file: string): Promise<boolean> {
    let key = file;
    try { key += `@${statSync(file).mtimeMs}`; } catch { /* gone: the run below says so */ }
    const prev = this.leadCheck;
    if (prev?.key === key && this.now() - prev.at < LEAD_RECHECK_MS) return prev.supported;
    const r = await this.exec(file, ['lead', '--who']);
    const supported = !(r.error && UNKNOWN_FLAG.test(`${r.stderr}\n${r.stdout}`));
    if (!supported && prev?.supported !== false) this.log('agora: this agora has no lead command');
    this.leadCheck = { supported, at: this.now(), key };
    return supported;
  }

  private async takeLead(file: string, node: AgoraNodeRef, fields: Map<string, AgoraNode>): Promise<LeadRecord> {
    const r = await this.exec(file, ['lead'], { env: { BUS_SESSION: node.sessionId! }, timeoutMs: WRITE_TIMEOUT_MS });
    const base = { nodeId: node.id, sessionId: node.sessionId!, at: this.now() };
    if (!r.error) {
      const f = fields.get(node.id);
      this.log(`agora: ${node.id} is the lead`);
      return this.saveLead({ ...base, outcome: 'taken', ...(f?.onBus ? { holder: f.alias } : {}) })!;
    }
    // Another session holding the lead is an answer; anything else (an old server, no sign-in, a timeout) may pass.
    const held = LEAD_HELD.exec(r.stdout.trim());
    const said = plain(firstLine(r.stdout) ?? firstLine(r.stderr) ?? (r.error.killed ? 'agora lead timed out' : r.error.message), 200);
    this.log(`agora: ${node.id} could not take the lead: ${said}; ${held ? 'not retrying' : `retrying in ${LEAD_RETRY_MS / 60_000} min`}`);
    return this.saveLead({ ...base, outcome: held ? 'refused' : 'failed', ...(held ? { holder: plain(held[1]!, 128) } : {}) })!;
  }

  private async leadRelease(file: string, rec: LeadRecord): Promise<void> {
    const r = await this.exec(file, ['lead', '--release'], { env: { BUS_SESSION: rec.sessionId }, timeoutMs: WRITE_TIMEOUT_MS });
    this.log(r.error ? `agora: could not release the lead for ${rec.nodeId}: ${plain(firstLine(r.stderr) ?? r.error.message, 200)}` : `agora: released the lead for ${rec.nodeId}`);
  }

  /** A node closed: if it holds the lead, release it (only while Agora is available) and forget the attempt. */
  async releaseLead(nodeId: string): Promise<void> {
    const rec = this.leadRecord, file = this.file();
    if (rec?.nodeId !== nodeId) return;
    this.saveLead(undefined);
    if (rec.outcome === 'taken' && this.state.available && file) await this.leadRelease(file, rec);
    if (this.state.available && this.state.lead) this.setState({ ...this.state, lead: { supported: true } });
  }

  private off(): boolean { const { enabled } = this.opts.config(); return enabled === false || enabled === 'off'; }
  private file(): string | undefined { return this.off() ? undefined : executable('agora', this.opts.path); }

  /**
   * Claim each live node's item once, for its session, once that session is on the bus: `BUS_SESSION=<session> agora
   * claim -- <item>`. A node already holding it is left alone; one whose session has not joined within CLAIM_WINDOW_MS is
   * given up. A failed claim is not retried: onClaimFailed tells the node's parent. Each outcome goes to onClaim, and a
   * node with one (`claim`) is skipped.
   */
  private async claimItems(file: string, status: Status, nodes: AgoraNodeRef[], now: number): Promise<void> {
    const ids = new Set(nodes.map((n) => n.id));
    for (const id of this.claims.keys()) if (!ids.has(id)) this.claims.delete(id);
    const done = (id: string, outcome: AgoraClaimOutcome) => { this.claims.delete(id); this.opts.onClaim(id, outcome); };
    await Promise.all(nodes.map(async (n) => {
      if (!n.item || !n.live || !n.sessionId || n.claim) return;
      if (!validItem(n.item)) { done(n.id, 'gave-up'); return; }
      if (heldBy(status, n, n.item, now)) { done(n.id, 'claimed'); return; }
      if (!this.nodeFields.get(n.id)?.onBus) {
        const seen = this.claims.get(n.id);
        if (seen === undefined) this.claims.set(n.id, now);
        else if (now - seen >= CLAIM_WINDOW_MS) { done(n.id, 'gave-up'); this.log(`agora: ${n.id}'s session did not join the bus; not claiming ${n.item}`); }
        return;
      }
      // The node may have closed or exited while this poll read the bus.
      const current = this.opts.nodes().find((c) => c.id === n.id);
      if (!current?.live || current.claim || current.sessionId !== n.sessionId) return;
      const r = await this.exec(file, ['claim', '--', n.item], { env: { BUS_SESSION: n.sessionId }, timeoutMs: WRITE_TIMEOUT_MS });
      if (!r.error) { done(n.id, 'claimed'); this.log(`agora: claimed ${n.item} for ${n.id}`); return; }
      done(n.id, 'refused');
      // claim prints "held by <session> until <time>" on stdout when another session holds the item.
      const said = plain(firstLine(r.stdout) ?? firstLine(r.stderr) ?? (r.error.killed ? 'agora claim timed out' : r.error.message), 200);
      this.log(`agora: could not claim ${n.item} for ${n.id}: ${said}`);
      this.opts.onClaimFailed?.(n.id, `Tiller could not claim ${n.item} on the bus for ${n.id}: ${/^held by /.test(said) ? `it is ${said}` : said}. Tiller will not retry.`);
    }));
  }

  /**
   * A node closed: release its item if one of its sessions still holds it (a fresh status read decides). Nothing runs
   * while Agora is unavailable or disabled, or for an item the node does not hold.
   */
  async release(node: AgoraNodeRef): Promise<void> {
    this.claims.delete(node.id);
    const { item, sessionId } = node, file = this.file();
    if (!item || !sessionId || !validItem(item) || !this.state.available || !file) return;
    const { status } = classify(await this.exec(file, ['status', '--json']));
    if (!status || !heldBy(status, node, item, this.now())) return;
    // A plain release by the holder needs a note; agora posts it as the item's status before letting go.
    const r = await this.exec(file, ['release', '--note', RELEASE_NOTE, '--', item], { env: { BUS_SESSION: sessionId }, timeoutMs: WRITE_TIMEOUT_MS });
    this.log(r.error ? `agora: could not release ${item} for ${node.id}: ${plain(firstLine(r.stderr) ?? firstLine(r.stdout) ?? r.error.message, 200)}` : `agora: released ${item} for ${node.id}`);
  }

  /**
   * One item's card for a UI client, with its address from `agora link --json`. A read, failed or not, is reused while
   * the item's version holds and for 30 s; a failed link is not retried for 30 s.
   */
  async card(item: string): Promise<{ card?: AgoraCard; error?: string }> {
    const file = this.file();
    if (!this.state.available || !file) return { error: UNAVAILABLE };
    if (!validItem(item)) return { error: ITEM_ERROR };
    const now = this.now(), version = this.status ? cardVersion(this.status, item) : '';
    const cached = this.cards.get(item), link = this.links.get(item);
    const [read] = await Promise.all([
      cached && cached.version === version && now - cached.at < CARD_TTL_MS ? cached
        : this.readCard(file, item, this.status).then((r) => remember(this.cards, item, { ...r, version, at: now })),
      link && (link.url || now - link.at < CARD_TTL_MS) ? undefined : this.readLink(file, item, now),
    ]);
    if (!read.card) return { error: read.error ?? 'agora card failed' };
    const address = this.links.get(item)?.url;
    return { card: { ...read.card, ...(address ? { link: address } : {}) } };
  }

  private readLink(file: string, item: string, now: number): Promise<void> {
    let p = this.linkReads.get(item);
    // link takes no "--"; validItem keeps the key from reading as a flag.
    if (!p) this.linkReads.set(item, p = this.exec(file, ['link', '--json', item]).then((r) => {
      const url = r.error ? undefined : Link.safeParse(parseJson(r.stdout));
      remember(this.links, item, { at: now, ...(url?.success ? { url: url.data.url } : {}) });
    }).finally(() => this.linkReads.delete(item)));
    return p;
  }

  /** One `agora card` run per item at a time: concurrent callers share it. */
  private readCard(file: string, item: string, status: Status | undefined): Promise<CardRead> {
    let p = this.cardReads.get(item);
    if (!p) this.cardReads.set(item, p = this.execCard(file, item, status).finally(() => this.cardReads.delete(item)));
    return p;
  }

  private async execCard(file: string, item: string, status: Status | undefined): Promise<CardRead> {
    // `--` ends the flags, so an item key that starts with "-" is not read as one.
    const r = await this.exec(file, ['card', '--json', '--', item]);
    if (r.error) return { error: plain(firstLine(r.stderr) ?? (r.error.killed ? 'agora card timed out' : r.error.message), 200) };
    const c = Card.safeParse(parseJson(r.stdout));
    if (!c.success) return { error: 'unexpected agora card output' };
    return { needs: c.data.needs?.length ?? 0, card: toCard(item, c.data, status) };
  }

  private setState(next: AgoraState): void {
    const prev = this.state;
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    this.state = next;
    // launcher and lead changes are told to the UI, but are not a new bus connection.
    const moved = prev.available && next.available ? prev.member !== next.member || prev.connected !== next.connected : true;
    if (moved) {
      this.links.clear();
      this.log(next.available ? `agora: on the bus as ${next.member}${next.connected ? '' : ' (not connected)'}` : `agora: unavailable (${next.reason}${next.detail ? `: ${next.detail}` : ''})`);
    }
    if (!next.available) { this.digest = undefined; this.lastNow = undefined; this.leadCheck = undefined; }
    this.opts.onState(this.state);
  }

  /** Open needs on each item a live node holds, read from its card when its version moved or its cache is 30 s old. */
  private async addNeeds(file: string, status: Status, fields: Map<string, AgoraNode>, live: Set<string>, now: number): Promise<void> {
    const items = new Set<string>();
    for (const [id, f] of fields) if (f.onBus && f.item && live.has(id)) items.add(f.item);
    // A card no live node holds stays only while it is fresh: a UI client may have asked for it.
    for (const [item, c] of this.cards) if (!items.has(item) && now - c.at >= CARD_TTL_MS) this.cards.delete(item);
    for (const [item, l] of this.links) if (!this.cards.has(item) && now - l.at >= CARD_TTL_MS) this.links.delete(item);
    await Promise.all([...items].map(async (item) => {
      const version = cardVersion(status, item), cached = this.cards.get(item);
      if (cached && cached.version === version && now - cached.at < CARD_TTL_MS) return;
      remember(this.cards, item, { ...await this.readCard(file, item, status), version, at: now }); // a failed read leaves needs out until it is retried
    }));
    for (const [id, f] of fields) {
      const needs = f.onBus && f.item && live.has(id) ? this.cards.get(f.item)?.needs : undefined;
      if (needs !== undefined && f.onBus) fields.set(id, { ...f, needs });
    }
  }

  /** Replace the node fields, telling onNode only about the nodes whose fields changed. */
  private setNodes(next: Map<string, AgoraNode>): void {
    const prev = this.nodeFields;
    this.nodeFields = next;
    for (const id of new Set([...prev.keys(), ...next.keys()])) {
      if (JSON.stringify(prev.get(id)) !== JSON.stringify(next.get(id))) this.opts.onNode(id);
    }
  }
}
