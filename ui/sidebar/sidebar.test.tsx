import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { elements, type Element } from '../test-tree';
import { renderToStaticMarkup } from 'react-dom/server';
import { Sidebar, readSidebarDetails, saveSidebarDetails } from './Sidebar';
import { SidebarInspector } from './SidebarInspector';
import { App } from '../App';
import { NodeRow } from './NodeRow';
import { ItemChip } from '../agora/ItemChip';
import { SessionSwitcher } from './SessionSwitcher';
import { RenameInput } from '../controls/RenameInput';
import { applyServer, getState, setRenaming, update } from '../store';
import { send } from '../conn';
import { mk } from '../fixtures';
import type { NodeView } from '../../src/shared/protocol';
import { flattenSession } from './tree';

const hooks = vi.hoisted(() => ({ open: false, setOpen: vi.fn(), effects: [] as (() => unknown)[], refs: [] as { current: unknown }[] }));
vi.mock('react', async (original) => ({ ...await original<typeof import('react')>(), useState: () => [hooks.open, hooks.setOpen], useRef: () => hooks.refs.shift() ?? ({ current: null }), useMemo: (fn: () => unknown) => fn(), useEffect: (fn: () => unknown) => hooks.effects.push(fn) }));
vi.mock('../store', async (original) => {
  const store = await original<typeof import('../store')>();
  return { ...store, useStore: (select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()) };
});
vi.mock('../conn', () => ({ send: vi.fn() }));
vi.mock('./SidebarInspector', () => ({ SidebarInspector: () => null }));
vi.mock('../TerminalPane', () => ({ TerminalPane: () => null }));
vi.mock('../hooks', () => ({ useNow: () => 10_000, useDocumentSync: () => {} }));
function find(node: ReactNode, match: (el: Element) => boolean): Element {
  const el = elements(node).find(match);
  if (!el) throw Error('Missing control');
  return el;
}
const a = { ...mk('a', null, 1), cwd: '/current/root' };
const b = { ...mk('b', null, 2), cwd: '/other/root' };
const child = { ...mk('child', 'a', 3), cwd: '/child/worktree' };
beforeEach(() => {
  vi.clearAllMocks(); hooks.setOpen.mockReset(); hooks.open = false; hooks.effects.length = 0; hooks.refs.length = 0;
  update(() => ({ nodes: { a, b, child }, order: ['a', 'child', 'b'], selected: 'child', session: 'a', collapsed: [], opened: [], historyOpen: false, renaming: null, dialog: null }));
});

it('offers a single New session action with the current root cwd, even when a child is selected', () => {
  const switcher = SessionSwitcher();
  find(switcher, (el) => el.props.className === 'btn new-session').props.onClick();
  expect(getState().dialog).toEqual({ kind: 'spawn', parentId: null, cwd: a.cwd });
  expect(renderToStaticMarkup(<SessionSwitcher />).match(/>New session</g)).toHaveLength(1);
  update(() => ({ nodes: {}, order: [], session: null }));
  find(SessionSwitcher(), (el) => el.props.className === 'btn new-session').props.onClick();
  expect(getState().dialog).toEqual({ kind: 'spawn', parentId: null, cwd: '' });
});

it('renames the current session root inline from the pencil, even when a child or history is selected', () => {
  update(() => ({ historyOpen: true }));
  const tree = SessionSwitcher();
  const pencil = find(tree, (el) => el.props['aria-label'] === 'Rename session');
  // One visual control of two sibling buttons, each focusable and activated natively by Enter and Space.
  expect(pencil.type).toBe('button'); expect(pencil.props.title).toBe('Rename session');
  const select = find(tree, (el) => el.props.className === 'session-select');
  expect(select.props.children.filter(Boolean).map((el: Element) => [el.type, el.props.className])).toEqual([['button', 'current'], ['button', 'session-rename']]);
  expect(elements(find(tree, (el) => el.props.className === 'current').props.children).some((el) => el.type === 'button')).toBe(false);
  pencil.props.onClick();
  expect(getState().renaming).toEqual({ id: 'a', at: 'session' });
  expect(getState().selected).toBe('child'); expect(getState().dialog).toBeNull();
  expect(hooks.setOpen).toHaveBeenCalledExactlyOnceWith(false);
  const editor = find(SessionSwitcher(), (el) => el.type === RenameInput);
  expect(editor.props).toEqual({ id: 'a', title: 'a' });
  expect(elements(SessionSwitcher()).some((el) => el.props.className === 'current')).toBe(false);
  update(() => ({ nodes: {}, order: [], session: null }));
  expect(elements(SessionSwitcher()).some((el) => el.props['aria-label'] === 'Rename session')).toBe(false);
});

