# Agora

Agora is a team bus: Claude sessions on it get aliases, claim work items, post to the item's card and message each other. Tiller can show what Agora knows about each node's session. Agora is optional: without it, nothing on this page appears and Tiller does no work for it.

## When it is on

Every Agora feature is off unless all of these hold:

- `agora.enabled` is `"auto"` (the default) or `true` in the home config file (see [config](config.md#keys));
- the `agora` CLI is on the daemon's PATH;
- `agora status --json` succeeds: Agora's daemon answers;
- Agora is attached to a team.

Otherwise the daemon's Agora state is unavailable, with one of these reasons:

| Reason | Meaning |
| --- | --- |
| `disabled` | `agora.enabled` is `false`. The daemon never runs `agora`. |
| `not-installed` | No `agora` on PATH. |
| `no-daemon` | `agora status` failed: its daemon is down, or it timed out after 3 s. |
| `no-team` | Agora is not attached to a team (`agora attach`). |
| `error` | Its output could not be read. `agora too old: needs status --json` means the installed CLI predates `status --json`: it rejected the flag or printed text. |

While unavailable, no node carries Agora fields, and the daemon only re-checks every 60 s while a UI client is connected. The daemon log gets one line each time the state changes, never one per check.

## What shows

While available, the daemon reads `agora status --json` every `agora.pollSeconds` (default 5) while a UI client is connected or a node is live, and joins Agora's sessions to nodes. A node matches the Agora session whose `Conversation` or `Origin` (the first conversation, which survives `/clear` and resume) is its session id or one of its previous session ids. Its board entry is the one whose id is `<member>/<Origin>`. Each matched node gets:

- **alias**, such as `kevin/heron`, from the board;
- **item**, the first work item it holds whose hold has not expired;
- **idle**, when Agora's listener is parked waiting for messages;
- **queued**, bus messages waiting for it;
- **needs**, the open needs on its held item, for live nodes only. The daemon reads `agora card --json <item>` and keeps the count until the item's channel moves or 30 s pass. If the CLI lacks `card --json`, needs are left out and it is tried again at most every 10 minutes.

A live node whose session Agora does not list, or lists as unwatched or without approvals, is shown as not on the bus. Nodes whose process has exited and that Agora does not list carry nothing.

None of this is persisted: it is recomputed on each read and sent to the UI as `NodeView.agora`, with the bus state in the snapshot and in `{t:'agora'}` messages when availability, member or connection changes. A node update is sent only when that node's Agora fields change.
