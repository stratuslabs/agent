# Updating

`~/.stratus` is a real on-disk format — config, credentials, souls, and
each agent's own [state directory](../reference/state-layout.md) — so
upgrading is more than `npm install -g`. Two pieces handle it. What
changed in each release, and what to do before upgrading to it, is in the
[Changelog](../../CHANGELOG.md).

## State is versioned, and migrations run themselves

`~/.stratus/state.json` records a schema version and which migrations have
been applied. On the first command of a newer build — whatever installed
it: npm directly, Homebrew, a pinned version in CI — any pending migrations
run automatically, each one idempotent, applied in order, and recorded once
the last of them has run. This is deliberate: an upgrade path that migrates only
through one blessed command leaves the other install methods on unmigrated
state, and the two populations diverge silently. (One constraint that keeps
the automatic path honest: a migration must be safe to run while a daemon
is serving, because this path does not stop the managed service — only
`stratus update` does. A migration that needs exclusive access to state a
daemon holds open says so, and is deferred here until a caller that has the
home to itself runs it: `stratus update`, which stops the service first, or
`stratus serve`, which holds the claim and is about to open the stores
anyway. Schema 3 asks for that bracket **always**, not only when the old
state is still visible: "is there anything in the old place" is a question
about right now, and a daemon of the older build starting a moment later
creates exactly what the check just failed to see — leaving the home
recorded as migrated while it fills with state nothing will move. A run that
has to defer **records nothing at all** — not a schema version, not even
the migrations it did run. The stamp is read, merged with what is on disk,
and renamed into place, and the gap between that read and the rename stays
open: the complete stamp an overlapping `stratus update` writes inside it
is replaced by the partial one, and a stamp that *under*-reports is exactly
what admits an older build to state it cannot read. The migrations a
deferring run applied are idempotent and simply run again on the next
command, which is the cheap half of that trade. So a home waiting for its
bracket reads as schema 0 until its first `stratus serve` or `stratus
update` — which is also the truthful answer to an older build asking
whether it may write there. What a deferring run still checks, before it
runs anything at all, is that the stamp is something it *could* have
written — `state.json` a regular file, or absent from a `~/.stratus` that
is a writable directory. A home where it is not is refused by the command
that found it, rather than several state-changing commands later.)

