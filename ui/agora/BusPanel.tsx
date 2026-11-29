import { useEffect, useState } from 'react';
import { harnessFor, isAgentKind, type AgoraNow, type AgoraNowRow, type NodeView } from '../../src/shared/protocol';
import { fmtAge } from '../../src/shared/format';
import { send } from '../conn';
import { Icon } from '../controls/icons';
import { Select } from '../controls/Select';
import { useNow } from '../hooks';
import { agoraRouteRequested, selectNode, useStore } from '../store';
import { rootOf } from '../sidebar/sessions';
import { AgoraCardView } from './AgoraCard';
import { tail } from './ItemChip';
import './agora.css';

type Section = 'needs' | 'stuck' | 'landed' | 'moved';
const SECTIONS: [Section, string][] = [['needs', 'Needs'], ['stuck', 'Stuck'], ['landed', 'Landed'], ['moved', 'Moved']];
const ROUTABLE: Section[] = ['needs', 'stuck'];

/** Digest times are Agora's strings: an age when they parse, else as given. */
const age = (at: string, now: number) => { const t = Date.parse(at); return Number.isNaN(t) ? at : `${fmtAge(now - t)} ago`; };

/** Live Claude nodes that can take a routed item, and the roots a new worker can go under (the daemon takes only true roots). */
export function routeTargets(nodes: Record<string, NodeView>) {
  const live = Object.values(nodes).filter((n) => isAgentKind(n.kind) && harnessFor(n) === 'claude' && !n.status.exited);
  return { live, roots: live.filter((n) => !n.parentId) };
}

/**
 * Each row's identity, by section and item, so an open card or Route form stays on its item when the digest moves rows
 * about. Rows for the same item in one section are told apart by their order among themselves.
 */
function rowIds(section: Section, rows: AgoraNowRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => { const n = seen.get(r.item) ?? 0; seen.set(r.item, n + 1); return `${section}:${r.item}#${n}`; });
}

/**
 * The person's Agora bus digest, in place of the tree: Needs, Stuck, Landed, Moved and Who. A row whose item a Tiller node holds
 * focuses that node; any other row shows the item's card. Needs and Stuck rows can be routed to a node. Text is teammates' and
 * agents': plain text only.
 */
export function BusPanel() {
  const available = useStore((s) => s.agora?.available === true);
  const now = useStore((s) => s.agoraNow);
  const connected = useStore((s) => s.connected);
  const [card, setCard] = useState<string | null>(null);
  const [routing, setRouting] = useState<string | null>(null);
  const refresh = () => send({ t: 'agoraNowRefresh' });

  useEffect(() => { if (connected && available) refresh(); }, [connected, available]);
  if (!available) return null;

  return <div className="bus" aria-label="Agora bus" role="region">
    <div className="bus-bar">
      <h2>Bus{now && <span className="agora-by"> · {now.member}</span>}</h2>
      <button className="agora-refresh" onClick={refresh} disabled={!connected} aria-label="Refresh bus" title="Refresh bus"><Icon name="restart" size={13} /></button>
    </div>
    {!now ? <p className="hint">Loading the bus…</p> : <div className="bus-list">
      {SECTIONS.map(([key, label]) => <section key={key} aria-labelledby={`bus-${key}`}>
        <h3 id={`bus-${key}`}>{label} <span className="agora-by">{now[key].length + now.more[key]}</span></h3>
        {now[key].length ? <ul>{rowIds(key, now[key]).map((id, i) => {
          const row = now[key][i]!;
          return <BusRow key={id} row={row} routable={ROUTABLE.includes(key)}
            card={card === id} onCard={() => setCard(card === id ? null : id)}
            routing={routing === id} onRoute={(open) => setRouting(open ? id : null)} />;
        })}</ul> : <p className="inspector-empty">None</p>}
        {now.more[key] > 0 && <p className="bus-more">+{now.more[key]} more</p>}
      </section>)}
      <Who now={now} />
    </div>}
  </div>;
}

