# Sessions, restart and resume

A tree is a root node and everything under it. This document covers what survives a restart of a node, of the daemon or of the machine, and how. The design behind the session directory is in [design/artifacts-plan.md](design/artifacts-plan.md).

## Where files live

Everything the daemon keeps is under `~/.tiller`, or `TL_HOME` when set: the node registry and the session tab order (`state.json`), per-node files under `nodes/<id>/`, the admin token `tl` uses, `config.json` ([config.md](config.md)), presets under `agents/` and the log `daemon.log`. Each tree of nodes has a session directory, `sessions/<rootId>/`, for notes and the event log ([session directories](#session-directories)). The daemon listens on 127.0.0.1, port 7788 unless `TL_PORT` says otherwise. Inside a node, `tl` talks to the node's own daemon (`TL_ENDPOINT`) and refuses rather than guess when `TL_HOME` or `TL_PORT` names a different one; to address another daemon from a node, run `tl` without `TL_NODE_ID`, `TL_TOKEN_FILE`, `TL_ENDPOINT` and the inherited `TL_PORT`.

## Session directories

Each tree gets a directory, `~/.tiller/sessions/<rootId>/`, created when the root launches. Every node in the tree has its path in the environment variable `TL_SESSION_DIR`, a sentence in its system prompt telling it to keep notes that must outlive its context there, with `handoff.md` as the current state of the work (kept short and rewritten in place, not appended to as a log; history goes in a separate file), and permission to write there without prompting. For a Claude node the directory is a working directory through `permissions.additionalDirectories` in the node's settings, not `--add-dir`. Claude asks before trusting an `--add-dir` folder, and once trusted it loads commands and skills from the folder's `.claude/`. Every agent in the tree can write the session directory, so it is kept out of Claude's configuration. The directory is keyed by the root's id, not by Claude's session id, so it survives a node restart, `tl reload` and a reboot, unlike Claude's own scratchpad under `/tmp`. A `meta.json` in it records the root's title, directory and creation time, so the files remain identifiable after the root is gone.

`tl sessions` lists the directories with title, age, size and whether the root is closed, and `tl sessions path [id]` prints a tree's directory (by default this node's, or the orchestrator's for the current directory).

## Cleanup

When a root is closed, its `meta.json` gets `closedAt`. On daemon start and once a day, the daemon deletes the directories whose root closed more than `daemon.sessionsKeepDays` (default 14) ago, and those whose root is gone and that nothing has written to for that long. `tl sessions clean` runs that sweep now.

## The event log

The daemon appends one JSON line per event to `events.jsonl` in the tree's directory: spawn, close, state changes, report_outcome, each send (the human's, nodes' and the daemon's own notices) with its outcome and text, the final outcome (`settle`) of a send that was queued, withdraw, restart, resume, merge, the arming, queueing, release and launch of held spawns, and a cost snapshot at most once a minute per node. `tl log [id] [--since 2h] [--follow]` prints it; a non-root id shows only that node's events. Message text is kept here, on this machine, so the Transcript tab can show a node's conversations with its parent, its children and its peers, for closed nodes too. Agents in the tree can write this file, so the daemon checks each event's shape when it reads them and shows their text only as plain text.

## Explaining a node's state

`tl explain <id>` prints, in plain sentences, why a node shows its state: the state, when it changed and how (for an idle node, whether its turn ended normally, was interrupted, or was marked done by the stale sweep), the agent's status line, a usage-limit or throttle stop and when the daemon resumes it, a spend cap that holds its messages, the stall timer against `limits.stallMinutes`, the dependencies an armed node waits on, its last hook and lifecycle events with times, the messages waiting for it (in its plugin's inbox or for pasting) with the delivery receipts of the last hour, when its plugin last polled the inbox, its completion gate and outcome, the folder-trust dialog watch while it runs, and its worktree's branch state. `--json` prints the same as data for scripts. The daemon keeps the last 50 events per node in memory only, so after a daemon restart the list starts empty. Agents have the same report as the MCP tool `explain`, for nodes in their scope. It reads what the daemon holds and changes nothing.