it('opens the session list from the rest of the selector and renames on right-click', () => {
  find(SessionSwitcher(), (el) => el.props.className === 'current').props.onClick();
  expect(hooks.setOpen).toHaveBeenLastCalledWith(true); expect(getState().renaming).toBeNull();
  const preventDefault = vi.fn();
  find(SessionSwitcher(), (el) => el.props.className === 'session-select').props.onContextMenu({ preventDefault });
  expect(preventDefault).toHaveBeenCalled(); expect(getState().renaming).toEqual({ id: 'a', at: 'session' });
  expect(hooks.setOpen).toHaveBeenLastCalledWith(false);
});

it('opens session navigation from the keyboard, switches roots, and closes the menu', () => {
  const preventDefault = vi.fn();
  find(SessionSwitcher(), (el) => el.props.className === 'current').props.onKeyDown({ key: 'ArrowDown', preventDefault });
  expect(preventDefault).toHaveBeenCalled(); expect(hooks.setOpen).toHaveBeenCalledWith(true);
  hooks.open = true;
  const options = elements(SessionSwitcher()).filter((el) => el.props.role === 'menuitemradio');
  expect(options.map((el) => el.props['aria-checked'])).toEqual([true, false]);
  options[1].props.onClick();
  expect(getState().session).toBe('b'); expect(getState().selected).toBe('b');
  expect(hooks.setOpen).toHaveBeenLastCalledWith(false);
});

it('supports wrapping arrow navigation and Home/End within the session menu', () => {
  hooks.open = true;
  const items = [{ focus: vi.fn() }, { focus: vi.fn() }, { focus: vi.fn() }];
  const menu = find(SessionSwitcher(), (el) => el.props.role === 'menu');
  for (const [key, current, next] of [['ArrowUp', 0, 2], ['ArrowDown', 2, 0], ['Home', 1, 0], ['End', 1, 2]] as const) {
    const preventDefault = vi.fn();
    menu.props.onKeyDown({ key, target: items[current], currentTarget: { querySelectorAll: () => items }, preventDefault });
    expect(items[next].focus).toHaveBeenCalled(); expect(preventDefault).toHaveBeenCalled();
  }
});

it('keeps WebKit mouse focus changes from removing session options before click, in both directions', () => {
  update((s) => ({ nodes: { ...s.nodes, b: { ...b, kind: 'agent', harness: 'codex', status: { ...b.status, model: 'gpt-6.1-sol' } } } }));
  hooks.setOpen.mockImplementation((open: boolean) => { hooks.open = open; });
  const trigger = { focus: vi.fn() };
  const box = { contains: (target: unknown) => target === trigger };
  const render = () => {
    hooks.refs.push({ current: box }, { current: trigger }, { current: null });
    return SessionSwitcher();
  };
  for (const id of ['b', 'a']) {
    find(render(), (el) => el.props.className === 'current').props.onClick();
    let tree = render();
    const option = elements(tree).find((el) => el.props.role === 'menuitemradio' && !el.props['aria-checked'])!;
    let prevented = false;
    option.props.onMouseDown?.({ button: 0, preventDefault: () => { prevented = true; } });
    // macOS WebKit blurs the focused option without focusing the clicked button.
    // React flushes that blur before mouseup/click, so a closed menu loses the click.
    if (!prevented) tree.props.onBlur({ currentTarget: box, relatedTarget: null });
    tree = render();
    expect(hooks.open).toBe(true);
    find(tree, (el) => el.props.role === 'menuitemradio' && !el.props['aria-checked']).props.onClick();
    expect(getState().session).toBe(id);
    expect(getState().selected).toBe(id);
    expect(hooks.open).toBe(false);
    expect(trigger.focus).toHaveBeenCalledTimes(id === 'b' ? 1 : 2);
  }
});

