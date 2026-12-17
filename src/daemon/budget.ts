// Spend caps (docs/config.md, limits.nodeCapUsd and limits.treeCapUsd): each node's and each tree's spend against its cap,
// the warning at 80 percent, and the stop at the cap, which holds new work (messages, spawns, queued launches) but lets
// a turn in progress finish.
import { capAlertDue, fmtBudget, fmtCap, type Budget } from '../shared/budget.js';
import { isAgentKind, type NodeRecord, type NodeView } from '../shared/protocol.js';
import { loadConfig } from './config.js';
import type { NodeManager } from './manager.js';
import { DAEMON, deliver } from './messaging.js';
import { logError } from './util.js';

type Mgr = Pick<NodeManager, 'registry' | 'home' | 'projectDir' | 'rootIdOf' | 'emitNode' | 'emit' | 'logEvent'>;

const INCOMPLETE = ' (a lower bound: some usage had no price)';

/** How long a project's limits are reused: view() resolves caps for every node on each mod's once-a-second /tree poll. */
const LIMITS_MS = 2000;
const limitsCache = new Map<string, { at: number; limits: ReturnType<typeof loadConfig>['limits'] }>();
/** The project's limits, read at most once per LIMITS_MS, so an edit to a config file takes effect within that. */
function limitsOf(m: Mgr, dir: string) {
  const key = `${m.home}\0${dir}`, now = Date.now(), hit = limitsCache.get(key);
  if (hit && now - hit.at < LIMITS_MS) return hit.limits;
  const limits = loadConfig(dir, m.home).limits;
  limitsCache.set(key, { at: now, limits });
  return limits;
}

/** The node's own cap: its record's, else its project's limits.nodeCapUsd. */
const nodeCap = (m: Mgr, rec: NodeRecord) => rec.capUsd ?? limitsOf(m, m.projectDir(rec)).nodeCapUsd;
/** A root's tree cap: its record's, else its project's limits.treeCapUsd. */
const treeCap = (m: Mgr, root: NodeRecord) => root.treeCapUsd ?? limitsOf(m, m.projectDir(root)).treeCapUsd;

/** The spend of a root's tree: every live node in it plus the closed ones the root keeps. */
export function treeSpend(m: Mgr, root: NodeRecord): { usd: number; incomplete: boolean } {
  let usd = root.closedSpentUsd ?? 0, incomplete = !!root.closedSpentIncomplete;
  for (const n of m.registry.list()) {
    if (n.id !== root.id && m.rootIdOf(n.id) !== root.id) continue;
    usd += n.spentUsd ?? 0;
    incomplete ||= !!n.spentIncomplete;
  }
  return { usd, incomplete };
}

/** The node's budget and its tree's, each present only when that cap is set, and why it is stopped. Undefined for a terminal or with no cap. */
export function budgetOf(m: Mgr, id: string): NodeView['budget'] {
  const rec = m.registry.get(id);
  if (!rec || !isAgentKind(rec.kind)) return undefined;
  const ncap = nodeCap(m, rec), root = m.registry.get(m.rootIdOf(id)), tcap = root && treeCap(m, root);
  const node: Budget | undefined = ncap === undefined ? undefined : { usd: rec.spentUsd ?? 0, incomplete: !!rec.spentIncomplete, cap: ncap };
  const tree: Budget | undefined = tcap === undefined ? undefined : { ...treeSpend(m, root!), cap: tcap };
  if (!node && !tree) return undefined;
  const stopped = tree && tree.usd >= tree.cap
    ? `its tree's spend cap is reached (${fmtBudget(tree)}); the human can raise it with tl cap ${root!.id} <usd> --tree`
    : node && node.usd >= node.cap ? `its spend cap is reached (${fmtBudget(node)}); the human can raise it with tl cap ${id} <usd>` : undefined;
  return { ...(node ? { node } : {}), ...(tree ? { tree } : {}), ...(stopped ? { stopped } : {}) };
}

/** Why new work for the node is held, or undefined. */
export const capStop = (m: Mgr, id: string): string | undefined => budgetOf(m, id)?.stopped;

/**
 * The cap to record on a new node: what it asked for (a spawn may only lower its project's node cap), and never more
 * than what its parent has left of a cap set on the parent's record, so a capped node cannot hand its work to uncapped
 * children; nor more than its tree's remaining budget. Undefined when it asked for none and its parent has no such cap:
 * the configured caps then apply, and the tree cap bounds it anyway.
 */
export function spawnCap(m: Mgr, requested: number | undefined, project: string, parentId: string | null): number | undefined {
  const parent = parentId ? m.registry.get(parentId) : undefined;
  const parentLeft = parent?.capUsd === undefined ? Infinity : Math.max(0, parent.capUsd - (parent.spentUsd ?? 0));
  if (requested === undefined && parentLeft === Infinity) return undefined;
  const root = parentId ? m.registry.get(m.rootIdOf(parentId)) : undefined, tcap = root && treeCap(m, root);
  const treeLeft = tcap === undefined ? Infinity : Math.max(0, tcap - treeSpend(m, root!).usd);
  return Math.min(requested ?? Infinity, limitsOf(m, project).nodeCapUsd ?? Infinity, parentLeft, treeLeft);
}

