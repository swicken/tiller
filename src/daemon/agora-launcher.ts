// Agora's launch.json: which command Agora runs to start an agent for "agents on" and Assign (docs/agora.md#launcher).
// Agora keeps it in its state or socket folder (launchDir) and reads it only when its daemon starts; `command` gets the
// folder and prompt appended. Agora's daemon rewrites the whole file, with the command it started with, whenever the
// person toggles "agents on" or wake, so Tiller keeps the command it replaced in its own home as well as beside the file.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgoraLauncher } from '../shared/protocol.js';

export const LAUNCH_FILE = 'launch.json';
/** The launch.json Tiller replaced, kept beside it while launch.json holds Tiller's command. */
export const BACKUP_FILE = 'launch.json.tiller-backup';
/** The argument that marks a launch command as Tiller's. */
const MARK = 'agora-launch';

/**
 * Where the launcher lives: `dir`, the folder whose launch.json Agora reads; `saved`, Tiller's own record of the command it
 * replaced (in TL_HOME), so restoring never depends on Agora's folder; `old`, the socket folder, where a backup made
 * before Agora moved launch.json to its state folder (ADR 0084, which copies only its state files) may still sit.
 */
export interface LaunchPaths { dir: string; saved?: string; old?: string }
/** Tiller's record: the command launch.json held before Tiller's (null for none) and the command Tiller wrote. */
interface Saved { command: unknown[] | null; written: string[] }

/** Agora's socket folder, as its daemon.DefaultPath places the socket: BUS_SOCKET's folder, else $XDG_RUNTIME_DIR/bus, else <tmp>/bus-<uid>. */
export function socketDir(env: NodeJS.ProcessEnv = process.env, ignoreBusSocket = false): string {
  if (env.BUS_SOCKET && !ignoreBusSocket) return dirname(env.BUS_SOCKET);
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'bus');
  return join(env.TMPDIR || tmpdir(), `bus-${process.getuid?.() ?? 0}`);
}

/**
 * The folder whose launch.json Agora's daemon reads. An agora with durable state (ADR 0084) keeps it in its state folder:
 * $BUS_STATE_DIR, else for the default socket <user config>/agora, else (a dev daemon's BUS_SOCKET) the socket folder. That
 * folder counts as in use once it holds team.json, the daemon's `state.lock` or its `state-copied` mark; otherwise, as
 * with an older agora, it is the socket folder.
 */
export function launchDir(env: NodeJS.ProcessEnv = process.env): string {
  const sockets = socketDir(env), home = env.HOME || homedir();
  const config = process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME || join(home, '.config');
  const state = env.BUS_STATE_DIR || (sockets === socketDir(env, true) ? join(config, 'agora') : sockets);
  return ['team.json', 'state.lock', 'state-copied'].some((f) => existsSync(join(state, f))) ? state : sockets;
}

/**
 * The launch command Tiller writes: `tl agora-launch --`, with this daemon's home and PATH, since Agora runs it with its
 * own environment. The `--` keeps a prompt that starts with "-" from reading as a flag.
 */
export const tillerCommand = (tl: string, home: string, path: string): string[] => ['/usr/bin/env', `TL_HOME=${home}`, `PATH=${path}`, tl, MARK, '--'];

type Doc = Record<string, unknown> & { command?: unknown };

const parse = (raw: string): Doc | null => {
  try { const d = JSON.parse(raw); return d && typeof d === 'object' && !Array.isArray(d) ? d : null; } catch { return null; }
};

/** A JSON object file; undefined when absent, null when unreadable or not a JSON object. */
function readDoc(path: string): Doc | null | undefined {
  try { return parse(readFileSync(path, 'utf8')); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null; }
}

/** Tiller's command, as tillerCommand writes it (an older build wrote it without the trailing `--`). */
const isTiller = (d: Doc): d is Doc & { command: string[] } => {
  const c = d.command;
  return Array.isArray(c) && (c.length === 5 || (c.length === 6 && c[5] === '--')) && c.every((x) => typeof x === 'string')
    && c[0] === '/usr/bin/env' && /^TL_HOME=./.test(c[1]) && /^PATH=/.test(c[2]) && /\/tl$/.test(c[3]) && c[4] === MARK;
};

