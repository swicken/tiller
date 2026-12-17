import { describe, expect, it } from 'vitest';
import { capAlertDue, capLevel, fmtBudget } from './budget.js';

const at = (usd: number, cap = 5) => ({ usd, incomplete: false, cap });

describe('spend caps', () => {
  it('is ok below 80 percent, warns from 80 percent and stops at the cap', () => {
    expect([3.99, 4, 4.99, 5, 6].map((usd) => capLevel(at(usd)))).toEqual(['ok', 'warn', 'warn', 'stop', 'stop']);
  });

  it('alerts once per threshold, goes straight to stop past both, and alerts again after the cap changes', () => {
    expect(capAlertDue(at(3), undefined)).toBeUndefined();
    expect(capAlertDue(at(4.2), undefined)).toBe('warn');
    expect(capAlertDue(at(4.6), { level: 'warn', cap: 5 })).toBeUndefined();
    expect(capAlertDue(at(5), { level: 'warn', cap: 5 })).toBe('stop');
    expect(capAlertDue(at(7), { level: 'stop', cap: 5 })).toBeUndefined();
    expect(capAlertDue(at(5.5), undefined)).toBe('stop');
    // Raised from 5 to 6: 5.0 is past 80 percent of the new cap, so the parent hears of it again.
    expect(capAlertDue(at(5, 6), { level: 'stop', cap: 5 })).toBe('warn');
    expect(capAlertDue(at(5, 10), { level: 'stop', cap: 5 })).toBeUndefined();
  });

  it('shows spend against the cap, marking a lower bound', () => {
    expect(fmtBudget(at(3.1))).toBe('$3.10 of $5');
    expect(fmtBudget({ usd: 3.1, incomplete: true, cap: 2.5 })).toBe('$3.10+ of $2.50');
  });
});
