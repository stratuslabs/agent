# Always on

`stratus serve` runs the gateway in the foreground: every agent in your
roster live at once on its own provider and model, sessions in SQLite so
they survive restarts, delegation between agents, a watchdog for stalled
turns, and any installed channels connected. Ctrl+C, SIGTERM, or a hangup
(the terminal closing, an SSH session dropping) drains cleanly: new turns
are refused, in-flight ones get up to 30 seconds to finish, and any still
running after that are aborted, which also kills the shell commands they
started. A turn whose message carried an
idempotency key (a Slack message, an event firing, an API request that sent
one) is then left for the next start, which continues it once, as it would
after a crash, and its sender is told it will be answered after the
restart. Any other is recorded as failed ("stratusd is stopping"), and so
is a keyed turn on a provider that runs its own tool loop (Codex, or Claude
through a subscription sign-in), which can't be continued safely. A tool
call that ignores the abort is left behind after 2 seconds, so it can't
hold the stop, and a message that was waiting behind its turn is refused
with the same reason instead of disappearing with the process. A second
signal during the drain is ignored rather than cutting it short
(SIGKILL ends the process at once).

It stays a foreground process on purpose — debuggable, and composable with
whatever supervisor you already run. Surviving logout, crashes, and reboots
is the platform's job, so `stratus service` hands the daemon to launchd on
macOS and to systemd on Linux:

```bash
stratus service install          # write the unit, start now, start at every login
stratus service install --no-login
stratus service status
stratus service start
stratus service stop
stratus service uninstall
```

`install` and `start` ask the service manager afterwards whether the daemon
is actually running, for up to about ten seconds, and say so only when it
is. Then they keep asking for about five more seconds, and a daemon that
dies in that time counts as a failed start: a dyld error, a native module
built for another Node, or a channel or the scheduler failing to start.
Either way they print the manager's reason, the end of what the daemon
wrote since the start (`~/.stratus/logs/stratusd.err.log` on macOS, the
journal on Linux) and the log path, and exit non-zero: launchd can load a
LaunchAgent without ever starting it, reports a job running the moment it
spawns, and systemd calls a unit started the moment it forks.
`status` explains a
loaded LaunchAgent that is not running: `runs = 0` means launchd has not
started it since it was loaded (seen after a reboot), and a last exit code
points at `~/.stratus/logs/stratusd.err.log`.

On macOS, `install` boots out the job loaded under the label before it
loads the new unit. launchd answers `Bootstrap failed: 5: Input/output
error` while it still has a job under that label, such as an old daemon
still on its way out. On that error `install` boots the job out again,
waits until launchd no longer has it (at most the 75-second stop timeout
plus five seconds), and loads the unit once more before it reports a
failure.

With no daemon answering, `stratus doctor` lists an installed service that
is not running as its first problem, with the manager's reason and the
last lines the daemon wrote.

`stratus setup` installs it for you at Save & finish unless you opt out, so
most people never run these by hand. (On a server nobody logs in to, run it
as a system service or in Docker instead — [Deployment](./deployment.md).)
What they get:

- **macOS** — a LaunchAgent at
  `~/Library/LaunchAgents/com.stratusagent.stratusd.plist`
- **Linux** — a systemd user unit at
  `~/.config/systemd/user/stratusd.service`

On Linux this needs systemd to be the running init, which setup and
`stratus service` check the way `sd_booted(3)` does: `/run/systemd/system`
exists. Most containers, Docker and Fly machines, and WSL without systemd
have none, so there setup shows Always on as not available, writes no unit,
and leaves `stratus serve` to you or your own supervisor.

There is one such service per OS user: its name is the same whatever
`HOME` is. So `stratus service`, `stratus update` and setup's Always on
first ask the manager which unit file the loaded service came from. When
it is another home's (a CLI run with a different `HOME`, such as a test or
a scratch home), they refuse and name it, instead of stopping, replacing or
restarting that home's daemon. Run the command with the `HOME` that
installed it, or uninstall it from there first.

