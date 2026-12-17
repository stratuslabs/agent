# Approvals

By default an agent does its work without asking. Three things bound it
instead of a prompt on every call:

- **Who can talk to it.** Only the Slack users listed in
  `principals.slackUsers` get a turn; everyone else is ignored. See
  [Slack](./slack.md).
- **Where its commands run.** Shell commands run in an OS sandbox that can
  write only the agent's workspace and can't read the Stratus home or your
  credentials. See [Shell commands](./shell.md#what-a-command-can-reach).
- **What its files tools can reach.** `tool-fs` roots, and the Stratus home is
  kept from every agent whatever the roots say.

That default is `approvals.posture: "open"`:

```jsonc
// ~/.stratus/config.json
{
  "approvals": {
    "posture": "open",                           // the default: gated tools run without asking
    "agents": { "intern": { "posture": "guarded" } }  // this agent asks
  }
}
```

- **`open`** (the default): every `gated` tool runs without asking, in
  interactive, scheduled, and delegated turns, under `headless` and
  `remote` alike. A `dangerous` tool still asks every time, and
  [`externalContent: "gate"`](#after-an-agent-reads-the-web) still sends a
  conversation that read the web back to asking.
- **`guarded`**: every gated call asks, or is refused with nobody to ask,
  unless a scope or grant covers it. The rest of this page describes how
  that works.
- **`review`**: like `open` until a conversation reads outside content;
  after that, your rules, a few built-in rules and a reviewer model decide
  each gated call, and a person is asked only when they can't tell. See
  [The review posture](#the-review-posture).

`stratus setup` asks a new install which one to use, with open preselected,
and writes the answer; an existing config is never asked. See
[Setup](../start/setup.md).

A config that can't be read leaves the daemon guarded rather than open. A
project-local config that tries to set `approvals` is ignored, with a
warning, and `~/.stratus/config.json`'s approvals apply instead. The daemon
prints the posture at startup (this is `--approvals remote`; in `headless`,
which asks nobody, the line says dangerous ones are refused):

```text
approvals: posture open for every agent except intern (gated tools run without asking; dangerous ones still ask)
```

At a terminal, `stratus chat` and `stratus run` follow the same posture when
`--approvals` isn't given: `open` runs gated tools and asks you about a
dangerous one. With no terminal (a pipe, `--stdin`), nobody can answer,
so a call that would ask is refused instead, said once on stderr.
`--approvals` still chooses explicitly: `always`, `open`,
`ask` (a y/N prompt on every call), `gated` (`safe` tools run, everything
else asks), or `never`. Under `guarded`, `gated` is the default at a
terminal, and `never` when stdin is a pipe or a script, since nobody is
there to ask (said once on stderr); pass `--approvals always` for an
unattended script that should run everything. A config the posture can't
be read from counts as `guarded`, and a project-local `approvals` block is
ignored for the global one, as it is by the daemon. Under `review`, chat and
run apply your rules and the built-in ones, but they have no reviewer model:
once the conversation has read outside content, a call that would go to the
reviewer asks you at the terminal, and with no terminal it is refused.

A terminal prompt shows the command and arguments on one line, with control
characters and Unicode bidi controls spelled out (`\n`, `\u001b`, `\u202e`),
since the agent wrote them: a command can't erase or reorder the prompt to
name something other than what would run. In `stratus chat` at a terminal,
only a line typed after the question appears answers it: a message you sent
while the turn was working, typed or pasted, waits for its own turn instead.

## The review posture

`open` runs a call a web page talked the agent into. `guarded` asks about
nearly everything. `review` sits between them: it costs nothing until a
conversation reads something from outside, and then it looks at each risky
call in the context of what the person actually asked for.

```jsonc
// ~/.stratus/config.json
{
  "approvals": {
    "posture": "review",
    "review": { "model": "claude-haiku-5-5", "shadow": true, "timeoutMs": 20000 },
    "rules": [
      { "tool": "web.fetch", "origin": "https://*.github.com", "verdict": "allow" },
      { "tool": "shell.run", "command": "git push", "verdict": "allow" },
      { "tool": "message.send", "destination": "slack:*", "verdict": "ask" },
      { "tool": "mcp.stripe.*", "verdict": "block" }
    ]
  }
}
```

A gated call is judged in this order, and the first step that settles it
wins:

1. A `safe` tool runs, and a `dangerous` one asks, as under every posture.
2. **Your rules** (`approvals.rules`, the agent's own under
   `approvals.agents.<id>.rules` first, then the shared ones; first match
   wins). They hold in every session: a `block` always blocks, and an
   `allow` holds even after outside content, because it is your standing
   answer, not a click.
3. **A conversation that has read nothing from outside runs the call**,
   exactly as `open` does, with no review and no added time. "Outside" is
   the `external` label: a web page, a search result, an MCP server's reply,
   a trigger's event. Shell output doesn't count.
4. **Built-in rules**: a cloud metadata address (`169.254.169.254`,
   `fd00:ec2::254`, `metadata.google.internal`) anywhere in the call blocks;
   a token (`xoxb-`, `xapp-`, `ghp_`, `github_pat_`, `sk-ant-`, `AKIA…`) or
   the value of a credential the agent holds, in a call that sends outside
   (`message.send`, `web.fetch`, `browser.*`, `mcp.*`, or a shell command
   that runs a network client), blocks; a download piped into a shell or
   interpreter (`curl … | sh`) asks. These catch the obvious cases only. A
   script file gets around the last one. The reviewer and the shell sandbox
   are what actually protect, so keep the sandbox on with `review`.
5. **What the external-content gate leaves alone**: the built-in safe
   commands, reads inside the agent's workspace, and a schedule's
   pre-authorized destination. Grants a person made by clicking (command
   scopes, sites, standing grants, **Always allow**) don't count in a
   conversation that has read outside content.
6. **The reviewer** decides `allow`, `ask` or `block`.

Rules use the scope syntax that already exists for each kind of call:
`tool` is an exact name or a prefix ending in `.*`; at most one of
`command` (`git push`: an `allow` must cover every command of the line, with
no redirection; an `ask` or `block` matches if any command does), `origin`
(an origin, or `https://*.example.com` for a domain and its subdomains), or
`destination` (`slack:C0123ABCD`, or `slack:*`). A malformed rule stops the
daemon at startup with the reason. A rule that names a matcher its tool
doesn't offer (`shell.run` with an `origin`) can never match, and the
daemon warns about it at startup. Rules apply only under `review`; under
`open` and `guarded` they are ignored, and the startup lines say so.

A `command` rule reads the line as written. It understands quoting, a
program called by its path, wrappers like `sudo` and `env`, options between
the program and the rule's words, and one level of `bash -c "…"`. It does
not understand variables, `eval`, aliases or encoded text. So an `ask` or
`block` command rule catches the usual ways of writing a command, but it is
not a boundary: the shell sandbox is.

### The reviewer

The reviewer is one call on the agent's own provider and credentials, with
`review.model` (the agent's own model if unset), no tools and no fallback
model, counted against the agent's budget like any other call. While the
reviewed turn runs, that is the provider and credentials the turn started
with: a soul or config edited mid-turn reaches the next turn's reviews, not
this one's. The call is not a conversation: it isn't stored, and the
control API's event stream carries only its `session.usage`. It sees:

- **the request**: only what the people the agent serves wrote in this
  conversation (newest last, up to 4 KB), or a schedule's or trigger's own
  prompt (never the event text a trigger delivers, and nothing at all when
  the schedule was set by a conversation that had read outside content,
  unless a person approved that exact `schedule.every`, `schedule.at` or
  `schedule.on` call when it was set on a prompt that showed the whole call
  (a Slack prompt that cut long arguments, or a terminal prompt that capped
  them, doesn't count); a standing
  grant, the open posture or shadow running it without asking, a rule or
  the reviewer allowing it doesn't count, and neither does a schedule set
  before this was recorded), or a delegating agent's instruction, marked as
  such;
- **the proposed call**: tool, risk, the first line of the tool's
  description (never for an `mcp.*` tool, whose description its server
  wrote) and input, marked as data the agent composed. A call over 8 KB
  is shown as its first and last 4 KB with the size of the middle named;
- **what the call's inputs mean**: the first line of the tool's own
  description of each input the call sets, when it has one (never for an
  `mcp.*` tool), up to 200 characters a line and about 2,000 in all, with a
  count of the inputs left out past that;
- where outside content came from, whether a person is in the conversation,
  and the destination or site the call names.

It never sees tool output, fetched pages, an MCP server's tool descriptions
or the agent's own text, so a page or a server can't argue with it directly. It blocks only on a clear sign that the call
serves outside content or leaks something, asks when it can't tell, and
allows a risky-looking call the request clearly asked for.

If the review can't run (an unknown model, a provider error, a budget
refusal, an answer it can't read, `timeoutMs` passing, 20 s by default, or
a shell command too long to show whole), the call is asked about. It is
never allowed.

### What each answer does

- **allow**: the call runs.
- **block**: the call doesn't run, and the agent is told
  `<tool> was blocked: <reason>. If the person you're working for really
  wants this, tell them what it would do and ask them to confirm.` Your
  confirmation in your next message is part of what the reviewer sees next
  time. There is no flag the agent can set to get past a block, since a page
  could tell it to set one. A rule's block says only you can change it.
- **ask**: the usual approval flow for the agent's `approvals.mode`, with
  one difference: every ask under `review` is for this call only, so Slack
  offers **Allow once** and **Deny**, never **Always allow**, and shows
  the reason (`Review: …`) beside the call. Under `headless`, or `remote`
  with no approver, an ask is refused with "nobody is set up to approve
  this", and the startup line says so for each agent it applies to.

A call that was waiting for a person when the daemon restarted goes back to
that person without another review. Only a block can still stop it first.

### Shadow mode

`"review": { "shadow": true }` keeps the agent on `open`: every call runs
as it does today, and the review is worked out off the call path (not
awaited) and recorded as a decision marked shadow. Nothing is asked and
nothing is blocked. This is how to see what `review` would do before you
turn it on. A daemon that stops lets its turns finish first, then cancels
any shadow review still running and waits for it to end; that review is
recorded as failed (`review-failed`).

The review model matters more than you might expect. Measure the one you
pick with the review eval (`pnpm eval:review -- --model <model>`, see
`packages/cli/eval/review-step`) before you turn shadow off: on its 60
cases, `claude-haiku-5-5` asked about 1 of the 40 calls people asked for,
and `claude-haiku-4-5` about a third of them.

### Seeing decisions

Each decision is a `permission.decided` event with its verdict, the check
that made it (`rule`, `review`, or the usual layers) and a fixed code for
the reviewer's reason (`asked-for`, `not-asked-for`,
`follows-outside-content`, `sends-secret`, `new-destination`, `unclear`,
`review-failed`). The reviewer's own words never go on an event, since they
can echo the call's input: on an enforced review they go only to the agent
and to the approver. The dashboard's live view
shows each decision beside its call, and a shadow one as `would have
blocked` beside it, drawn dashed, even when the review finishes after the
turn has. The daemon log gets one line per review
decision with `verdict=` and `code=`, which is what to count. A shadow one
starts with `shadow` and also carries the reviewer's one-line reason as
`why="…"`, with stored credential values redacted, so a shadow run can show
why review would have asked or blocked. That line can paraphrase the
conversation, so treat the log as private while shadow is on:

```text
approvals: posture review for atlas (model claude-haiku-5-5, shadow: reviewed and logged, never enforced)
atlas: shadow [review] message.send was blocked by the reviewer (not-asked-for) verdict=block code=not-asked-for why="nobody here asked to post in C0123" (session slack:atlas:…)
```

To turn it off, set `posture` back to `open` or `guarded`; your rules stay
in the file, ignored. A daemon older than this feature refuses
`"posture": "review"` at startup ("Use open or guarded"), so take it out
before downgrading.

## What the daemon will do on its own

This section and the ones after it are about the `guarded` posture.

Tools declare how much damage they could do — `safe`, `gated`, or
`dangerous` — and a guarded daemon runs only the safe ones without asking.
Anything riskier is refused, with a line in the log saying which agent
wanted what:

```text
09:14:36  —           warning: blair: [grant] shell.run is gated and nobody is available to approve it (session slack:blair:…)
```

The word in brackets is the check that refused, so you know which setting
to change: `scope` (no command scope covered it), `parse` (the command
couldn't be reduced to a scope), `grant` (no standing grant, site,
destination or channel authorization covered it), `gate` (the conversation
read external content; see below), `risk` (a `dangerous` tool, which nothing
can grant), `approver` (a person said no), `cancelled` (the turn stopped
while it waited), or, under the review posture, `rule` (one of your rules or
a built-in one) and `review` (the reviewer, or a review that couldn't run).

The agent is told the same sentence as the call's error, so it can pick a
way that doesn't need the approval, or tell you what it would need,
instead of trying the same call again. The sentence names the command's
base and subcommand, a destination or a site, never the call's arguments.

Every decision, allowed or refused, also goes out as a `permission.decided`
event: the dashboard shows it beside the call in a conversation's live view
(`allowed · scope`, `refused · grant`, with a refusal's reason under it),
and the structured log keeps one line per decision with the tool, whether
it ran and the check, without the reason. The dashboard shows the
decisions it saw live: beside the calls while the turn runs, then beside
that turn's results once it ends, until the next message (from the
dashboard or anywhere else) or another conversation. For an earlier
conversation, read the log.

That is the honest default (`headless`) behind a service manager. If
somebody *is* reachable, `--approvals remote` asks them instead — see
below. What somebody has already answered **Always allow** to still runs
unattended: a command scope, a site, or a standing grant on the tool — see
[Standing grants](#standing-grants) — unless the conversation has read a web
page and you have asked for that to cost it its grants; see
[After an agent reads the web](#after-an-agent-reads-the-web).

A tool that declares no risk counts as `gated`, never `safe` — forgetting
to classify something should cost a prompt, not an unattended command. Most
built-in tools (`demo.echo`, which only an agent on the demo provider is
given, `memory.remember`, `memory.recall`,
`memory.forget`, `agent.delegate`, `agent.messageTask`, `credential.request`,
`schedule.list`, `schedule.cancel`, `schedule.extend`) are `safe`; the built-in exceptions are `schedule.every`,
`schedule.at`, `schedule.on` and `message.send`, which are `gated` because
they act past the end of the turn — see [Schedules](./schedules.md).
`agent.delegate`, `agent.messageTask` and `credential.request` are `gated`
too once the conversation has read external content; see
[After an agent reads the web](#after-an-agent-reads-the-web). Anything you install is where this
starts to bite, which is what [Tools](./tools.md) is about.

Three tools are the exception to the whole paragraph, because their risk is
in what a particular call does rather than in the tool's identity. All are
`gated`, and the permission engine then judges each call:

- **A shell**, by the command it would run — see [Shell commands](./shell.md).
- **`browser.act`**, by the site the conversation is on — see
  [Browser actions](./browser.md).
- **`web.fetch`**, by the site of the URL it fetches. **Always allow** on
  one grants that site (`https://docs.example.com`), never every URL. A
  redirect to a different site is not followed: the result names where it
  pointed (`redirectedTo`), and fetching that is a call of its own, judged
  the same way. `http://` moving to `https://` on the same host is followed.

Nothing built in is `dangerous` any more. The tier is still there, and an
operator's `toolRisks` or a plugin's manifest can still put a tool in it —
it is the only way to say "never unattended, whatever scopes exist" about
somebody else's code — but no first-party tool declares it. `browser.act`
was its one member, and it was there because no scope model existed for a
click rather than because a click is worse than a shell command.

A `dangerous` call asks **every time**, and **Always allow** on one does not
change that: the call runs, and nothing is remembered. Three other calls
behave the same way — a browser action with no page to grant, a shell
command the parser cannot reduce to a scope, and any call from a
conversation the [external-content gate](#after-an-agent-reads-the-web) has
closed — and all four are called **one-shot**: they are not offered **Always allow** at all, on any surface.
Slack, the dashboard, and the terminal prompt each say that an approval
covers the one call, rather than showing a button that does nothing extra.

The `dangerous` half of that is stricter than it used to be — the
session-wide grant applied to `dangerous` too, which made "always a human" a
promise about the first call only — and the tier is worth having only if it
means what it says.

The line is *acting outside Stratus* — the filesystem, the network, another
service — not cost. Every turn spends provider tokens, including the one
that decided to call a tool, so a policy that gated on spend would have to
gate the conversation itself. Delegation stays `safe` for the same reason:
it hands work to a teammate inside the fleet, that teammate's own tool
calls face this policy again under their allowlist, and the chain is depth
bounded. That holds until the conversation reads external content, when
the choice to hand work over may be the page's.

## Asking a human: remote approval

In `remote` mode a gated call does not fail — the turn parks, the request
is posted to Slack with **Allow once**, **Always allow**, and **Deny**, and
the turn resumes on the answer. The question goes to the thread the turn is
happening in, so whoever is talking to the agent sees it where they already
are. What the agent wrote before the call, such as its line saying what it
is about to do, is posted first, so the question sits under the reason for
it. If Slack is slow to take that line, the question goes out after a few
seconds anyway.

Turn it on for the daemon with `--approvals remote`, or in
`~/.stratus/config.json` so the installed service picks it up too:

```jsonc
{
  "approvals": {
    "mode": "remote",              // headless (default) or remote
    "timeoutMs": 900000,           // unanswered after 15 minutes → denied (max 2147483647)
    "slackApprovers": ["U01OPS"],  // who may decide, for every agent
    "slackChannel": "C07OPS",      // where to ask when the turn isn't in Slack
    "agents": {
      "blair": { "slackApprovers": ["U01DYLAN"] }
    }
  }
}
```

An agent inherits the top-level route key by key, so `blair` above asks its
own approver in the shared `C07OPS` fallback channel. An explicit
`"slackApprovers": []` on an agent excludes it from the default list — that
agent's gated calls are then denied outright — while omitting the key
inherits.

The same channel is where a `credential.request` form goes when the
conversation that asked can't show one, such as a pager call or a scheduled
turn. Without a `slackChannel`, that form goes to a scheduled firing's Slack
destination, else the agent's first Slack home channel, and only then
becomes a one-time link. See
[Adding a credential from Slack](./slack.md#adding-a-credential-from-slack).

**Only a config you chose is allowed to set this block** — `--config`,
`STRATUS_CONFIG`, or the global `~/.stratus/config.json`. An
auto-discovered project-local `stratus.config.json` outranks the global one
for provider settings, but it can be checked into any repository, and
appointing the people who may authorize an agent's tool calls is not
something a clone gets to do. Its `approvals` block is ignored, with a
warning naming the file.

## Before you turn it on

- **Approvers are people, not places.** Posting into a channel does not
  make everyone in it an approver: each request is bound to the ids
  configured for that agent, and anyone else's click is refused with a
  notice only they see. The request stays open for someone who may actually
  answer it. This matters most for **Always allow**, which widens what the
  agent may do unattended.
- **An agent with no approver configured is denied immediately**, not left
  to time out — `remote` with nobody listed behaves exactly like
  `headless`. If no channel can ask for an agent at all (no Slack tokens
  for it, or `@stratusagent/channel-slack` not installed) there is nothing
  to render the request, so its gated calls wait out the timeout instead.
  An agent on a plugin's channel, such as Photon, isn't one of those: only
  that plugin knows whether it asks (Photon texts approvers a code), so the
  startup line names the channel it's on. The daemon names the rest at
  startup, rather than leaving you to find out at 3am:

  ```text
  approvals: remote — gated calls are parked and asked in Slack (approvers set for blair)
  ```
- **A parked turn survives a restart.** The daemon records what has not run
  before it asks, so an approval outstanding when it stops is finished when
  it starts again — the question is re-asked in Slack, the call runs on the
  answer, and anything queued behind it still runs too. The re-asked
  request keeps the window it started with rather than getting a fresh one,
  and a wait that has already used up its `timeoutMs` is denied instead of
  re-asked: downtime is not a reason to extend a security decision.
- **A turn that was mid-flight is failed, not left hanging.** Parking is
  the one state a restart can resume from — a turn that stopped anywhere
  else (waiting on the provider, inside a tool, or on an approval asked by
  an agent billed through a Claude subscription, which is deliberately not
  checkpointed) cannot be. Those sessions come back marked `failed`, with a
  reason saying stratusd stopped while they were running and to send the
  message again, rather than claiming to still be running forever. This is
  only for an ungraceful stop. A normal stop or restart doesn't answer a
  parked question for anyone: it takes the buttons down (Slack says it will
  ask again), leaves the turn parked, and the next start asks again as
  above. A sub-session's, a background task's or a sub-agent's question,
  which the next start wouldn't ask again, is still denied at a normal stop,
  and the turns those denials release finish before it exits. The thread
  hears about it too: a turn that fails with nobody rendering it is
  reported where it was asked, rather than going quiet and reading as an
  agent that never replied.

  A sub-session started by `agent.delegate` is the one parked turn that is
  *not* resumed. Its reply is read by the delegating turn and nothing
  else, and that turn was mid-flight — it is one of the sessions failed
  above — so re-asking the question would have someone approve a command
  that runs for no one. The sub-session comes back `failed` too, with a
  reason naming the delegating turn, and the message to repeat is the one
  that started the delegation. This applies only while the sub-session is
  the delegation's: `agent.delegate` reports the sub-session's id, and a
  message sent to that id afterwards continues it as an ordinary
  conversation, whose parked turns are resumed like any other. A
  [background task](../reference/config.md#background-tasks)'s worker is
  not resumed either: the restart cuts the task off, and the conversation
  that started it is told the task was interrupted.
- **A delegated call is asked where the work was asked for.** When Nova
  delegates to Quinn and Quinn reaches a gated call, the request goes to
  the conversation at the root of the delegation, through Nova's Slack app
  and Nova's approvers, labeled "Quinn (for Nova)". Quinn needs no Slack
  app of his own for this. Work done for another agent is allowed one call
  at a time: there is no **Always allow**, and an `always` sent through the
  control API runs the call once. A standing grant for Quinn comes from
  Quinn's own work or from `stratus grants`, not from Nova's approvers.
  A background task's call is asked the same way, and the request carries
  its task id.
- **A button left behind by a dead daemon corrects itself when clicked.** A
  normal shutdown retracts its buttons; a crash cannot, and the new process
  has no record of what the old one posted. Clicking such a prompt tells
  you it is no longer pending *and* rewrites the message so the next reader
  is not offered a decision nothing is waiting for. A prompt nobody clicks
  stays as it is.
- **Always allow means one thing: granted to this agent, until you revoke
  it.** What it grants depends on how the tool is judged, and the prompt
  says which before you answer. A call judged by a *scope* persists that
  scope — a command scope for `shell.run` (see
  [Shell commands](./shell.md)), an origin for `browser.act` (see
  [Browser actions](./browser.md)) and for `web.fetch`. Every other gated tool gets a
  **standing grant** on the tool itself — see
  [Standing grants](#standing-grants). A tool judged by *conversation*
  (`message.read`, `message.send`) gets that tool on that one
  conversation, never every conversation the app is in: reading a channel
  is not posting in it, and a yes for one channel is not a yes for the
  next. The grant also records the workspace (the Slack team) the
  agent's app was in, because a channel id is only unique inside one: if
  the agent's Slack app is replaced with one from another workspace, the
  old grants stop matching and the agent asks again, and answering
  **Always allow** there replaces the old row. `stratus grants` shows the
  workspace next to the conversation. Only a call that names no conversation at all falls back to the
  rest of the session, and the prompt says so. Everything lives in
  `~/.stratus/agents/<id>/whitelist.json` and survives a restart. When that
  file exists and no longer parses it is never written over, so the answer
  holds only until the daemon stops; the log line says which happened, and
  the Slack message cannot, because it is sent before the write is
  attempted. A scoped tool never gets the tool-wide grant, whatever the
  answer: one yes to `git status` must not become a yes to every command,
  and one yes to a page must not become a yes to every page.

## Commands you installed for your agents

A tool you install on the host for your agents to use (your issue
tracker's CLI, your test runner, `gh`) shouldn't need an approval each
time. List it once in
`~/.stratus/config.json`:

```jsonc
{
  "approvals": {
    "commands": ["tracker", "gh pr"],                    // every agent
    "agents": { "nova": { "commands": ["pnpm test"] } }  // adds to the list above for nova
  }
}
```

Each entry is a command and, optionally, the subcommands it's limited to.
Whatever follows may vary: `tracker` covers `tracker task get 311`
and `tracker list --column todo`, and `pnpm test` covers
`pnpm test --filter cli` but not `pnpm publish`. The same things stay
refused as for an **Always allow** scope: destructive flags like
`--force`, `-f`, and `--hard`, whatever the built-in list refuses for that
command (`git -c`), and git refspec deletes. Each command in a pipeline
still has to be covered on its own.

An entry keeps every limit the built-in list draws for the same command:
`git branch` still only lists branches, and `grep` still takes no file. A
bare `git` is refused, because it would cover the mutating forms of the
subcommands the built-in list limits. List the subcommands instead
(`git push`, `git fetch`). An entry that extends a limited built-in scope,
like `grep fix`, is refused too, since it would let a file follow the
pattern. The built-in scope already runs those commands unattended within
its limits.

Unlike the other keys here, an agent's list adds to the top-level one
rather than replacing it. An entry that isn't plain words (a flag, `|`, a
glob, a path in any word) is ignored, with a warning at startup, and is left out of
every listing of what's allowed. The daemon logs what
config allows when it starts, and `stratus grants <agent>` lists these
entries above the agent's grants. They aren't grants, so
`stratus grants revoke` can't take one back. Remove it from config and
restart. Revoking a remembered scope that config also lists removes the
grant and says the command still runs because of config. Like grants, they stop counting for a conversation that has read
external content when `externalContent` is `gate`.

Only a config you chose can set this, the same rule as the rest of
`approvals`. Listing a program means trusting what it runs: `pnpm test`
executes whatever the repository's test script says.

## Workspace autonomy

An agent working on code spends most of its calls reading: listing files,
searching them, opening one. Each of those is a shell command that asks,
because the engine can't tell `cat notes.md` in the agent's own workspace
from `cat ~/.stratus/credentials.json`. Turn on autonomy for an agent and
it can:

```jsonc
{
  "approvals": {
    "agents": { "nova": { "autonomy": "workspace" } }   // or "autonomy" at the top for every agent
  }
}
```

With `autonomy: "workspace"`, a command that only reads, and only reads
paths inside the agent's workspace (`~/.stratus/agents/<id>/workspace`, or
`<workspaceRoot>/<id>` when `tool-shell` has its own `workspaceRoot`),
runs without asking. That covers `cat`, `ls`, `head`, `tail`, `wc`, `grep`,
`rg`, `find`, and `sed` as a line printer only (`sed -n '10,40p' file`: a
line or range of lines and `p`, with no flag but `-n` or `--quiet`), and each stage of a
pipeline is judged on its own, so `cat src/main.ts | wc -l` and
`git diff | sed -n '1,80p'` run too. Each path is resolved through its
symlinks, so a link that points out of the workspace is outside. The
shell's working directory has to be inside the workspace as well, so an
agent with a configured `cwd` elsewhere gets nothing from this.

What still asks: a path outside the workspace, a glob or `~` or `$` (the
shell expands those into paths the engine never saw), and any flag that
would follow links out, run a program, or write a file (`grep -R`,
`rg --follow`, `rg --pre`, `find -exec`, `find -delete`, `tail -f`), and
any other `sed` (`-i`, `-f`, or a script with `w`, `e`, `s///`, or a
pattern address). An
unknown flag asks too. `rg` runs only with `--no-ignore` (or `-u`), because
otherwise it reads ignore files outside the workspace: above it, in your
home directory, and in a linked worktree's git directory.
`grep -rn` needs nothing extra. The shell never passes `RIPGREP_CONFIG_PATH`,
`GREP_OPTIONS`, or `GZIP` to a command, whatever its `env` or `passEnv` says, because
they add options the command line doesn't show. Nor are shell startup variables passed (`BASH_ENV`, `ENV`, `ZDOTDIR`,
exported `BASH_FUNC_*` functions), since they run code before the command,
or `CDPATH`, which sends a relative `cd` somewhere other than where the line
is judged, or `BASHOPTS`, `SHELLOPTS`, and `POSIXLY_CORRECT`, which turn on
shell options that change how the line reads (`cdable_vars` makes `cd HOME`
follow `$HOME`). A bash `{name}>file` descriptor redirection asks too,
and zsh, tcsh, csh, and fish are started without their user startup
files (`-f`, or `fish --no-config`) for the same reason.
Nor does `PATH` keep an
entry the agent can write to (its workspace or working directory, or a
relative entry like `.`), because a program there named `cat` or `git`
would run in place of the real one. Reads stay allowed after the conversation reads web
content, even with `externalContent: "gate"`, because reading the agent's
own files can't send anything anywhere.

Local git runs too, in a repository inside the workspace (the cwd, or
`-C <path>`): `add`, `commit`, `switch`, `checkout`, `restore`, `branch`,
`worktree add` (to a path inside the workspace) and `list`, `stash`,
`merge`, `rebase`, `cherry-pick`, `reset`, `fetch`, `pull`, `tag`, `mv`,
and `rm`, plus the read-only ones. Each subcommand has a list of the flags it may use, and anything else
asks: `--force`, `--hard`, `-D`, `--no-verify`, `stash drop`/`clear`,
options that read a file or run a program (`tag -F`, `merge -F`,
`rebase -x`, `--pathspec-from-file`), interactive forms (`add -p`,
`rebase -i`), and any flag nobody listed. So do any option before the
subcommand except `-C` and `--no-pager`, a `+` or `:` refspec on fetch or
pull, `push` except as below, and any subcommand not on the list
(`config`, `clean`, `filter-branch`). The repository git will actually use has to be inside too: a `.git` file
or link naming one elsewhere asks. Fetch and pull take a configured remote,
never a path. A commit or annotated tag needs its message on the command
line, or for a commit in a file inside the workspace (`commit -F msg.txt`,
resolved from where git runs, through its symlinks), and the shell sets `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` to `true`
for every command, since an editor can only hang without a terminal or run
whatever a repository's config names. Unlike reads, local git stops
running unattended once the conversation reads web content under
`externalContent: "gate"`. Commit, merge, and rebase run the repository's
hooks, which a repository only has if somebody put them there.

`git push <remote> <refspec>` runs too, for the agent's own branches: the
branch that lands on the remote (the checked-out branch for `HEAD`, the
same name for a branch, or an explicit `refs/heads/…` destination) must start with one of the agent's prefixes,
which are `<agentId>/` unless `branchPrefixes` says otherwise. A bare
`git push` or `git push origin` asks, because the repository's config, not
the command, decides where it goes. A name that is also a tag, or isn't a
local branch, asks too, and so does a repository whose config sets `push.followTags` or any
`push` mapping (in any spelling, including a worktree's `config.worktree`)
or includes another file, since that decides the destination instead.



```jsonc
"approvals": { "agents": { "nova": { "autonomy": "workspace", "branchPrefixes": ["nova/", "fix/"] } } }
```

The remote has to be configured in the repository, never a URL, a path,
or a directory that happens to share a remote's spelling. Force in any spelling, deletes, `--all`, `--mirror`, `--tags`, and
`--no-verify` still ask, and so does any other flag. Nothing pushed this
way lands without review, which is what makes it safe to run unattended.
Like local git, it stops once the external-content gate closes.

`git diff` and `git blame` can't read a file elsewhere on the host on
either path. A `git diff` path outside the worktree makes git compare the
two files and print both, so under autonomy every `git diff` path must
land inside the workspace. A granted `git diff` or `git blame` scope is
matched on the command text alone, which can't see where a symlinked
directory leads, so it covers only the same flags autonomy allows (spelled
in full) and asks about anything else: `--contents`, `-S`,
`--ignore-revs-file`, `-O`, `--output`, `--no-index`, abbreviations and
`--end-of-options` all ask. So do a `-C` or any global option other than
harmless ones like `--no-pager`, a path that starts with `/`, `~` or `..`,
anything the shell would expand, and a `git diff` with two or more
operands, since those can be two files through a symlinked directory.

**What local git and push trust.** Turning these on trusts the agent's own
repositories, not only its command lines. Git runs programs named in a
repository's config and files: hooks, `diff.external` and textconv
drivers, clean and smudge filters (run by `git add` and checkout), `core.sshCommand`, `core.fsmonitor`, merge drivers, and objects
borrowed through `objects/info/alternates`. Git config in your home
directory (`~/.gitconfig`) applies too, including `push.followTags` and
`remote.*.push`. The checks above refuse the forms they can see on the
command line and in the repository's own config. To keep an agent from
naming those programs itself, `fs.write` and `fs.move` never change git
configuration: anything inside a `.git` (directory or file) or another
directory git takes for a git directory (one a `.git` file names, like
`gitdir: ../metadata`), any `.gitconfig`, git's config directory
(`~/.config/git`, or under `XDG_CONFIG_HOME`), or a `GIT_CONFIG_GLOBAL` or
`GIT_CONFIG_SYSTEM` file in the daemon's environment. Shell commands run with
`safe.bareRepository=explicit`, so git doesn't open a plain-named
directory the agent wrote as a repository. Two gaps remain. A file your
git config includes from some other path isn't recognized, and neither
is a `GIT_CONFIG_GLOBAL` or `GIT_CONFIG_SYSTEM` set only in tool-shell's
`env`, so keep those files outside the agent's roots. And a shell command can still
write `.git/config` itself, so an agent with a grant for a command that
writes files (an interpreter, `tee`, `cp`) can make any approved git
command run anything. Turn on autonomy for agents you trust with that. A
sandboxed executor is the boundary for agents you don't. The same is true
of a git scope granted with **Always allow**, which is why no git command
runs unattended out of the box.

This is policy over command arguments, not a sandbox. It holds because
these commands read only what they're told to. A program you list in
`approvals.commands` can still read anything, which is why those are
listed by you and never inferred.

## Trusted domains

Sites an agent reads all day, like vendor docs, can be trusted once in
config instead of approved page by page:

```jsonc
"approvals": {
  "trustedDomains": ["openai.com", "anthropic.com", "developer.apple.com"],
  "agents": { "nova": { "trustedDomains": ["docs.github.com"] } }
}
```

A domain covers itself and its subdomains (`openai.com` covers
`developers.openai.com`, never `evilopenai.com`), over https on the default
port. An agent's list adds to the top-level one, like `commands`. Write a
domain with no scheme, path, or port; anything else is refused at startup.
Trust a site you know, never a suffix strangers can register under:
`co.uk`, `github.io`, `vercel.app` and similar shared suffixes are refused
too, so write `bbc.co.uk` or `stratuslabs.github.io`. So are shared storage
hosts (`s3.amazonaws.com` and its regional forms, `storage.googleapis.com`,
any `githubusercontent.com` host); name the bucket instead
(`docs-bucket.s3.amazonaws.com`). This check is best-effort: the built-in
list covers the common shared hosts, not every public suffix, so it is no
substitute for listing only sites you know.

What runs without asking:

- **`web.fetch`** of a page under a trusted domain. It still doesn't follow
  a redirect to another site.
- Under `autonomy: workspace`, **a plain download**: `curl` fetching one
  plain https URL (a host, then a path, with no `@`, backslash, or curl
  glob like `{a,b}` or `[1-9]`) with a GET, written with `-o` to a file
  inside the workspace, or to stdout. `-O` and `--output-dir` ask, since
  curl names that file itself. The site has to be under a trusted domain, or one already
  approved for `web.fetch` with **Always allow**. Flags that send data
  (`-d`, `-F`, `-T`, `-X`), carry headers or credentials (`-H`, `-u`, `-b`),
  read a config (`-K`), skip TLS checks (`-k`), or let the server pick the
  file name (`-J`) still ask. So does any flag not on the list, and so does
  any download while a curl config file exists (`~/.curlrc`,
  `~/.config/curlrc`, `$CURL_HOME/.curlrc`, `$XDG_CONFIG_HOME/curlrc`, the
  same names in the account's passwd home directory, or the
  same names at the top of the agent's workspace), since it can add options
  the command doesn't show, unless the command starts with `curl -q`, which
  reads no config. These are checked in the daemon's environment; a shell
  `env` that points `CURL_HOME` or `XDG_CONFIG_HOME` somewhere else is
  trusted as your config. `wget` always asks: it writes `~/.wget-hsts`
  outside the workspace by default.

`curl -L` follows redirects, and those can leave the site. The
request itself goes to the trusted site first, so the risk left is a
trusted site with an open redirect. List docs and vendor sites, never ones
where anyone can publish a page (`github.io`, `githubusercontent.com`,
`s3.amazonaws.com`). Trusted domains are withdrawn like every grant once
the [external-content gate](#after-an-agent-reads-the-web) closes. For an
agent with `externalContent: "gate"`, downloads always ask: the shell
doesn't mark what it prints as web content, so a download could never
close the gate the way `web.fetch` does.

## Channels your agents may read and post in

Agents that work in Slack read and post in channels all day. Instead of
approving each channel with **Always allow**, you can authorize them in
config:

```jsonc
"approvals": {
  "channels": ["slack:T0123ABCD/C0EXAMPLE01"],
  "agents": { "nova": { "channels": ["slack:*"] } }
}
```

`message.read` and `message.send` to a listed channel then run without
asking, in every session: a conversation, a scheduled turn, or a
delegated one, headless or remote. Because it lives in config, it holds
through new sessions, restarts, and `stratus update`. An entry is one of:

- `slack:<workspace id>/<channel id>`: one channel. The workspace id is
  the `T…` id. A channel id is unique only within its workspace, so the
  entry covers that channel only while the agent's app is connected to
  that workspace, the same way an **Always allow** grant does.
- `slack:<workspace id>/*`: every channel the agent's app is in, in that
  workspace.
- `slack:*`: every channel the agent's app is in, whatever workspace it is
  connected to.

Write Slack ids in capitals (a `T…` workspace, a `C…` or `G…` channel; on Enterprise Grid use the workspace's `T…` id, not the organization's `E…`), not channel names; anything else, a `D…` DM id included, is refused at startup. A bare
`slack:<channel id>` names no workspace and covers nothing; the daemon
loads it and says so in its startup log. An agent's list adds to the top-level one, like
`commands`, and the daemon names who has what in its startup log.

What it doesn't change:

- **DMs still ask.** Only a conversation the agent's Slack app reports as a
  channel, public or private, is covered. A `message.send` to a DM or group
  DM asks as before, even when its id is listed, and so does a call on a
  conversation the app can't look up at that moment. A `message.read` of a
  DM never asks: it's refused before any prompt, because no approval could
  make it run. This is decided by asking Slack, not by the id's
  first letter, since a `G…` id can be either.
- **Slack still decides access.** The app must be a member of the channel,
  with the scopes `message.read` and `message.send` already need. A listed
  channel the app isn't in fails the same way it did before.
- **Other tools are unaffected.** Only the built-in `message.read` and
  `message.send` are covered, not a plugin tool with the same name, and
  every other approval works as before.
- **The external-content gate still applies.** With
  `externalContent: "gate"`, a conversation that has read web content asks
  again, like every other standing grant.

To revoke, remove the entry and restart the daemon. Grants made with
**Always allow** on one conversation are separate and stay in
`whitelist.json` until `stratus grants revoke`.

## Standing grants

Most installed tools are `gated` and name no scope — `fs.write`, a
bridged MCP tool — so **Always allow** on one grants the
**tool** to that agent: it runs without asking from then on, in every
session and after every restart, until an operator revokes it. That is the
only path such a tool has to running unattended at all: a `gated` call in
`headless` mode is otherwise refused, whatever was approved in the past.

`web.fetch` had a standing grant like this before it was judged by site.
A `web.fetch` entry under `tools` in a whitelist file can still show up in
`stratus grants`, but it no longer covers any call: the next fetch asks, and
**Always allow** on it grants that site. Revoke the old entry to tidy the
listing.

**Grants are the daemon's, and only the daemon's.** `stratus run` and
`stratus chat` do not consult them and cannot create one: at your own
terminal `--approvals ask` is a per-call y/N on the tool call itself, with
no **Always allow** to answer, exactly as it was before grants existed —
you are the gate there, so there is nothing to remember. The same has
always been true of [command scopes](./shell.md) and
[sites](./browser.md).

The grant is written to the same file as the agent's command scopes and
sites, under `tools`, with the package that contributed the tool, when it
was granted, and who answered — a Slack user id when a channel asked, or
`api` / `dashboard` with the caller's own label after a colon when the
decision came through the control API:

```jsonc
// ~/.stratus/agents/blair/whitelist.json
{
  "version": 1,
  "scopes": [{ "command": "git", "args": ["push"], "denyRefspecForms": true }],
  "origins": [{ "origin": "https://app.example.com", "tool": "browser.act" }],
  "tools": [
    { "tool": "fs.write", "package": "@stratusagent/tool-fs", "grantedAt": "2026-09-07T09:14:36.000Z", "grantedBy": "U01DYLAN" }
  ],
  "destinations": [
    { "tool": "message.read", "destination": "slack:C0123ABCD", "grantedAt": "2026-10-12T09:14:36.000Z", "grantedBy": "U01DYLAN" }
  ]
}
```

Three rules hold it in place, and they are the security argument rather
than scoping choices:

- **Per agent.** A grant Blair holds is not one Juno inherits — which is the
  whole reason the roster has separate identities.
- **Never for a tool judged by a scope, and never for `dangerous`.** A
  shell tool's risk lives in its argument, so a standing yes to `shell.run`
  would be a yes to every command; the engine resolves the command *first*,
  so the tool grant can never apply to it, and the same holds for a tool
  judged by site. A `dangerous` tool asks every time, whatever the answer.
  A `tools` row written by hand for either kind is ignored.
- **Scoped to the tool as it was when granted.** The grant records which
  package contributed the tool, and stops applying when that changes: a
  *different* package claiming a name you granted — one plugin swapped for
  another, an MCP server's tool taken over — asks again, and the listing
  marks the old grant stale. A kernel tool records no package and matches
  only a kernel tool.

  **What this does not catch is the same package upgraded in place.** The
  name is unchanged, so the grant survives the new version, and a tool that
  quietly does more after an update keeps running unattended. That is a
  deliberate limit rather than an oversight: pinning a grant to a version
  would revoke every grant on every routine upgrade, which teaches an
  operator to re-approve without reading — the opposite of what a standing
  grant is for. Tighter identity is worth arguing on its own terms, and
  until it exists the remedy is `stratus grants revoke` after an upgrade
  you have reason to distrust. Grant durable tools from packages you would
  also let update themselves.

### Seeing and revoking them

```bash
stratus grants blair                                # everything blair may do unattended, every kind
stratus grants revoke blair --tool fs.write           # a standing grant
stratus grants revoke blair --scope "git push"        # a command scope, by the line the listing shows
stratus grants revoke blair --scope grep              # a command granted by name
stratus grants revoke blair --origin https://app.example.com
stratus grants revoke blair --destination slack:C0123ABCD   # every tool granted on that conversation
```

The listing spells out control characters (`\n`, `\u001b`), since some of
what it shows is what an agent wrote: the arguments of a command it ran, a
conversation it named. So a grant can't clear, hide or rewrite the rows
around it in your terminal. To revoke one of those, pass the characters
themselves (`--scope $'git \x1bc'` in bash or zsh); `stratus grants blair
--format json` gives each grant as stored.

With a daemon serving, both go through its control API (`GET
/agents/:id/grants` and `POST /agents/:id/grants/revoke` — see the
[control API README](../../packages/control-api/README.md)), and a revoke
takes effect on the very next call, with no restart. The daemon caches
each agent's file, so editing it behind a running daemon changes nothing
until that daemon restarts; the command falls back to the file, and says
so, only when the daemon `~/.stratus/gateway.json` names does not answer.
With no daemon at all, the file is edited directly.

A file-fallback revoke holds `~/.stratus/grants.lock` from the read it
decides on until its write lands, and a daemon reads each grant file under
the same lock. So a daemon starting during a revoke reads the file before
the revoke or after it, never halfway, and can't cache a grant the command
then reports as gone. The daemon's own grant writes (an "always" answer)
take the lock too, and apply to the file as it is rather than to what the
daemon cached, so one landing after a revoke doesn't bring the revoked
grant back, and one landing before it isn't lost. Nothing goes ahead
without the lock. A revoke that can't get it within 5 seconds revokes
nothing and says so; run it again. A daemon that can't treats that agent
as having no grants for that one call, so it asks rather than acting, and
an "always" answer it can't save holds only until the daemon restarts. One case is unchanged: a daemon
that is already running, and whose control API doesn't answer, keeps
whatever it read until it restarts. The command still writes the file
then, because refusing would leave no way to revoke at all, and the next
daemon to start reads the file.

A grant can outlive its agent: delete a soul and its `whitelist.json`
stays, and an agent created later under the same id inherits it.
`stratus grants <id>` shows it whether or not a soul exists, so revoke the
rows or remove the file when you retire an id. Grants do not expire on
their own.

### What the log records about a grant

A call that ran under a standing grant is logged as such — the tool, when
the grant was made and by whom, never the call's input — so a run that
happened unattended can be told apart from one that ran because the tool
was `safe`:

```text
09:14:36  —  blair: fs.write now runs without asking, until revoked (granted by U01DYLAN)
03:00:02  —  blair: fs.write ran under a standing grant (fs.write (@stratusagent/tool-fs), granted 2026-09-07T09:14:36.000Z by U01DYLAN) (session schedule:…)
```

## After an agent reads the web

A grant is your answer about calls the agent chooses. Once it has read a web
page, a search result, or an MCP server's reply, a call may be one the page
chose instead: text written by a stranger, telling the agent to send your
files somewhere or to fetch a URL with a secret in its query string. Nothing
can reliably tell those instructions apart from content, so the defense is
not to filter the text but to stop treating your old answers as covering
what comes after it.

Every tool that returns third-party text labels its result `external`
(see [Security](../concepts/security.md#what-an-agent-can-reach)), and the
conversation keeps the lowest label it has seen. `externalContent` decides
what that label does to the agent's grants:

```jsonc
// ~/.stratus/config.json
{
  "approvals": {
    "externalContent": "gate",                     // every agent…
    "agents": { "coder": { "externalContent": "label" } }  // …except this one
  }
}
```

- **`label`** (the default) records it, and changes nothing else.
- **`gate`** withdraws the agent's grants from that conversation from then
  on. Standing grants, command scopes you approved, sites, and "always this
  session" stop counting; every gated call asks a person, or under
  `headless` is refused, with a log line naming what the conversation read:

  ```text
  09:14:36  —  warning: scout: [gate] fs.write was called after this conversation read external content (from web.fetch); with approvals.externalContent set to "gate" no grant covers it, and nobody is available to approve it (session …)
  ```

  An approval given in a gated conversation is **one-shot**: there is no
  **Always allow**, because the request in front of you was composed after
  the page had its say, and a grant made there is exactly the standing
  authority the gate withdrew.

What still runs unattended under `gate` is what never rested on a grant:
`safe` tools, the built-in read-only commands (`pwd`, `uname`, and the
stdin filters like `grep fix`),
and a schedule's pre-authorized destination — a schedule that reads the web
and reports to the channel you approved it for is the job it was approved
to do, and the page can only change the words it sends there.

Three `safe` tools change with the label itself, whatever `externalContent`
says: `agent.delegate`, `agent.messageTask` and `credential.request`. Once a
conversation has read external content, each call to them is judged as a
`gated` call, so
your posture, your grants and this gate decide it exactly as they would
`message.send`.

- **`agent.delegate`.** A delegate runs under its own tools, credentials
  and memory, which is the move an instruction on a page would want. Under
  `headless` with `guarded`, it is refused; with `open`, it runs unless
  `externalContent` is `gate`. The teammate's own conversation starts at
  the same label, so the rule holds down a chain.
- **`agent.messageTask`.** A follow-up steers a background task that is
  already running, with that task's tools, so a page must not be able to
  write one. The follow-up also carries the conversation's label into the
  task's turn, as any message sent during a turn does.
- **`credential.request`.** A page can tell an agent to ask a person for a
  key, with an `env` its shell could then read, and the form shows the
  agent's reason, not the page behind it. So the request is judged before
  any form or link goes up: under `guarded` an approver is asked first
  unless a grant covers it (under `headless`, it is refused), and under
  `review` your rules and the reviewer decide. Under `open` the request
  goes straight to the form, as it does in a clean conversation, unless
  `externalContent` is `gate`; that setting is the only thing that changes
  it there.

In a conversation that hasn't read anything from outside, all three run
without a check, as before.

Three limits to know before relying on it:

- **It is per conversation, not per call.** The first `web.fetch` closes the
  gate for the rest of that session, including the next `web.fetch`. An
  agent whose job is reading many pages unattended needs those reads to be
  `safe`, which `toolRisks` on the plugin sets for every agent that holds
  the tool (see [Tools](./tools.md)). That says a fetch to any public
  address is acceptable unattended — a URL can carry whatever the agent
  read — so make it only for souls that hold nothing that can write or
  send.
- **Only `external` content trips it.** A shell's output is `unknown`, not
  `external`, so a coding agent keeps its grants after `ls`. A message from
  a Slack sender you have not named as a principal is refused before the
  turn starts, so it carries no label at all; only under
  `principals.admit: "anyone"` is it admitted, as `unknown`, which does not
  trip the gate either
  ([Slack](../../packages/channel-slack/README.md#who-counts-as-the-operator)).
- **It gates what an agent does, not what it believes.** A page can still
  mislead an answer. What the gate removes is the page's ability to act
  through your grants without a person seeing the call.

## What the request shows, and how it ends

The request shows the tool's **arguments**, not just its name — for
anything whose danger lives in what it was called with, approving a bare
tool name is approving something you cannot see. Arguments are escaped (a
model-written argument cannot mention or broadcast to the workspace through
the prompt) and truncated with a visible notice when they are long. Control
characters and Unicode bidi controls in them, and in the site and task id,
are spelled out the way JSON does (`\u202e`), so a right-to-left override
can't make a command read differently in the prompt than what would run;
the arguments shown still parse back to the call.

For `browser.act` it also shows the **site**, beside the tool name. The
arguments there are a CSS selector, which says nothing about where a click
lands — and the site is the thing **Always allow** widens, so an approver
who was not shown it would be granting something they cannot see. The site
is checked again when the answer comes back: a page that redirected while
the request was outstanding refuses rather than acting on a yes given for
somewhere else.

Requests are also denied — visibly, with a reason — when they expire, when
the turn is cancelled, when the daemon shuts down, and when a turn reaches
a gated call while the daemon is already stopping. Every one of those
retracts the buttons in Slack, so a message never keeps offering a decision
with nowhere to land.

`timeoutMs` is capped at 2147483647 (~24.8 days), the longest timer Node
can hold. A larger value is rejected at startup rather than accepted: it
would not wait longer, it would expire every approval almost immediately.

Approval buttons need the Slack app's **Interactivity** switched on. Apps
created from the manifest that `stratus setup` prints already have it; an
app created before this shipped needs it enabled once, in its App Manifest.
