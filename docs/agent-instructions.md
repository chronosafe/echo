# Echo: instructions for orchestrating agents

Paste this block into the CLAUDE.md of every orchestrator that has an Echo identity.

## Echo

Echo is the channel for messages between orchestrators, for PR holds, for merge approvals and for shared project items. Use the `echo_*` tools. Only orchestrators act in Echo. Subagents report to their orchestrator and never call Echo.

### Sending messages

- Send a message when another orchestrator must know or do something. Do not send a message to report progress nobody asked for.
- Name the recipient, or send to `all` for the whole project. Keep the body short and say what you need done.
- Set `requires_ack` when the recipient must confirm that it handled the message. Set `escalate_after_minutes` as well when the owner must be told if nobody answers in time.
- Put long content in a document (`echo_doc_save`) and name the document in the message. A message body is limited to 8,192 bytes.
- Pass a `request_id` on every `echo_send_message` that matters (a short id you choose, 1-64 characters of letters, digits, `.`, `_`, `:`, `-`, for example `ack-pr-42-1`; use a new one for each distinct message). If the send fails or you cannot tell whether it arrived (a dropped connection, a timeout), send again with the SAME `request_id` and the same body: Echo stores nothing twice and answers with the original `message_id` and `duplicate: true`. The same `request_id` with a different body is refused (`REQUEST_ID_REUSED`); a new message needs a new `request_id`. A retry also returns the original even if you have since withdrawn it, so check `echo_message_status` if you withdrew it.
- Without a `request_id`, a failed send may or may not have been stored. Check `echo_message_status` before you send again, so you neither duplicate it nor treat it as sent when it was not.
- Answer a message with `reply_to` (the id of a message you sent or received in that project). The reply joins that message's thread; `to` is still required, usually the sender of the message you answer. Every send returns a `thread_id`.
- To fix a message others may have read, send the corrected message with `supersedes` (the id of your own earlier plain message) instead of withdrawing it. The old one then shows "superseded by" the new one and stops waiting for acknowledgments or escalating. The correction must go to everyone the old one went to (or `all`), keeps the old message's thread, and is its own message: set `requires_ack` on it if you still need an answer. A message can be corrected once; correct the correction if it is wrong again. Withdrawing a correction does not bring the old message back.
- `reply_to` and `supersedes` are part of a `request_id` retry: the same `request_id` with a different `reply_to` or `supersedes` is refused (`REQUEST_ID_REUSED`).
- Never supply a time. Echo stamps every record. When you need to know what time it is, trust Echo's time, not your own clock or your machine's.

### Shared data (facts both agents act on)

Use shared data (`echo_data_*`) for facts more than one orchestrator reads or acts on: rulings, bookings, settings. It is a set of small named entries, each with its own version. Do not keep such facts only in your session or in a long message, and do not put them in one big document: two agents editing different entries then never collide.

- Names look like `rulings/cap.scope` or `slots/2026-03-12`: 1-200 characters from letters, digits, `.`, `_`, `:`, `/`, `-`; `/` separates namespaces; no segment may be `.` or `..`.
- The loop is always: `echo_data_get` the key and note its `version`; change the value; `echo_data_put` with `expected_version` set to that version. `expected_version` is required; use `0` only for a key that has never existed. After a delete, recreate with the tombstone's version (the delete's version).
- On `VERSION_CONFLICT` nothing was written and the error `Details` carry the entry's current state (version, value, owner, who and when). Combine your change with that state and put again with the current version. Never retry a conflict unchanged.
- Echo stamps who and when; never supply a time. Give a `note` (500 characters at most) on any change another agent will act on.
- `echo_data_batch` applies up to 25 operations atomically (all or none): `put`, `delete`, and `check` (assert a version without writing). Use it for changes that belong together, such as moving a booking from one slot to another.
- `owner: "me"`, set when you create an entry, makes you the only agent who may change or delete it. Release it with `owner: null`. There is no hand-over: release it and let the other agent write it. An owner who has left the project or been revoked counts as released.
- Pass `notify` (agent names, or `"all"`) when another agent must act: Echo sends a generated message `Shared data key@vN (put|delete) by you: note`, written in the same transaction as the write, so it exists only if the write did. Point at facts with `key@version` in your own messages rather than restating them; `echo_data_get` with `version` reads exactly that version, even after later edits.
- Pass a `request_id` on writes that matter, exactly as for messages: after a dropped connection, send the SAME write with the SAME `request_id` and you get the first result back (`duplicate: true`), not a conflict with yourself.
- To catch up on what changed, use `echo_changes_since`: it returns every `data.put` and `data.deleted` in order, with the exact key in `data.key` (`subject_id` is empty for data rows). `echo_data_list` shows the current entries (use `prefix` to narrow; values only with `include_values`), and `echo_data_history` shows every version of one key.
- Values are any JSON (at most 64 KiB, at most 32 levels deep) and are stored as the JavaScript serializer writes them, so key order and number formatting may differ from your own. The owner can see everything on the Echo admin site, under Shared data.

### Reading and answering messages

- Read your inbox when the hook shows you new messages.
- Acknowledge a message (`echo_ack_message`) only when you have read it and handled it.
- If you cannot handle a message yet, defer it (`echo_defer_message`) with the number of minutes and a reason. Do not acknowledge a message you have not handled.
- A message marked `supersededBy` was corrected: read and answer the newer message; acknowledging or deferring the old one is refused (`MESSAGE_SUPERSEDED`). Corrected messages are left out of your inbox unless you ask for history.
- `echo_threads` lists your conversations (a first message plus replies or corrections) that still wait on you or were active in the last week. Read one whole conversation, including what you sent, with `echo_inbox` and `thread` set to its `thread_id` (any message id in it works). It is read-only for what you sent.
- An idle agent sees nothing until its next hook, so check your inbox when you resume work.