/** Write via a temp file and rename, so Agora never reads half a file; 0600 as Agora writes it. */
function write(path: string, text: string): void {
  const tmp = join(dirname(path), `.${LAUNCH_FILE}.tiller-${process.pid}`);
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}
const writeDoc = (path: string, d: object) => write(path, `${JSON.stringify(d, null, 2)}\n`);

const sameCommand = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Whose launcher Agora runs: none (no file, or no command), Tiller's (with the command it holds), or another (an
 * unreadable file counts as another's). Reconciles the backups too: once launch.json holds a command that is not
 * Tiller's, the backup beside it is stale and goes; Tiller's own record goes once launch.json holds a command other than
 * the one it recorded (someone chose a new launcher). While launch.json holds the recorded command again, the record is
 * kept: Agora's daemon may still run Tiller's command and write it back on the next toggle until it restarts.
 */
export function readLauncher(p: LaunchPaths): { launcher: AgoraLauncher; command?: string[] } {
  const d = readDoc(join(p.dir, LAUNCH_FILE));
  if (d === null) return { launcher: 'other' };
  if (d && isTiller(d)) return { launcher: 'tiller', command: d.command };
  rmSync(join(p.dir, BACKUP_FILE), { force: true });
  const saved = p.saved && readDoc(p.saved) as Saved | null | undefined;
  if (saved && !sameCommand(saved.command, d?.command)) rmSync(p.saved!, { force: true });
  return { launcher: d && Array.isArray(d.command) && d.command.length ? 'other' : 'none' };
}

/**
 * Make Tiller the launcher: record the command launch.json holds (unless it is already Tiller's) in Tiller's home and
 * keep the file as BACKUP_FILE, then write launch.json with Tiller's command, keeping its other settings (`on`,
 * `wake`). Called only on the person's explicit enable.
 */
export function enableLauncher(p: LaunchPaths, command: string[]): void {
  const file = join(p.dir, LAUNCH_FILE), d = readDoc(file);
  if (d === null) throw new Error(`${file} is not valid JSON; fix or remove it first`);
  if (!existsSync(p.dir)) throw new Error(`no Agora daemon directory at ${p.dir}`);
  if (!d || !isTiller(d)) {
    const original = d && Array.isArray(d.command) && d.command.length ? d.command : null;
    if (p.saved) writeDoc(p.saved, { command: original, written: command } satisfies Saved);
    if (d) write(join(p.dir, BACKUP_FILE), readFileSync(file, 'utf8'));
  } else if (p.saved) {
    const saved = readDoc(p.saved) as Saved | null | undefined;
    if (saved) writeDoc(p.saved, { ...saved, written: command });
  }
  writeDoc(file, { ...d, command });
}

/**
 * Stop being the launcher: put back the command Tiller replaced, from Tiller's own record, else the backup beside
 * launch.json, else one left in the socket folder; without any, drop Tiller's command. Agora's current settings (`on`,
 * `wake`) stay as they are. Refused when launch.json holds another launcher's command: Tiller never touches one it did not
 * write.
 */
export function disableLauncher(p: LaunchPaths): void {
  const file = join(p.dir, LAUNCH_FILE), d = readDoc(file);
  if (d === undefined) return;
  if (d === null || !isTiller(d)) throw new Error('launch.json holds another launcher; Tiller leaves it alone');
  const saved = p.saved ? readDoc(p.saved) as Saved | null | undefined : undefined;
  const backup = [p.dir, p.old].flatMap((dir) => (dir ? [readDoc(join(dir, BACKUP_FILE))] : [])).find((b) => b && !isTiller(b));
  const original = saved ? saved.command : backup?.command;
  const { command: _command, ...rest } = d;
  writeDoc(file, Array.isArray(original) && original.length ? { ...rest, command: original } : rest);
  if (p.old && p.old !== p.dir) rmSync(join(p.old, BACKUP_FILE), { force: true });
}
