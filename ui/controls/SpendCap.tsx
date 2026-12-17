import { useState } from 'react';
import type { NodeView } from '../../src/shared/protocol';
import { capLevel, fmtBudget, fmtCap, type Budget } from '../../src/shared/budget';
import { fmtUsd, INCOMPLETE_NOTE } from '../../src/shared/spend';
import { send } from '../conn';

const LEVEL_CLASS = { ok: '', warn: ' warn', stop: ' bad' } as const;

/** One cap as a row chip: `$3.10 of $5`, amber from 80 percent and red at the cap. */
function Chip({ b, label, stopped }: { b: Budget; label: string; stopped?: string }) {
  const level = capLevel(b);
  const title = [`${label}: ${fmtBudget(b)}`, b.incomplete && INCOMPLETE_NOTE, level === 'warn' && 'past 80 percent', stopped && `No new work: ${stopped}`].filter(Boolean).join('\n');
  return <span role="note" className={`count${LEVEL_CLASS[level]}`} aria-label={`${label}: ${fmtBudget(b)}`} title={title}>
    {level === 'stop' ? 'cap reached · ' : ''}{label === 'Tree spend cap' ? 'tree ' : ''}{fmtBudget(b)}</span>;
}

/** The row's spend-cap chips: the node's own cap, and on a root its tree's. Null with neither. */
export function BudgetChips({ node }: { node: NodeView }) {
  const b = node.budget;
  if (!b) return null;
  const tree = !node.parentId ? b.tree : undefined;
  // A child stopped by its tree's cap shows that, though only the root shows the tree's figures.
  const treeStopped = node.parentId && b.tree && capLevel(b.tree) === 'stop';
  return <>
    {b.node && <Chip b={b.node} label="Spend cap" stopped={b.stopped} />}
    {tree && <Chip b={tree} label="Tree spend cap" stopped={b.stopped} />}
    {treeStopped && <span role="note" className="count bad" title={`No new work: ${b.stopped}`}>tree cap reached</span>}
  </>;
}

/** Set one cap from the inspector: a dollar amount, or Clear to go back to the config's. */
function CapForm({ node, tree, budget }: { node: NodeView; tree: boolean; budget?: Budget }) {
  const [value, setValue] = useState('');
  const usd = Number(value), valid = value.trim() !== '' && usd > 0;
  const set = (to: number | null) => { send({ t: 'cap', id: node.id, usd: to, ...(tree ? { tree: true } : {}) }); setValue(''); };
  const label = tree ? 'tree cap' : 'cap';
  return <form className="spend-cap-form" onSubmit={(e) => { e.preventDefault(); if (valid) set(usd); }}>
    <span className={budget && capLevel(budget) !== 'ok' ? LEVEL_CLASS[capLevel(budget)].trim() : undefined}>{budget ? fmtBudget(budget) : 'No cap'}</span>
    <input type="number" min="0.01" step="any" inputMode="decimal" placeholder={budget ? fmtCap(budget.cap).slice(1) : 'USD'} value={value}
      onChange={(e) => setValue(e.target.value)} aria-label={`New ${label} in USD`} />
    <button type="submit" className="btn" disabled={!valid}>Set</button>
    {budget && <button type="button" className="btn" title={`Go back to the configured ${label} (limits.${tree ? 'treeCapUsd' : 'nodeCapUsd'})`} onClick={() => set(null)}>Clear</button>}
  </form>;
}

/** The inspector's Spend section: what the node spent, its cap and its tree's, each settable by the human. */
export function SpendCapFacts({ node, row }: { node: NodeView; row: (label: string, value: React.ReactNode) => React.ReactNode }) {
  const b = node.budget;
  return <>
    <h3>Spend</h3>
    <dl className="inspector-facts">
      {row('Spent', node.spentUsd !== undefined || node.spentIncomplete ? <span title={node.spentIncomplete ? INCOMPLETE_NOTE : undefined}>{fmtUsd(node.spentUsd ?? 0, node.spentIncomplete)}</span> : 'Nothing yet')}
      {row('Cap', <CapForm node={node} tree={false} budget={b?.node} />)}
      {row('Tree cap', <CapForm node={node} tree budget={b?.tree} />)}
    </dl>
    {b?.stopped && <p className="inspector-attention">No new work: {b.stopped}. Its turn in progress finishes; messages wait and spawns are refused until a cap is raised.</p>}
    {(b?.node?.incomplete || b?.tree?.incomplete) && <p className="inspector-empty">A + marks a lower bound: some usage had no price.</p>}
  </>;
}
