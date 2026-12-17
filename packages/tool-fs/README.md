# @stratusagent/tool-fs

The `fs` toolset: an agent reads, lists, and searches inside directories you
chose, sends you a file from them, and writes only with the permission
engine's blessing.

This is a **plugin** — it contributes a toolset, and nothing loads it unless
your config says so. See [`plugins.md`](../../docs/architecture/plugins.md)
for what that means.

## Install and enable

```bash
npm install @stratusagent/tool-fs
```

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/tool-fs": {
      "enabled": true,
      "roots": ["~/notes"],
      "agents": {
        "blair":  { "roots": ["~/work/blair"] },
        "juno": { "roots": ["~/work/juno", "~/shared"] }
      }
    }
  }
}
```

Read from a **trusted** config only — `~/.stratus/config.json`, or a file you
passed with `--config`. A project-local `stratus.config.json` ships in any
repository somebody clones, and cannot decide which code runs in your daemon.

Installing the plugin grants no agent anything. The soul's allowlist is the
second gate, and the per-identity one:

```markdown
---
id: blair
tools: [fs.read, fs.search]     # or fs.* for the whole toolset
---
```

## Risk model

Under the default `approvals.posture: "open"` a `gated` call runs without asking; the column below is what each mode does with a call that still needs approval, which under `"guarded"` is every uncovered `gated` call.

| Tool | Risk | What approval mode does |
| --- | --- | --- |
| `fs.read` | `safe` | Runs unattended. Nothing outside the agent's roots is readable, which is what makes reading safe rather than merely convenient. |
| `fs.list` | `safe` | Runs unattended. Symlinks are listed as symlinks and never followed. |
| `fs.search` | `safe` | Runs unattended. Matches **literal text** (optionally `wholeWord`) within one line, never a regular expression — see below. A query with a line break is refused, since no line could hold it. Given a directory it walks it without following symlinks, skipping `.git`, `node_modules`, and files over 1 MB — each skipped file is named in the result's `skipped` list (the first fifty; `skippedTotal` counts them all), never silently passed over; given a file it searches that file and no others, streamed a line at a time, whatever its size — a single line longer than a million characters (Unicode code points, whatever their encoding) is searched in its first million only, and a file that reports no size (a `/proc` file) is searched in its first 1 MB only; the result says so either way. When the turn is stopped, the search stops reading and fails, saying how far it got. |
| `fs.share` | `safe` | Runs unattended. Sends one file inside the roots to the conversation the agent is replying in (Slack posts it in the thread); see below. |
| `fs.write` | `gated` | `interactive` asks at the terminal, `remote` asks in Slack, `headless` refuses. Writing where other people read is the thing worth a person's attention. An overwrite the system refuses partway (a full disk, a file-size limit) puts the file's original content back, for a file up to 16 MiB, and the error says so; past that, or for a file it may write but not read, the error says the original is lost and how much of the new content the file holds. A new file is left empty. A crash in the middle of a write is not covered. |
| `fs.move` | `gated` | Same as `fs.write`. Moves or renames a file or directory inside the roots (both ends checked), never overwrites, never moves a symlink, and carries provenance labels to the new path — see below. A rename that changes only the case of a name works where the filesystem folds case, as macOS's does by default. |

A write or move that no approval could let through (a path outside the roots, one the host protects, git configuration, the provenance ledger) is refused before anyone is asked, with the same reason the tool gives after an approval. A file that isn't there yet is not one of those: it may be by the time someone answers, so that is still decided when the call runs.

## Settings

| Key | Default | What |
| --- | --- | --- |
| `roots` | none | Directories this agent may reach. **No roots means no filesystem** — nothing is readable, rather than everything. |
| `maxBytes` | `40000` | Cap on one `fs.read`, before the `truncated` marker, counted as the page is sent to the model: inside a JSON string, so a quote, a backslash or a line break counts two and any other control character six, and the rest of the text its UTF-8 bytes. The default page fits whole in the 48,000 characters the Claude Code provider passes on from one tool result. A call's own `maxBytes` may ask for less, never more. A clipped read also returns `nextOffset`; `fs.read` with `offset: nextOffset` reads the next page, cut on a UTF-8 character boundary. |
| `maxMatches` | `100` | Cap on `fs.search` matches. A call's own `maxMatches` may ask for fewer, never more. |
| `maxEntries` | `500` | Cap on one `fs.list` page, in the order the directory reads by name. A clipped listing also returns `nextOffset`; `fs.list` with `offset: nextOffset` lists the next page, so every entry of a big directory can be reached. |
| `workspaceRoot` | the host's answer | Only for a host wiring this plugin by hand with no workspace layout of its own. Under the daemon the host answers per agent (`~/.stratus/agents/<id>/workspace`) and this key is not consulted at all — the ledger follows the host, so relocating one writer cannot fork it. Set on a hand-wired host, it means the old shape: one directory per agent directly under the root. |
| `ledgerRoot` | — | Not a key you set: the loader strips it from every block it hands a plugin, the way it strips `toolRisks`. It survives only as a hand-wired host's way to name the ledger's home. |

`maxBytes`, `maxMatches` and `maxEntries`, and a call's own `maxBytes` and `maxMatches`, are whole counts: a fraction is rounded down, and anything under 1 counts as not set.

Every key can be set per agent in the `agents` sub-block, over the defaults
above it, and `roots` is why the sub-block exists: a flat list would give
every agent enabling `fs.*` the same roots, which is one agent reading
another's files.

## What a read carries with it

The filesystem is a laundering channel by construction: an agent that reads
a hostile page, writes what it said into its workspace, and reads it back
next week gets a file with no provenance, arriving as its own notes. So
`fs.write` from a session whose trust label is `external` or `unknown`
records the path — and any directory it creates — in a per-agent ledger,
`fs-provenance.jsonl` at the top of that agent's workspace
(`~/.stratus/agents/<id>/workspace/` under the daemon; owner-only, append-only, one
record per line like the memory file, so the daemon and a `stratus run`
writing at once lose nothing) — before the bytes land, so a crash or a ledger
that cannot be written leaves a labeled path with no file rather than a file
with no label — and a later `fs.read`, `fs.search`, or `fs.list` that puts
that file's contents — or its name, or the name of a directory on its path,
which the tainted session chose — in front of the model labels the call at
the recorded level — so
the reading session, and every fact it remembers afterwards, carries it. A
record never clears — the path was the tainted session's choice as much as
the bytes, and a clearing is the one record a tainted write from another
process could race into leaving tainted bytes unlabeled — so a clean session
rewriting the file leaves the label standing. Over-marking is the safe
direction; to reclaim a path, remove its lines from the ledger by hand.
The ledger is the daemon's record, and `fs.write` refuses to edit it even
inside a root that covers it; a read or search that shows what it holds is
labeled at the lowest label in it, because its contents are the paths
tainted sessions chose.

Labels are keyed by path, so a file moved with `shell.run mv` arrives at its
new path unlabeled. `fs.move` is the supported way for an agent to move its
own files: before the rename it appends a record at the destination for the
moved entry, at the lowest label a read of it carried (its own record or a
directory above it), and one for every recorded path beneath a moved
directory. A tainted session's move also labels the new name at the
session's level, since that name was its choice. Nothing is ever raised or
created for a path with no label, the old paths' records stay (append-only,
as above), and the ledger is read again after the rename so a record another
process appended under the old path meanwhile is carried too. It refuses to
move the ledger, a directory holding one, or anything the host protects.

What this does not cover, said plainly: a copy under another name, a file a
different process or a different agent wrote, content pasted through a path
the ledger never saw. It closes the sequence one agent can perform by
itself. In particular it is not a boundary against another process running
as the same user — one that can repoint a link inside the owner-only
workspace while a write is in flight can as easily edit the ledger, or
delete it — so the checks around a write (exclusive create, the inode
bound to the name, one descriptor for the ledger) close the windows the
agent's own concurrent calls and an operator's relocated directories open,
not a hostile process with the daemon's own permissions. The ledger lives in `@stratusagent/plugins` (re-exported here), so a
plugin that puts a server's bytes on disk without `fs.write` — `plugin-mcp`
writing a bridged tool's image — records into the same file. Both ask the
host where an agent's workspace is rather than joining an id onto a root of
their own, which is what makes it *the same* file: an operator who points
one plugin's output somewhere else does not thereby give it a second
ledger, because `fs.read` consults exactly one and a file recorded in the
other reads back unlabeled. Loaded with neither the host's answer nor a
`workspaceRoot` — a host wiring the plugin by hand rather than through the
loader — the ledger is process-local, and the read-back-next-week case
survives only as long as the process does. The
labels themselves are documented in
[Memory](../../docs/concepts/memory.md#where-a-fact-came-from).

## `fs.share` sends a file back

An agent that made a chart, a PDF, or a CSV export hands it over with
`fs.share`: it checks the file the way `fs.read` does (inside the roots, not
a path Stratus protects, a regular file), copies it, and returns the copy as
the result's `file`, which is the convention a channel uploads from. In Slack
the file is posted in the thread the agent is replying in, under its own
name, like a browser screenshot. Where a surface cannot show files
(`stratus chat`, the dashboard), nothing is sent.

The copy is what makes the checks hold. The channel uploads after the call
returns, so a file changed or replaced with a link in between would
otherwise be sent as whatever it had become. Copies are kept owner-only in
the plugin's state directory, `~/.stratus/plugins/@stratusagent/tool-fs/shared/`,
which the fs tools refuse and the shell sandbox keeps out of reach. They are
kept for a week, so a reply sent again after a restart still has its files,
and together hold at most 256 MB and 1,000 files: a share makes room by
clearing the oldest copies, never one from the last 10 minutes, whose upload
may still be waiting. When those alone fill the limit, the share is refused
with the reason, rather than the disk filling 50 MB a call. A host that gives
the plugin no state directory gets a refusal naming that; `stratus serve` and
`stratus run` both give one.

It refuses a directory, an empty file, and anything over 50 MB, each with
the reason, so the agent does not tell you a file is in the thread when it is
not. A file goes only to the conversation the reply goes to, which is why the
tool is `safe`: an agent that may read a file there may already put its words
in the reply. Sending to another channel is not something it does.

## `fs.search` takes literal text, not a pattern

A regular expression written by a model is untrusted input compiled into
V8's backtracking engine and run on the process's only thread. `(a+)+$`
against a long line does not return in any time worth waiting for, and while
it runs every session in the daemon is stopped — for a tool classified
`safe`, which means nobody is watching.

There is no timeout to give a running regex and no way to interrupt one from
the thread it is on, so the expressive form is gone rather than bounded.
`wholeWord` covers what it was mostly wanted for. It means what `grep -w`
means: no letter, mark, number or `_` right before or after the match, in
any script, so `café`, `C++` and `--verbose` count as whole words wherever
they stand apart, and `über` is not one inside `xüber`. Anything genuinely
regex-shaped is a `grep` away through
[`@stratusagent/tool-shell`](../tool-shell), where a human approves the
command and the executor can kill it.

## What no root opens

The daemon keeps its own home, `~/.stratus`, from every agent, except
the agents' workspaces inside it. An agent with `roots: ["~"]` can read,
list, search, and write the rest of your home directory. It cannot read
`credentials.json`, the control API token, the config, the logs, another
agent's sessions or memories, or any soul, skill, or grant file, and it
cannot write there either. A hard link to one of the secret files from
inside a root is refused too. A trusted config chosen with `--config` or
`STRATUS_CONFIG` is protected wherever it lives.

A search from a broad root lists each protected file it passed under
`skipped`, with the reason, and never shows its content. A read of one
fails with a sentence naming what protected it. Whether an agent may
reach a given workspace is still its roots' decision.

This list comes from the host (`PluginContext.protectedPaths`). A host
that wires this plugin by hand without it gets roots alone.

`fs.write` and `fs.move` also never change git configuration in any root:
anything inside a `.git` (directory or file), any `.gitconfig`, git's
config directory (`~/.config/git`, or under `XDG_CONFIG_HOME`), or the
daemon's `GIT_CONFIG_GLOBAL`. Git runs programs its config names
(`core.fsmonitor`, diff and filter drivers) even for `git status`, so
writing it would turn an approved git command into any command. Reading
is unaffected. A link is caught by the path as asked, not only as
resolved, and every name in any letter case, since macOS and Windows
volumes ignore case: `.config/GIT/config` is refused too. A file your git
config includes by some other path isn't recognized.

## The containment rule

Roots are an **access boundary between agents**, so they are resolved on
every call from `session.agent.id` — never read once when the plugin is
constructed. A plugin that closed over its roots at setup would hand every
agent whichever set resolved first.

Containment is decided between **real** paths, not strings:

- The requested path is normalized, then the deepest part of it that exists
  is canonicalized, and *that* must be inside a canonicalized root. A
  lexical check would catch `../../.stratus/credentials.json` and miss a
  symlink inside the root pointing at the same file.
- For a path that does not exist yet, the canonicalized part is its nearest
  existing ancestor — which is what makes writing `root/link/planted.txt`
  through a symlinked `link` a refusal rather than a write into `/etc`.
- Opens use `O_NOFOLLOW`, and a file that existed at check time is compared
  by inode after opening, so a name repointed in between fails instead of
  being followed.

A path inside a root that is not a regular file — a fifo, a socket, a device
— is refused rather than opened. Opening one of those does not fail, it
*blocks*, and a tool call that never returns is worse than one that says no.
The opens carry `O_NONBLOCK` as well, so missing that check would be a
returned error rather than a turn that never ends.

What this does not do is walk the path one directory at a time holding each
open — that needs `openat`, which Node does not expose — so a swap of an
intermediate directory remains possible in principle. The roots you choose
are the boundary; this module is what stops the ordinary escapes from
crossing it.
