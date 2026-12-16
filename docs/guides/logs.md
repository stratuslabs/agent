# Logs

Under a service manager the daemon's stdout is gone, so everything
`stratus serve` says is also written to `~/.stratus/logs/stratusd.jsonl`
(owner-read-only, rotated at 8 MB, three generations kept as
`stratusd.jsonl.1` to `.3`). That file is the record of an overnight run,
and `stratus logs` reads it and its generations from any terminal. Nothing
else in the directory is read, so a copy you keep beside it
(`stratusd.jsonl.bak`) never shows up as history:

```bash
stratus logs                     # the last 50 records
stratus logs -f                  # follow, across rotations
stratus logs -n 200
stratus logs --agent blair
stratus logs --session slack:blair:T01ABCDEF:C07GHIJKL:1731900000.123456
stratus logs --format json       # the raw records, for jq
```

```text
09:14:02  —           stratusd ready — 3 agents, slack connected
09:14:31  blair         session.created [slack:blair:T01ABCDEF:C07GHIJKL:1731900000.123456]
09:14:36  blair         tool.completed tool=memory.remember ok=true [slack:blair:T01ABCDEF:C07GHIJKL:1731900000.123456]
09:18:44  blair         session.tainted trust=external source=web.fetch [slack:blair:T01ABCDEF:C07GHIJKL:1731900000.123456]
09:21:07  —           warning: anthropic returned 529; retrying on the fallback model
09:40:12  —           warning: mcp server linear disconnected — its tools are unavailable until it comes back
```

A follow ends when its reader does: `stratus logs -f | grep -m1
session.failed` exits once grep has its line, at the next record the
follower would have printed, with exit code 0.

A plugin's lifecycle lines land here too — an MCP server that dropped or
came back, a reconnect that failed — not only on the stderr the service
manager owns.

Every line shows control characters spelled out, the way JSON writes
them (`\u001b`, `\n`), because much of what the daemon logs was written
by someone other than you: the conversation an agent named when an
approver said "always", a soul's name, an error a plugin or a remote
server sent back. Raw, an escape sequence in one could retitle your
terminal, hide the rest of its line, or start a line that reads as a
record of its own. `stratus serve` prints its own lines the same way, as
do the event lines of `run`, `chat` and `serve --events`. The file,
`--format json` and `serve --log-format json` keep the text as written.

Session ids are the channel's own key —
`channel:agent:team:conversation[:thread]` — so the id in the last column
is exactly what `--session` wants, and the same conversation keeps it
across daemon restarts.

`--agent` keeps the daemon's lines about that agent as well as its
events: each permission decision the log records (a refusal, a reviewer's
verdict, a call that ran under a standing grant), each new grant, and what
its Slack app logs, such as a message it refused or took, a mention it
skipped, or a connect that failed. A decision line carries its session
too, so `--session` finds it. A line about the daemon as a whole, or about
several agents at once, names neither and shows only in the unfiltered
log. When a filter matches nothing in a log that has records, `stratus
logs` says that, naming the agent or session, instead of the "no records
yet" hint to start the daemon.

## Logs on stdout, for a container or journald

In a container, or under a system unit, stdout is not gone — it is the
log pipeline. `docker logs`, a Docker logging driver, journald, and
shippers like Vector or Fluent Bit all read it line by line, and they want
one JSON object per line rather than the terminal's aligned text:

```bash
stratus serve --log-format json
```

```json
{"ts":"2026-09-29T09:14:02.114Z","level":"info","msg":"stratusd ready — 3 agents, slack connected"}
{"ts":"2026-09-29T09:14:31.020Z","level":"event","event":"session.created","sessionId":"slack:ava:T01ABCDEF:C07GHIJKL:1731900000.123456","agentId":"ava"}
{"ts":"2026-09-29T09:14:36.482Z","level":"event","event":"tool.called","sessionId":"slack:ava:T01ABCDEF:C07GHIJKL:1731900000.123456","detail":{"tool":"web.fetch"},"agentId":"ava"}
```

- **The same records as the file, not a second stream.** Every record
  written to `stratusd.jsonl` is written to stdout as it is, in the same
  order — so everything below about what the log does and does not hold
  applies to the stream too. With `--no-log-file` the file is skipped and
  stdout still carries them.
- **Nothing else goes to stdout.** The human lines are not printed, and
  neither are warnings on stderr — a warning is already a record, and both
  streams land in the same `docker logs`. `--no-events` has nothing to hide
  in this mode: the event lines it suppresses are not printed anyway, and
  the event *records* are the file's, which it never touched.
