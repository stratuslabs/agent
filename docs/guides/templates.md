# Templates

A template is a folder of files. Installing one copies them into
`~/.stratus`, so a template can hand you an agent, the skills it uses, and
the plugin configuration behind its tools — in one command instead of four
documents.

## Installing one

```bash
stratus template add ./some-template          # a local folder
stratus template add stratuslabs/template-x   # a GitHub repo
stratus template add https://example.com/t.git
```

A source that starts with `.` or `/` is always a local folder; if nothing is
there, the command says so instead of looking for it on GitHub.

It prints everything it would add and asks before touching anything:

```
Example — The layout a template uses. Copy this directory to start your own.

  agent    Scribe (scribe) — fs.read, fs.list, memory.remember, memory.recall
           may read your stored credentials: SEARCH_API_KEY
           may hand work to, and run as: editor
  skill    meeting-notes
  plugin   @stratusagent/tool-fs (npm install -g)
  config   /home/you/.stratus/config.json
           plugins.@stratusagent/tool-fs.enabled: true
           plugins.@stratusagent/tool-fs.roots: ["~/notes"]

Install this? [y/N]
```

Read that list before saying yes — a template you did not write can name
any npm package, and installing one runs that package's install scripts on
your machine. The same caution you would apply to `npm install -g` applies
here, for the same reason.

- `--yes` installs without asking. For scripts, and for the desktop and web
  UIs, which show the same list in their own window.
- `--force` replaces an agent or skill already installed under that name.
  Without it those are skipped and everything else still installs. It
  replaces the roster entry itself — if that entry is a symlink you made,
  the link goes and the file it pointed at is left alone — and the soul in
  the agent's own folder in [`~/Agents`](../reference/state-layout.md#the-agents-folder).

A running daemon holds its roster and its plugins in memory, so anything a
template adds needs `stratus restart` before it is served — a new agent as
much as a new plugin.

## What a template holds

| Path | What it is |
| --- | --- |
| `template.json` | `name` and `description`, shown in the review. The only required file. |
| `config.json` | Merged into `~/.stratus/config.json`. Keys under `plugins` name the packages to install and enable. |
| `agents/*.md` | [Soul files](../concepts/agents.md#soul-files), each installed as `~/Agents/<id>/soul.md` and linked from `~/.stratus/agents/` (see [the agents folder](../reference/state-layout.md#the-agents-folder)). The id is the one the soul declares or derives from its name ([ids](../concepts/agents.md#ids-are-not-labels)); a soul with neither gets a generated name and id, and the review shows the ones it will have. |
| `skills/<id>/SKILL.md` | [Skills](./skills.md), installed exactly as `stratus skill add` installs them. |
| `README.md` | For whoever reads the template. The installer ignores it. |

Every directory is optional. A template that only adds an agent is a folder
with `template.json` and `agents/` in it.

The config merge is additive where it can be: objects merge key by key, so a
template naming one plugin never takes away the plugins you already had.
Scalars and arrays replace — and the review prints each value it would set,
with the one it replaces beside it, because a key you already have set to
something narrow is exactly where a widening goes unnoticed. The merged
document is checked the way `stratus run` would read it, so a template whose
`config.json` would leave your config unreadable is refused before anything
is copied.

**Read the tool list.** A soul with `tools: ["*"]` may call *every*
registered tool, and the review says so in those words. A soul with no
`tools:` line gets only the tools registered as safe (reads and memory),
except on a home set up before 0.14.3, where it gets every tool and the
review says that instead. An empty list gets nothing.

**Read the credential line too.** A soul's `credentials:` list is a second
gate, and it works the other way round: a name on it reaches the stored
credential of that name as soon as the agent is served, and a soul with no
list reaches none. The review prints the list under the agent it belongs
to. Installing a template never *stores* a credential — but it can hand an
agent one you already have.

**And the delegates line.** A soul's `delegates:` list is the third gate
and the one that reaches furthest: `agent.delegate` runs a turn *as* the
named agent, with that agent's tools, credentials, and memory, and `*`
names every agent on your roster — including ones this template never
saw. The review prints the list under the agent, and says "EVERY agent"
for the wildcard. A soul with no list delegates to nobody.

## Writing one

Copy [`examples/templates/example`](../../examples/templates/example) and
change the files. Two things that example gets right:

- **The soul's `tools:` and the config's `plugins` agree.** `fs.read` comes
  from `@stratusagent/tool-fs`, which `config.json` enables. A tool no
  enabled plugin contributes is an allowlist entry that grants nothing.
- **Installing a skill does not enable it.** The soul's `skills:` list is
  what does, so a template shipping a skill should name it there too.

Nothing is generated or interpolated — what is in the folder is what lands
on disk, which is what makes reading the folder a real review. Text from a
template is escaped on its way to the terminal, so a name or config key
holding an escape sequence shows up as `\u001b` rather than acting on the
review the operator is reading.

## What it does not do

- **No rollback.** Files are copied one at a time. If something fails
  partway, what already landed stays; the output says what was installed.
  Three things refuse *before* anything is copied: a config fragment your
  config would not survive, a package name that is not an npm package name,
  and a config value the loader would silently normalize away — `model: 123`
  would delete the model you have rather than set it, so the template is
  refused instead.
- **It will not install two agents with one id.** Ids key sessions, memory,
  and credentials, and a duplicate makes the whole roster refuse to load —
  so a soul claiming an id anything already holds is skipped and named.
  That set is your roster and the `soul:` your config points at, even when
  it lives outside `~/.stratus/agents`. `--force`
  does not override it: `--force` replaces the file of the same name, which
  is a different thing.
- **What you reviewed is what installs.** The template is copied to a
  private directory before the review is printed, and everything — souls,
  skills, `config.json` — installs from that copy, so a folder edited while
  you are deciding cannot slip in a wider tool list. An agent that appears
  at the destination in the meantime is skipped rather than overwritten,
  `--force` aside, and an id claimed in the meantime is re-checked against
  your roster just before the write.
- **It does not create schedules.** A schedule is a decision about cadence
  and destination — ask the agent for one and approve it, see
  [Schedules](./schedules.md).
- **It does not sign you in.** A template can name the credentials its
  tools need in the soul's `credentials:` list, but you provide them:
  `stratus credential set <name>`.
