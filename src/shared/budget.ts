// Spend caps (limits.nodeCapUsd, limits.treeCapUsd): spend measured against a cap, shared by the daemon and the web UI.
import { fmtUsd } from './spend.js';

/** Spend against a cap in USD. `incomplete`: some usage had no price, so `usd` is a lower bound. */
export interface Budget { usd: number; incomplete: boolean; cap: number }

/** Below 80 percent: ok; from 80 percent: warn; at or past the cap: stop. */
export type CapLevel = 'ok' | 'warn' | 'stop';
export const WARN_FRACTION = 0.8;

export const capLevel = (b: Budget): CapLevel => (b.usd >= b.cap ? 'stop' : b.usd >= b.cap * WARN_FRACTION ? 'warn' : 'ok');

/** `$5` or `$2.50`: a cap needs no cents when it has none. */
export const fmtCap = (usd: number) => `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;

/** `$3.10 of $5`, or `$3.10+ of $5` when the spend is only a lower bound. */
export const fmtBudget = (b: Budget) => `${fmtUsd(b.usd, b.incomplete)} of ${fmtCap(b.cap)}`;

/** Which threshold the last alert was sent for, at which cap: a different cap (raised or lowered) arms both thresholds again. */
export interface CapAlert { level: 'warn' | 'stop'; cap: number }

/** The level to alert about now, if it is higher than the one already alerted for this cap; else undefined. */
export function capAlertDue(b: Budget, last: CapAlert | undefined): 'warn' | 'stop' | undefined {
  const level = capLevel(b);
  if (level === 'ok') return undefined;
  const sent = last?.cap === b.cap ? last.level : undefined;
  return sent === 'stop' || sent === level ? undefined : level;
}