function Who({ now }: { now: AgoraNow }) {
  return <section aria-labelledby="bus-who">
    <h3 id="bus-who">Who <span className="agora-by">{now.who.length + now.more.who}</span></h3>
    {now.who.length ? <ul>{now.who.map((w) => <li key={w.member} className="bus-who">
      <span className="bus-l1"><span className="bus-item">{w.member}</span><span className="agora-by">{w.sessions} session{w.sessions === 1 ? '' : 's'}</span></span>
      {!!w.holds.length && <span className="bus-text">holds {w.holds.join(', ')}</span>}
    </li>)}</ul> : <p className="inspector-empty">None</p>}
    {now.more.who > 0 && <p className="bus-more">+{now.more.who} more</p>}
  </section>;
}

export function BusRow({ row, routable, card, onCard, routing, onRoute }: {
  row: AgoraNowRow; routable: boolean; card: boolean; onCard: () => void; routing: boolean; onRoute: (open: boolean) => void;
}) {
  const clock = useNow();
  const holder = useStore((s) => (row.node ? s.nodes[row.node] : undefined));
  const route = useStore((s) => (s.agoraRoute?.item === row.item ? s.agoraRoute : undefined));
  const routedTo = useStore((s) => (route?.nodeId ? s.nodes[route.nodeId]?.title ?? route.nodeId : undefined));
  return <li className="bus-row">
    <button type="button" className="bus-main" aria-expanded={holder ? undefined : card}
      title={holder ? `Focus ${holder.title}, which holds ${row.item}` : `Show the card for ${row.item}`}
      onClick={() => (holder ? selectNode(holder.id) : onCard())}>
      <span className="bus-l1">
        <span className="bus-item" title={row.item}>{tail(row.item)}</span>
        {holder && <span className="count">{holder.title}</span>}
        <span className="agora-by">{age(row.at, clock)}</span>
      </span>
      <span className="bus-text">{row.text}</span>
      {row.by && <span className="agora-by">{row.by}</span>}
    </button>
    {routable && !routing && <button type="button" className="btn bus-route" aria-label={`Route ${row.item}`} onClick={() => onRoute(true)}>Route…</button>}
    {routing && <RouteForm item={row.item} onClose={() => onRoute(false)} />}
    {route && (route.busy ? <p className="bus-status" role="status">Routing…</p>
      : route.ok ? <p className="bus-status" role="status">Routed{routedTo ? ` to ${routedTo}` : ''}</p>
      : <p className="bus-status warn" role="alert">Couldn’t route: {route.error}</p>)}
    {card && !holder && <AgoraCardView item={row.item} />}
  </li>;
}

/** Hand `item` to a live Claude node (a Tiller message) or to a new worker under a session root, with an optional note. */
export function RouteForm({ item, onClose }: { item: string; onClose: () => void }) {
  const nodes = useStore((s) => s.nodes);
  const session = useStore((s) => s.session);
  const { live, roots } = routeTargets(nodes);
  const first = roots.find((n) => n.id === session) ?? roots[0];
  const [target, setTarget] = useState(first ? `spawn:${first.id}` : live[0] ? `node:${live[0].id}` : '');
  const [note, setNote] = useState('');
  const submit = (e: { preventDefault: () => void }) => {
    e.preventDefault();
    const [kind, id] = [target.slice(0, target.indexOf(':')), target.slice(target.indexOf(':') + 1)];
    if (!id) return;
    send({ t: 'agoraRoute', item, ...(note.trim() && { note: note.trim() }), ...(kind === 'node' ? { nodeId: id } : { spawnUnder: id }) });
    agoraRouteRequested(item);
    onClose();
  };
  const label = (n: NodeView) => { const root = rootOf(nodes, n.id); return root === n.id ? n.title : `${n.title} (${nodes[root]?.title ?? root})`; };
  return <form className="bus-route-form" aria-label={`Route ${item}`} onSubmit={submit}
    onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
    <label>Route to
      <Select autoFocus value={target} onChange={(e) => setTarget(e.target.value)}>
        {roots.map((n) => <option key={`spawn:${n.id}`} value={`spawn:${n.id}`}>New worker under {n.title}</option>)}
        {live.map((n) => <option key={`node:${n.id}`} value={`node:${n.id}`}>{label(n)}</option>)}
      </Select>
    </label>
    <label>Note (optional)
      <input type="text" value={note} onChange={(e) => setNote(e.target.value)} />
    </label>
    <div className="bus-route-actions">
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      <button type="submit" className="btn primary" disabled={!target}>Route</button>
    </div>
  </form>;
}