- **What comes before the daemon is a record too.** A state migration's
  notice on the first start after an upgrade, a refused or failed start, a
  flag that does not parse, and a log file that cannot be written are each
  a `warn` record on stdout. Those from before the daemon started serving
  are on stdout only: the file was not open yet (see
  [below](#when-the-log-is-empty)). What can still reach stderr is what
  Node itself prints, for a crash the CLI never caught — keep stderr in
  whatever collects stdout.
- **`stratus logs` still works** inside the container, reading the file,
  as long as the file is being written.

The [Docker image](./deployment.md) starts the daemon this way.

## A trace, not a transcript

The log records that a tool ran and that a session completed, with the
tool's name, the agent, and the session id. Prompts, replies, and tool
inputs are not written — what was said lives in the session store instead.
A memory write, forget, supersession, or pin also records the **entry id**
it touched (never the fact itself), so "when did the agent learn this" has
an answer. A supersession names both halves of the revision — the entry
written and the one it retired — and a pin records whether it took, since
the pinned core refuses rather than evicting and a refusal is a decision
worth a line. When a
session's trust label drops, `session.tainted` records the new label and
the **name** of what lowered it — a tool, or `memory`, `sender`, `legacy` —
and never the content that did: "since when has this conversation been
reading strangers' text" is answerable without the text being in the log.
A message an agent overheard in a shared thread — said to somebody else,
appended with no turn run — is `session.observed`, by session and agent
alone; that it was heard is the trace, and what was heard stays in the
session store like every other message. When a conversation grows past what
the model can read in one request and its oldest messages stop being sent,
`session.context-trimmed` records how many left, how many are now held
back, and whether a summary the agent wrote stands in for them — counts
only, for the same reason: the summary stays in the session store. It is worth watching for: the
answers stay plausible while the agent quietly stops being able to remember
the start of the conversation. See
[a conversation that outgrows the model](./troubleshooting.md#a-conversation-that-outgrows-the-model).
A turn's `session.completed` (or `session.failed`) also says how long it
took: `turnMs`, from the session starting to run to its end; `toolCalls`,
how many tools it called; and `waitedMs`, the part of that spent waiting on
a person to approve a call (from `tool.approval-requested` to its answer),
when there was any. So `stratus logs | grep session.completed` lists reply
times without reading a session. A turn the daemon picked back up after a
restart has no timing, since it started in the last daemon's life.
A message that ran out of steps, or kept repeating one failure, and
answered with its wrap-up is `session.stopped-early`, just before its
`session.completed`: the reason (`turn-limit` or `repeated-failure`) and
how many auto-continue budgets it had used. The wrap-up's words are the
reply, and stay out of the log.
A [background task](../reference/config.md#background-tasks) is
`task.started` when it starts, `task.waiting-approval` each time its
worker asks a person to approve a call (that `tool.approval-requested` names
the task too), then `task.completed`, `task.failed`, `task.cancelled` or
`task.interrupted` when it ends, recorded on the conversation that started
it with the task id and its worker's session and agent. What it was asked and answered stays in those two sessions.
What a conversation was told its agent is doing is `session.activity`: the
tool and its fixed words ("checking notes"), plus the task id when the call
was a background task's, recorded on the conversation that started it. One
line each time the words change, never the call's input.
See [Memory](../concepts/memory.md#where-a-fact-came-from). For
what it records about a shell command — the scope, never the command — see
[Shell commands](./shell.md#what-the-log-records-about-a-command). A call
that ran under a **standing grant** is recorded as such, with the grant's
date and approver, so it can be told from one that ran because the tool was
`safe` — see [Approvals](./approvals.md#what-the-log-records-about-a-grant).

One exception worth knowing before you paste a log anywhere. A failed
session records the **error text** it failed with. Any key or token stored
in `~/.stratus/credentials.json`, any credential the agent's soul lists, and
the model key the agent runs with show as `[redacted]` in it, and in the
warning written when the default model fails and the fallback takes over.
What isn't covered: providers routinely quote the request that failed, so a
malformed prompt can still end up inside an error message. Skim a log before
sharing it, and prefer `--agent` or `--session` to narrow it to the run you
actually mean.

The same error text is what the conversation is told when a turn fails, so
it is kept readable. An HTML page in it, such as a proxy's or gateway's
error page standing in for the model's answer, shows as the page's title
(`[an HTML page titled "example.com | 502: Bad gateway"]`), and text longer
than 2,000 characters, such as a harness's whole stderr, is cut in the
middle with its start and end kept. A model endpoint that can't be reached
says why: `fetch failed (connect ECONNREFUSED 127.0.0.1:11434)` for a local
server that isn't running, `getaddrinfo ENOTFOUND` for a host name that
doesn't resolve, or the certificate problem, rather than `fetch failed` alone.

## When the log is empty

A daemon that fails *before* it starts serving — a broken install, an
unreadable credentials file — never gets as far as opening the structured
log, so `stratus logs` shows nothing or shows yesterday. Those errors go to
stderr — or, under `--log-format json`, to stdout as `warn` records — and
where either lands is the service manager's business, so it differs by
platform:

```bash
tail ~/.stratus/logs/stratusd.err.log      # macOS
journalctl --user-unit=stratusd.service    # Linux
docker logs stratusd                       # the Docker image — stdout and stderr both
journalctl -u stratusd.service             # the system unit in deploy/systemd
```

That is where a restart loop explains itself. On macOS the LaunchAgent
redirects both streams to files, so Stratus truncates them when `serve`
starts and every five minutes while it runs — a crash loop cannot fill the
disk with the same error a million times. On Linux systemd keeps the same
output in the journal instead, which does its own rotation, so there is
nothing beside the JSONL to bound and nothing to clean up.
