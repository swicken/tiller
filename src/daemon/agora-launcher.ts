// Agora's launch.json: which command Agora runs to start an agent for "agents on" and Assign (docs/agora.md#launcher).
// Agora keeps it in its state or socket folder (launchDir) and reads it when its daemon starts; `command` gets the folder
// and prompt appended. The backup sits beside it.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgoraLauncher } from '../shared/protocol.js';

export const LAUNCH_FILE = 'launch.json';
/** The launch.json Tiller replaced, kept beside it until the launcher is turned off. */
export const BACKUP_FILE = 'launch.json.tiller-backup';
/** The argument that marks a launch command as Tiller's. */
const MARK = 'agora-launch';

/** Agora's socket folder, as its daemon.DefaultPath places the socket: BUS_SOCKET's folder, else $XDG_RUNTIME_DIR/bus, else <tmp>/bus-<uid>. */
function socketDir(env: NodeJS.ProcessEnv, ignoreBusSocket = false): string {
  if (env.BUS_SOCKET && !ignoreBusSocket) return dirname(env.BUS_SOCKET);
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'bus');
  return join(env.TMPDIR || tmpdir(), `bus-${process.getuid?.() ?? 0}`);
}

/**
 * The folder whose launch.json Agora's daemon reads. An agora with durable state (ADR 0084) keeps it in its state folder:
 * $BUS_STATE_DIR, else for the default socket <user config>/agora, else (a dev daemon's BUS_SOCKET) the socket folder. That
 * folder counts as in use once it holds team.json or the daemon's `state-copied` mark; otherwise, as with an older agora,
 * it is the socket folder.
 */
export function launchDir(env: NodeJS.ProcessEnv = process.env): string {
  const sockets = socketDir(env), home = env.HOME || homedir();
  const config = process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME || join(home, '.config');
  const state = env.BUS_STATE_DIR || (sockets === socketDir(env, true) ? join(config, 'agora') : sockets);
  return ['team.json', 'state-copied'].some((f) => existsSync(join(state, f))) ? state : sockets;
}

/** The launch command Tiller writes: `tl agora-launch`, with this daemon's home and PATH, since Agora runs it with its own environment. */
export const tillerCommand = (tl: string, home: string, path: string): string[] => ['/usr/bin/env', `TL_HOME=${home}`, `PATH=${path}`, tl, MARK];

type Doc = Record<string, unknown> & { command?: unknown };

/** launch.json parsed; undefined when absent, null when unreadable or not a JSON object. */
function read(dir: string): Doc | null | undefined {
  let raw: string;
  try { raw = readFileSync(join(dir, LAUNCH_FILE), 'utf8'); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null; }
  try { const d = JSON.parse(raw); return d && typeof d === 'object' && !Array.isArray(d) ? d : null; } catch { return null; }
}

const isTiller = (d: Doc) => Array.isArray(d.command) && d.command.includes(MARK);

/** Whose launcher Agora runs: none (no file, or no command), Tiller's, or another (an unreadable file counts as another's). */
export function readLauncher(dir: string): AgoraLauncher {
  const d = read(dir);
  if (d === undefined) return 'none';
  if (d === null) return 'other';
  if (!Array.isArray(d.command) || !d.command.length) return 'none';
  return isTiller(d) ? 'tiller' : 'other';
}

/** Write via a temp file and rename, so Agora never reads half a file; 0600 as Agora writes it. */
function write(dir: string, d: Doc): void {
  const tmp = join(dir, `.${LAUNCH_FILE}.tiller-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, join(dir, LAUNCH_FILE));
}

/**
 * Make Tiller the launcher: keep the existing launch.json as BACKUP_FILE (unless it is already Tiller's) and write it
 * with Tiller's command, keeping its other settings (`on`, `wake`). Called only on the person's explicit enable.
 */
export function enableLauncher(dir: string, command: string[]): void {
  const d = read(dir);
  if (d === null) throw new Error(`${join(dir, LAUNCH_FILE)} is not valid JSON; fix or remove it first`);
  if (!existsSync(dir)) throw new Error(`no Agora daemon directory at ${dir}`);
  if (d && !isTiller(d)) writeFileSync(join(dir, BACKUP_FILE), readFileSync(join(dir, LAUNCH_FILE)), { mode: 0o600 });
  write(dir, { ...d, command });
}

/**
 * Stop being the launcher: restore the backup if there is one, else drop Tiller's command and keep the rest. Refused
 * when launch.json holds another launcher's command: Tiller never touches one it did not write.
 */
export function disableLauncher(dir: string): void {
  const d = read(dir);
  if (d === undefined) return;
  if (d === null || !isTiller(d)) throw new Error('launch.json holds another launcher; Tiller leaves it alone');
  if (existsSync(join(dir, BACKUP_FILE))) { renameSync(join(dir, BACKUP_FILE), join(dir, LAUNCH_FILE)); return; }
  const { command: _command, ...rest } = d;
  write(dir, rest);
}
