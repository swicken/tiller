import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgoraCard, AgoraState, NodeView } from '../../src/shared/protocol';
import { send } from '../conn';
import { mk } from '../fixtures';
import { SidebarInspector } from '../sidebar/SidebarInspector';
import { applyServer, getState, update } from '../store';
import { AgoraCardView } from './AgoraCard';

const hooks = vi.hoisted(() => ({ effects: [] as (() => unknown)[] }));
vi.mock('react', async (original) => ({ ...await original<typeof import('react')>(), useEffect: (fn: () => unknown) => hooks.effects.push(fn) }));
vi.mock('../conn', () => ({ send: vi.fn() }));
vi.mock('../store', async (original) => {
  const store = await original<typeof import('../store')>();
  return { ...store, useStore: (select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});

const ITEM = 'SymmakOS/agora#424';
const up: AgoraState = { available: true, member: 'swicken', connected: true };
const card: AgoraCard = {
  item: ITEM, goal: 'Ship the <b>card</b> [now](javascript:alert(1))', status: 'in progress', owner: 'swicken', holder: 'swicken/jay', move: 'agent',
  plan: [{ text: 'Protocol', done: true }, { text: 'UI', done: false }],
  needs: [{ text: 'Which port?', by: 'swicken/elle', at: 'yesterday' }],
  newest: { text: 'Types landed', by: 'swicken/kay', at: 'soon' },
  tokens: { in: 182_000, out: 41_300, cacheRead: 2_400_000, cacheWrite: 96_000 },
  link: 'https://agora.example/424',
};
const view = (needs?: number) => renderToStaticMarkup(<AgoraCardView item={ITEM} needs={needs} />);

beforeEach(() => {
  hooks.effects.length = 0;
  vi.mocked(send).mockClear();
  update(() => ({ connected: true, agoraCard: null, agoraReveal: false }));
});

describe('Agora card', () => {
  it('asks for the card on mount, shows loading until the reply, and ignores a reply for another item', () => {
    expect(view()).toContain('Loading card…');
    hooks.effects[0]();
    expect(send).toHaveBeenCalledWith({ t: 'agoraCard', item: ITEM });
    applyServer({ t: 'agoraCard', item: 'other#1', card: { ...card, item: 'other#1' } });
    expect(view()).toContain('Loading card…');
    applyServer({ t: 'agoraCard', item: ITEM, card });
    expect(view()).not.toContain('Loading card…');
  });

  it('shows goal, facts, plan checklist, needs with who and when, the newest post and compact tokens, all as plain text', () => {
    update(() => ({ agoraCard: { item: ITEM, loading: true } }));
    applyServer({ t: 'agoraCard', item: ITEM, card });
    const html = view();
    for (const text of ['in progress', 'swicken/jay', 'agent', 'Which port?', 'swicken/elle · yesterday', 'Types landed', 'swicken/kay · soon', '182k in · 41k out · 2.5M cache']) expect(html).toContain(text);
    expect(html).toContain('Ship the &lt;b&gt;card&lt;/b&gt; [now](javascript:alert(1))');
    expect(html).not.toContain('<b>');
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('<a href="https://agora.example/424" target="_blank" rel="noopener noreferrer">Open</a>');
    expect(html).toMatch(/<li class="done"><label><input type="checkbox" disabled="" readOnly="" checked=""\/><span class="inspector-text">Protocol<\/span>/);
    expect(html).toMatch(/<li><label><input type="checkbox" disabled="" readOnly=""\/><span class="inspector-text">UI<\/span>/);
  });

  it('never links a card link that is not http(s)', () => {
    update(() => ({ agoraCard: { item: ITEM, card: { ...card, link: 'javascript:alert(1)' } } }));
    expect(view()).not.toContain('<a ');
  });

  it('names an unavailable bus and a failed read apart, with the daemon’s detail as text', () => {
    update(() => ({ agoraCard: { item: ITEM } }));
    applyServer({ t: 'agoraCard', item: ITEM, error: 'Agora unavailable: the bus is offline' });
    expect(view()).toContain('<p class="warn">Agora unavailable</p>');
    applyServer({ t: 'agoraCard', item: ITEM, error: 'agora card: exit status 1' });
    expect(view()).toContain('<p class="warn">Couldn’t read the card</p>');
    expect(view()).toContain('agora card: exit status 1');
  });

  it('keeps the old card while a refresh is out, and asks again on Refresh and when the needs count changes', () => {
    update(() => ({ agoraCard: { item: ITEM, card } }));
    const before = view(1);
    const ask = hooks.effects[0];
    ask();
    expect(getState().agoraCard).toMatchObject({ item: ITEM, card, loading: true });
    const busy = view(1);
    expect(busy).toContain('aria-busy="true"');
    expect(busy).toContain('Refreshing…');
    expect(busy).toContain('Which port?');
    expect(before).not.toContain('Refreshing…');
    expect(view(2)).toContain('Refreshing…'); // a stale card: the needs prop is a dependency of the request effect
    applyServer({ t: 'agoraCard', item: ITEM, card: { ...card, needs: [] } });
    expect(view(2)).not.toContain('Refreshing…');
    expect(view(2)).not.toContain('Which port?');
  });

  it('scrolls itself into view once when a chip asked for it', () => {
    update(() => ({ agoraReveal: true }));
    view();
    const reveal = hooks.effects[1];
    reveal(); // the ref is null in a static render; the flag still clears
    expect(getState().agoraReveal).toBe(false);
  });
});

describe('Agora in the inspector', () => {
  const holder: NodeView = { ...mk('w', null, 0), agora: { onBus: true, alias: 'swicken/jay', item: ITEM, queued: 0, needs: 1 } };
  const inspector = (agora?: AgoraState, node = holder) => renderToStaticMarkup(<SidebarInspector node={node} agora={agora} onClose={() => {}} />);

  it('renders no Agora section or card, and asks nothing, while Agora is absent or unavailable', () => {
    for (const agora of [undefined, { available: false as const, reason: 'no-daemon' as const }]) {
      const html = inspector(agora);
      expect(html).not.toContain('Agora');
      expect(html).toBe(inspector(agora, mk('w', null, 0)));
    }
    hooks.effects.forEach((fn) => fn());
    expect(send).not.toHaveBeenCalled();
  });

  it('names the lead holder, or hints that the installed agora has no lead command', () => {
    const html = inspector({ ...up, lead: { supported: true, holder: 'swicken/kay', nodeId: 'k' } });
    expect(html).toContain('<dt>Lead</dt><dd><span class="inspector-path">swicken/kay</span></dd>');
    expect(html).not.toContain('agora#427');
    expect(inspector(up)).not.toContain('Lead');
    const hint = inspector({ ...up, lead: { supported: false } });
    expect(hint).toContain('Your agora has no <code>lead</code> command yet (needs SymmakOS/agora#427).');
    expect(hint).not.toContain('<dt>Lead</dt>');
  });

  it('shows the card only for a node that holds an item', () => {
    expect(inspector(up)).toContain('id="agora-card"');
    expect(inspector(up, { ...holder, agora: { onBus: true, alias: 'swicken/jay', queued: 0 } })).not.toContain('agora-card');
    expect(inspector(up, { ...holder, agora: { onBus: false } })).not.toContain('agora-card');
  });
});
