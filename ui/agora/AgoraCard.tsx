import { useEffect, useRef } from 'react';
import type { AgoraCard } from '../../src/shared/protocol';
import { fmtTokens } from '../../src/shared/format';
import { send } from '../conn';
import { Icon } from '../controls/icons';
import { agoraCardRequested, agoraRevealed, useStore } from '../store';
import { fmtWhen } from '../transcript/parts';
import { openAgoraLink, webLink } from './link';
import './agora.css';

/** Card times are Agora's strings: local time when they parse, else as given. */
const when = (at: string) => { const t = Date.parse(at); return Number.isNaN(t) ? at : fmtWhen(t); };
const fact = (label: string, value?: string) => value ? <div className="inspector-fact"><dt>{label}</dt><dd>{value}</dd></div> : null;
const tokens = (t: NonNullable<AgoraCard['tokens']>) => `${fmtTokens(t.in)} in · ${fmtTokens(t.out)} out · ${fmtTokens(t.cacheRead + t.cacheWrite)} cache`;

/**
 * The card of the Agora item the selected node holds. Asks on mount, on reconnect, when the item or its open-needs count
 * changes (the card is then stale) and on Refresh. Card text is written by teammates and agents: it renders as plain text only.
 */
export function AgoraCardView({ item, needs }: { item: string; needs?: number }) {
  const slot = useStore((s) => s.agoraCard?.item === item ? s.agoraCard : undefined);
  const connected = useStore((s) => s.connected);
  const reveal = useStore((s) => s.agoraReveal);
  const root = useRef<HTMLDivElement>(null);
  const request = () => { agoraCardRequested(item); send({ t: 'agoraCard', item }); };

  useEffect(() => { if (connected) request(); }, [item, needs, connected]);
  useEffect(() => {
    if (!reveal) return;
    root.current?.scrollIntoView({ block: 'start' });
    root.current?.focus({ preventScroll: true });
    agoraRevealed();
  }, [reveal]);

  const card = slot?.card;
  const link = webLink(card?.link);
  return <div id="agora-card" className="agora-card" ref={root} tabIndex={-1} aria-label={`Agora card for ${item}`} aria-busy={!!slot?.loading}>
    <div className="agora-card-bar">
      <span className="inspector-path" title={item}>{item}</span>
      {link && <a href={link} target="_blank" rel="noopener noreferrer" onClick={(e) => { e.preventDefault(); openAgoraLink(link); }}>Open</a>}
      <button className="agora-refresh" onClick={request} disabled={!connected || slot?.loading} aria-label="Refresh card" title="Refresh card"><Icon name="restart" size={13} /></button>
    </div>
    {slot?.error ? <>
      <p className="warn">{/unavailable/i.test(slot.error) ? 'Agora unavailable' : 'Couldn’t read the card'}</p>
      <p className="inspector-text inspector-empty">{slot.error}</p>
    </> : !card ? <p className="inspector-empty">Loading card…</p> : <>
      {slot?.loading && <p className="inspector-empty">Refreshing…</p>}
      {card.goal && <p className="inspector-text agora-goal">{card.goal}</p>}
      <dl className="inspector-facts">
        {fact('Status', card.status)}
        {fact('Move', card.move)}
        {fact('Owner', card.owner)}
        {fact('Holder', card.holder)}
        {card.tokens && fact('Tokens', tokens(card.tokens))}
      </dl>
      {!!card.plan?.length && <><h4>Plan</h4>
        <ul className="agora-plan">{card.plan.map((step, i) => <li key={i} className={step.done ? 'done' : undefined}>
          <label><input type="checkbox" checked={step.done} disabled readOnly /><span className="inspector-text">{step.text}</span></label>
        </li>)}</ul></>}
      <h4>Open needs</h4>
      {card.needs.length ? <ul className="agora-needs">{card.needs.map((need, i) => <li key={i}>
        <span className="inspector-text">{need.text}</span>
        <span className="agora-by">{need.by} · {when(need.at)}</span>
      </li>)}</ul> : <p className="inspector-empty">None</p>}
      {card.newest && <><h4>Newest post</h4>
        <p className="inspector-text">{card.newest.text}</p>
        <span className="agora-by">{card.newest.by} · {when(card.newest.at)}</span></>}
    </>}
  </div>;
}
