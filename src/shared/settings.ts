import { HARNESSES, PROFILES, HARNESS_EFFORTS, EFFORTS } from './harness-policy.js';
import type { ClaudeModelList, ProviderModelList } from './protocol.js';

/** Human/admin Settings HTTP contract. null removes an explicit override. */
export type SettingsScope = 'project' | 'home';
export interface SettingsEntry { value?: unknown; source: string }
export interface SettingsSnapshot {
  scope: SettingsScope;
  path: string;
  projectPath: string | null;
  revision: string;
  values: Record<string, unknown>;
  entries: Record<string, SettingsEntry>;
  inherited: Record<string, SettingsEntry>;
  /** Revision of the home file. claude.account always lives there, so a project-scope account change is checked against it. */
  homeRevision?: string;
  /**
   * claude.account, the account a root node here runs in, and the claude.accounts `projects` entry that decides it (absent:
   * the global default or none). At project scope, values['claude.account'] is the account listing this repo's exact path.
   */
  claudeAccount?: { effective?: string; project?: string };
  /** The models Claude Code lists for claudeAccount.effective (see ClaudeModelList); absent when the daemon does not discover them. */
  claudeModels?: ClaudeModelList;
  /** Home config claude.providers (empty while that list is invalid), each with its cached discovered models when there are any. */
  claudeProviders?: (ClaudeProviderEntry & { discovered?: ProviderModelList })[];
  /** Why the home file's claude.providers is invalid; Settings then leaves fixing it to the file. */
  claudeProvidersError?: string;
}
/** A local model server for Claude nodes (home config claude.providers; see docs/harnesses.md, Local models). */
export interface ClaudeProviderEntry { name: string; baseUrl: string; model?: string; contextWindow?: number }
/** POST /api/settings body that replaces claude.providers in the home file. */
export interface ClaudeProvidersSave { scope: 'home'; revision: string; claudeProviders: ClaudeProviderEntry[] }
export interface SettingsUpdate { scope: SettingsScope; nodeId?: string; revision: string; changes: Record<string, unknown | null>; /** Required for a project-scope claude.account change. */ homeRevision?: string }
/**
 * POST /api/settings body that replaces claude.accounts in the home file, matched by name: a kept account keeps its projects.
 * account (claude.account) is required when none are configured yet, and refused after: it has its own setting. create: the
 * daemon makes a new or changed configDir (mode 0700) first; otherwise it must already be a directory. openedWith: the account
 * names the form was opened with; a file listing other names (added or removed since) is a 409, as a stale revision is.
 */
export interface ClaudeAccountsSave { scope: 'home'; revision: string; openedWith: string[]; claudeAccounts: { account?: string; accounts: { name: string; configDir?: string; create?: boolean }[] } }
/** A Claude account name (claude.accounts[].name, claude.account), checked by the daemon and the setup form alike. */
export const CLAUDE_ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const CLAUDE_ACCOUNT_NAME_RULE = 'a name is 1-32 letters, digits, _ or -, starting with a letter or digit';
/** Names Claude Code accepts as --model aliases (checked in Claude Code 2.1.337); a provider named so would hide one. */
export const CLAUDE_MODEL_ALIASES = ['default', 'best', 'opus', 'sonnet', 'haiku', 'fable', 'mythos', 'opusplan', 'inherit'];
/** claude.providers[].name: an account-style name that is no Claude model alias and does not start with claude- (any case), checked by the daemon and the form alike. */
export const isReservedProviderName = (name: string): boolean => CLAUDE_MODEL_ALIASES.includes(name.toLowerCase()) || /^claude-/i.test(name);
/**
 * The context window a provider model gets unless claude.providers sets one for its default model. Servers such as oMLX
 * report their models' full window (1M tokens), so Claude Code would compact only near it, but the server's memory guard
 * refuses requests far earlier: oMLX's balanced tier on a 64 GB Mac with a 21 GB model allows about 39 GB, at roughly
 * 2.1 GB of KV cache per 25k tokens.
 */
export const PROVIDER_DEFAULT_WINDOW = 200_000;
/**
 * The window a node on a provider gets: the configured contextWindow when `id` is the provider's default model, else the
 * smaller of the server's reported window and PROVIDER_DEFAULT_WINDOW.
 */
export const providerWindow = (p: { model?: string; contextWindow?: number }, id: string, reported?: number): number =>
  (id === p.model ? p.contextWindow : undefined) ?? Math.min(reported ?? PROVIDER_DEFAULT_WINDOW, PROVIDER_DEFAULT_WINDOW);
