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

None of this is persisted: it is recomputed on each read and sent to the UI as `NodeView.agora`, with the bus state in the snapshot and in `{t:'agora'}` messages when availability, member, connection, [launcher](#launcher) or [lead](#lead) changes. A node update is sent only when that node's Agora fields change.

## Items on nodes

A node can be spawned for an Agora work item: `item` on the MCP `spawn` tool or the WebSocket `spawn` message, or `tl spawn --item SymmakOS/agora#424`. The key is checked as Agora checks one (up to 128 letters, digits and `._/#:-`), and may not start with `-`; anything else is refused. `item` is for Claude agent nodes only: Tiller cannot match Codex or Pi sessions on the bus yet, so a spawn with `item` for a terminal, Codex or Pi node is refused. Everything below runs only while Agora is available; with Agora unavailable or `agora.enabled` off, nothing is claimed, released or read, and the item is not kept.

- **Persisted.** The spawn stores the item as `NodeRecord.agoraItem`, so it survives daemon restarts.
- **The brief.** A node spawned with a prompt gets one line before it: `Claim <item> on the bus first: agora claim <item>`. Tiller cannot hold a brief until the session joins the bus, so this is the fallback in case its own claim never runs. When both run, the second is a renewal by the same session.
- **Auto-claim.** On the first poll that finds the live node's session on the bus, the daemon runs `agora claim -- <item>` once, with `BUS_SESSION` set to the node's session id. With `BUS_SESSION` set, `agora` talks to the person's daemon on its agent socket, as the session itself would. Nothing runs if one of the node's sessions already holds the item. If the session has not joined the bus within 5 minutes of Tiller first seeing the node live, Tiller gives up. A failed claim is never retried: the node's parent gets a message from `tiller (agora claim for <id>)` saying who holds the item (`held by <session> until <time>`) or what `agora` said. How the attempt ended is persisted as `NodeRecord.agoraClaim` (`claimed`, including an item the node already held, `refused` or `gave-up`, with its time), so a restarted daemon never claims for the node or tells its parent again, even after the node finished and released the item. Just before claiming, the daemon checks that the node is still live, so a close during the poll leaves no claim behind.
- **Release on close.** Closing the node reads `agora status --json` again. If the board shows one of the node's sessions (current or previous) holding the item, the daemon runs `agora release --note "node closed by Tiller" -- <item>` with the node's session as `BUS_SESSION`. `agora` posts the note as the item's status, then releases. An item the node does not hold is never released. Agora refuses a release by the node's current session while an earlier session that Agora still counts as live holds the item, so that hold lapses with its lease instead. Restart, handoff and a harness change keep the node and leave its claim alone. The claim and release are logged in the daemon log.

## Cards

A UI client asks for an item's card with `{t:'agoraCard', item}`. Only that client gets the reply, `{t:'agoraCard', item, card?, error?}`; `error` is `agora unavailable` while Agora is unavailable or disabled, and otherwise says why the card could not be read. The daemon runs `agora card --json -- <item>` and trims Agora's card to `AgoraCard`: goal, status, owner, holder, next move, plan steps, open needs, newest post and token counts, plus `link`, the item's address in the team's web app, from `agora link --json <item>` (http and https only). Session ids are shown as board aliases where the board knows them. Teammates and agents write these fields, so the daemon passes them on as plain text, without control characters, and caps them: 2000 characters for goal, status and the newest post, 1000 for a need, 500 for a plan step, at most 20 needs and 50 steps. Cards share the needs cache: a card is read again once the item's channel moves or 30 s pass. A failed card read is reused the same way, a failed `agora link` is not retried for 30 s, and concurrent requests for one item share one `agora` run. At most 500 items' cards and links are cached, oldest dropped first; a link is kept while its card is cached or for 30 s.

## Bus digest

While Agora is available and a UI client is connected, the daemon reads the person's digest, `agora now --json`, every 30 s on the status poll, and a client can ask for it at once with `{t:'agoraNowRefresh'}`. It never passes `--seen`: only the person reading the digest in Agora marks it seen. The daemon trims it to `AgoraNow`: the needs, landed, stuck and moved rows (item, kind, text, author, time) and who is on what (member, live sessions, items held). Each section keeps at most 50 rows; the rest, with the rows Agora itself held back, count in its `more`. Authors are shown by their alias from the digest's `names`, text is plain and capped (1000 characters for a row), and a malformed row or section is dropped on its own. A row whose item a live node's session holds (by the join above) carries that node's id as `node`. Clients get `{t:'agoraNow', now}` only when the digest changed (its `asOf` aside). A refresh shares an `agora now` run already in flight; when the digest changed, the broadcast is the reply, and otherwise only the asking client gets it. There is no reply while Agora is unavailable or before a read has succeeded. A failed read keeps the last digest and is logged once.

## Routing a bus item

`{t:'agoraRoute', item, note?, nodeId?, spawnUnder?}` hands a bus item to Tiller, with exactly one of `nodeId` and `spawnUnder`. The item key is checked as for spawns, and nothing runs while Agora is unavailable. The reply is `{t:'agoraRouted', item, ok, nodeId?, error?}`.

Text on the bus is written by teammates and their agents, so Tiller never passes it on as the person's words. A routed node gets only the person's note, if any, and a line Tiller writes: ``Bus item <item>. Run `agora card <item>` for what's asked.`` It reads what is asked from the card, where the text is plainly a teammate's.

- **`nodeId`**: the agent node gets that text as a message from the person.
- **`spawnUnder`**: a Claude worker is spawned under that root node (a node with no parent), in its folder, titled with the item and spawned with `item` set, so the claim in [Items on nodes](#items-on-nodes) applies. Its brief is the same text, then asks it to post progress to the item and report what it did.

The bus panel offers a new worker only under such roots, and an existing node only when it is a live Claude node. Its open card and Route form follow their row's item (by section and item), so a digest update that adds a row above them leaves them where they were.

## Launcher

Agora starts agents for "agents on" and Assign with the command in its `launch.json`, which its daemon reads only when it starts. An agora with durable state (ADR 0084) keeps it in its state folder: `$BUS_STATE_DIR`, else for the default socket `~/Library/Application Support/agora` on macOS (`$XDG_CONFIG_HOME/agora` or `~/.config/agora` elsewhere), else, for a dev daemon on its own `$BUS_SOCKET`, the socket's folder. Tiller uses the state folder once it holds `team.json`, `state.lock` or the daemon's `state-copied` mark, and otherwise the socket folder, as older agoras use (`$BUS_SOCKET`'s folder, else `$XDG_RUNTIME_DIR/bus`, else `$TMPDIR/bus-<uid>`). Agora appends the folder and prompt to the command and kills a launch that takes over 30 s. While Agora is available, the bus state carries `launcher`: `none` (no file, or no command: Agora uses its desktop app or Terminal), `tiller`, or `other` (another command, or a file Tiller cannot read). With `tiller`, it also carries `launcherCommand`, the command `launch.json` holds, and `launcherMissing` when that command's `tl` no longer exists; Settings shows the `tl` path and warns when it is gone. A command counts as Tiller's only in the exact shape Tiller writes.

`{t:'agoraLauncher', enable}` changes it; the reply is `{t:'agoraLauncherSet', ok, launcher?, error?}`.

**Agora picks the change up only when its daemon restarts.** Until then it keeps running the command it started with, and it rewrites the whole `launch.json`, with that command, whenever the person toggles "agents on" or wake. So toggling "agents on" in Agora before restarting its daemon undoes an enable or a disable. Settings says so beside the control.

- **Enable** records the command `launch.json` holds (or that there is none) in `<home>/agora-launcher.json`, with the command Tiller writes, and keeps the file as `launch.json.tiller-backup` beside it, both written through a temporary file. It skips both when the file already holds Tiller's command, so a second enable never records Tiller's own command as the original. It then writes `launch.json` with the command `/usr/bin/env TL_HOME=<home> PATH=<daemon PATH> <checkout>/bin/tl agora-launch --`, keeping its other settings (`on`, `wake`). This is the only way Tiller replaces another launcher. A file that is not valid JSON is refused.
- **Disable** puts back the recorded command: from `<home>/agora-launcher.json`, else the backup beside `launch.json`, else a backup left in the socket folder (Agora's ADR 0084 migration copies `launch.json` to its state folder but not Tiller's backup). Without any, it removes Tiller's command. Agora's current `on` and `wake` stay as they are. It refuses a `launch.json` whose command is not Tiller's.
- **Reconciling.** Each read of `launch.json` tidies up. While it holds Tiller's command, the launcher is `tiller` and both copies stay. Once it holds anything else, the backup beside it is stale and is removed. Tiller's own record stays while `launch.json` holds the recorded command, since Agora may write Tiller's command back until it restarts and a later disable needs the record; it is removed once `launch.json` holds some other command.

`tl agora-launch -- <dir> <prompt>` is what Agora runs: it spawns a root Claude node in `<dir>` with `<prompt>` as its first prompt, titled with the prompt's first line, and returns at once. The `--` lets a prompt start with `-`. The node is marked `agoraLaunched`, so it never takes the [lead](#lead). It gives up after 20 s if the daemon does not answer, inside Agora's 30 s limit. Once the daemon answers, the node is spawned and the launch succeeds, even if the 20 s run out while the reply is read.

## Lead

With `agora.lead` set to `true` in the home config (default `false`), Tiller makes one orchestrator the member's lead (`agora lead`, ADR 0033), so bus Assign messages and anything sent to `<member>/lead` reach it. Like the other `agora` keys, `agora.lead` is a home-only key that the Settings panel can change.

- **Support.** The daemon asks `agora lead --who` when Agora becomes available, again every 10 minutes, and again as soon as the `agora` binary changes (its path or modification time). An agora that answers with an unknown command gets `lead: {supported: false}` in the bus state and nothing else runs.
- **Which node.** Only an orchestrator: a root Claude agent node whose role is orchestrator, either explicitly, from a preset, or by default as a root. A node started by `tl agora-launch` (Agora's launcher, recorded as `agoraLaunched` on its record) never takes the lead, nor does a root spawned with role `worker` or `none`. Among those, the first live one whose session is on the bus takes it, in the order the nodes were created. Tiller does not pick by title.
- **Taking it.** The daemon runs `agora lead` with `BUS_SESSION` set to that session. Taken, the bus state's `lead` is `{supported: true, holder: <its alias>, nodeId}` and the node's Agora fields carry `lead: true`. Refused because another session holds it, `holder` is that session and `nodeId` is absent, and Tiller does not ask again while the node keeps its session. Any other failure (an older server, no sign-in, a timeout) is logged and retried after 2 minutes.
- **Persisted.** The attempt (node, session, taken, refused or failed, holder, time) is kept in `<home>/agora-lead.json`, so a restarted daemon neither takes the lead again nor retries a refusal while the node keeps its session.
- **Giving it back.** Tiller runs `agora lead --release` with the node's session (while Agora is available) and forgets the attempt when the node is closed, when its process exits without a close, and when `agora.lead` turns off. The next poll offers the lead to the next orchestrator, if the flag is still on. When the node's session changes (restart, handoff, harness change), the daemon releases the lead for the old session and the node takes it again once its new session is on the bus.