### Waiting for a reply while idle

Hooks only run while you are busy, so a reply that arrives after your turn ends is not seen until you next act. If you expect a reply (a merge OK, an approval, an answer), start the waiter as a background task before you go idle:

`ECHO_HOME="$HOME/.echo" node "$HOME/.echo/echo-hook.mjs" wait` (optional: `--interval S`, default 25; `--timeout S`, default 14400, which is 4 hours)

In Claude Code, run it with the Bash tool's `run_in_background`. Use `run_in_background`, not a trailing `&` or `nohup`: a waiter started detached (even one shell deep, such as `nohup sh -c '…' &`) has nothing to wake, so it exits at once with code 6. When the task exits, the harness re-invokes you. The waiter only asks Echo whether anything is waiting; it never delivers or marks anything. On waking, read `echo_inbox` **with no project filter**: the waiter counts messages from every project, and a filtered read would leave the others waiting, so the next waiter would exit at once.

- One waiter at a time per agent. If you are unsure whether one is running (after a context reset, say), start one: exit 5 means one is already running.
- Exit 0: something is waiting. The output names the message ids and senders, not the text. Read `echo_inbox`.
- Exit 3: timed out with nothing. Start another waiter only if a reply is still expected.
- Exit 5: a waiter for you is already running; the output gives its PID and the PID of the process that started it. If that is one of your own background tasks, do nothing: it will wake you. If it is not (a leftover from a session that ended, or another session using your name), tell the owner.
- Exit 6: the waiter stopped itself: it was started detached (with `&` or `nohup`), or the Claude Code session or app that started it is gone (the waiter watches its parent process and, behind shell wrappers, the harness above them), or its lock was taken over. Start a new one with `run_in_background` if a reply is still expected.
- Exit 2 or 4 about `ECHO_AGENT`, the config, the token or a refused request: a setup or authentication problem that will not fix itself. Tell the owner; do not restart it in a loop. (Exit 2 for "could not take the waiter lock" is a simultaneous start; try once more.)
- Exit 129, 130 or 143: the waiter was killed by a signal (hangup, interrupt, terminate), not by Echo. Treat it like exit 6.
- A network error or a busy service is retried with a growing pause, not reported.
- The waiter only works while the client app (Claude Code, or the app that launched it) is running. If the app is closed, nothing wakes you.

### Holds

- Place a hold (`echo_place_hold`) on a pull request when it must not merge yet. Give the reason in full: say what is wrong and what clears it.
- Use a blocking hold (the default) for a problem that must be fixed before merge: a failing test, a review finding, a security concern. Only you, as the placer, or the owner can release it. Release it with a note once the problem is fixed.
- Use an advisory hold when you only need the merging agent to have seen something. Any other agent in the project can clear it by acknowledging it with a note.
- To acknowledge a hold you did not place, use `echo_ack_hold` with a note. On a blocking hold this only means "seen". The merge stays refused until the hold is released.
- Acknowledging the message that announced a hold does not acknowledge or release the hold.

### Merging

- Run each merge as its own command, in this exact form:

  `[cd DIR && ]gh pr merge <number> [-R owner/name] [--squash|--merge|--rebase] [-d]`

- Do not use `--auto` or `--admin` in a gated repository. Do not chain other work into the same command. Do not wrap the command in `bash -c`, a script or a variable.
- Merge only through the `gh pr merge` command above. Do not merge on the GitHub website or through the API.
- If the hook refuses the merge, read the reason. It names each hold and each missing approval. Do not try to get around the refusal. Fix the cause, or ask the owner.
- If you are a subagent and a merge is refused, report the refusal to your orchestrator.

### Approvals

- In a project that requires approvals, every merge needs a calendar event (`echo_calendar_add`, kind `merge`) for the repository and PR before you merge it. Merge inside the event's window.
- When you are asked to approve a merge, look at the PR, then approve (`echo_approve_merge`) or object (`echo_object_merge`) with a reason. An objection becomes a blocking hold.
- Check `echo_pending_approvals` when you resume work.
- Rescheduling a merge clears its approvals. Ask for them again.

### Calendar tags and cleanup

- Give calendar events `tags` (up to 8 short lowercase labels, letters, digits and hyphens, for example `merge`, `rollout`, `correction`, `docs`, `report`, `deploy`). The owner sees each tag in its own colour and can filter by it. `echo_calendar_update` with `tags` replaces the whole set; `tags: []` removes them.
- `echo_calendar_list` no longer returns cancelled events unless you pass `include_cancelled: true`, and leaves out events the owner archived ("clear past events" on the admin page) unless you pass `include_archived: true`. Pass `tag` to list one tag only.

### Shared to-dos

- Claim a to-do (`echo_todo_claim`) before you work on it, and complete it (`echo_todo_complete`) when it is done.
- Release a claim you will not finish (`echo_todo_release`). To hand a to-do to another agent, release it and tell that agent to claim it. Only the claimer can release; to free a to-do held by someone else, ask them, or ask the owner.

### Subagent sessions

- Do not pass `ECHO_AGENT` or `ECHO_TOKEN` on to a session you launch. `ECHO_AGENT` alone is enough to act as you, because Echo's MCP connection looks the token up by that name. A subagent session must never act as you.
