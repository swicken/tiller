import { revealAgoraCard, useStore } from '../store';
import { openAgoraLink, webLink } from './link';
import './agora.css';

/** The last path segment of an Agora alias or item key: "swicken/jay" → "jay", "SymmakOS/agora#424" → "agora#424". */
export const tail = (key: string) => key.slice(key.lastIndexOf('/') + 1);

type Activation = { altKey: boolean; metaKey: boolean; stopPropagation: () => void; preventDefault: () => void };

/** A row's held item. Click, Enter or Space selects the node and shows the card; Alt- or Cmd-click (or -Enter) opens the item's web link once a card has given it. */
export function ItemChip({ nodeId, item }: { nodeId: string; item: string }) {
  const link = useStore((s) => s.agoraCard?.item === item ? webLink(s.agoraCard.card?.link) : undefined);
  const activate = (e: Activation) => {
    e.stopPropagation();
    e.preventDefault();
    if (link && (e.altKey || e.metaKey)) openAgoraLink(link);
    else revealAgoraCard(nodeId);
  };
  return <button type="button" className="count agora agora-item" aria-label={`Agora item ${item}: show its card`}
    title={`Holds Agora item: ${item}. Click for its card${link ? '; Alt- or Cmd-click opens it in the browser' : ''}`}
    onClick={activate} onKeyDown={(e) => { if (e.key === 'Enter' && (e.altKey || e.metaKey)) activate(e); }}>{tail(item)}</button>;
}