## The away digest

When the app or a browser tab regains focus after more than `daemon.digestAfterMinutes` (default 10) with no focused window, it gets a "While you were away" card built from the event log. It lists, per node, what still needs you, what errored or failed and what finished, with the outcome lines; clicking a row selects the node.

## Restarting a node

`tl restart <id>` (also the Restart action in the app) kills a node's process and relaunches it under a new Claude session id, so a Claude node starts with an empty context while keeping its id, title, directory, role and children. A model or effort chosen at spawn (an explicit argument, the app's model field, or a preset) is kept; one that came from config is resolved again from the current config, so a config edit reaches the node on its next restart (unset now means the harness's default). Nodes recorded before this distinction count as config-resolved, except for what their preset sets (both are kept when the preset can no longer be loaded). Resuming nodes after a daemon restart does not re-resolve them. The previous session ids are kept on the node record as `previousSessions` (the newest 10). `--prompt T` (or the text field in the app's Restart dialog) gives the restarted node a first prompt; without one, a node whose tree has a `handoff.md` is told to read it first, and to condense it when it is over 32 KB. Agents cannot restart nodes.

Live orchestrators are protected from being closed by accident. Agents cannot close them, and `tl kill <id>` on a root refuses with a hint; `tl kill --force <id>` overrides that. In the app, a live root's menus (the sidebar row and the title bar) offer Restart and **Close** instead of Kill, and its session tab's × (or a middle-click on the tab) is the same Close; Close asks for confirmation first. Once the process has exited, the app's exited card and Restart dialog also offer **Close**, which explicitly closes the root without restarting it. Either way, children are kept. Worktree nodes still require the usual safe-close, Keep branch or Discard choice.

`tl resume <id>` relaunches an exited agent node with its previous conversation (`claude --resume` for Claude; Pi and Codex resume their own sessions, see [harnesses](harnesses.md)). It refuses an armed or queued node, which launches by itself; close it to drop it.

## History, follow-up and fork

