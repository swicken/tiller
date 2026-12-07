import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgoraNow, AgoraNowRow, AgoraState } from '../../src/shared/protocol';
import { send } from '../conn';
import { mk } from '../fixtures';
import { applyServer, getState, update } from '../store';
import { elements, type Element } from '../test-tree';
import { BusPanel, BusRow, RouteForm } from './BusPanel';
import { AgoraLauncherChoice } from './Launcher';

// State slots by call order, kept across direct component calls (reset `i` before each call); effects are collected, not run.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], i: 0, effects: [] as (() => unknown)[] }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const i = hooks.i++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[i], (next: unknown) => { hooks.slots[i] = next; }];
  },
  useEffect: (fn: () => unknown) => hooks.effects.push(fn),
  useRef: (current: unknown) => { const i = hooks.i++; if (!(i in hooks.slots)) hooks.slots[i] = { current }; return hooks.slots[i]; },
}));
vi.mock('../conn', () => ({ send: vi.fn() }));
vi.mock('../hooks', () => ({ useNow: () => Date.parse('2026-11-29T12:00:00Z') }));
vi.mock('../store', async (original) => {
  const store = await original<typeof import('../store')>();
  return { ...store, useStore: (select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});

const up: AgoraState = { available: true, member: 'swicken', connected: true };
const need: AgoraNowRow = { item: 'SymmakOS/agora#430', kind: 'need', text: 'Review the <b>lead</b> [handoff](javascript:alert(1))', by: 'amy/bot', at: '2026-11-29T11:54:00Z' };
const held: AgoraNowRow = { item: 'SymmakOS/tiller#88', kind: 'need', text: 'Which port?', by: 'swicken/elle', at: '2026-11-29T11:00:00Z', node: 'w' };
const now: AgoraNow = {
  member: 'swicken', asOf: '2026-11-29T12:00:00Z',
  needs: [need, held], stuck: [{ item: 'SymmakOS/tiller#91', kind: 'stuck', text: 'CI flakes', at: 'yesterday' }],
  landed: [{ item: 'SymmakOS/agora#424', kind: 'landed', text: 'Card landed', by: 'swicken/jay', at: '2026-11-29T10:00:00Z' }], moved: [],
  who: [{ member: 'amy', sessions: 2, holds: ['SymmakOS/tiller#91'] }],
  more: { needs: 3, landed: 0, stuck: 0, moved: 0, who: 1 },
};
const root = mk('r', null, 0), worker = { ...mk('w', 'r', 0), title: 'tests' }, codex = { ...mk('c', 'r', 0), harness: 'codex' as const }, gone = mk('x', 'r', 0, { exited: true });

const call = <P,>(component: (props: P) => unknown, props: P) => { hooks.i = 0; return component(props) as Element; };
const find = (tree: Element, match: (el: Element) => boolean) => elements(tree).find(match)!;
const panel = () => { hooks.i = 0; hooks.slots = []; return renderToStaticMarkup(<BusPanel />); };

beforeEach(() => {
  hooks.slots = []; hooks.i = 0; hooks.effects.length = 0;
  vi.mocked(send).mockClear();
  update(() => ({
    connected: true, agora: up, agoraNow: now, agoraRoute: null, agoraLauncherReq: null, agoraCard: null, selected: 'r', session: 'r',
    nodes: { r: root, w: worker, c: codex, x: gone }, order: ['r', 'w', 'c', 'x'],
  }));
});

describe('Bus panel', () => {
  it('renders Needs, Stuck, Landed, Moved and Who with counts, "+N more", rows with item, by and age, and text as plain text', () => {
    const html = panel();
    for (const heading of ['>Needs <span class="agora-by">5</span>', '>Stuck <span class="agora-by">1</span>', '>Landed <', '>Moved <', '>Who <span class="agora-by">2</span>']) expect(html).toContain(heading);
    expect(html).toContain('+3 more');
    expect(html).toContain('+1 more');
    expect(html).toContain('agora#430');
    expect(html).toContain('amy/bot');
    expect(html).toContain('6m ago');
    expect(html).toContain('yesterday'); // an unparsable time stays as given
    expect(html).toContain('Review the &lt;b&gt;lead&lt;/b&gt; [handoff](javascript:alert(1))');
    expect(html).not.toContain('<a ');
    expect(html).toContain('2 sessions');
    expect(html).toContain('holds SymmakOS/tiller#91');
    expect(html.match(/>Route…</g)).toHaveLength(3); // Needs and Stuck rows only
    hooks.effects.forEach((fn) => fn());
    expect(send).toHaveBeenCalledWith({ t: 'agoraNowRefresh' });
  });

  it('renders nothing and asks nothing while Agora is absent or unavailable', () => {
    for (const agora of [undefined, { available: false as const, reason: 'no-daemon' as const }]) {
      update(() => ({ agora }));
      expect(panel()).toBe('');
      expect(renderToStaticMarkup(<AgoraLauncherChoice />)).toBe('');
    }
    hooks.effects.forEach((fn) => fn());
    expect(send).not.toHaveBeenCalled();
  });

  it('refreshes from its button', () => {
    update(() => ({ agoraNow: undefined }));
    expect(panel()).toContain('Loading the bus…');
    hooks.i = 0;
    find(BusPanel() as Element, (el) => el.props['aria-label'] === 'Refresh bus').props.onClick();
    expect(send).toHaveBeenCalledWith({ t: 'agoraNowRefresh' });
  });

  it('keeps an open Route form and card on their items when the digest inserts a row above them', () => {
    hooks.i = 0; hooks.slots = [];
    const rows = () => { hooks.i = 0; return elements(BusPanel() as Element).filter((el) => el.type === BusRow); };
    const row = (item: string) => rows().find((el) => el.props.row.item === item)!;
    row(need.item).props.onRoute(true);
    row(held.item).props.onCard();
    update((s) => ({ agoraNow: { ...s.agoraNow!, needs: [{ ...need, item: 'SymmakOS/agora#431', text: 'new' }, ...s.agoraNow!.needs] } }));
    expect(rows().filter((el) => el.props.routing).map((el) => el.props.row.item)).toEqual([need.item]);
    expect(rows().filter((el) => el.props.card).map((el) => el.props.row.item)).toEqual([held.item]);
  });

  it('a row whose item a node holds focuses that node; any other row toggles the item’s card', () => {
    const onCard = vi.fn();
    const props = { routable: true, card: false, onCard, routing: false, onRoute: vi.fn() };
    const main = (row: AgoraNowRow) => find(call(BusRow, { ...props, row }), (el) => el.props.className === 'bus-main');
    main(held).props.onClick();
    expect(getState().selected).toBe('w');
    expect(onCard).not.toHaveBeenCalled();
    main(need).props.onClick();
    expect(onCard).toHaveBeenCalledOnce();
    expect(getState().selected).toBe('w');
    // A holder Tiller no longer has falls back to the card.
    main({ ...held, node: 'closed' }).props.onClick();
    expect(onCard).toHaveBeenCalledTimes(2);
    expect(renderToStaticMarkup(<BusRow {...props} row={need} card />)).toContain('id="agora-card"');
  });
});

describe('Routing', () => {
  const form = () => call(RouteForm, { item: need.item, onClose });
  const onClose = vi.fn();
  beforeEach(() => onClose.mockClear());

  it('offers a new worker only under true roots, as the daemon requires', () => {
    update((s) => ({ nodes: { ...s.nodes, o: mk('o', 'closed-parent', 0) } }));
    const options = elements(form()).filter((el) => el.type === 'option').map((el) => el.props.value);
    expect(options).toContain('node:o');
    expect(options).not.toContain('spawn:o');
  });

  it('offers live Claude nodes and a new worker under each root, defaulting to the current session', () => {
    const options = elements(form()).filter((el) => el.type === 'option');
    expect(options.map((el) => [el.props.value, el.props.children])).toEqual([
      ['spawn:r', ['New worker under ', 'r']],
      ['node:r', 'r'],
      ['node:w', 'tests (r)'],
    ]);
    expect(find(form(), (el) => el.type === 'form').props['aria-label']).toBe(`Route ${need.item}`);
  });

  it('sends agoraRoute to the chosen node with the trimmed note, then shows the reply', () => {
    find(form(), (el) => el.props.value === 'spawn:r' && !!el.props.onChange).props.onChange({ target: { value: 'node:w' } });
    find(form(), (el) => el.type === 'input').props.onChange({ target: { value: '  over to you ' } });
    find(form(), (el) => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() });
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: 'agoraRoute', item: need.item, note: 'over to you', nodeId: 'w' });
    expect(onClose).toHaveBeenCalledOnce();
    const row = () => renderToStaticMarkup(<BusRow row={need} routable card={false} onCard={() => {}} routing={false} onRoute={() => {}} />);
    expect(row()).toContain('Routing…');
    applyServer({ t: 'agoraRouted', item: 'other#1', ok: true });
    expect(row()).toContain('Routing…');
    applyServer({ t: 'agoraRouted', item: need.item, ok: true, nodeId: 'w' });
    expect(row()).toContain('Routed to tests');
    applyServer({ t: 'agoraRouted', item: need.item, ok: false, error: 'held by amy/rho' });
    expect(row()).toContain('Couldn’t route: held by amy/rho');
  });

  it('spawns under the default root without a note, and Escape cancels', () => {
    find(form(), (el) => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() });
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: 'agoraRoute', item: need.item, spawnUnder: 'r' });
    vi.mocked(send).mockClear();
    find(form(), (el) => el.type === 'form').props.onKeyDown({ key: 'Escape', stopPropagation: vi.fn() });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it('the Route… action opens the form in place of itself', () => {
    const onRoute = vi.fn();
    find(call(BusRow, { row: need, routable: true, card: false, onCard: () => {}, routing: false, onRoute }), (el) => el.props.className === 'btn bus-route').props.onClick();
    expect(onRoute).toHaveBeenCalledWith(true);
    const open = call(BusRow, { row: need, routable: true, card: false, onCard: () => {}, routing: true, onRoute });
    expect(elements(open).some((el) => el.props.className === 'btn bus-route')).toBe(false);
    expect(elements(open).some((el) => el.type === RouteForm)).toBe(true);
  });
});

