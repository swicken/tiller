// Agora, the team bus: the only module that knows about it. It is optional, so everything here stays quiet and cheap
// unless the `agora` CLI is on PATH, its daemon answers and it is attached to a team (docs/agora.md).
import { execFile } from 'node:child_process';
import { z } from 'zod';
import type { AgoraNode, AgoraState } from '../shared/protocol.js';
import { executable } from './usage.js';
import { logError } from './util.js';

/** `agora status --json`. Go writes nil slices as null, hence nullish lists. */
const Status = z.object({
  team: z.object({
    member: z.string().min(1).max(128),
    connected: z.boolean(),
    board: z.array(z.object({
      id: z.string().max(512),
      alias: z.string().min(1).max(256).nullish(),
      holds: z.array(z.object({ item: z.string().min(1).max(512), until: z.string().max(64) })).max(256).nullish(),
      latest: z.object({ item: z.string().max(512).nullish(), at: z.string().max(64).nullish() }).nullish(),
    })).max(2000).nullish(),
    channels: z.array(z.object({ item: z.string().max(512), head: z.number() })).max(20_000).nullish(),
  }).nullish(),
  sessions: z.array(z.object({
    Name: z.string().max(256), Conversation: z.string().max(256), Origin: z.string().max(256),
    NoApprovals: z.boolean(), Listening: z.boolean(), Queued: z.number().int().nonnegative(), Watched: z.boolean(),
  })).max(2000).nullish(),
});
type Status = z.infer<typeof Status>;
/** `agora card --json <item>`: `needs` is the open needs only (CardFold.CardAt moves settled, approved and changes-requested ones to their own lists). */
const Card = z.object({ needs: z.array(z.unknown()).max(10_000).nullish() });

export interface ExecResult { stdout: string; stderr: string; error?: Error & { code?: unknown; killed?: boolean } }
export type Exec = (file: string, args: string[]) => Promise<ExecResult>;
/** What the monitor needs of a node: its harness session ids, and whether its process is running. */
export interface AgoraNodeRef { id: string; sessionId?: string; previousSessions?: string[]; live: boolean }
export interface AgoraConfig { enabled: boolean | 'auto'; pollSeconds: number }

const TIMEOUT_MS = 3000;
const RECHECK_MS = 60_000;
const CARD_TTL_MS = 30_000;
const CARD_UNSUPPORTED_MS = 10 * 60_000;
/** Go's flag package on a flag an older agora lacks. */
const TOO_OLD = 'agora too old: needs status --json';
const UNKNOWN_FLAG = /flag provided but not defined|unknown (shorthand )?flag|unknown command/i;
const NO_TEAM = /no team configured/i;

const execAgora = (path: string): Exec => (file, args) => new Promise((resolve) => {
  execFile(file, args, { env: { ...process.env, PATH: path }, timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 << 20 },
    (error, stdout, stderr) => resolve({ stdout, stderr, ...(error ? { error } : {}) }));
});

const parseJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
const firstLine = (s: string) => s.trim().split('\n')[0]?.slice(0, 200) || undefined;

/** AgoraState before `at` is stamped. */
type BusState = Extract<AgoraState, { available: false }> | { available: true; member: string; connected: boolean };

/** The bus state from one `status --json` run; `status` is set only when available. */
function classify(r: ExecResult): { state: BusState; status?: Status } {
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

/** Each node's session on the bus. Nodes found on neither the sessions list nor the board get `{onBus:false}` while live. */
export function joinNodes(status: Status, nodes: AgoraNodeRef[], now: number): Map<string, AgoraNode> {
  const member = status.team!.member, board = status.team!.board ?? [], sessions = status.sessions ?? [];
  const out = new Map<string, AgoraNode>();
  for (const node of nodes) {
    const ids = [node.sessionId, ...[...node.previousSessions ?? []].reverse()].filter((s): s is string => !!s);
    if (!ids.length) continue;
    const session = ids.map((id) => sessions.find((s) => s.Conversation === id || s.Origin === id)).find(Boolean);
    const entry = board.find((b) => b.id === `${member}/${session?.Origin}`) ?? (session ? undefined : board.find((b) => ids.some((id) => b.id === `${member}/${id}`)));
    if (!session && !entry) { if (node.live) out.set(node.id, { onBus: false }); continue; }
    if (session && (session.NoApprovals || !session.Watched)) { out.set(node.id, { onBus: false }); continue; }
    const item = entry?.holds?.find((h) => Date.parse(h.until) > now)?.item;
    out.set(node.id, {
      onBus: true, alias: entry?.alias ?? `${member}/${session?.Name || entry?.id.split('/').at(-1)}`,
      ...(item ? { item } : {}), idle: session?.Listening ?? false, queued: session?.Queued ?? 0,
    });
  }
  return out;
}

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
  private cards = new Map<string, { version: string; at: number; needs?: number }>();
  private cardsUnsupportedAt?: number;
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
    const { enabled } = this.opts.config();
    const file = enabled === false ? undefined : executable('agora', this.opts.path);
    const { state, status }: { state: BusState; status?: Status } = enabled === false ? { state: { available: false, reason: 'disabled' } }
      : !file ? { state: { available: false, reason: 'not-installed' } }
      : classify(await this.exec(file, ['status', '--json']));
    this.setState(state, now);
    const nodes = status ? this.opts.nodes() : [];
    const fields = status ? joinNodes(status, nodes, now) : new Map<string, AgoraNode>();
    if (status && file) await this.addNeeds(file, status, fields, new Set(nodes.filter((n) => n.live).map((n) => n.id)), now);
    else this.cards.clear();
    this.setNodes(fields);
  }

  private setState(next: BusState, now: number): void {
    const prev = this.state;
    const same = prev.available && next.available ? prev.member === next.member && prev.connected === next.connected
      : !prev.available && !next.available && prev.reason === next.reason && prev.detail === next.detail;
    if (same) return;
    this.state = next.available ? { ...next, at: now } : next;
    this.log(next.available ? `agora: on the bus as ${next.member}${next.connected ? '' : ' (not connected)'}` : `agora: unavailable (${next.reason}${next.detail ? `: ${next.detail}` : ''})`);
    this.opts.onState(this.state);
  }

  /** Open needs on each item a live node holds, read from its card when its version moved or its cache is 30 s old. */
  private async addNeeds(file: string, status: Status, fields: Map<string, AgoraNode>, live: Set<string>, now: number): Promise<void> {
    const items = new Set<string>();
    for (const [id, f] of fields) if (f.onBus && f.item && live.has(id)) items.add(f.item);
    for (const item of this.cards.keys()) if (!items.has(item)) this.cards.delete(item);
    const unsupported = () => this.cardsUnsupportedAt !== undefined && now - this.cardsUnsupportedAt < CARD_UNSUPPORTED_MS;
    if (!unsupported()) {
      await Promise.all([...items].map(async (item) => {
        const version = cardVersion(status, item), cached = this.cards.get(item);
        if (cached && cached.version === version && now - cached.at < CARD_TTL_MS) return;
        const r = await this.exec(file, ['card', '--json', item]);
        if (r.error && UNKNOWN_FLAG.test(r.stderr)) { this.cardsUnsupportedAt = now; return; }
        const card = r.error ? undefined : Card.safeParse(parseJson(r.stdout));
        this.cards.set(item, { version, at: now, needs: card?.success ? card.data.needs?.length ?? 0 : undefined }); // a failed read leaves needs out until it is retried
      }));
    }
    if (unsupported()) this.cards.clear();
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