it('lets a WebKit pointer click on the open trigger close the menu without reopening it', () => {
  hooks.open = true;
  hooks.setOpen.mockImplementation((open: boolean) => { hooks.open = open; });
  const box = { contains: () => false };
  const trigger = { focus: vi.fn() };
  const render = () => {
    hooks.refs.push({ current: box }, { current: trigger }, { current: null });
    return SessionSwitcher();
  };
  let tree = render();
  let prevented = false;
  find(tree, (el) => el.props.className === 'current').props.onMouseDown?.({ button: 0, preventDefault: () => { prevented = true; } });
  if (!prevented) tree.props.onBlur({ currentTarget: box, relatedTarget: null });
  tree = render();
  find(tree, (el) => el.props.className === 'current').props.onClick();
  expect(hooks.open).toBe(false);
  expect(trigger.focus).toHaveBeenCalledOnce();
});

it('closes the session menu on focus departure and outside clicks, and restores focus on Escape', () => {
  hooks.open = true;
  const trigger = { focus: vi.fn() };
  const item = { focus: vi.fn() };
  const box = { contains: (target: unknown) => target === item || target === trigger };
  hooks.refs.push({ current: box }, { current: trigger }, { current: { querySelector: () => item } });
  const listeners = new Map<string, (e: any) => void>();
  vi.stubGlobal('addEventListener', (name: string, listener: (e: any) => void) => listeners.set(name, listener));
  vi.stubGlobal('removeEventListener', vi.fn());
  const tree = SessionSwitcher();
  const cleanup = hooks.effects.at(-1)!() as () => void;
  expect(item.focus).toHaveBeenCalledOnce();
  tree.props.onBlur({ currentTarget: box, relatedTarget: item });
  listeners.get('mousedown')!({ target: item });
  expect(hooks.setOpen).not.toHaveBeenCalled();
  tree.props.onBlur({ currentTarget: box, relatedTarget: {} });
  expect(hooks.setOpen).toHaveBeenLastCalledWith(false);
  hooks.setOpen.mockClear();
  listeners.get('mousedown')!({ target: {} });
  expect(hooks.setOpen).toHaveBeenCalledWith(false);
  const preventDefault = vi.fn();
  listeners.get('keydown')!({ key: 'Escape', preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(trigger.focus).toHaveBeenCalledOnce();
  cleanup();
  expect(removeEventListener).toHaveBeenCalledWith('mousedown', listeners.get('mousedown'));
  expect(removeEventListener).toHaveBeenCalledWith('keydown', listeners.get('keydown'));
  vi.unstubAllGlobals();
});

it('keeps Settings, History, and Clear exited reachable without a redundant footer New child', () => {
  const settings = vi.fn();
  const exited = mk('exited', 'a', 0, { exited: true });
  update((s) => ({ nodes: { ...s.nodes, exited }, order: [...s.order, exited.id] }));
  const sidebar = Sidebar({ onSettings: settings });
  const footer = find(sidebar, (el) => el.type === 'footer');
  const buttons = elements(footer).filter((el) => el.type === 'button');
  buttons[0].props.onClick(); expect(settings).toHaveBeenCalledOnce();
  buttons[1].props.onClick(); expect(send).toHaveBeenCalledWith({ t: 'prune' });
  buttons[2].props.onClick(); expect(getState().historyOpen).toBe(true);
  expect(JSON.stringify(footer)).not.toContain('New child');
});

it('preserves tree keyboard selection and collapse, while ignoring rename input keys', () => {
  update(() => ({ selected: 'a' }));
  const tree = () => find(Sidebar({ onSettings: () => {} }), (el) => el.props.role === 'tree');
  const focus = vi.fn();
  const key = (value: string, tagName = 'DIV') => tree().props.onKeyDown({ key: value, target: { closest: () => tagName === 'INPUT' ? {} : null }, currentTarget: { querySelectorAll: () => [{ dataset: { id: getState().selected }, focus }] }, preventDefault: vi.fn() });
  key('ArrowLeft'); expect(getState().collapsed).toEqual(['a']);
  key('ArrowRight'); expect(getState().collapsed).toEqual([]);
  key('j'); expect(getState().selected).toBe('child'); expect(focus).toHaveBeenCalledOnce();
  key('k', 'INPUT'); expect(getState().selected).toBe('child');
  key('k'); expect(getState().selected).toBe('a');
});

it('retains collapsed descendant attention, gate, unmerged and errored signals with accessible depth', () => {
  const node = { ...a, gate: 'failed' as const, status: { ...a.status, state: 'done' as const, errored: true, git: { branch: 'tl/a', base: 'main', ahead: 1, behind: 0, dirty: 0, additions: 2, deletions: 0 } } };
  const blocked = mk('blocked', 'a', 2, { state: 'blocked' });
  update(() => ({ nodes: { a: node, blocked }, order: ['a', 'blocked'], selected: 'a', collapsed: ['a'] }));
  const row = flattenSession(getState().nodes, getState().order, 'a', ['a'])[0];
  const html = renderToStaticMarkup(<NodeRow row={row} />);
  for (const text of ['aria-level="1"', 'aria-expanded="false"', 'gate failed', 'changes', '1 needs you', 'errored']) expect(html).toContain(text);
  const caret = find(NodeRow({ row }), (el) => el.props['aria-label'] === 'Expand');
  caret.props.onClick({ stopPropagation: vi.fn() });
  expect(getState().collapsed).toEqual([]);
});

it('signals on the row when the repository now uses another account', () => {
  const row = (node: typeof a) => renderToStaticMarkup(<NodeRow row={{ node, depth: 0, hasChildren: false, collapsed: false, descendants: [], guides: [], last: true }} />);
  expect(row({ ...a, account: 'work', repoAccount: 'other' }))
    .toContain('<span class="count warn" title="Runs in work; this repository now uses other. Start a new session to switch.">account changed</span>');
  expect(row({ ...a, account: 'work' })).not.toContain('account changed');
});

it('preserves inline rename commit, cancellation and click-away handlers', () => {
  setRenaming({ id: child.id, at: 'row' });
  const input = RenameInput({ id: child.id, title: child.title });
  // Enter is consumed so it cannot also activate the control that regains focus when the editor closes.
  const preventDefault = vi.fn();
  input.props.onKeyDown({ key: 'Enter', currentTarget: { value: '  New title  ' }, stopPropagation: vi.fn(), preventDefault });
  expect(send).toHaveBeenCalledWith({ t: 'rename', id: child.id, title: 'New title' }); expect(preventDefault).toHaveBeenCalled();
  expect(getState().renaming).toBeNull();
  vi.clearAllMocks(); setRenaming({ id: child.id, at: 'row' });
  input.props.onKeyDown({ key: 'Escape', stopPropagation: vi.fn() });
  expect(getState().renaming).toBeNull(); expect(send).not.toHaveBeenCalled();
  setRenaming({ id: child.id, at: 'row' });
  input.props.onBlur({ target: { value: 'Clicked away' } });
  expect(send).toHaveBeenCalledWith({ t: 'rename', id: child.id, title: 'Clicked away' });
  expect(getState().renaming).toBeNull();
});

it('gives the selected leaf a roving tab stop and selects a directly focused row', () => {
  const rows = flattenSession(getState().nodes, getState().order, 'a', []);
  expect(NodeRow({ row: rows[0] }).props.tabIndex).toBe(-1);
  expect(NodeRow({ row: rows[1] }).props.tabIndex).toBe(0);
  const root = NodeRow({ row: rows[0] });
  const target = {};
  root.props.onFocus({ target, currentTarget: target });
  expect(getState().selected).toBe('a');
  expect(NodeRow({ row: rows[0] }).props.tabIndex).toBe(0);
  expect(NodeRow({ row: rows[1] }).props.tabIndex).toBe(-1);
});

it.each(['button', 'input', 'textarea', 'select', 'menu'])('leaves nested %s navigation to that control', () => {
  const tree = find(Sidebar({ onSettings: () => {} }), (el) => el.props.role === 'tree');
  const preventDefault = vi.fn();
  tree.props.onKeyDown({ key: 'ArrowUp', target: { closest: () => ({}) }, preventDefault });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(getState().selected).toBe('child');
});

it('keeps an entry tab stop when the selected descendant is collapsed out of the tree', () => {
  update(() => ({ collapsed: ['a'] }));
  const sidebar = Sidebar({ onSettings: () => {} });
  const rows = elements(sidebar).filter((el) => el.type === NodeRow);
  expect(rows).toHaveLength(1);
  expect(rows[0].props.tabStop).toBe(true);
  expect(find(sidebar, (el) => el.props.role === 'tree').props.tabIndex).toBe(-1);
});

it('guides the empty state to the single sidebar New session action', () => {
  update(() => ({ nodes: {}, order: [], selected: null, session: null, archived: null }));
  const empty = find(App(), (el) => el.props.className === 'empty');
  expect(elements(empty).filter((el) => el.type === 'button')).toHaveLength(0);
  expect(JSON.stringify(empty.props.children)).toContain('Choose New session in the sidebar to get started.');
});

it.each(['Enter', ' '])('selects the focused row with %j without scrolling or opening child actions', (key) => {
  const tree = find(Sidebar({ onSettings: () => {} }), (el) => el.props.role === 'tree');
  const preventDefault = vi.fn();
  tree.props.onKeyDown({ key, target: { closest: () => null }, preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(getState().selected).toBe('child');
  expect(getState().dialog).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('moves direct tree-row focus to the row selected by Cmd+number before subsequent navigation', () => {
  update(() => ({ selected: 'a' }));
  let shortcut: (event: Record<string, unknown>) => void = () => {};
  vi.stubGlobal('addEventListener', (_type: string, handler: typeof shortcut) => { shortcut = handler; });
  App(); hooks.effects.pop()!();
  const active = { getAttribute: () => 'treeitem' };
  vi.stubGlobal('document', { activeElement: active });
  const preventDefault = vi.fn();
  shortcut({ metaKey: true, key: '2', preventDefault });
  expect(getState().selected).toBe('child');
  expect(preventDefault).toHaveBeenCalledOnce();
  const tree = find(Sidebar({ onSettings: () => {} }), (el) => el.props.role === 'tree');
  const selectedRow = { focus: vi.fn(), scrollIntoView: vi.fn() };
  tree.props.ref.current = { querySelector: () => selectedRow, contains: (el: unknown) => el === active };
  hooks.effects.pop()!();
  expect(selectedRow.focus).toHaveBeenCalledOnce();
  expect(selectedRow.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  vi.unstubAllGlobals();
});

it.each(['button', 'input', 'menu', 'terminal'])('selection synchronization preserves nested or external %s focus', (role) => {
  const active = { getAttribute: () => role };
  vi.stubGlobal('document', { activeElement: active });
  const tree = find(Sidebar({ onSettings: () => {} }), (el) => el.props.role === 'tree');
  const selectedRow = { focus: vi.fn(), scrollIntoView: vi.fn() };
  tree.props.ref.current = { querySelector: () => selectedRow, contains: () => role !== 'terminal' };
  hooks.effects.pop()!();
  expect(selectedRow.focus).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it.each([null, '', 'invalid', '1', 'true'])('opens the drawer by default for preference %j', (value) => {
  vi.stubGlobal('localStorage', { getItem: () => value });
  expect(readSidebarDetails()).toBe(true);
  vi.unstubAllGlobals();
});

it('follows selection while open, persists closing across selection and reload, and reopens from the bottom strip', () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) });
  hooks.open = readSidebarDetails();
  let sidebar = Sidebar({ onSettings: () => {} });
  expect(find(sidebar, (el) => el.type === SidebarInspector).props.node).toBe(child);
  expect(elements(sidebar).some((el) => el.props.className === 'session-activity' || el.props.className === 'details-reopen')).toBe(false);
  update(() => ({ selected: 'a' }));
  sidebar = Sidebar({ onSettings: () => {} });
  expect(find(sidebar, (el) => el.type === SidebarInspector).props.node).toBe(a);
  find(sidebar, (el) => el.type === SidebarInspector).props.onClose();
  expect(hooks.setOpen).toHaveBeenLastCalledWith(false);
  expect(stored.get('tl.sidebarDetails')).toBe('0');
  hooks.open = readSidebarDetails();
  update(() => ({ selected: 'child' }));
  sidebar = Sidebar({ onSettings: () => {} });
  expect(elements(sidebar).some((el) => el.type === SidebarInspector)).toBe(false);
  const reopen = find(sidebar, (el) => el.props.className === 'details-reopen');
  expect(reopen.props['aria-expanded']).toBe(false);
  reopen.props.onClick();
  expect(hooks.setOpen).toHaveBeenLastCalledWith(true);
  expect(stored.get('tl.sidebarDetails')).toBe('1');
  hooks.open = readSidebarDetails();
  expect(find(Sidebar({ onSettings: () => {} }), (el) => el.type === SidebarInspector).props.node).toBe(child);
  update(() => ({ historyOpen: true }));
  expect(elements(Sidebar({ onSettings: () => {} })).some((el) => el.type === SidebarInspector || el.props.role === 'tree')).toBe(false);
  expect(readSidebarDetails()).toBe(true);
  vi.unstubAllGlobals();
});

it('focuses the mounted drawer only after an explicit reopen and restores the mounted strip on close', () => {
  const strip = { focus: vi.fn() }, separator = { focus: vi.fn() };
  const buttonRef = { current: strip }, requested = { current: false };
  const treeRef = { current: { parentElement: { querySelector: vi.fn(() => separator) } } };
  const render = (open: boolean) => {
    hooks.open = open;
    hooks.refs.push(buttonRef, requested, treeRef);
    const sidebar = Sidebar({ onSettings: () => {} });
    return { sidebar, focusEffect: hooks.effects.at(-2)! };
  };
  const initial = render(true);
  initial.focusEffect();
  expect(separator.focus).not.toHaveBeenCalled();
  find(initial.sidebar, (el) => el.type === SidebarInspector).props.onClose();
  const closed = render(false);
  closed.focusEffect();
  expect(strip.focus).toHaveBeenCalledOnce();
  find(closed.sidebar, (el) => el.props.className === 'details-reopen').props.onClick();
  const reopened = render(true);
  reopened.focusEffect();
  expect(separator.focus).toHaveBeenCalledOnce();
  expect(requested.current).toBe(false);
});

it('defaults open when storage is unavailable and tolerates saving', () => {
  vi.stubGlobal('localStorage', { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); } });
  expect(readSidebarDetails()).toBe(true);
  expect(() => saveSidebarDetails(false)).not.toThrow();
  vi.unstubAllGlobals();
});

it('shows reported model, effort and context on agent rows and falls back to launch configuration', () => {
  const configured = { ...child, kind: 'agent' as const, harness: 'codex' as const, model: 'gpt-6.1-sol', effort: 'high' as const };
  const output = (node: NodeView) => renderToStaticMarkup(<NodeRow row={{ node, depth: 1, hasChildren: false, collapsed: false, descendants: [], guides: [], last: true }} />);
  let html = output(configured);
  for (const value of ['gpt-6.1-sol', '>high<', '>working<']) expect(html).toContain(value);
  html = output({ ...configured, status: { ...configured.status, model: 'claude-sonnet-5-5', effort: 'medium', contextPct: 0 } });
  for (const value of ['sonnet 5.5', '>med<', '0%']) expect(html).toContain(value);
  expect(html).not.toContain('gpt-6.1-sol');
  html = output({ ...configured, status: { ...configured.status, git: { branch: 'tl/reported-branch', base: 'main', ahead: 0, behind: 0, dirty: 0, additions: 0, deletions: 0 } } });
  expect(html).toContain('>tl/reported-branch<');
  html = output({ ...configured, model: undefined, effort: undefined });
  expect(html).toContain('>codex<');
  expect(html).not.toContain('row-effort'); expect(html).not.toContain('class="ctx');
  const terminal = { ...configured, kind: 'terminal' as const, status: { ...configured.status, state: 'none' as const } };
  html = renderToStaticMarkup(<NodeRow row={{ node: terminal, depth: 0, hasChildren: false, collapsed: false, descendants: [], guides: [], last: true }} />);
  expect(html).toContain('terminal ·');
  expect(html).not.toContain('row-meta');
});

it('keeps reported outcomes distinct from process state and gate, and surfaces hidden unread and stalled activity', () => {
  const node = { ...a, gate: 'running' as const, outcome: { outcome: 'failed' as const, summary: 'Needs another attempt', at: 0 }, worktree: { branch: 'tl/a', base: 'main', baseSha: 'abc', repo: '/repo', path: '/gone', missing: true } };
  const hidden = { ...child, unread: true, status: { ...child.status, stalled: true } };
  update(() => ({ nodes: { a: node, child: hidden }, order: ['a', 'child'], collapsed: ['a'] }));
  const row = flattenSession(getState().nodes, getState().order, 'a', ['a'])[0];
  const html = renderToStaticMarkup(<NodeRow row={row} />);
  for (const text of ['>Needs changes<', 'aria-label="Reported task outcome: Needs changes"', 'title="Reported task outcome: Needs changes · Needs another attempt"', 'gate running', 'working', 'worktree missing', 'unread', 'stalled below']) expect(html).toContain(text);
  expect(html).not.toContain('outcome failed');
  expect(html).not.toContain('errored');
});

it('flags a branch that conflicts with its base, listing the files in the tooltip', () => {
  const node = { ...a, status: { ...a.status, git: { branch: 'tl/a', base: 'main', ahead: 1, behind: 2, dirty: 0, additions: 1, deletions: 0, conflicts: ['README', 'src/x.ts'] } } };
  const html = renderToStaticMarkup(<NodeRow row={{ node, depth: 0, hasChildren: false, collapsed: false, descendants: [], guides: [], last: true }} />);
  expect(html).toContain(`title="Merging main into tl/a would conflict in:\nREADME\nsrc/x.ts">conflicts with base · 2</span>`);
});

it.each(['errored', 'exited'] as const)('keeps a successful report independent from %s runtime state and a failed gate', (state) => {
  const node = { ...a, status: { ...a.status, state: 'done' as const, errored: state === 'errored', exited: state === 'exited' },
    gate: 'failed' as const, outcome: { outcome: 'succeeded' as const, at: 0 } };
  const row = flattenSession({ a: node }, ['a'], 'a', [])[0];
  const html = renderToStaticMarkup(<NodeRow row={row} />);
  for (const text of ['>outcome succeeded<', 'aria-label="Reported task outcome: succeeded"', 'gate failed', `>${state}<`]) expect(html).toContain(text);
  expect(html).not.toContain('Needs changes');
});

it('keeps Cmd+0 as the tree entry point without selecting or opening node actions', () => {
  let shortcut: (event: Record<string, unknown>) => void = () => {};
  vi.stubGlobal('addEventListener', (_type: string, handler: typeof shortcut) => { shortcut = handler; });
  App(); hooks.effects.pop()!();
  const focus = vi.fn(); const querySelector = vi.fn(() => ({ focus }));
  vi.stubGlobal('document', { querySelector });
  const preventDefault = vi.fn();
  shortcut({ metaKey: true, key: '0', preventDefault });
  expect(querySelector).toHaveBeenCalledWith('.tree');
  expect(focus).toHaveBeenCalledOnce();
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(getState().selected).toBe('child');
  expect(getState().dialog).toBeNull();
  vi.unstubAllGlobals();
});

describe('Agora row signals', () => {
  const on = { onBus: true as const, alias: 'swicken/jay', item: 'SymmakOS/agora#424', idle: false, queued: 2, needs: 3 };
  const row = (node: NodeView) => renderToStaticMarkup(<NodeRow row={{ node, depth: 0, hasChildren: false, collapsed: false, descendants: [], guides: [], last: true }} />);
  const up = { available: true as const, member: 'swicken', connected: true };

  it('renders nothing Agora, not even an empty signals line, while the bus is absent', () => {
    for (const agora of [undefined, { available: false as const, reason: 'no-daemon' as const }]) {
      applyServer({ t: 'snapshot', nodes: [a], ...(agora && { agora }) });
      expect(row({ ...a, agora: on })).toBe(row(a));
      expect(row({ ...a, agora: on })).not.toContain('row-signals');
    }
  });

  it('shows the short alias and item with full keys in titles, the needs badge and the queued dot', () => {
    applyServer({ t: 'snapshot', nodes: [a], agora: up });
    const html = row({ ...a, agora: on });
    expect(html).toContain('title="Agora alias: swicken/jay">jay</span>');
    expect(html).toMatch(/<button type="button" class="count agora agora-item" aria-label="Agora item SymmakOS\/agora#424: show its card" title="Holds Agora item: SymmakOS\/agora#424. Click for its card">agora#424<\/button>/);
    expect(html).toContain('>3 needs</span>');
    expect(html).toContain('aria-label="2 bus messages queued"');
    const quiet = row({ ...a, agora: { onBus: true, alias: 'swicken/kay', item: 'github-intake', idle: true, queued: 0, needs: 0 } });
    expect(quiet).toContain('>github-intake</button>');
    expect(quiet).not.toContain('need');
    expect(quiet).not.toContain('agora-queued');
  });

  it('the item chip selects its node and reveals the card; Alt- or Cmd-click opens a known web link instead', () => {
    const b = mk('b', null, 1);
    applyServer({ t: 'snapshot', nodes: [a, { ...b, agora: on }], agora: up });
    const ev = (mods: { altKey?: boolean; metaKey?: boolean } = {}) => ({ altKey: false, metaKey: false, stopPropagation: vi.fn(), preventDefault: vi.fn(), ...mods });
    const chip = () => ItemChip({ nodeId: 'b', item: on.item });
    update(() => ({ selected: 'a', agoraReveal: false }));
    const plain = ev();
    chip().props.onClick(plain);
    expect(plain.stopPropagation).toHaveBeenCalled(); // the row's own click does not run as well
    expect(getState()).toMatchObject({ selected: 'b', agoraReveal: true });

    // Without a card the link is unknown, so Alt-click also shows the card.
    update(() => ({ selected: 'a', agoraReveal: false }));
    chip().props.onClick(ev({ altKey: true }));
    expect(getState()).toMatchObject({ selected: 'b', agoraReveal: true });

    const open = vi.fn();
    vi.stubGlobal('window', { open });
    update(() => ({ selected: 'a', agoraReveal: false, agoraCard: { item: on.item, card: { item: on.item, needs: [], link: 'https://agora.example/424' } } }));
    expect(chip().props.title).toContain('Alt- or Cmd-click opens it');
    chip().props.onClick(ev({ metaKey: true }));
    chip().props.onKeyDown({ key: 'Enter', ...ev({ altKey: true }) });
    expect(open.mock.calls).toEqual([['https://agora.example/424', '_blank', 'noopener,noreferrer'], ['https://agora.example/424', '_blank', 'noopener,noreferrer']]);
    expect(getState()).toMatchObject({ selected: 'a', agoraReveal: false });

    // A link that is not http(s) never opens; the chip shows the card instead.
    update(() => ({ agoraCard: { item: on.item, card: { item: on.item, needs: [], link: 'javascript:alert(1)' } } }));
    chip().props.onClick(ev({ altKey: true }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(getState().agoraReveal).toBe(true);
    vi.unstubAllGlobals();
    update(() => ({ agoraCard: null, agoraReveal: false }));
  });

  it('the sidebar opens its details when a chip asks for the card', () => {
    hooks.effects.length = 0;
    hooks.setOpen.mockClear();
    update(() => ({ agoraReveal: true, historyOpen: false }));
    vi.stubGlobal('document', { activeElement: null });
    Sidebar({ onSettings: () => {} });
    hooks.effects.forEach((fn) => fn());
    expect(hooks.setOpen).toHaveBeenCalledWith(true);
    vi.unstubAllGlobals();
    update(() => ({ agoraReveal: false }));
  });

  it('marks the lead node with a lead chip naming the member’s lead, and no other node', () => {
    applyServer({ t: 'snapshot', nodes: [a], agora: up });
    const lead = row({ ...a, agora: { ...on, lead: true } });
    expect(lead).toContain('<span role="note" class="count agora-lead" aria-label="Agora lead" title="swicken/lead: this node is your Agora lead">♛ lead</span>');
    expect(row({ ...a, agora: on })).not.toContain('agora-lead');
    applyServer({ t: 'agora', state: { available: false, reason: 'disabled' } });
    expect(row({ ...a, agora: { ...on, lead: true } })).not.toContain('lead');
  });

  it('offers Bus in the footer only while Agora is available, and shows the panel in place of the tree', () => {
    const footer = () => elements(find(Sidebar({ onSettings: () => {} }), (el) => el.type === 'footer')).filter((el) => el.type === 'button');
    vi.stubGlobal('document', { activeElement: null });
    for (const agora of [undefined, { available: false as const, reason: 'no-team' as const }]) {
      applyServer({ t: 'snapshot', nodes: [a], ...(agora && { agora }) });
      update(() => ({ busOpen: true }));
      expect(footer().map((el) => el.props.children)).not.toContain('Bus');
      expect(elements(Sidebar({ onSettings: () => {} })).some((el) => el.props.role === 'tree')).toBe(true);
    }
    applyServer({ t: 'snapshot', nodes: [a], agora: up });
    update(() => ({ busOpen: false, historyOpen: true }));
    footer().find((el) => el.props.children === 'Bus')!.props.onClick();
    expect(getState()).toMatchObject({ busOpen: true, historyOpen: false });
    expect(elements(Sidebar({ onSettings: () => {} })).some((el) => el.props.role === 'tree')).toBe(false);
    vi.unstubAllGlobals();
    update(() => ({ busOpen: false }));
  });

  it('shows no row signals for a session that is not on the bus', () => {
    applyServer({ t: 'snapshot', nodes: [a], agora: up });
    expect(row({ ...a, agora: { onBus: false } })).toBe(row(a));
  });

  it('follows agora messages: the bus going away hides the signals again', () => {
    applyServer({ t: 'snapshot', nodes: [a] });
    applyServer({ t: 'agora', state: up });
    expect(row({ ...a, agora: on })).toContain('>jay<');
    applyServer({ t: 'agora', state: { available: false, reason: 'disabled' } });
    expect(row({ ...a, agora: on })).not.toContain('jay');
  });
});