The app's **Change harness…** action also starts a fresh context on an existing agent, including a
root. It preserves the node and workspace, resets launch overrides to the target harness's
defaults, and retains the previous session's harness and transcript location. See
[changing harness](harnesses.md#change-an-existing-agents-harness) for confirmation and failure behavior.

After a harness change, restart continues with the currently selected harness and resume resumes
only its current conversation. Each recorded historical session retains its own decoder and
location, including after another restart or node close. The newest ten previous session IDs
remain selectable, matching restart's existing retention limit; changing harness never deletes
transcript files. A follow-up continues only the archived node's final harness/session and owns
copies of its recorded readable history in the new tree. Older segments are read-only history,
not native contexts to resume across harnesses. Codex native thread IDs remain in Codex transcript
headers, separate from the public Tiller session IDs in the picker and API.

Closing a Claude node (close, kill, prune, or closing its root) appends one line for it to `archive.jsonl` in the tree's session directory: its title, directory, model, effort, role, first prompt, session ids, transcript path, last message, reported outcome, spend, and for a worktree node its branch with what close did to it (merged into its base, kept with a WIP commit, or discarded). A one-line `brief` (at most 200 characters) sums up what the node did and how it ended, from its outcome's summary or note, else its last message, else its first prompt, followed by the branch's fate. Terminal nodes, and Claude nodes that never launched, are not archived. The archive goes with the session directory when the sweep deletes it. Agents can write to the session directory, so `archive.jsonl` is advisory data: the daemon takes a line's tree from the directory it sits in, never from the line, but trusts the rest of it (such as the transcript path).

`tl history [--root ID] [QUERY]` lists the closed nodes, newest first, of one tree or all, keeping those whose title, first prompt or last message contains QUERY. The agents' `history` tool lists their own tree's in the same terse form, so an orchestrator can find a closed worker; its `read` tool reads a closed node of its own tree too. `tl transcript <id> [--session SID]` prints a live or closed node's conversation; SID picks one of its earlier sessions, read from the same directory as the current transcript, since Claude keeps every session of a project there.

`tl followup <id> --prompt P [--title T]` continues a closed node's session as a new node (`claude --resume <session> -- P`), with the same title unless T is given, and the same model, effort and role. It goes under the closed node's parent while that is live, else it becomes a root; it starts in the closed node's directory, or in the main checkout when that was a worktree since removed. The new node records `followupOf`. A second follow-up of the same session is refused while the first is live. A follow-up runs in the closed node's [Claude account](harnesses.md#claude-accounts), which must still be configured.

`tl spawn --fork ID ...` (the `fork` argument of the spawn tool) starts a new Claude node from a copy of another node's conversation (`claude --resume <session> --fork-session --session-id <new>`), then gives it the prompt; the source keeps its own session. The source may be live or closed, but must have started a session; an agent may fork only a node in its scope or a closed node of its own tree. The directory defaults to the source's, and the new node records `forkOf`. A fork stays in the source's [Claude account](harnesses.md#claude-accounts): a human root fork without an account takes the source's, and a fork whose new node would run in another account is refused. Claude finds a session only in its own account's home, and conversations do not move between accounts.

## Resume on daemon start

The daemon records which nodes are live in `state.json`. When it starts, after a crash, a kill, a reboot or `tl reload`, it resumes them, parents first. Armed and queued nodes are not resumed; they stay held and launch by themselves. It skips nodes that no longer exist, nodes whose worktree is missing and nodes idle for more than `daemon.resumeMaxAgeDays` (default 3), and logs one summary line. Setting `daemon.resumeOnStart` to false turns this off. `tl stop` is the "do not come back" switch: it clears the live set, so the next start resumes nothing.

`tl reload` works from inside a node's terminal too: a detached helper stops the daemon (keeping its live set) and starts a new one, which resumes the nodes itself. Each step is logged to `daemon.log` with a `tl reload:` prefix. If no daemon is running it just starts one.

### Waiting for turns to end

Before it stops the daemon, `tl reload` waits until no agent node is working, so a restart does not cut a worker off halfway through an edit. While it waits, the daemon holds every message delivery, its own notices included, so idle nodes do not start new turns, and it queues new agent spawns as "queued: the daemon is waiting to restart" (see [messaging](messaging.md#held-for-a-restart)). The command prints which nodes it waits for and updates the line as they finish. A node whose mod claimed a message in the last 30 seconds and has not yet confirmed it counts as working, since its turn is about to start. Nodes that are blocked on a permission prompt, waiting on a question, or idle do not count, and a node that runs `tl reload` itself is left out, since its own command is what waits. There is no time limit. `tl reload --now` restarts at once, and Ctrl-C stops waiting without restarting and releases what was held. The hold also ends by itself 15 seconds after the waiting command stops polling the daemon, so a command that dies cannot leave messages held.

`tl update` and the app's update action wait the same way, but only for the restart: the fast-forward and the builds run while agents keep working. While an update waits, the app's status bar shows "Waiting for N agents to finish their turn" with a **Restart now** button, which ends the wait; `tl update --now` skips it. The update's progress is logged to `update.log`.

### Telling interrupted nodes to continue

Each node record keeps `midTurn` while a turn is in progress (working, waiting on a question, or blocked on a permission prompt), and `state.json` records why the daemon stopped. Because both are saved as they change, a crash or a kill is covered as well as a clean stop. When the new daemon resumes a node whose turn was cut off, it queues one message to it through the inbox, behind any message already queued for it:

```
The tiller daemon restarted (tl reload) while your turn was running, so that turn was cut off. Your conversation is intact, but the last tool call may not have finished. Check where you were, for example with git status and the commands you last ran, then continue the task.
```

The reason in parentheses is `tl reload`, `update to vX.Y.Z`, `the daemon was stopped` (a plain SIGTERM, for example from launchd) or `unexpected exit` (a crash or a kill). Only resumed agent nodes get it: not terminals, not nodes that were idle or done, and not nodes the resume skipped. The daemon clears every `midTurn` once it has resumed the live set, so each restart sends the message at most once. Claude, Pi and Codex nodes all receive it, since each one's bridge polls the inbox as soon as it starts.

### Usage limits and throttling

When a Claude node's turn ends on an API error, Claude Code sends the StopFailure hook with an `error` type. Two kinds of error are treated as limits rather than plain failures:

- A plan usage limit arrives as `error: "rate_limit"` with a message such as "You've hit your 5-hour limit · resets 2pm (America/Toronto)". The daemon reads the exact reset time from the transcript entry Claude writes for that turn (`quotaLimits.resetsAt`). When that is missing it parses the time in the message, in the daemon's local time zone, and failing that it uses the account's usage readings (a window at 100% and its reset).
- Throttling arrives as `error: "rate_limit"` without the usage-limit message (an HTTP 429), or as `error: "server_error"` (an HTTP 529 overloaded or another server error). Claude Code retries some of these itself; the daemon acts only once the turn has ended.

The node stays done and errored, but its row reads "usage limit" or "throttled", its activity says when the limit resets and when the daemon resumes it, and `list_nodes` flags it `usage-limit` or `throttled`. The pending resume is saved on the node's record (`limit` in `state.json`), so it survives a daemon restart: a resume whose time passed while the daemon was down is sent right after the restart resumes the node.

At the due time, if the node is live and idle, the daemon queues one message through its inbox, from "tiller (usage limit reset)" or "tiller (API throttled; retry N of 4)":

```
Your Claude usage limit has reset. It stopped your last turn partway through; your conversation is intact. Check where you were, then continue the task where you stopped, without repeating work that is already done.
```

A usage limit is resumed 3 minutes after its reset. Claude Code 2.1.234 and later continue a subscription session by themselves at the reset (the `autoContinueAtUsageLimit` setting, on by default), about a minute after it; the margin lets that go first, and the turn it starts cancels the daemon's message. The daemon's resume covers the cases Claude Code skips: the setting turned off, a computer that slept through the reset, or a node whose Claude session was resumed after a restart. When the reset time is unknown the daemon tries every 30 minutes, and after 3 resumes that hit the limit again it gives up. A throttled turn is resumed after 1, 2, 4 and 8 minutes; after the fourth failure the daemon gives up.

The pending resume is cancelled when a new turn starts (Claude Code's own continue, a message, or the daemon's), when the human types into the node, and when the node closes. A turn that ends cleanly ends the episode, and an unrelated error clears the limit. While the daemon will resume a child, its parent is not told of the error, and the child does not get the usual immediate "continue" message, which would only hit the limit again. When the daemon gives up (including when its message cannot be queued, for example because the node exited), or `limits.autoResume` is off, the parent is told once, as "stopped: usage-limit" or "stopped: throttled".

Only Claude nodes are covered. Codex and Pi nodes that stop on a limit show as errored, as before; see [harnesses](harnesses.md#usage-and-quotas).

## Autostart

`tl autostart on` installs a launchd user agent, `~/Library/LaunchAgents/com.tiller.daemon.plist`, that starts the daemon at login, so the nodes come back after a reboot without opening the app, and starts it again if it crashes; `tl stop` exits cleanly and launchd leaves it stopped. With autostart on, `tl reload` starts the new daemon through launchd. `tl autostart off` removes the agent (stopping the daemon if launchd started it), and `tl autostart status` says whether it is installed and loaded. Turning it on while a daemon is running leaves that daemon alone: the agent's first launch finds the port taken and exits, and the next `tl reload` or login hands the daemon to launchd.
