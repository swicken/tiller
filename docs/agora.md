# Agora

Agora is a team bus: Claude sessions on it get aliases, claim work items, post to the item's card and message each other. Tiller can show what Agora knows about each node's session. Agora is optional: without it, nothing on this page appears and Tiller does no work for it.

## When it is on

Every Agora feature is off unless all of these hold:

- `agora.enabled` is `"auto"` (the default), `"on"` or `true` in the home config file (see [config](config.md#keys));
- the `agora` CLI is on the daemon's PATH;
- `agora status --json` succeeds: Agora's daemon answers;
- Agora is attached to a team.

Otherwise the daemon's Agora state is unavailable, with one of these reasons:

| Reason | Meaning |
| --- | --- |
| `disabled` | `agora.enabled` is `"off"` or `false`. The daemon never runs `agora`. |
| `not-installed` | No `agora` on PATH. |
| `no-daemon` | `agora status` failed: its daemon is down, or it timed out after 3 s. |
| `no-team` | Agora is not attached to a team (`agora attach`). |
| `error` | Its output could not be read. `agora too old: needs status --json` means the installed CLI predates `status --json`: it rejected the flag or printed text. |

While unavailable, no node carries Agora fields, and the daemon only re-checks every 60 s while a UI client is connected. The daemon log gets one line each time the state changes, never one per check.

## What shows

While available, the daemon reads `agora status --json` every `agora.pollSeconds` (default 5) while a UI client is connected or a node is live, and joins Agora's sessions to nodes. A node matches the Agora session whose `Conversation` or `Origin` (the first conversation, which survives `/clear` and resume) is its session id or one of its previous session ids, newest first. Ended sessions are skipped, so after a restart or a harness change the node never shows the old session's alias. Its board entry is the one whose id is `<member>/<Origin>`; only when Agora lists no session for the node is the board searched by its session ids. `agora` runs with the daemon's environment minus `BUS_SESSION` and `CODEX_SESSION_ID`, so it answers as the person, not as an agent session. Malformed board or session entries are skipped one by one. Each matched node gets:

- **alias**, such as `kevin/heron`, from the board;
- **item**, the first work item it holds whose hold has not expired;
- **idle**, when Agora's listener is parked waiting for messages (absent for a board-only match);
- **queued**, bus messages waiting for it;
- **needs**, the open needs on its held item, for live nodes only. The daemon reads `agora card --json -- <item>` and counts the card's `needs`, which holds open needs only. It keeps the count until the item's channel moves or 30 s pass; a failed read leaves needs out until then.

A live node whose session Agora does not list, or lists as unwatched or without approvals, is shown as not on the bus. Nodes whose process has exited and that Agora does not list carry nothing.

None of this is persisted: it is recomputed on each read and sent to the UI as `NodeView.agora`, with the bus state in the snapshot and in `{t:'agora'}` messages when availability, member or connection changes. A node update is sent only when that node's Agora fields change.