Schema 2 is the first stamp that exists only to be refused: since
[provenance](../concepts/memory.md#where-a-fact-came-from) landed, memory
entries, sessions, schedules, and the filesystem provenance ledger carry
trust labels, and a build from before them would read an `external` fact as
the agent's own conclusion and keep writing unlabelled state beside the
labelled kind. Nothing is rewritten on the way up; on the way down, a build
that understands schema 1 refuses to write. A daemon from *before* this
build that is still running when the stamp advances never re-reads it — a
stamp is checked by a build that knows to check — so it keeps serving until
it is restarted; `stratus update` stops it first, and an install that went
around `stratus update` should restart the service (`stratus service
restart`). From this build on, the daemon re-reads the stamp on every
dispatch, scheduler tick, and rollover and refuses new work once a newer
build has stamped the home, so the next bump stops a live daemon on its
own. A turn already in flight at that moment finishes in this build's
shape — the same thing `stratus service stop` lets an in-flight turn do —
which is why `stratus update` stops the service *before* it migrates
rather than relying on the stamp to do it.

Schema 3 moves each agent's state into its own directory:
`~/.stratus/agents/<id>/` now holds that agent's `sessions.db`,
`memory.jsonl`, and `whitelist.json`, while the schedules move out of the
shared session database into `~/.stratus/fleet.db` beside a session index.
[State layout](../reference/state-layout.md) is the map. What moves when
is decided by what a daemon of the *older* build — still serving, because
nothing has restarted it yet — can do to each file:

- **Sessions, schedules, and grants wait for `stratus update` or the next
  `stratus serve`**, the two callers that have the home to themselves. That
  daemon holds the session database open, and moving it out from under one
  loses every turn saved after the split; it also holds its grants cached
  and writes that file back whole, so a revocation made through it after a
  move would land on the old path while the moved file still granted — a
  grant back from the dead. Nothing can reconcile those afterwards, so the
  move waits instead. Until it happens, `stratus schedules` keeps reading
  whichever database the rows are actually in, and grants are both read
  *and written* on the old file — one file at a time, whichever is
  currently the agent's, is what keeps the two builds writing the same
  list, so nothing goes quiet or comes back from the dead in between.
- **Memories are copied on the first command of the new build**, and keep
  being copied. The JSONL is an append-only log opened by pathname on every
  read and every write, so folding it in is not a one-shot migration at all
  but a copy that every command and every daemon start runs until the
  source stops changing. Copied rather than moved, and the source is
  retired only under the bracket, because both ends have a reader to keep
  whole: waiting would mean every `run`, `agents`, and `memory` on the new
  build reading an agent that remembers nothing, while taking the file away
  early would do the same to the old daemon still serving from it. An
  upgrade must never look like the agent forgot — in either direction.

Nothing is deleted: the shared database and the shared memory file stay on
disk as `sessions.db.migrated` and `memory.jsonl.migrated`, and the old
`agents/<id>.whitelist.json` files are moved rather than copied. An agent
whose soul is absent keeps its rows — the migration walks the stored agent
ids, not the roster — so restoring the soul later finds its history where
the layout says it lives. An id with no directory to own — one that is not a
single path segment, one whose name is already a file or a symlink, one the
platform refuses, one that a filesystem would read as the same name as
another stored id, as the reserved `stratus`, or as a state directory some
earlier command already made — or one whose directory turns out, once
created, to have already existed under a different spelling (see
[State layout](../reference/state-layout.md#one-directory-per-agent)) —
keeps its rows in the preserved original, and the migration names it and
the reason on the way past rather than dropping it silently or failing the
upgrade over it. Its grant file is archived too, as
`agents/<id>.whitelist.json.migrated`: left under the old name it would
read as a home the move never reached, and the daemon would refuse to start
over a file no later run was going to pick up. A stray `.whitelist.json`
naming no agent at all is archived for the same reason, and a symlinked
one is refused rather than followed — the move discovers these files
without following links, so a link is not a grant file it can carry. That agent has no standing
grants until you rename its id and put the file back — the safe direction,
and the reason the original is kept.

Schema 4 finishes the same move with the fourth resource an agent owns: its
**workspace**, from `~/.stratus/workspaces/<id>` to
`~/.stratus/agents/<id>/workspace`. That is where its tools put the files
they produce, and where `fs-provenance.jsonl` — the ledger saying which of
those files came from outside — lives. With it under `agents/<id>/`, that
one directory is everything an agent owns, which is what makes backing one
up or erasing one a single path to name. The extra `workspace/` segment is
deliberate rather than tidy: this is the directory you would name as an
`fs` root to let an agent read back what its tools produced, and one level
up its `whitelist.json`, `sessions.db` and `memory.jsonl` are siblings of
it rather than files inside it.

It waits for `stratus update` or the next `stratus serve`, for the same
reason the sessions do and one of its own: the older daemon resolves
`workspaces/<id>` by pathname on every tool call that writes a file, so it
does not notice a move — it rebuilds the old tree and goes on appending
provenance records there, and a record the new ledger never sees is a
fetched file that reads back as the agent's own words.

Nothing is deleted here either. Each workspace is renamed, so it is in one
place or the other and never both; a workspace an operator relocated behind
a symlink is moved *as the link*, so their files stay where they put them.
A link pointing at another agent's workspace is followed to where that
workspace is going — including through an alias outside `~/.stratus`, such
as `workspaces/blair -> /srv/stratus/shared -> workspaces/bea`, since the
alias is not this migration's to rewrite and keeping it would leave `blair`
naming nothing. That agent's link is retargeted at the workspace itself, so
repointing the alias afterwards no longer moves it.
Two links that name each other (`ava -> bea`, `bea -> ava`) move together,
each pointed at where the other is going. If something takes one member's
new path before that member moves, the member stays put, and every link
already pointed at its new path is pointed back at where it stayed rather
than at what took its place. Those links then lead nowhere, as they did
before, instead of reaching somebody else's files. The report names each
one. Only links the move itself pointed somewhere new are corrected, and
it keeps a record of those in `~/.stratus/workspace-links.json` until each
one's target has moved, so a start that was interrupted is finished by the
next one. A chain of links you made yourself in the new layout is never
rewritten. A start stops instead, naming the paths involved and what to
do, wherever it cannot tell that a link is safe:

- a workspace that was being moved when Stratus stopped, whose old path is
  gone and whose new one is missing or not a plain directory inside the
  home, so it cannot tell whether the move finished;
- a link the move had pointed somewhere new that is missing when it needs
  pointing back, that keeps being replaced while it is, or whose
  `agents/<id>` is a symbolic link at the time;
- a link Stratus stopped while writing, found in place with exactly the
  text it was writing — it cannot be told from one you made yourself, so
  the error says which entry to remove from `workspace-links.json` if you
  did;
- a `workspace-links.json` that cannot be read, or that disappears between
  being seen and being read;
- a workspace whose old and new paths are already the same directory, but
  change while they are being compared, so it cannot tell whether the move
  finished.

Put back whatever you moved aside, follow the error, and start again.
The ledger's own records follow the move — they are absolute paths, and
every binary an MCP server returned was written and recorded *inside* the
workspace, so leaving them would strip the label off each one. They are
re-recorded at the new path rather than edited in place, because ordinary
commands keep appending to that file and a read-modify-write would drop
whatever landed in between; the old records stay, naming paths nothing is
at, which costs a line each and can only ever add a label. The re-recording
happens after the move lands, and a run interrupted between the two is
finished by the next one — from what it can see rather than from a note
left behind. A workspace at the new path with no entry left beside it in
`workspaces/`, whose ledger still names that old path, is a move whose
records have not followed yet; re-recording them is the repair, so it needs
no memory of having started. Nothing to delete means nothing an agent can
delete to skip it, and `shell.run`'s working directory is a starting point
rather than a boundary.

A workspace can still *appear* in `workspaces/` while the move is running —
a command of an older build, which holds no lock and resolves that path by
name, creating one after the sweep began or recreating one already moved.
That used to stop the upgrade, because schema 4 is stamped once and nothing
read `workspaces/` afterwards: carrying on left those files and every
provenance label in them where no build would look.

**The move now runs on every `stratus serve` and every `stratus update`,
whatever the schema says** — under the home claim, before any store is
opened. So a stray workspace is folded by the next one rather than stranded
by the stamp, and one appearing mid-move is reported and left rather than
refused. `stratus update` matters for a home with no daemon at all:
`stratus run` takes no claim, so it cannot do this safely.

It costs one directory read on a home that has finished, which is every home
once `~/.stratus/workspaces/` is gone — the move sweeps it as its last act.
While that directory is still there, each start also reads the provenance
ledger of every agent that has one, to finish a move interrupted between its
rename and its record rewrite. Nothing finer is safe to test: such a move
leaves *nothing* in `workspaces/` naming the agent it broke, so a home
keeping that directory for another reason — a collision's retained files,
your own `workspaces/README` — cannot be read as "nothing pending" without
skipping the repair. The read holds nothing in memory, and the cost goes
away for good once the directory does; making it cheap on a home that keeps
the directory means recording the new paths before the move rather than after
([#234](https://github.com/stratuslabs/agent/issues/234)).

`stratus doctor` names what is still at the old path, in two groups,
because they call for different things. One a start will fold: begin the
daemon or run `stratus update`. The other is kept there on purpose — files
a collision retained, or a name that is not an agent's — and nothing further
will move it; read it where it is and clear it by hand when you are done.
A workspace the new path resolves to through a link is not reported at all:
it is live, and read on every call.

Two halves to what the fold rescues, and the difference matters. Where the
new path does **not** exist yet, the whole directory is moved and its
ledger records are rewritten to follow the files. Where it **does** — the
agent is already writing there — the *labels* are folded into the live
ledger and the files are left where they are and named in the report:
overwriting an agent's current file with an older one of the same name
would be a worse failure than telling you where the older one is.

If the new path already holds a workspace, the two ledgers are folded
together rather than one being refused. That is the ordinary shape of an
upgrade: an ordinary command on the new build defers this move but already
writes to the new path, so anyone who ran one before restarting the daemon
has a ledger there. Folding is safe because the format is order-independent
— a path keeps the lowest label recorded for it, whichever process wrote it
first. What is left of the old workspace stays where it is and is named in
the report; its records are *not* rewritten, because those files did not
move. A directory whose name is not an agent id (a `.cache/` something
dropped in there) is left alone the same way, and `workspaces/` itself is
removed only if it empties, never recursively — and not at all if a
workspace link still names it, which `workspaces/<id> -> .` does.

The old ledger is retired to `fs-provenance.jsonl.migrated` afterwards, so
a re-run does not append the same records again — unless another workspace
is that same directory. Two agents pointed at one directory share its
ledger, which the format allows, and retiring it to migrate one of them
would leave the other with no ledger at all and every externally sourced
file in it reading back as the agent's own words. In that case the records
are copied and the original left live.

Only lines a reader could parse are folded. A ledger has one record per
line and is refused in full if any line is unreadable, so a record cut off
mid-append by a kill — the likeliest thing to be wrong with a file left
behind in an old workspace — would otherwise take the working ledger at the
new path down with it, and every `fs` call for that agent with it. Such
lines stay in the retired `fs-provenance.jsonl.migrated` beside the old
workspace, which keeps the file's original bytes, and the report says how
many there were.

One thing a rollback does lose, and it is not stamped: an agent's
`origins` and `tools` grants. `whitelist.json` holds every kind of
grant under the same version, so a daemon predating
[browser actions](./browser.md) or
[standing grants](./approvals.md#standing-grants) reads it happily and
drops the keys it does not know the next time an "always" answer writes to
it. That fails in the safe direction — the calls ask again, or are refused
in `headless` with a line naming the site or the tool — but the grants do
not come back when you upgrade again, and you re-approve them. Copy the
file first if a rollback is planned.

The reverse direction refuses instead of guessing: against state stamped by
a **newer** build than itself, anything that *writes* under `~/.stratus` —
`serve`, `setup`, `chat`, `run`, `skill add`, `dashboard`,
`schedules cancel`, `memory reassert`, `session rollover`, `credential`
writes, `service install`/`start` — refuses with a line naming
the fix, because a downgraded build writing into a newer format is the one
way to corrupt it. Read-only commands (`logs`, `agents`, `doctor`,
`service status`/`stop`) warn and continue: reading is how you diagnose
your way out. The same split applies when a migration itself fails — most
often a `~/.stratus/state.json` that cannot be written: a command that
writes state refuses rather than persist data the stamp was meant to
protect, and a read-only one warns and continues.

## Going back to the version you had

Before a migration that moves or rewrites data runs, the state is copied to
`~/.stratus/backups/<time>/`, and the command that ran it says where:

    state backup: copied 9 state files to /Users/you/.stratus/backups/20261101T013000Z before migrating

That is every file directly in `~/.stratus`, in `agents/` and in each
`agents/<id>/`: the session and schedule databases (copied through SQLite,
so the newest turns come too), memories, grants, souls, config and the
stamp. A link, like a soul or workspace linked into the
[agents folder](../reference/state-layout.md#the-agents-folder), is copied
as the link. It leaves out `credentials.json` and `gateway-token`,
which no migration rewrites, and the workspaces, logs, skills and plugins,
which no migration rewrites either and can be any size. It is owner-only,
and nothing deletes it; remove old ones when you no longer need them.

A migration that leaves the data alone, like a stamp or a permission change,
takes no backup, and neither does a home with no conversation or memory in
it. A start that runs the same upgrade again within a day, such as a service
restarting over a migration that keeps failing, reuses the backup it already
took, but only if no state file changed since. If the failed migration
changed nothing and something else was written in between (the older
version, started again after the failure, saved a conversation), it takes a
new backup and keeps the earlier one.

A migration that fails partway can leave the state half moved, which no
version reads as its own. So once a migration that changes data has changed
the state and not finished (or was stopped before it could check), every
retry of that upgrade keeps the backup from before it, however old, and
says so:

    state backup: keeping /Users/you/.stratus/backups/20261101T013000Z, the state as it was before this upgrade first ran (taken 2026-11-01T01:30:00.000Z). A migration that did not finish has changed the state since, so that copy is still the one to go back to; what was written after it is not in it

Restoring it brings back the state from before the upgrade, without what
was written after it; `~/.stratus.upgraded` below still has that. A
migration that only tightens file permissions doesn't count as changing
the state: when the one after it fails before moving anything, a retry
copies the state again.

If the copy can't be made (a full disk, a file it can't read), no
migration runs and the command says why: the home is still as the older
build left it, and that build still runs it.

To go back, stop the daemon, put the backup in place of the home, bring
over what it leaves out, and install the version you had:

    stratus service stop
    mv ~/.stratus ~/.stratus.upgraded
    mkdir -m 700 ~/.stratus
    cp -Rp ~/.stratus.upgraded/backups/<time>/files/. ~/.stratus/
    for file in credentials.json gateway-token; do
      if [ -e ~/.stratus.upgraded/$file ]; then cp -p ~/.stratus.upgraded/$file ~/.stratus/; fi
    done
    for dir in skills plugins logs workspaces; do
      if [ -e ~/.stratus.upgraded/$dir ]; then cp -Rp ~/.stratus.upgraded/$dir ~/.stratus/; fi
    done
    # A workspace that is a directory rather than a link to the agents folder:
    for workspace in ~/.stratus.upgraded/agents/*/workspace; do
      agent=$(basename "$(dirname "$workspace")")
      restored=~/.stratus/agents/$agent/workspace
      if [ -d "$workspace" ] && [ ! -L "$workspace" ] && [ ! -e "$restored" ] && [ ! -L "$restored" ]; then
        mkdir -p ~/.stratus/agents/$agent
        cp -Rp "$workspace" ~/.stratus/agents/$agent/
      fi
    done
    npm install -g @stratusagent/cli@<the version you had>   # and its companions, below
    stratus service start

Copying the workspaces back by their new path is right for any upgrade
that doesn't move them. The one that does is the 0.12 layout move: when the
`from` stamp in `backup.json` doesn't list `0004-per-agent-workspaces`,
move each `agents/<id>/workspace` to `workspaces/<id>` instead. Keep
`~/.stratus.upgraded` until the older version has served for a while; it
is what you would go forward from again, and it keeps `backups/`.

Upgrading again later migrates the restored home the same way the first
time did, and takes a new backup first.

## Souls and workspaces move to the agents folder

Not a migration: no schema version changes, and an older build still finds
every agent, because what it reads is a link to where the file went. The
first `stratus serve` or `stratus update` of this build moves each soul and
workspace still kept as a real file in `~/.stratus/agents/` into its own
folder in `~/Agents` (or `~/Stratus`, see
[the agents folder](../reference/state-layout.md#the-agents-folder)) and
leaves a link at the old path. It logs one line saying how many moved and
naming any it left in place. It runs on every start rather than once, so a
soul dropped into `~/.stratus/agents/` later is moved too, and costs one
directory listing when there is nothing to do. A workspace move that is
interrupted is finished by the next start, provenance ledger included.
`stratus update --check` lists the move while one is still to happen, and
counts it as something to apply.

## Souls without a `tools:` list keep every tool on an upgraded home (0.14.3)

Since 0.14.3 a soul with no `tools:` key gets only the tools registered as
safe (reads, search and memory) on a **new** install; before, it got every
registered tool. A home an older build already used keeps the old reading,
for every soul on it, including one you write by hand later: migration
`0005-safe-tools-default` records in `~/.stratus/state.json` that the home
predates the safe default, and the daemon, `stratus run`, `stratus plugins`,
setup and `stratus template add` all read that. The log says so once:

```
state migration 0005-safe-tools-default: this home predates the safe-tools default, so its souls with no tools: list keep every tool (no soul was changed)
```

No soul file is rewritten, so it does not matter which souls a config,
`--soul` or `STRATUS_SOUL` names, or whether an older daemon is still
running while you upgrade. New souls from setup, `stratus agent new` and
the dashboard are written with `tools: ["*"]` on either kind of home, so
you can see the grant and narrow it. To get the safe default for one
agent, give its soul a list naming what it needs.

Two kinds of upgraded home read as new, because nothing on disk says an
older build used them: one no build since 0.11 has touched, and one an older
build only ever used through ordinary commands such as `stratus run`, never
`stratus serve` or `stratus update` (those are what write the stamp). Their
souls with no list get safe tools only. The daemon and `stratus run` name
each such soul when they start, and `tools: ["*"]` gives one back every
tool. No schema change: an
older build reads an omitted list as every tool, which is what this home
keeps.

## `tool-browser` starts Chromium with its own sandbox on (0.14.7)

`@stratusagent/tool-browser` used to start Chromium the way Playwright does
by default, with `--no-sandbox`. It now starts it with Chromium's own
sandbox, which keeps a page that breaks the renderer away from the daemon's
files and credentials. Most hosts start it with no change on your side: a
Mac whose daemon runs under `launchd` or from a terminal, and Linux hosts
that allow unprivileged user namespaces.

Two kinds of install can't start it, and need a step when you upgrade:

- **Docker.** Docker's default seccomp profile refuses the user namespaces
  the sandbox needs. Rebuild the `browser` target from the new release: it
  sets `STRATUS_BROWSER_CHROMIUM_SANDBOX=false`, so the plugin starts
  Chromium without its sandbox there and the container contains the
  browser. An image of your own built some other way needs the same
  variable, or the config key below.
- **Ubuntu 24.04**, and any Linux host with
  `kernel.apparmor_restrict_unprivileged_userns=1`, under the system unit
  too: AppArmor refuses Playwright's Chromium the namespace. Add the
  opt-out to the plugin's block in `~/.stratus/config.json` and restart
  the daemon:

  ```jsonc
  "@stratusagent/tool-browser": {
    "enabled": true,
    "chromiumSandbox": false
  }
  ```

A daemon that runs inside `sandbox-exec` on macOS can't start it either,
and neither can a Linux daemon that runs as root: Chromium won't start
its sandbox as root. Run that daemon as a non-root user, or use the same
key.

Skip the step and the daemon still starts and every other tool works, but
each `browser.*` call fails with an error that says Chromium's sandbox
couldn't start and names the setting. Nothing is migrated and no file is
rewritten. If you go back to an older version, take the
`chromiumSandbox` key out first: the older plugin's config schema doesn't
know it and refuses to load. See
[Chromium's sandbox](../../packages/tool-browser/README.md#chromiums-sandbox).

## `stratus update` does the sequence in the order that cannot lose data

```bash
stratus update            # stop stratusd → upgrade from npm → migrate →
                          # rewrite the service unit → restart
stratus update --check    # report all of it, change nothing (exits 1 when
                          # something is actionable, for scripts and cron)
stratus update --drain-timeout 600
                          # let running turns finish for up to 10 minutes
                          # before the stop, instead of 30 seconds
```

(It manages the npm install and the user service that `stratus service
install` wrote. A Docker image or a system unit is upgraded by replacing the
image or the packages instead — [Deployment](./deployment.md#upgrade) has
both.)

The service stop comes first so no daemon holds a session database while
state changes, and the unit rewrite is the step nothing else performs: the
unit runs the daemon by **absolute paths** (see
[Always on](./always-on.md)), so upgrading node — under nvm, a whole new
version directory — leaves the unit pointing at an interpreter that no
longer exists. The service stops working and nothing says so; the agents
just stop answering. `stratus update` rewrites the unit with the current
node and entrypoint paths, preserving its `--config` pin and login setting,
and `stratus doctor` flags a stale unit path as a problem. A unit installed
before 0.14.20 on a Homebrew node pins the versioned keg, which the next
`brew upgrade` and `brew cleanup` take away; `stratus doctor` names it, and
`stratus update` rewrites it with Homebrew's stable `opt` link. Every step
degrades independently — with npm unreachable, `update` skips the package
upgrade but still migrates and repairs the unit, which is exactly what the
offline case needs. A daemon that was deliberately stopped before the
update is left stopped after it — and one that `update` stopped itself is
never left down by a failure. Anything that goes wrong between the stop and
the unit rewrite, whether the migrations themselves or the step that
establishes exclusive access to the home before them, restarts the daemon
on the unit it was already running and reports the failure; the rewrite is
skipped, because it must not run over state that was not migrated.

The stop gives running turns 30 seconds, as `stratus service stop` does:
the service manager's stop is a signal, and past its stop timeout it kills
the daemon. A turn still running at 30 seconds is cut off; a keyed one
continues once after the update, and the rest are recorded as failed. On a
host whose agents run long turns, `--drain-timeout <seconds>` asks the
running daemon to drain for that long first, the way `stratus restart
--drain-timeout` does, and then stop for good. New messages are refused as
soon as it is asked (Slack keeps them and answers them once the daemon is
back), running turns get the whole window, and whatever is still running at
the end of it is aborted. The update waits for the daemon to exit, which it
does with status 0, so neither launchd nor systemd starts it again, and then
carries on as usual. When the daemon cannot be asked (no control API
address, a daemon of a different version, which would take the request for
a restart, or one that was already restarting) or is still running well
past the window, `update` says so and stops it the usual way.

When the CLI itself was upgraded, everything after the install (the
migrations, the unit rewrite, the restart) runs in a fresh `stratus update`
process on the new build, and the old one waits for it and exits with its
code. The process that ran npm is still the old build, and a module it
loads for the first time after the install is new code wired to the old
modules it already holds, which fails on any export the old ones lack. A
build older than the one that added this hand-off still finishes in the
old process, so an upgrade from it can report `State migration failed: …
does not provide an export named …`. The daemon is restarted either way.
Run `stratus update` again: the new build is installed by then, so it
finishes the migrations.

## The companion packages go up with it

The CLI is one global install and its optional companions are others — the
[Slack channel](./slack.md), the [control API](./remote-access.md), and
each [tool plugin](./tools.md). They ship from one repository in lockstep
with the CLI, so `stratus update`
upgrades every one this machine has, to the version the CLI is going to,
in the same `npm install` call. Nothing else does: upgrading the CLI alone
used to leave each of them at whatever version was installed the day
`stratus setup` first ran, and nothing reported it — `stratus doctor` says
`installed`, which was equally true of a Slack adapter two releases behind
the daemon loading it.

The update is run by the CLI you already have, so a `stratus update` from
a build older than 0.11.3 — which predates this — still upgrades the CLI
alone, and so does `npm install -g @stratusagent/cli`. To catch those,
`stratus doctor` lists any companion older than the CLI as a problem, and
`stratus serve` warns about it at every start (the warning goes to the
[log](./logs.md) too). Run `stratus update` once more to bring it level.

A companion left behind is actionable on its own, so it is reported and
exits 1 even when the CLI itself is current:

```
$ stratus update --check
stratus 0.11.2
  latest      0.11.2 — up to date
  packages    3 first-party alongside the CLI, 1 behind
              @stratusagent/channel-slack 0.10.1 → 0.11.2
Run `stratus update` to apply the above.
```

Only packages that are installed are considered — installing one is still
a separate, deliberate act (`stratus setup` offers the ones your answers
imply), and `update` never adds a package you do not have, with one
exception below. Which ones are installed, and what each contributes, is
`stratus plugins`.

### The provider your agents run on

The Anthropic API provider (`@stratusagent/provider-anthropic`), the Claude
subscription runtime (`@stratusagent/provider-claude-code`) and the Codex
runtime (`@stratusagent/provider-codex`) are packages of their own, so the
CLI carries none of them: `stratus setup` installs the one you choose.
Earlier builds carried the Anthropic provider inside the CLI (and, before
0.12.3, both runtimes), so replacing that CLI removes it. `stratus update`
therefore checks which of the three your agents use (the default, its
fallback, and any soul that pins its own provider) and installs a missing
one at the CLI's version before the daemon comes back. An agent on an
Anthropic API key keeps working through the update. `stratus update --check`
lists it:

```
  provider    @stratusagent/provider-claude-code — your agents use it and it is not installed
```

An upgrade that goes around `stratus update` (a plain
`npm install -g @stratusagent/cli`) leaves it missing. `stratus doctor`
reports that as a problem and `stratus serve` warns at start; until it is
installed, turns on that provider fail with the install command.

### Plugins that release on their own

Plugins from `stratuslabs/plugins`, or anyone else's, don't ship with the
CLI, so they have versions of their own. `stratus update` keeps each one
current that your trusted config's `plugins` block names and this machine
has installed, whether setup's **More plugins** installed it or you did.
It asks npm for each one's latest release and installs it only if this
build would load it: the same checks More plugins makes (a plugin version
this CLI loads, a manifest the loader accepts, an `os`, `cpu` and `libc`
that include this host), except that it doesn't need to add tools. The
install is pinned to the release it checked, one plugin at a time, while
the service is stopped.

On a CLI upgrade the new build does this part, since it's the one that
loads the plugins. A newer release this build would refuse is reported as
held and the installed copy stays. `stratus update --check` lists both:

```
  plugins     2 released apart from the CLI, 1 behind
              @stratusagent/plugin-spawn 0.1.0 → 0.2.0
              @acme/plugin-x 1.0.0, held: its latest release (2.0.0) is plugin version 2, and this CLI loads version 1
```

The web dashboard, `@stratusagent/dashboard`, is listed here too, not with
the companions above. It isn't a plugin, so no `plugins` block names it and
there is no manifest to check, but it releases from `stratuslabs/plugins`
like one. Up to 0.14.x it shipped with the CLI at the CLI's version; now
`stratus update` moves it to its latest release wherever it is installed.

Only a plugin that is behind counts as something to do. One that is held,
or that npm didn't answer about, is named but doesn't make `--check` exit 1,
since another update can't change it. A plugin that fails to install
leaves the update exiting 1, stays at its installed version, and doesn't
stop the others. Only the latest release is checked: when it's held, the
update doesn't look for an older one that would load.