/**
 * After the node's spend or a cap changed: tell its parent (or, for a root, the human) once when it crosses 80 percent
 * of its cap and once when it reaches it, and the human the same for its tree. A changed cap arms both again.
 */
export function checkCaps(m: Mgr, id: string): void {
  const rec = m.registry.get(id), b = budgetOf(m, id);
  if (!rec || !b) return;
  const due = b.node && capAlertDue(b.node, rec.capAlert?.node);
  if (due) {
    m.registry.update(id, { capAlert: { ...rec.capAlert, node: { level: due, cap: b.node!.cap } } });
    m.logEvent(id, 'cap', { level: due, usd: b.node!.usd, cap: b.node!.cap });
    alert(m, rec, rec.parentId, due === 'stop'
      ? `${id} "${rec.title}" reached its spend cap: ${fmtBudget(b.node!)}${b.node!.incomplete ? INCOMPLETE : ''}. Tiller now holds messages to it and refuses its spawns; its current turn finishes. The human can raise the cap with tl cap ${id} <usd> or from its row.`
      : `${id} "${rec.title}" has passed 80 percent of its spend cap: ${fmtBudget(b.node!)}${b.node!.incomplete ? INCOMPLETE : ''}. At ${fmtCap(b.node!.cap)} Tiller holds messages to it and refuses its spawns until the human raises the cap.`);
  }
  const rootId = m.rootIdOf(id), root = m.registry.get(rootId);
  if (!b.tree || !root) return;
  if (rootId !== id) m.emitNode(rootId); // the root's row shows the tree's spend
  const treeDue = capAlertDue(b.tree, root.capAlert?.tree);
  if (!treeDue) return;
  m.registry.update(rootId, { capAlert: { ...root.capAlert, tree: { level: treeDue, cap: b.tree.cap } } });
  m.logEvent(rootId, 'cap', { level: treeDue, tree: true, usd: b.tree.usd, cap: b.tree.cap });
  alert(m, root, null, treeDue === 'stop'
    ? `The tree of ${rootId} "${root.title}" reached its spend cap: ${fmtBudget(b.tree)}${b.tree.incomplete ? INCOMPLETE : ''}. Tiller now holds messages to its nodes and refuses their spawns; turns in progress finish. Raise the cap with tl cap ${rootId} <usd> --tree or from its row.`
    : `The tree of ${rootId} "${root.title}" has passed 80 percent of its spend cap: ${fmtBudget(b.tree)}${b.tree.incomplete ? INCOMPLETE : ''}. At ${fmtCap(b.tree.cap)} Tiller holds new work for the whole tree until you raise the cap.`);
  if (treeDue === 'stop') for (const n of m.registry.list()) if (m.rootIdOf(n.id) === rootId) m.emitNode(n.id);
}

/** A daemon message to the node's parent, else an OS notification to the human. */
function alert(m: Mgr, rec: NodeRecord, parentId: string | null, text: string): void {
  if (parentId) deliver(m as NodeManager, DAEMON, parentId, text, { fromLabel: `tiller (child ${rec.id} "${rec.title}" spend cap)`, replyTo: null, about: [rec.id] }).catch(logError);
  else m.emit('notify', { id: rec.id, kind: 'needsYou', title: rec.title, body: text.slice(0, 200) });
}

/**
 * The human sets the node's cap, or with `tree` its root's tree cap; null goes back to the config's. Every node of the
 * tree is shown again, which also releases held messages and queued launches once nothing is stopped.
 */
export function setCap(m: Mgr, id: string, usd: number | null, tree: boolean): boolean {
  const rec = m.registry.get(id);
  if (!rec) return false;
  const rootId = m.rootIdOf(id);
  if (tree) m.registry.update(rootId, { treeCapUsd: usd ?? undefined });
  else m.registry.update(id, { capUsd: usd ?? undefined });
  m.logEvent(tree ? rootId : id, 'cap-set', { usd, ...(tree ? { tree: true } : {}) });
  for (const n of m.registry.list()) if (m.rootIdOf(n.id) === rootId) m.emitNode(n.id);
  checkCaps(m, id);
  return true;
}

/** On close: the root keeps the closing node's spend, so its tree's total does not drop. */
export function keepClosedSpend(m: Mgr, id: string): void {
  const rec = m.registry.get(id), rootId = m.rootIdOf(id), root = m.registry.get(rootId);
  if (!rec || !root || rootId === id || !(rec.spentUsd || rec.spentIncomplete)) return;
  m.registry.update(rootId, { closedSpentUsd: (root.closedSpentUsd ?? 0) + (rec.spentUsd ?? 0), ...(rec.spentIncomplete ? { closedSpentIncomplete: true } : {}) });
}