describe('Launcher', () => {
  const view = () => call(AgoraLauncherChoice, {});
  const box = () => find(view(), (el) => el.props.type === 'checkbox');
  const button = (label: string) => find(view(), (el) => el.type === 'button' && el.props.children === label);

  it('asks before replacing another launcher, and sends only on Replace', () => {
    update(() => ({ agora: { ...up, launcher: 'other' } }));
    expect(box().props.checked).toBe(false);
    box().props.onChange({ target: { checked: true } });
    expect(send).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(view())).toContain('Replace the other launcher; Tiller keeps a backup.');
    expect(button('Cancel').props.autoFocus).toBe(true); // focus moves into the dialog
    button('Cancel').props.onClick();
    expect(elements(view()).some((el) => el.props.role === 'alertdialog')).toBe(false);
    // and comes back to the checkbox once it is enabled again
    const focus = vi.fn();
    hooks.effects.length = 0;
    const tree = view();
    (find(tree, (el) => el.props.type === 'checkbox') as unknown as { ref: { current: unknown } }).ref.current = { focus };
    hooks.effects.forEach((fn) => fn());
    expect(focus).toHaveBeenCalledOnce();
    box().props.onChange({ target: { checked: true } });
    button('Replace').props.onClick();
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: 'agoraLauncher', enable: true });
    expect(box().props.disabled).toBe(true);
    expect(renderToStaticMarkup(view())).toContain('Saving…');
    applyServer({ t: 'agoraLauncherSet', ok: true, launcher: 'tiller' });
    expect(getState().agoraLauncherReq).toBeNull();
    expect(box().props).toMatchObject({ checked: true, disabled: false });
  });

  it('shows the command it wrote, warns when its tl is gone, and says Agora needs a restart', () => {
    update(() => ({ agora: { ...up, launcher: 'tiller', launcherCommand: ['/usr/bin/env', 'TL_HOME=/h', 'PATH=/bin', '/old/bin/tl', 'agora-launch', '--'], launcherMissing: true } }));
    const html = renderToStaticMarkup(view());
    expect(html).toContain('Runs /old/bin/tl');
    expect(html).toContain('That tl no longer exists.');
    expect(html).toContain('Agora picks a change up only when its daemon restarts; toggling “agents on” in Agora before then undoes it.');
  });

  it('switches at once when no other launcher is set, turns off, and shows a refusal', () => {
    update(() => ({ agora: { ...up, launcher: 'none' } }));
    box().props.onChange({ target: { checked: true } });
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: 'agoraLauncher', enable: true });
    update(() => ({ agora: { ...up, launcher: 'tiller' }, agoraLauncherReq: null }));
    box().props.onChange({ target: { checked: false } });
    expect(send).toHaveBeenLastCalledWith({ t: 'agoraLauncher', enable: false });
    applyServer({ t: 'agoraLauncherSet', ok: false, error: 'launch.json is not writable' });
    expect(renderToStaticMarkup(view())).toContain('launch.json is not writable');
    expect(getState().agora).toMatchObject({ launcher: 'tiller' });
  });
});