The unit runs the daemon by **absolute path** — the node binary and script
of the process that installed it, never a bare `stratus`. A service manager
starts with a minimal environment and never loads the shell profile that
puts `stratus` on your `PATH`. It stops with SIGTERM and waits 75 seconds
before SIGKILL (`ExitTimeOut` in the plist, `TimeoutStopSec` in the unit),
so the gateway's drain, and the abort at the end of it, actually run. (Upgrading node moves those absolute paths — see
[Updating](./updating.md) for why `stratus update` rewrites the unit.)
Homebrew's node is the exception: node reports its versioned keg
(`/opt/homebrew/Cellar/node/<version>/bin/node`), which `brew cleanup`
deletes after an upgrade, so the unit names the formula's stable link
(`/opt/homebrew/opt/node/bin/node`) instead, as long as that link resolves
to the same binary.

For the same reason the unit carries a **`PATH`**: the one in the shell
you installed from, with node's own directory first and relative entries
(`.`) dropped. Without it the daemon gets the service manager's default —
`/usr/bin:/bin:/usr/sbin:/sbin` under launchd — and so does every command
an agent runs through the [shell tool](./shell.md), which on a Mac with
Homebrew means no `node`, `npm`, or `gh`. Installed a tool somewhere new
since? Run `stratus service install` (or `stratus update`) from a shell that
finds it, and the unit picks up that shell's `PATH`.

## Crash restarts, and the `--no-login` asymmetry

A default install restarts the daemon if it crashes, but not after a clean
exit — stopping it yourself keeps it stopped. **`--no-login` gives up crash
restarts on macOS**, and that is launchd's rule rather than a choice:
`KeepAlive` implies `RunAtLoad`, so a job that must not start at login
cannot ask to be revived either. `stratus service install --no-login` says
so when it finishes. On Linux the two are independent, and
`Restart=on-failure` applies either way.

## A config that will not load stops the daemon

`stratus serve` refuses to start when the trusted config it reads
(`~/.stratus/config.json`, or the file `--config` names) does not parse or
fails validation. It names the file and the error on stderr and exits with
status 78. It used to start anyway, with each part of the config falling
back on its own: no plugins, the built-in soul, no approvers, every Slack
sender refused. The result was an agent with no persona and no tools
answering in Slack, which looks like it's working.

A broken auto-discovered project config (`stratus.config.json` in the
directory you started from) does not stop it: that file cannot set the
trusted blocks anyway. A daemon that is **already running** is not stopped
either. A file broken mid-edit keeps it on the last config that loaded,
until the file is fixed.