export const CLAUDE_PROVIDER_NAME_RULE = `must not be a Claude model alias (${CLAUDE_MODEL_ALIASES.join(', ')}) or start with claude-`;
/** GET /api/settings?claudeConfigDir=PATH: what is there (~/ expanded), and why it can never be a configDir (error). */
export interface ClaudeConfigDirCheck { exists: boolean; directory: boolean; error?: string }
export interface SettingsField {
  key: string; label: string; type: 'text' | 'number' | 'boolean' | 'select' | 'lines';
  options?: readonly string[]; min?: number; integer?: boolean; description?: string;
  /** lines only: words that a single line saves as that string instead of a list. */
  keywords?: readonly string[];
}
/** Portable defaults used only after explicit profiles and legacy Claude roles. A built-in Claude effort reaches claude only
 * when the account's discovered model list says the model supports it (see src/daemon/claude-models.ts), since an alias
 * can resolve to a model without effort support on some providers:
 * https://code.claude.com/docs/en/model-config#adjust-effort-level
 */
export const SETTINGS_PROFILE_DEFAULTS: { [Harness in typeof HARNESSES[number]]: Record<typeof PROFILES[number], { model?: string; effort?: (typeof HARNESS_EFFORTS)[Harness][number] }> } = {
  claude: {
    orchestrator: { model: 'opus', effort: 'high' }, implementation: { model: 'opus', effort: 'medium' },
    explorer: { model: 'haiku', effort: 'medium' }, mechanical: { model: 'haiku', effort: 'low' }, reviewer: { model: 'opus', effort: 'high' },
  },
  codex: {
    orchestrator: { model: 'gpt-6-astra', effort: 'medium' }, implementation: { model: 'gpt-6.1-sol', effort: 'medium' },
    explorer: { model: 'gpt-6-luna', effort: 'high' }, mechanical: { model: 'gpt-6-luna', effort: 'low' }, reviewer: { model: 'gpt-6.1-sol', effort: 'high' },
  },
  pi: { orchestrator: {}, implementation: {}, explorer: {}, mechanical: {}, reviewer: {} },
};
const field = (key: string, type: SettingsField['type'], extra: Partial<SettingsField> = {}): SettingsField => ({ key, label: key.split('.').at(-1)!, type, ...extra });
export const SETTINGS_FIELDS: SettingsField[] = [
  ...HARNESSES.flatMap(h => PROFILES.flatMap(p => [field(`profiles.${h}.${p}.model`, 'text'), field(`profiles.${h}.${p}.effort`, 'select', { options: HARNESS_EFFORTS[h] })])),
  ...['orchestrator', 'worker'].flatMap(r => [field(`roles.${r}.model`, 'text'), field(`roles.${r}.effort`, 'select', { options: EFFORTS })]),
  field('claude.inheritMcpServers', 'boolean'),
  // Options are the configured claude.accounts names. Home scope sets claude.account; project scope lists the repo under that account's projects, in the home file.
  field('claude.account', 'select', { options: [] }),
  field('pi.extensions', 'lines', { keywords: ['all', 'none'] }),
  field('approvals.close', 'select', { options: ['never', 'done', 'always'] }), field('approvals.merge', 'boolean'),
  field('worktrees.isolation', 'select', { options: ['none', 'worktree'] }),
  field('worktrees.mergeStyle', 'select', { options: ['merge', 'squash', 'ff-only'] }),
  ...['branchPrefix', 'taskBranch'].map(k => field(`worktrees.${k}`, 'text')),
  ...['include', 'setup', 'teardown', 'protected'].map(k => field(`worktrees.${k}`, 'lines')),
  field('gate.command', 'text'), field('gate.retries', 'number', { min: 0, integer: true }), field('gate.timeoutMinutes', 'number', { min: 0 }),
  field('daemon.resumeOnStart', 'boolean'),
  ...['resumeMaxAgeDays', 'sessionsKeepDays', 'digestAfterMinutes', 'maxLiveNodes', 'maxWorking'].map(k => field(`daemon.${k}`, 'number', { min: 0, integer: k.startsWith('max') })),
  ...['needsYou', 'done', 'errored', 'exited', 'approval'].map(k => field(`notifications.kinds.${k}`, 'select', { options: ['banner', 'sound', 'silent'] })),
  field('notifications.treeDoneSummary', 'boolean'), field('notifications.quietHours', 'text'),
  ...['maxDepth', 'maxChildren', 'stallMinutes', 'maxMessagesPer10Min'].map(k => field(`limits.${k}`, 'number', { min: 0, integer: k !== 'stallMinutes' })),
  field('agora.enabled', 'select', { options: ['auto', 'on', 'off'] }), field('agora.pollSeconds', 'number', { min: 0 }), field('agora.lead', 'boolean'),
];
