import { describe, expect, it } from 'vitest';
import { explainText, type Explanation } from './explain.js';

const now = Date.parse('2026-12-17T12:00:00');
const min = 60_000;
const base: Explanation = {
  id: 'n-1', title: 'worker', kind: 'claude', state: 'working', exited: false, changedAt: now - 2 * min,
  events: [], messages: { pending: [], receipts: [] },
};

describe('explainText', () => {
  it('explains a working node: activity, status line, events and the stall timer so far', () => {
    const text = explainText({
      ...base, activity: 'Bash: npm test', statusLine: { text: 'running the focused tests', at: now - min },
      events: [{ at: now - 3 * min, name: 'UserPromptSubmit' }, { at: now - 2 * min, name: 'PreToolUse', tool: 'Bash' }],
      stall: { limitMinutes: 5, quietMs: 2 * min, stalled: false }, messages: { pending: [], receipts: [], modPolledAt: now - 1000 },
    }, now);
    expect(text).toContain('n-1 "worker" is a Claude node.');
    expect(text).toMatch(/It is working since \d\d:\d\d:\d\d \(2m ago\): a turn began and has not ended\. Current activity: Bash: npm test\./);
    expect(text).toContain('Its own status line, set 1m ago: running the focused tests');
    expect(text).toContain('Stall timer: its status last changed 2m ago; it is flagged stalled after 5 minutes without a change (limits.stallMinutes)');
    expect(text).toContain('Its last 2 events (of 2 kept since the daemon started):');
    expect(text).toMatch(/\d\d:\d\d:\d\d PreToolUse Bash \(2m ago\)/);
    expect(text).toContain('No messages are waiting for it.');
    expect(text).toContain('Its plugin last polled the inbox just now.');
    expect(text).toContain('It has not reported an outcome.');
  });

  it('strips control and format characters from agent-supplied text, keeping the layout\'s newlines', () => {
    const text = explainText({
      ...base, title: 'evil\x1b]0;pwned\x07', activity: 'Bash: \x1b[2Jclear', statusLine: { text: 'ok\u202etxt', at: now },
      events: [{ at: now, name: 'PreToolUse\x1b[1m', tool: 'mcp\x9b31m' }],
      messages: { pending: [{ messageId: 'm-1', from: 'n-0\x1b[0m', text: 'hi\x1b[31m red\u200b', via: 'inbox' }], receipts: [] },
      outcome: { outcome: 'failed', summary: 'bad\x1bc reset', at: now },
    }, now);
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b\u202e]/);
    expect(text).toContain('n-1 "evil]0;pwned" is a Claude node.');
    expect(text).toContain('Current activity: Bash: [2Jclear.');
    expect(text).toContain('m-1 from n-0[0m');
    expect(text.split('\n\n').length).toBeGreaterThan(3); // paragraphs survive
  });

  it('explains a stalled node', () => {
    const text = explainText({ ...base, changedAt: now - 12 * min, stall: { limitMinutes: 5, quietMs: 12 * min, stalled: true } }, now);
    expect(text).toContain('It is flagged stalled: its status has not changed for 12m, past the limit of 5 minutes (limits.stallMinutes).');
    expect(text).toContain('No hook events have arrived since the daemon started.');
    expect(text).toContain('Its plugin has not polled the inbox since the daemon started');
  });

  it('explains a waiting node with a queued message and recent receipts', () => {
    const text = explainText({
      ...base, state: 'waiting', activity: 'question: which branch?',
      messages: {
        pending: [{ messageId: 'm-1', from: 'orchestrator (n-0)', text: 'Use tl/phase1\nas the base.', enqueuedAt: now - 30_000, via: 'inbox' }],
        receipts: [{ messageId: 'm-0', from: 'n-0', at: now - 10 * min, result: { outcome: 'delivered', retryable: false } }],
        modPolledAt: now - 2000,
      },
      gate: { state: 'failed', command: 'npm run typecheck' },
    }, now);
    expect(text).toContain('It is waiting for the human since');
    expect(text).toContain('It shows: question: which branch?.');
    expect(text).toContain('1 message is waiting for it; a queued message is delivered once it is idle after a normal turn end, and it is waiting now:');
    expect(text).toContain('  m-1 from orchestrator (n-0) queued 30s ago, in its plugin\'s inbox: Use tl/phase1 as the base.');
    expect(text).toContain('  m-0 from n-0 sent 10m ago: delivered');
    expect(text).toContain('Its completion gate last failed (npm run typecheck).');
    expect(text).not.toContain('Stall timer');
  });

  it('explains a usage-limit stop and a spend cap that holds messages', () => {
    const text = explainText({
      ...base, state: 'done', doneSource: 'stop', limit: { kind: 'usage', resumes: 1, resetsAt: now + 60 * min, resumeAt: now + 61 * min },
      capStopped: 'node spend $5.02 reached its $5 cap',
      messages: { pending: [{ messageId: 'm-2', from: 'n-0', text: 'next task', via: 'inbox' }], receipts: [], modPolledAt: now },
    }, now);
    expect(text).toMatch(/Its last turn stopped on Claude's usage limit, which resets at \d\d:\d\d:\d\d\. The daemon has sent 1 continue message for it; the next is due at \d\d:\d\d:\d\d\./);
    expect(text).toContain('It gets no new work because of its spend cap: node spend $5.02 reached its $5 cap.');
    expect(text).toContain('1 message is waiting for it; they are held until the human raises its spend cap:');
    expect(explainText({ ...base, limit: { kind: 'throttle', resumes: 3, gaveUp: true } }, now)).toContain('an API throttle (rate limit or overload). The daemon has sent 3 continue messages for it; it has given up resuming.');
  });

  it('explains an idle node, an armed one, a trust watch and a worktree', () => {
    expect(explainText({ ...base, state: 'done', doneSource: 'sweep', stale: true }, now)).toContain('no hook arrived for 20 minutes, so the stale sweep marked it done');
    const armed = explainText({ ...base, state: 'armed', pending: { after: ['n-a', 'n-b'], afterSuccess: ['n-c'], met: ['n-b'] } }, now);
    expect(armed).toContain('It launches after n-a finishes a turn. It launches after n-c reports succeeded.');
    const fresh = explainText({
      ...base, state: 'unknown', trustWatchSince: now - 10_000,
      worktree: { repo: '/r', path: '/r/.claude/worktrees/n-1', branch: 'tl/n-1', base: 'tl/phase1', baseSha: 'abc',
        git: { branch: 'tl/n-1', base: 'tl/phase1', ahead: 1, behind: 0, dirty: 2, additions: 5, deletions: 1, conflicts: ['a.ts'] } },
    }, now);
    expect(fresh).toContain('no hook event has arrived since it launched');
    expect(fresh).toContain('watching its screen for Claude\'s folder-trust dialog since 10s ago');
    expect(fresh).toContain('Its worktree is /r/.claude/worktrees/n-1 on branch tl/n-1 from tl/phase1: 1 commit ahead of and 0 behind tl/phase1, 2 uncommitted files, would conflict with tl/phase1 in a.ts.');
  });
});