The error reaches stderr, never `stratus logs` (see
[When the log is empty](./logs.md#when-the-log-is-empty)), and the two
service managers handle the exit differently:

- **Linux** — the unit sets `RestartPreventExitStatus=78`, so systemd stops
  retrying and the unit shows as failed. Fix the file, then
  `stratus service start`. A unit installed before this release gets the
  line when `stratus update` (or `stratus service install`) rewrites it.
- **macOS** — launchd has no equivalent, so `KeepAlive` restarts the job
  until the file is fixed. Each attempt fails at once, and the redirect
  logs are truncated so the loop cannot fill the disk.

`stratus service install`, `stratus service start`, and `stratus update`
check the config the unit runs with before they start anything, and refuse
with the same error instead. A service manager reports a start as soon as
the process exists, so without the check they would say the daemon was
running while it was already exiting. `stratus update` refuses before it
stops the running daemon, which keeps serving on its last good config.
`stratus restart` (and `POST /restart`) refuses the same way, before the
drain, so the daemon stays up rather than draining into a replacement that
exits 78.

`status` asks the service manager, not the unit file, whether the daemon is
alive, and exits non-zero when it isn't — so it works in a health check:

```text
stratusd  running
  manager   launchd
  unit      ~/Library/LaunchAgents/com.stratusagent.stratusd.plist
  at login  yes
```

## What needs a restart, and what does not

The question every operator asks on their second day:

| Changing | Restart? | How it takes effect |
| --- | --- | --- |
| A soul's contents | No | Re-read before every turn |
| A soul file added or deleted | No | `POST /roster/reload` — `POST /agents` and `PUT /agents/:id` perform it themselves |
| A skill installed, edited, or removed | No | `stratus skill add` reloads the daemon it finds; `stratus skill reload` after a hand edit. See [Skills](./skills.md#installing-while-the-daemon-runs) |
| Tools from an MCP server that reconnects | No | Discovered on reconnect |
| A plugin enabled, disabled, upgraded, or reconfigured | **Yes** | `stratus restart` |
| A stored credential: a provider sign-in or API key, or a named key from `stratus credential set` or a credential form in Slack | No | A sign-in is read on every turn and a named key every time a tool asks for it, so a stored or rotated key reaches the next command. Two things still need a restart: adding or changing a variable in tool-shell's `credentialsEnv` mapping, which is plugin config (row above), and a key in the daemon's own environment |
| A Slack app's tokens (`stratus setup` → **Channels**, `stratus channel set`, `PUT /credentials/channels/:channel`) | No, once the daemon serves Slack | Saving them reloads the running daemon, which connects a new agent's app, reconnects one whose tokens changed and drops one whose tokens were removed, leaving every other app connected. The first Slack app on a daemon that started with none still needs `stratus restart`, and so does a change to an agent's other Slack settings in the config (`slack`) |
| Who a Slack app answers to: `principals.slackUsers`, `principals.admit`, `approvals.slackApprovers`, `approvals.slackChannel` | No, once the daemon serves Slack | Applied at the next reload: `PUT /config` performs one, and `POST /roster/reload` applies a hand edit. The app stays connected; someone removed is refused from their next message, and as an approver cannot answer a request already posted. See [Slack](../../packages/channel-slack/README.md#changing-who-an-agent-answers-to) |
| Another channel's secrets (a channel plugin's, such as Discord) | **Yes** | `stratus restart`. The channel connects its apps when the daemon starts, unless its plugin implements `reload()` |
| The `api`, `approvals` (apart from the people lists above), and `maxTurns` settings | **Yes** | `stratus restart` — they come from a trusted config and decide who may approve, what the daemon binds, and how much one message may spend, so they are not re-read live |
| The `stratus` package itself | **Yes** | `stratus update`, which stops and starts the service around the upgrade |

### `stratus restart`: announced, drained, and back

A plugin is code, and code gets a restart — but an announced one rather
than a surprise, and one that costs the fleet as little as it can.
`stratus restart` (or `POST /restart`) asks the running daemon to:

1. **Refuse new turns**, at once, with channels still connected. A Slack
   message addressed to an agent during the drain (a mention, a DM, a new
   message in its home channel, a reply in a thread it holds) is answered
   "I'm restarting right now. I'll answer this as soon as I'm back." and
   kept in `slack-pending-intake.json`: where it was and who sent it, never
   its text. The next daemon reads each one back from Slack once its apps
   connect and handles it as if it had just arrived, so it is answered once.
   New messages in a conversation with kept ones wait until those are back
   in line, so answers keep their order; other conversations do not wait.
   If Slack takes over 10 seconds to read a kept message back, it (and any
   kept after it in that conversation) waits for the next start instead of
   being answered out of order.
   A message deleted meanwhile, or kept over a day ago, is dropped with a
   line in the log. A reply the agent would only judge is kept the same way
   but gets no notice, and a message it only overhears is not kept. A plain
   stop does the same, saying it is shutting down instead.
2. **Let in-flight turns finish**, for up to the drain window —
   `--drain-timeout <seconds>`, default 30. A turn still running when the
   window closes is aborted the way the watchdog aborts one: its session is
   saved as failed with `Run aborted: stratusd is restarting`, so the next
   daemon finds a finished turn, not an abandoned one. A call parked on a
   human is denied as cancelled, exactly as a stop denies it.
3. **Stop, then start again.** The process that received the restart drains,
   closes its store, lets go of the [home claim](#one-daemon-per-home), and
   then starts a fresh daemon as a child and waits for it. It stays, rather
   than exiting: under systemd and launchd the process
   the manager started *is* the service, and its exit would end the job —
   so staying is what lets the same path hold under the service manager,
   in the foreground, and under `--no-login`, where a clean exit is never
   brought back. `stratus service stop`, Ctrl+C, and SIGTERM still reach
   the daemon through it. The cost is one idle Node process for the rest of
   the run. A daemon that asked for any free port (`--api-port 0`) comes
   back on the port it had, so a dashboard page reconnects to it.

What comes back is what a stop-and-start brings back: durable sessions,
schedules with their catch-up sweep, and channels reconnected — plus the
dashboard's signed-in pages, handed from the old process to the new one in
memory (see [Remote access](./remote-access.md#the-dashboard)). The
announcement is written to `stratus logs` before the drain begins — the last
point that process is certain to reach the structured log; a fresh daemon
that fails before it serves reports to stderr only, as [Logs](./logs.md)
explains.

Refusing new turns first is what makes the drain finite: every turn is
queued through one place, and that place turns new work away once a stop
begins, so the set the daemon waits on can only shrink. Channels are stopped
after the turns, not before: a channel that disconnected first could not
hear anyone for as long as a long turn held the drain, and Slack does not
redeliver to an app that was not connected. A turn that ignores its abort
does not keep them connected past the window. A channel's own
drain is a loop rather than a single snapshot, because a turn finishing
inside the drain still hands it work to deliver — the retraction that takes
the buttons off an approval the shutdown withdrew is exactly that, and it
is waited for rather than raced.

## Login, not power-on

**One limit worth knowing before you rely on it.** A LaunchAgent starts at
**login, not at power-on**, and only while that user is logged in — an
unattended Mac needs automatic login turned on too. (A `LaunchDaemon` would
start without a login, but it runs as a system user, which breaks
`~/.stratus` paths and the Claude subscription token entirely, so the
LaunchAgent is the right choice.) The systemd equivalent is
`loginctl enable-linger` on a machine you don't stay logged in to. Setup
says both in the menu rather than leaving them to be discovered after a
reboot. A server is better served by a unit that starts at boot as its own
account: [`deploy/systemd/stratusd.service`](../../deploy/systemd/stratusd.service),
or the Docker image — see [Deployment](./deployment.md).

## One daemon per home

`stratus serve` refuses to start while another daemon holds the same
`~/.stratus`:

```
Error: stratusd is already running for this home (pid 4242, http://127.0.0.1:4123). ...
```

Two daemons on one home would share the session store and the schedule
table with nothing coordinating them — each slot fires in whichever process
claims it first, each start sweep re-asks the approvals the other is
holding, and the newer one fails as abandoned the turns the older one is
still running. The claim is `~/.stratus/stratusd.lock`, an SQLite file on
which the daemon holds an exclusive transaction open — never writing it —
from before it opens the store until after the store closes. That makes it
atomic between two daemons starting together, keeps a daemon that is still
draining its last turns holding the home against its replacement (the
refusal then says so, since there is no address to name yet), and means a
daemon that died released it with its file descriptors — there is no stale
lock to clean up, and nothing a crash could leave half-written. The empty
file stays between runs; the claim is the open descriptor, not the file's
existence, and a file that is not a database any more is emptied in place
rather than obeyed — never removed and recreated, so two daemons starting
over the same damaged file still contend for the one inode and exactly one
wins. `gateway.json`
is read to name the holder — and, for a daemon from a release before the
lock existed that is still serving across an upgrade, it is the evidence:
a live pid whose address answers with this home's token refuses the start
the same way.

The control API is a required channel: a daemon that cannot bind its port
stops instead of serving without one, with an error naming the port and
the flags that change it. Either refusal under a service manager — the
installed service starting while a hand-run `stratus serve` holds the
home, or its port — is a restart loop until the other process stops,
which is the case the redirect-log truncation in [Logs](./logs.md)
bounds.

## While it runs

- What it will and won't do with nobody watching: [Approvals](./approvals.md)
- What it writes down, and how to read it from another terminal:
  [Logs](./logs.md)
- What each conversation is doing: `stratus sessions` lists the running
  daemon's sessions newest first, with each one's status (`running`,
  `pending_approval` while it waits on a person, `failed`, `completed`, or
  `idle`), agent, last update, and id. A message that ran out of steps and
  answered with a wrap-up shows as `completed (stopped early: turn limit)`,
  or `repeated failure` when it kept failing the same way, so a run that
  stopped early isn't mistaken for one that finished. `--agent <id>` and
  `--status <status>` narrow it (`--status stopped-early` lists only those),
  `--limit <n>` shows more than the default 20, and `--format json` gives
  the same as data, with `stoppedEarly` on those rows. It asks the daemon the way
  `stratus health` does; `--gateway` and `--token` point it at another one.
- `--idle-timeout <seconds>` — how long the watchdog lets a streaming
  provider stay silent before aborting the turn (default 120; 0 turns it
  off, and anything past about 24.8 days, the longest timer Node can set,
  is treated as 24.8 days with a warning in the log). An aborted
  turn's session comes back `failed` with a reason that says so — `Run
  aborted: no activity for 120000ms` — so it reads differently from a turn
  a person cancelled, whose reason is the bare `Run aborted`.

  Silence means the provider reported nothing at all, not that it showed
  nothing. A Claude subscription agent counts as active while it thinks
  (current models stream no thinking text), while the SDK waits out an API
  retry, and while it compacts a long conversation. The watchdog stays off
  while a tool runs or waits for an approval. When it does abort, its
  warning in [`stratus logs`](./logs.md) names the last thing it heard and
  how many provider deltas the turn produced: `(last heard: tool.completed;
  0 provider deltas this turn)` is a provider that never reported back,
  where a count above zero is one that went quiet partway through.

## How many turns one message may spend

A turn calls the provider, runs the tools it asked for, and calls the
provider again with the results. `maxTurns` in the config file is the
ceiling on that loop, and the default is **40** — the budget for one
Slack message, one scheduled firing, or one control-API dispatch.
The agent is told its ceiling, and whether auto-continue can renew it, in
the part of its prompt that says how it runs, so it can pace long work
instead of finding the limit by reaching it.

A task that uses all of them is not failed. The agent is told it is out of
steps, gets one last call with no tools it may use, and answers with what it
did and what is left; replying "continue" carries on from there with a
fresh allowance. Raise `maxTurns` for agents that do long work, so they
check in less often — see [how many turns one message may
spend](../reference/config.md#how-many-turns-one-message-may-spend).

A message stuck repeating itself stops sooner. Three turns in a row that
make the same failing call, with the same input and the same error, end
the same way, early: the agent is told which tool keeps failing and says
what it needs, instead of spending the rest of the allowance on one error.

That is how the ceiling reads under a provider the kernel drives one call
at a time. The `codex` and `claude-code` runtimes hold their own loop
inside one call and take the number as an inner budget instead: codex
refuses the call past the budget as a tool error and answers with what it
has, and when Claude Code reaches its own limit (`error_max_turns`) the
provider resumes that session once, with no tools it may run, for the same
summary. See
[Configuration](../reference/config.md#how-many-turns-one-message-may-spend).

There is no flag for it on
`stratus serve`: it is a trusted-config key, because a turn that loops 500
times costs 500 provider calls. See
[Configuration](../reference/config.md#how-many-turns-one-message-may-spend).

`--max-turns` on `stratus run` is the same ceiling for a one-shot run.
