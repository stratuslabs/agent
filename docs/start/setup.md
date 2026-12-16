# Setup

`stratus setup` is the whole onboarding, as a small navigable menu:

```
  1) Providers            anthropic — signed in with your Claude subscription
  2) Models               default claude-opus-5-5 · fallback gpt-4.1-mini
  3) Agent                ~/.stratus/agents/blair.md
  4) Plugins              tool-fs, tool-web
  5) Channels             Slack: 1 agent connected
  6) Approvals            remote — asks in Slack, approvers for 1 agent
  7) Always on            stratusd runs after setup, and at every login
  8) Test run             say hello with the current settings
  9) Save & finish
```

Menus are keyboard-driven — arrow keys (or `j`/`k`) to move, Enter to pick,
digits to jump, Esc to go back.

On a new install, with no config file yet, setup first asks which approvals
posture your agents run, before the menu:

- **Open** (the default, preselected): tools that can change things run
  without asking.
- **Guarded**: they ask you first, or are refused when nobody can answer.
- **Review**: they run until a conversation reads outside content, then a
  reviewer model checks each one and asks you when it can't tell.

A dangerous tool asks under every posture. Your answer is written to
`approvals.posture`, Enter included, so it stays yours if a later release
changes the default; Esc writes nothing and keeps the default. Under guarded
or review, set **Approvals** to ask in Slack if the daemon should ask you
there: headless refuses those calls, while `stratus chat` and `stratus run`
ask at the terminal. An existing config is never asked, and neither is a run
with piped input. To change it later, edit `approvals.posture`; see
[Approvals](../guides/approvals.md).

