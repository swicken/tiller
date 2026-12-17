import type { PrStatus } from '../../src/shared/protocol';
import { fmtAge } from '../../src/shared/format';
import { send } from '../conn';
import { openAgoraLink, webLink } from '../agora/link';

const CHECK_GLYPH = { passing: '✓', failing: '✗', pending: '●', none: '' } as const;
const CHECK_TEXT = { passing: 'Checks passing', failing: 'Checks failing', pending: 'Checks running', none: 'No checks' } as const;
const REVIEW_TEXT = { approved: 'Approved', changes: 'Changes requested', required: 'Review required' } as const;
const STATE_TEXT = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' } as const;

/** Opens the PR in the default browser (app) or a new tab, without selecting the row. */
const open = (e: React.MouseEvent, url: string) => { e.preventDefault(); e.stopPropagation(); openAgoraLink(url); };

/** The row badge: PR number and check state; a merged or closed PR shows its state instead of its checks. */
export function PrBadge({ pr }: { pr: PrStatus }) {
  const finished = pr.state === 'merged' || pr.state === 'closed';
  const tone = finished ? '' : pr.checks === 'failing' ? ' bad' : pr.checks === 'pending' ? ' pending' : pr.checks === 'passing' ? ' ok' : '';
  const label = `PR #${pr.number}, ${STATE_TEXT[pr.state].toLowerCase()}${finished ? '' : `, ${CHECK_TEXT[pr.checks].toLowerCase()}`}${pr.review ? `, ${REVIEW_TEXT[pr.review].toLowerCase()}` : ''}`;
  return <a className={`count pr${tone}`} href={webLink(pr.url)} onClick={(e) => open(e, pr.url)} aria-label={label}
    title={`${label}: ${pr.title}${pr.failing?.length ? `\nFailing: ${pr.failing.map((c) => c.name).join(', ')}` : ''}`}>
    #{pr.number}{finished ? ` ${pr.state}` : pr.state === 'draft' ? ' draft' : ''}{!finished && CHECK_GLYPH[pr.checks] && ` ${CHECK_GLYPH[pr.checks]}`}
  </a>;
}

/** The inspector's section: the PR's details and links, a refresh, and, when checks fail, a button that sends them to the agent. */
export function PrSection({ nodeId, pr, agent }: { nodeId: string; pr: PrStatus; agent: boolean }) {
  const row = (label: string, value: React.ReactNode) => <div className="inspector-fact"><dt>{label}</dt><dd>{value}</dd></div>;
  return <>
    <h3>Pull request</h3>
    <dl className="inspector-facts">
      {row('PR', <a href={webLink(pr.url)} onClick={(e) => open(e, pr.url)}>#{pr.number} {pr.title}</a>)}
      {row('State', STATE_TEXT[pr.state])}
      {row('Checks', <span className={pr.checks === 'failing' ? 'bad' : undefined}>{CHECK_TEXT[pr.checks]}</span>)}
      {pr.failing?.map((c, i) => <div key={i} className="inspector-fact"><dt>Failing</dt><dd>{c.url && webLink(c.url) ? <a href={c.url} onClick={(e) => open(e, c.url!)}>{c.name}</a> : c.name}</dd></div>)}
      {row('Review', pr.review ? <span className={pr.review === 'changes' ? 'warn' : undefined}>{REVIEW_TEXT[pr.review]}</span> : 'Not required')}
      {row('Read', `${fmtAge(Date.now() - pr.at)} ago`)}
    </dl>
    <div className="inspector-actions">
      <button className="btn" onClick={() => send({ t: 'prRefresh', id: nodeId })} title="Read the pull request's status from GitHub now">Refresh</button>
      {agent && pr.checks === 'failing' && <button className="btn" onClick={() => send({ t: 'prFix', id: nodeId })}
        title="Send this node a message with the failing checks, their links and the end of each failed job's log, asking it to fix them">Send failing checks to agent</button>}
    </div>
  </>;
}
