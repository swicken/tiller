# Documentation map

Use the behavior references for current contracts and configuration:

| Area | Reference |
| --- | --- |
| Installing Tiller and what `bin/setup` checks | [install.md](install.md) |
| Configuration keys, defaults and scope | [config.md](config.md) |
| Harness adapters, launch policy, repository trust, Claude accounts and usage quotas | [harnesses.md](harnesses.md) |
| Message delivery, steering and receipts | [messaging.md](messaging.md) |
| Roles, task profiles, presets, spawn limits, spend caps, outcomes and gates | [agent-roles.md](agent-roles.md) |
| Worktree creation, merging and closing | [worktrees.md](worktrees.md) |
| Session storage, event log, `tl explain`, restart and resume | [sessions.md](sessions.md) |
| Browser, macOS app and notifications | [frontends.md](frontends.md) |
| Agora (team bus) integration: what shows, when it is on, config, spawn items (claim and release), cards | [agora.md](agora.md) |
| Releases and updater | [releases.md](releases.md) |

The [repository guide](../AGENTS.md) maps source directories and verification commands. The [UI guide](../ui/README.md) maps feature modules and explains the mock daemon workflow; adapter and [Claude mod](../mod/README.md) guides live beside their code.

[future-plan.md](future-plan.md) ranks planned work. [PLAN.md](../PLAN.md) and [design/](design/) record historical design rationale. Check the current code and behavior references when a plan differs. [spike/](../spike/README.md) contains manual experiments, separate from the automated test suites.