- **Providers** — sign in to one or more. For Claude, choose how you pay: a
  **Claude Pro/Max subscription** (run `claude setup-token`, paste the token —
  runs route through the Claude Code runtime, so your plan covers usage;
  requires Claude Code installed and signed in. Tool runs and memory work
  there too, so it's the same agent as on an API key) or an **Anthropic API
  key**, pasted straight into the prompt (input is hidden) and checked
  against the live API when the endpoint supports it — a rejected key is
  refused; an unreachable endpoint saves the key and verifies it on your
  first run. OpenAI-compatible services work like API keys, including local
  models and proxies via a custom base URL. **Codex (ChatGPT)** works either
  way too: pick the ChatGPT subscription (uses this machine's own
  `codex login` sign-in — Stratus records the choice and never touches
  codex's tokens) or paste an OpenAI API key, verified against the platform
  and passed to codex as `CODEX_API_KEY`. Runs route through the Codex
  harness with its native shell and web tools disabled, so it is the same
  agent under the same kernel policy as every other provider. **ChatGPT**
  signs in with your ChatGPT account, so agents run on your ChatGPT plan
  through the Responses API with no API key and no Codex CLI: choose
  **Continue with ChatGPT** and finish in the browser. If you didn't allow
  Stratus Agent to use your plan there, the sign-in is kept but no agent runs
  on it until you sign in again and allow it. Over SSH, on Linux without a
  desktop session, or when no browser opens, setup prints the link instead,
  plus the `ssh -L` command that forwards the sign-in's callback port (1455
  unless it's taken) from the computer you open it on. **Sign out** revokes the sign-in at OpenAI, then clears its
  tokens here even if OpenAI doesn't confirm. Signing in and out takes effect
  at once, saved in `~/.stratus/chatgpt-sign-in.json`, not at Save & finish.
- **Models** — pick a **default** and a **fallback**, listed live from the
  provider APIs where possible (subscription sign-ins and offline setups fall
  back to the known Claude lineup, and codex always lists its known harness
  lineup — no endpoint serves it). A ChatGPT sign-in that allows plan usage
  lists its own models first, as OpenAI lists them for that account; if the
  list can't be read, setup says why and you can type `chatgpt:<model>`. A
  model you type goes to the default provider when that provider lists it or
  nobody does. If the default model errors mid-run, the run automatically
  retries on the fallback — even across providers.
- **Agent** — name your agent (or accept a generated identity), describe
  their personality, and their soul file lands in `~/.stratus/agents/`, ready
  to edit. See [Agents](../concepts/agents.md) for what a soul is. No agent
  is defined in code, so on a new install setup makes your first one before
  anything that needs it (Channels, the test run, Save & finish) if you
  haven't: it asks for a name, Enter keeps Stratus, and writes a soul with
  every tool, set as your default. Piped into setup, it is named Stratus
  without the question, so a script's answers still line up.
- **Plugins** — what your agents *can* do. The list shows each first-party
  package as installed, enabled, or neither; picking one installs it with
  `npm install -g` and enables it in the same step, writing the `plugins`
  block for you. What it deliberately will not do, in each case because the
  alternative is a config that looks configured and is not:
  - **Enable a plugin without the setting it is useless without.** `tool-fs`
    with no `roots` loads and then fails every call, so setup asks for them
    and writes nothing if you leave the answer blank — unless roots are
    already set per agent under `agents.<id>` for an agent the roster still
    serves, which is a working config and a narrower one than any fleet-wide
    answer, so that is kept as it is. An override left behind by a deleted
    agent does not count: it would grant nobody anything.
  - **Enable a block a daemon would refuse.** The block that would be saved
    is checked before the switch goes on — through `preflightPlugin`, the
    same pre-import checks the loader runs and `stratus plugins` reports
    from, so the three surfaces cannot disagree. A `timeoutMs` that is not
    an integer, a `roots` entry that is not a string, a `toolRisks` entry
    naming a tool the manifest does not declare, a skill file the package is
    missing: each is named where it is, and the plugin is left off rather
    than switched on to register nothing. It is the block *after* your
    answers, so the roots prompt can repair the very value that was wrong.
  - **Switch off a plugin whose package is gone.** A config copied from
    another machine, or an uninstall, leaves a block enabling a package that
    is not there; the row offers to clear it without installing first. A key
    that could never end up loaded is offered no install at all, only the
    switch-off, since the row is built from whatever keys your `plugins`
    block has. That covers a typo or a stray character, and also a key like
    `@scope/foo@latest`: npm installs that happily, but the key is *also*
    the specifier a daemon imports, and Node does not resolve a version — so
    the plugin would stay absent however often it is installed.
  - **Say nothing about who can call it when the roster will not load.** A
    roster that refuses (two souls claiming one id, say) tells you nothing
    about anyone's `tools:` list, so setup says the answer is unknown until
    you fix it rather than guessing either way.
  - **Enable `plugin-mcp` from scratch.** It requires a `servers` block
    naming endpoints only you know, and a block written without one is
    refused at load. Setup says so and points at
    [Config](../reference/config.md). A block that already has one is
    switched on and off like any other — the refusal is about the missing
    setting, not the package. Whether each entry inside `servers` is one the
    bridge accepts is past what any manifest states, and reading it means
    loading the plugin, which setup never does — so enabling says so, and
    points at the `plugin … did not load` the daemon prints.

  It also names a prerequisite it cannot install: `tool-browser` depends on
  `playwright-core`, which deliberately downloads no browser, so enabling it
  prints how to point it at one you have or fetch a dedicated Chromium.
  Setup cannot check for a browser without importing the plugin, which it
  never does — so it tells you instead of blocking.

  Enabling is only the second of the two gates — the soul's `tools:` list is
  the other, and setup does not edit souls. What it prints depends on which
  it is: a soul with `tools: ["*"]` is allowlisted for every registered tool,
  and the first agent setup creates is written that way, so on a fresh install
  enabling a plugin makes its tools callable at the next daemon start and
  setup says exactly that, naming the agents — except where it has just
  said it did not check something the plugin needs, as for `tool-browser`
  and MCP, and then the same line is qualified rather than promising an
  outcome the caveat above it contradicts. A package setup has no built-in
  entry for is qualified too: the preflight reads a manifest and never
  loads the package, so whether it exports `createPlugin(config)` is a
  question only a daemon start answers. Where every soul has a list, it
  prints the line to paste instead — unless one of those lists already
  names what the plugin contributes, which setup checks against the
  manifest and reports as granted — naming the soul's own entries and the
  contributed tools they miss, using the rule `stratus plugins` reports
  from. Its own entries rather than the plugin's declarations, because a
  soul granting one tool under a discovered namespace like `mcp.*` reaches
  the plugin without being granted the namespace. **Skills are said separately**, because they are gated the
  other way round: an omitted `skills:` list is *none*, so no soul gains a
  plugin's skills by default and a `tools:` entry never grants one. An
  agent is only named as one that
  can call the plugin if the setting the plugin needs resolves for it:
  `tool-fs` enabled from a per-agent `roots` block leaves the other
  permissive souls allowlisted for tools that fail on the first call, and
  setup names them separately as the ones still to set `roots` for. Either
  way `stratus plugins` shows who can call what. See
  [Tools](../guides/tools.md), and
  [github.com/stratuslabs/plugins](https://github.com/stratuslabs/plugins)
  for what else exists.
- **Channels** — put an agent on Slack without opening a file. Pick the
  agent, and setup prints the app manifest with their name already filled in,
  walks you through the two tokens (input hidden), verifies each against
  Slack before accepting it, and stores them where `stratus serve` looks. The
  list marks who is connected; picking a connected agent offers to replace
  their tokens or disconnect. See [Slack](../guides/slack.md).
  With a plugin enabled that contributes a channel, the row names it
  (`Slack: 1 agent connected; also imessage`) and asks which channel first.
  A plugin channel's list marks each agent bound by its stored secrets, by
  an entry in the plugin's own config, or not connected; storing secrets
  asks for their names, then each value with input hidden, and writes them
  on save. Setup never edits the plugin's config — its README says what
  goes there. See [Extending](../guides/extending.md#channels).
- **Approvals** — what happens to a call that needs approval with nobody
  watching: a dangerous one under the default open posture, any uncovered
  gated one under `guarded`. `headless` refuses it; **ask in Slack** parks the turn and asks an
  approver. Both halves are set on one screen because they are one decision:
  `remote` with nobody listed ends in a denial too, and setup says which
  kind on the screen rather than leaving it to be discovered from a refused
  call: an agent Slack *covers* but has no approvers for is denied **on
  arrival**, because the adapter answers the request itself; an agent no
  channel reaches at all parks until the timeout, or for the life of the
  daemon when `approvals.timeoutMs` is `0`. The agents offered are
  the ones **Channels** connected *and* the roster still has — a token that
  outlived its agent is skipped by the Slack adapter, so approvers named for
  it would configure a route no call can take. (Those orphaned tokens are
  shown under **Channels**, which is where they can be cleared.) The rows
  stay editable before `@stratusagent/channel-slack` is installed, since Save
  is what offers it: on a first run you connect Slack and name its approvers
  in one pass, and the screen says the adapter is still coming. Some details
  it gets right so you don't have to:
  - **A fallback channel, not just approvers.** A turn that arrived through
    Slack is answered in its own thread, and a schedule's firing in the
    Slack conversation it reports to, but one started by a delegation, the
    control API, or a schedule with no Slack destination reaches the adapter
    with nowhere to ask and is denied undeliverable. Setup asks for the channel to use for those,
    and says plainly what you lose if you skip it.
  - **Approvers are member IDs.** Slack matches whoever presses a button by
    member ID (`U0123ABCD`), so a name, `@handle`, email, copied `<@U…>`
    mention or lowercased ID would name nobody. Setup refuses the answer,
    saves nothing, and says where to copy one, as the Slack people step
    does.
  - **Inherited values stay inherited.** An agent with no list of its own
    uses the top-level `approvals.slackApprovers`, and the same goes for
    `slackChannel`; the row marks those as *(inherited)*, and keeping a
    value leaves it inheriting rather than freezing today's setting as that
    agent's own override. The channel prompt offers what the agent actually
    owns: an override can be cleared, an inherited channel cannot — there
    is no per-agent key to delete, so it offers to replace it instead.
  - **The row is the same verdict `stratus plugins` prints.** Not a summary
    of it — the same clauses, from one renderer, so the two cannot disagree
    about whether your approvals work. That is what carries the details a
    shorter sentence kept losing: `headless` refuses an *uncovered* call and
    says so, because a standing grant or an approved scope still runs
    unattended; an `approvals.timeoutMs` of `0` parks a call for the
    daemon's life rather than denying it; and the control API counts as a
    way to answer. On a terminal too narrow for the whole line the row ends
    in `…` — visibly cut rather than quietly shortened, since a chosen
    prefix reads as the whole verdict and was wrong twice — and the
    Approvals screen carries all of it.
  - **Clearing a list never widens one.** With a top-level list in play,
    emptying an agent's approvers writes the explicit `[]` that *excludes*
    it, rather than deleting the key and handing it the global list. The
    fallback channel has no such per-agent opt-out: clearing it moves the
    agent onto the top-level channel, and setup says so and names it
    instead of claiming the agent has no fallback.

  See [Approvals](../guides/approvals.md).
- **Always on** — whether the roster keeps answering once you close the
  terminal. On by default, because an agent you have to remember to start is
  not always-on, and every Slack app you connected above stays silent until
  `stratusd` runs. Save & finish installs it (see
  [Always on](../guides/always-on.md)); choose *do not run it for me* and
  setup removes any service it previously installed. If that install — or
  that removal — fails, setup **exits non-zero**: it still saves everything
  and prints what went wrong, but a daemon that will not come up at login,
  or one that will come up after you said not to run it, is not a successful
  setup. `stratus service install` and `stratus service uninstall` answer the
  same way for the same failures.
- **Test run** — say hello with the current settings before saving anything.
  The CLI ships no provider, so on a fresh install this first installs the
  package for the provider you picked, the same one Save would.
- **Save & finish** — writes everything, installs the package your
  agents' provider needs if it is missing, offers the Slack package if you
  connected Slack and it is missing, then installs the always-on service.
  When a channel is left with nothing running `stratusd` (you connected it
  with Always on off or not available, or turning Always on off just
  stopped the daemon it answered through), the closing lines end with the
  `stratus serve` command that brings it online.

  Backing out of this menu, or piped answers running out, saves too. Input
  that ends before its first answer (`stratus setup </dev/null`, say) saves
  nothing: setup exits 1 and says it needs a terminal or answers on stdin,
  and the always-on service is left as it was.

## What Save & finish offers

The CLI ships no transport, so a fresh machine that connected Slack finishes
setup without the package that talks to it. Setup knows that before the
daemon does, because it stored the Slack tokens itself, so
**Save & finish** names the package and offers to install it:

```text
One optional package is not installed:
  @stratusagent/channel-slack
    Slack tokens are stored for 1 agent(s), but nothing connects to Slack without it.

Install now with npm install -g?
> Install it now
  Skip
```

Three things about it worth knowing:

- **It asks, and skipping prints the command** to run yourself later.
- **It runs before the service install**, so the LaunchAgent comes up with
  the package already present. A package installed *after* a daemon starts
  is invisible to it; that ordering is the whole reason the offer lives here
  rather than in a closing hint.
- **A failed package install never fails setup.** Your config and credentials
  are already written; you get npm's exit code and the command to run
  yourself, and setup's own exit code is unaffected. The always-on *service*
  is the exception, and the bullet above says why.

Setup never offers the dashboard. Its control API opens a port, so the time
to ask is when you run `stratus dashboard`, which offers its own two
packages if they are missing (see the [quickstart](quickstart.md#2-open-the-local-dashboard)).

## Where everything lands

Credentials are stored in `~/.stratus/credentials.json` (owner-read-only)
and settings in `~/.stratus/config.json`, so `stratus run` works from any
directory afterwards. No env vars to export, no config files to hand-edit. A
project-local `stratus.config.json` still wins when present — for its run
settings, not for a `soul` or `systemPrompt`, which only a trusted config
sets (the other keys a clone cannot set are listed under
[Trusted-config-only settings](../reference/config.md#trusted-config-only-settings))
— and env vars outrank both — see [Configuration](../reference/config.md).

Re-running setup **edits** that file rather than rewriting it. The keys it
has no menu for are read in and written back untouched — the `api` and
`principals` blocks, the `executor` and `memoryStore` selections, and the
`vision`, `promptCache`, `promptCacheTtl`, `maxTokens`, and `maxTurns`
preferences — so a capability you granted an agent by hand survives the next
time you change a model. It did not always: setup rebuilt the file from its
own menus, and everything it had no menu for was deleted by a run that never
mentioned it.

A file setup can't use, such as broken JSON or a value it rejects, is left as
it is: setup names the problem and stops before its menus. Fix the file or move
it aside, then run setup again. It used to start over from nothing, and saving
then dropped every block the old file held.

The `plugins` and `approvals` blocks now have menus, and those menus edit
what was read rather than replacing it: settings you wrote by hand under a
plugin setup did not ask about — `agents` overrides, `toolRisks`, a
`timeoutMs` — are still there after enabling or disabling something.

## One agent on its own Claude subscription

Every agent on a Claude subscription uses the sign-in **Providers** stores,
unless it has one of its own. Give one agent a different subscription, in
the same daemon, at the machine:

```bash
claude setup-token                          # signed in to the second subscription; copy the token
stratus signin set anthropic --agent remy   # paste it at the hidden prompt
```

Or pipe it, which never puts it in your shell history or in `ps`:

```bash
read -rs TOKEN && printf %s "$TOKEN" | stratus signin set anthropic --agent remy; unset TOKEN
```

`stratus signins` lists which agents have their own (never the token), and
`stratus signin remove anthropic --agent remy` takes it back.

What it changes, and what it does not:

- **Only that agent.** Its own sign-in outranks the shared Anthropic
  sign-in, and the `ANTHROPIC_API_KEY` / `STRATUS_API_KEY` environment
  keys, for that agent and no other. Agents without one resolve exactly as
  before.
- **Only an agent on the roster.** `signin set` refuses an id no soul
  declares.
- **Only when Anthropic serves it.** An agent whose soul pins another
  provider ignores the entry. An Anthropic fallback model uses the agent's
  own sign-in too; a fallback on another provider is not used for that
  agent, because it would bill a shared account.
- **No restart.** The daemon reads the credentials file on every turn, so
  `set`, a replacement, and `remove` all apply from the agent's next turn.
  A turn already running finishes on the sign-in it started with.
- **A change starts a fresh Claude Code session.** A conversation's Claude
  Code session is resumed only under the sign-in that made it, so the first
  turn after a change replays the conversation into a new one. That turn
  costs more input; nothing is lost. A conversation last answered by a
  build older than this one has no record of its sign-in, so an agent with
  its own sign-in starts it fresh too; on the shared sign-in it resumes as
  before.
- **A refused token fails as itself.** If Claude rejects the agent's own
  token (expired, revoked, or mistyped), the turn fails with an error that
  names that agent's sign-in and these two commands. It is never retried on
  the shared sign-in.
- **It is not a named credential.** It does not go in a soul's
  `credentials:`, an agent cannot request or read it, and the Slack form and
  credential links cannot set it.
