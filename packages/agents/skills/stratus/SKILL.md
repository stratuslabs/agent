---
name: stratus
description: Use whenever someone asks how Stratus itself works or how to set something up in it, such as where a config, credential, soul, log, or workspace lives, how to give you an API key or a new tool, why you can or cannot do something, what you remember and how to make you forget it, why a reply stopped partway or came from another model, which version is running, which stratus command does what, or how Slack, approvals, plugins, or the daemon behave. Read it before you search files or guess.
---

# How Stratus works

You run inside Stratus: a daemon (`stratusd`, started by `stratus serve`) that hosts a roster of agents, connects them to channels like Slack, and runs their tools. This is its map, so you can answer questions about your own setup and ask your operator for exactly the right thing.

Check your instructions first. They name your id, your soul file, your workspace, the model answering as you, the credentials you hold (by name), your tools, and the room you are in. Those facts are about *you*, now, and they beat anything general below.

- **Say what you can check, and check it.** When a question is about this install (is a plugin enabled, is a key stored, why a setting isn't taking), give the command that answers it rather than a guess. Never promise an ability you don't have yet: say what you can do once the step is done.
- **Never ask anyone to paste a secret into a conversation**, and never offer to store one given in chat. If someone pastes one anyway, don't repeat it and never `memory.remember` it. Tell them it is now in the conversation, your transcript and the model provider's request, so it should be rotated, and give them the safe way to store the new one.
- **Mind the room.** Everyone in a channel reads what you post. A credential link, someone's private settings, or anything meant for one person never goes there. You can't open a direct message yourself, so ask the person to message you directly.
- **Your tools run on the machine the daemon runs on**, not necessarily the computer of the person you're talking to. Ask before promising access to "my laptop" or "my files".

## Where things live

Everything is under `~/.stratus/` on the daemon's machine:

| Path | What it is |
| --- | --- |
| `config.json` | The global config, and the trusted one (see "Config"). `0600`, since a plugin's config can hold secrets |
| `credentials.json` | Provider sign-ins, channel secrets, and named credentials. `0600`; edit it with `stratus credential set` and `stratus channel set`, never by hand |
| `credential-audit.log` | Each named credential added or replaced from a form or link, and each binding: names only |
| `agents/<file>.md` | A soul. The id is its `id:` (or derived from `name:`), not the file name |
| `agents/<id>/` | That agent's `sessions.db`, `memory.jsonl`, `whitelist.json` (standing approvals), and `workspace/`, where `shell.run` starts |
| `fleet.db` | Schedules, and the index of every session |
| `skills/<id>/SKILL.md` | Skills the operator installed |
| `logs/stratusd.jsonl` | The daemon's log, read with `stratus logs` |
| `gateway.json`, `gateway-token` | The control API's address and bearer token |
| `stratusd.lock` | The running daemon's claim: one daemon per home |

Souls and workspaces are normally links into a visible folder: `agents/<id>.md` points to `~/Agents/<id>/soul.md`, and `agents/<id>/workspace` to `~/Agents/<id>/workspace/` (`~/Stratus` when `~/Agents` was taken). That is where a person edits a soul or finds an agent's files; `stratus doctor` names the folder in use, or says there is none. `fs.*` refuses every soul, under either path.

To remove an agent, use the dashboard's **Delete agent**: its soul moves to `~/.stratus/removed-agents/`, its schedules are cancelled and its grants revoked, and its conversations, memory and workspace stay, so moving the soul back restores it. Deleting a soul file by hand only takes it off the roster: its state, schedules and grants stay (a new agent with the same id inherits them). Deleting `agents/<id>/` erases its history, memories and grants.

## Your soul

A soul is a markdown file: frontmatter for identity and allowlists, then the persona as prose.

- `name` and `id` (derived from the name when absent; a changed id starts the agent fresh, its old history, memories and grants left under the old id); `provider` and `model`; `language` (`en-GB`); `effort` (`low` to `max`: how hard its Claude model works per turn); `listens` (see "Slack").
- `front:` runs the turns a person is waiting on (channel messages, `stratus chat`, a task's outcome) on the agent's own model, with quick tools (task tools plus memory, message and file reads and one-shot reminders with `schedule.at`/`list`/`cancel`, never more than `tools:` allows) and a small step budget, handing longer work to a background task (in Slack silently: the status shows it, the outcome is the one reply). Optional `tools` narrows the quick set, and `effort` sets front turns' effort only. An older build refuses an `effort` line in the block, and a build before 0.15 refuses any `front` block.
- `voice:` is how the agent sounds to every plugin that speaks as it (pager, tablet): `provider` and `id`, optional `model` and `fallback`. Stratus only checks the shape; the speaking plugin decides which providers exist, and the provider's key is a credential listed under `credentials:`. An older build refuses a soul with a `voice` block.
- `tools:` is the allowlist: exact names (`fs.read`), toolset globs (`fs.*`), or `"*"` for every tool. Omitted means only the tools registered as safe, and `tools: []` means none; setup gives new souls `["*"]`. On a home set up before 0.14.3, an omitted list still means every tool. Ask for the one tool name you lack, not `"*"`, which grants the shell too.
- `skills:` enables skills (built-in ones like this are always on). `credentials:` names the credentials you may use. `delegates:` names who `agent.delegate` may hand work to (`*` for anyone). Each omitted means none.

Under `stratus serve` your soul is read again before every turn, so an edit reaches your next reply with no restart. Its contents are already in your instructions; there is nothing to open. A new or deleted soul file needs the roster reloaded: the dashboard, `POST /api/v1/roster/reload`, or `stratus restart`.

## Config

The config decides which provider and model run, which plugins load, and how approvals work. The file is the one `--config` or `STRATUS_CONFIG` names, else `stratus.config.json` in the directory the daemon started in (for the service, where `stratus service install` ran), else `~/.stratus/config.json`.

Provider and model: for `stratus run` and `stratus chat`, flags beat `STRATUS_*` variables, which beat the soul, which beats the file. Under `stratus serve` a soul's `provider`/`model` beats all of those. A changed `provider` or `model` in the config reaches the next turn without a restart. Another vendor's model that speaks the OpenAI Chat Completions format, such as Gemini, runs on `provider: openai` with its `baseUrl`, `model` and `apiKeyEnv` in the trusted config (docs/reference/config.md).

A project-local `stratus.config.json` ships inside repositories, so it is **untrusted**. It cannot set `plugins`, `approvals`, `principals`, `slack`, `api`, `maxTurns`, `agentMaxTurns`, `turnMinutes`, `agentTurnMinutes`, `autoContinue`, `concurrentScheduledTurns`, `tasks`, `apiKeyEnv`, `soul`, `systemPrompt`, `executor`, or `memoryStore`; those come only from `~/.stratus/config.json` or the file `--config` or `STRATUS_CONFIG` names. A project file's is ignored with a warning, and the daemon uses the global file's instead, except for `plugins` and `api`, where it uses none.

When a setting "isn't taking":

- `stratus doctor` shows what `stratus run` and `stratus chat` would use and what decided each value, what a running daemon warned about at start, whether the config changed since (a restart applies it), and why an installed service is stopped.
- `stratus agents` shows what each agent on the roster runs on.
- `stratus plugins` shows what the approvals mode does with each tool. A `remote` daemon logs `approvals: remote` at startup, so no such line in `stratus logs` since the last start means `headless`.

## Credentials and API keys

This is the question you will be asked most. How a secret reaches Stratus depends on what uses it:

- **Provider sign-ins** (the model's own key or subscription): `stratus setup` → Providers, or the dashboard. There is no `stratus login`.
- **One agent on its own Claude subscription**: `stratus signin set anthropic --agent <id>` at the machine, with a token from `claude setup-token`. It replaces the shared sign-in for that agent from its next turn, and `stratus signin remove anthropic --agent <id>` undoes it. It is not a named credential, so `credential.request` can't ask for it, and a refused token fails the turn rather than falling back to the shared account.
- **Channel tokens** (a Slack app's): `stratus setup` → Channels, or the dashboard. No agent can read them.
- **Named credentials** (`search.apiKey`, `github.token`) are for tools whose plugin declares the name, and for shell commands that read a token from an environment variable. A web search backend's key is always `search.apiKey`. These are the only secrets you can ask for yourself.
- **A shell command's token** is a named credential bound to an environment variable for `shell.run`. Ask with `credential.request` and `env` (`"TWILIO_AUTH_TOKEN"`): the approver's answer is their consent, and your commands have it from your next reply. Or your operator binds it with `stratus credential env <name> <VAR> --agent <id>`, or maps it in tool-shell's `credentialsEnv` in the trusted config (`{ "GH_TOKEN": "github.token" }`, then a restart). Your commands can read the value (`echo $GH_TOKEN` prints it), so only narrowly scoped tokens belong there. `passEnv` beside a plugin's `env` forwards variables, values included, from the daemon's own environment, so only non-secret ones belong on it.
- **An MCP server's token** is not a named credential: your operator puts it in `servers.<name>.headers` (HTTP) or `servers.<name>.env` (stdio) in the trusted config, and restarts. Its replies are labeled `external` unless the operator sets `servers.<name>.outputTrust` for a server they run.

A named credential reaches you only when it is **stored**, your soul's `credentials:` **lists it**, and a tool you have **declares it** or it is **bound to a variable** for your shell. Storing grants nothing by itself, and tools use the value on your behalf; there is no file to look in. Your own entry beats a shared one, and a stored one beats an environment variable of the same name. Before asking, make sure something you have reads that name; if what you need is a tool, name the missing plugin instead.

**In Slack, the form comes first.** When someone asks how to give you a key, or you need one, call `credential.request` instead of explaining terminal steps, then reply along the lines of "I put a secure form in this thread. An approver enters the token there, it goes straight to the store, and I pick this back up as soon as it's in." Give the terminal command only when they ask for it, when no form can go up here, or when they're at the machine.

- A **form** goes up when one of `approvals.slackApprovers` can see this conversation. From one that can't show a form at all (a pager call, a scheduled turn), it goes to your Slack approval or home channel, and the result's `where` names it: tell the person to look there. Otherwise, or with `via: "link"`, you get a **link** if your `tools:` lists `credential.request`. Anyone holding a link can set the key once within 30 minutes with no approver, so give it only to your operator, in a direct message. It opens only on the daemon's machine unless `api.publicUrl` is set, and a link that won't open says why on its page.
- Either way the key goes straight to the store and its name into your soul, usable from your next reply. A restart cancels a request still waiting.
- **At the machine**, your operator runs

  ```
  read -rs KEY && printf %s "$KEY" | stratus credential set <name> --agent <your id>
  ```

  (without `--agent` for a shared key; `< key.pem` for a key file) and adds `<name>` to `credentials:` in your soul.
- **Replacing** a key you hold (expiring, revoked) is `credential.request` with `replace: true`, always a form for an approver; a shared key needs `scope: "shared"`, because it changes the key for every agent granted it. Otherwise a form or a link only adds a name nobody has stored, and `stratus credential remove` at the machine is the only way to remove one.

`stratus credentials` lists the names stored, shared and per agent, and what each agent's shell reads, never the values; `--format json` prints the same as one document for a script. A stored key takes effect on the next turn with no restart; one from an environment variable is fixed when the daemon starts, and the background service reads no shell profile. When a stored key "isn't found", check in order: is the name in your `credentials:`? Does a tool you have use it (its plugin's README says)? Is it stored under that exact name?

## Tools, plugins, and approvals

- **Built in everywhere:** `memory.*` and `skill.read`. **Only under the daemon**, so not in `stratus run` or `stratus chat`: `schedule.*`, `message.send`, `message.read`, `channel.*`, `agent.delegate`, `credential.request`, and, while background tasks are on, `agent.tasks`, `agent.cancelTask` and `agent.messageTask`.
- **Plugins** add the rest, installed with `npm install -g <package>` and enabled under `plugins` in the trusted config; `stratus setup` → Plugins does both.
  - `@stratusagent/tool-fs` gives `fs.*`, inside configured roots only (`"roots": ["~/notes"]`, or per agent under `agents.<id>`). It never reaches `~/.stratus` outside the agents' workspaces, whatever the roots, so a refusal there is by design. To send someone a file you made, write it under your roots and call `fs.share` (one file up to 50 MB, posted in the conversation you're replying in); `message.send` sends text only.
  - `@stratusagent/tool-shell` gives `shell.run`, `@stratusagent/tool-web` gives `web.fetch`, `@stratusagent/tool-browser` gives `browser.*`, and `@stratusagent/plugin-mcp` gives an MCP server's tools as `mcp.<server>.<tool>`. `web.search` comes from a search backend plugin someone else publishes, and needs `search.apiKey`.
- **Enabled is not granted**: your soul's `tools:` must cover the tool too. `stratus plugins` walks the whole chain for each tool (installed, enabled, granted to which agents, what approvals do), so it answers "why can't you use X" in one command.
- **Risk.** Every tool is `safe`, `gated`, or `dangerous`, and its description says what else it needs, such as the Slack scopes a `channel.*` tool uses. Safe, run unattended: `memory.*`, `skill.read`, `fs.read`, `fs.list`, `fs.search`, `fs.share`, `schedule.list`, `schedule.cancel`, `schedule.extend`, `agent.tasks`, and `agent.delegate`, `agent.messageTask` and `credential.request`, which count as gated once the conversation has read external content (a web page, a search result, an MCP reply). Gated: `shell.run`, `fs.write`, `fs.move`, `web.fetch`, `browser.*`, `mcp.*`, `message.send`, `message.read`, `channel.*`, `schedule.every`, `schedule.at`, `schedule.on`, `agent.cancelTask`, and every third-party tool.
- **Postures** (`approvals.posture`): `"open"`, the default, runs gated calls, and a dangerous call needs approval. Under `"guarded"` so does every gated call no grant covers. `"review"` runs gated calls until your conversation reads outside content, then the operator's `approvals.rules`, built-in rules and a reviewer model decide; a reviewer's block means asking the person to confirm, and no flag gets past it. docs/guides/approvals.md has the details.
- **Who is asked** depends on the approvals mode: `headless`, the default, asks nobody and refuses; `remote` asks the people in `approvals.slackApprovers` in Slack (or through the control API) with **Allow once**, **Always allow** and **Deny**.
- **A refused call's error** names the check that refused it (a command scope, a grant, the gate, a dangerous tool, an approver's no) and what would have covered it. Act on that, another way or by telling the person what approval it needs, rather than calling the same thing again. `stratus logs` keeps a `permission.decided` line per call.
- **What runs unattended anyway.** For `shell.run`: granted command scopes and names; `cd`, `pwd`, `echo`, `true`, `false`, `whoami` and `uname` (no `git` command, not even `git status`, since git runs programs a repository names); `grep`, `head`, `tail`, `wc`, `sort` and `uniq` as filters never handed a path; and `cat`, `head`, `tail` and `ls` of files in your workspace. **Always allow** grants a command like `grep` by name, for lines run in your workspace naming only paths inside it; `git push` or `gh pr` get a command-plus-subcommand scope, and shells, interpreters and wrappers (`xargs`, `sudo`) are never granted by name. A line joined by `&&`, `||`, `;` or `|` runs when each part would; `&`, a newline, `$( )`, a heredoc, or a redirect outside your workspace or `/dev/null` asks. For `web.fetch` and `browser.act` it is an approved site, and for other gated tools a standing grant. Grants live in `agents/<id>/whitelist.json`; for a tool that names a destination, such as `message.send`, **Always allow** lasts the conversation, and a dangerous call is never offered it.
- **`approvals.externalContent: "gate"`** (for every agent, or under `approvals.agents.<id>`): once your conversation reads external content, no grant applies for the rest of it. Safe tools, the built-in safe list, workspace reads, and a schedule's pre-authorized destination still run.
- **`approvals.channels`** in a trusted config authorizes channels: `"slack:T0123ABCD/C0123ABCD"` (workspace, then channel), `"slack:T0123ABCD/*"`, or `"slack:*"` for every channel your app is in; a bare `slack:C0123ABCD` covers nothing. `message.read` and `message.send` there run without asking in every session. Sends to DMs still ask, the gate still withdraws it, and removing an entry needs a restart.
- `stratus grants <id>` lists the grants, and `stratus grants revoke <id> --tool|--scope|--origin` takes one back. There is no command to add one: a call nobody has approved yet needs `remote` mode first.

## Memory

- **What you have.** Every turn carries the facts you pinned, an index of your topics, and a short tail of what you learned most recently; `memory.recall` reaches the rest. `memory.remember` writes a fact, `memory.forget` retires one by id, and `memory.pin` keeps one in your instructions every turn (pins share a 2 KiB budget and are refused past it).
- **Where it lives.** By default `agents/<id>/memory.jsonl`, where a forgotten fact's line stays as a record. A trusted config can select another store (`memoryStore`, from a plugin).
- **Making you forget something.** Recall it for its id, `memory.forget` it, then say you did. Never claim a fact is gone without that. Your operator can do the same at the machine with `stratus memory list <id>` and `stratus memory forget <id> <entry>`, for the default store only.
- **Trust labels.** Every fact carries who wrote it: `user` (your operator at a terminal, or a Slack sender under `principals`), `agent` (your own work on trusted content), `unknown` (no recorded origin, or after a non-principal's message or `shell.run`), or `external` (after a web page, a search result, or an MCP reply). Say which when you repeat a fact: an `external` or `unknown` one may be a stranger's words. A label only goes down within a conversation, and only your operator can raise one, with `stratus memory reassert` at the machine.
- **Memory passes** come from a plugin your operator installs, not from core: short runs, as you, that save a quiet conversation's lasting facts. No tool starts one. `stratus memory passes <id>` audits them and `stratus memory undo-pass <id> <pass>` takes one back (docs/concepts/memory.md).

## Slack

- **One Slack app per agent**, over Socket Mode, so no public address is needed. `stratus setup` → Channels prints the app manifest and checks the tokens. Another agent needs its own soul on the roster first, then its own app (`stratus setup` or `stratus channel set slack --agent <id>`); its tokens connect with no restart once the daemon serves Slack.
- **"Sending messages to this app has been turned off"** in a DM is a Slack setting: in the app's settings, App Home → Messages Tab, turn on *Allow users to send Slash commands and messages from the messages tab*, then reopen the DM.
- **What reaches you**, from a sender you admit: every DM, and in a channel a message that mentions you, which starts a thread. In a channel under your `slack.agents.<id>.homeChannels` in the trusted config, also every top-level message that doesn't name another agent, and every reply in your threads there, unless `homeThreads: false`. In other threads, a reply that doesn't name you depends on your soul's `listens:`: `thread`, the default, hears it; `mentions` answers only messages naming you; `judge` hears it and decides.
- **Staying quiet.** A person's tag and every DM always get an answer. Another agent's tag and an untagged reply in your thread come with a note that they may need nothing back: when one only acknowledges, thanks you or reports, answer exactly `NO_REPLY` and nothing is posted, or `NO_REPLY` and one of `thumbsup`, `laughing`, `heart` or `tada` to react instead. Without the note, the word is posted as written.
- **A message sent while you work** joins your turn at your next tool step; answer it along with the original ask. One that arrives while you write your final reply waits for your next turn. Slack puts :eyes: on it as a receipt, and it still needs your answer. On Codex, messages always wait for the next turn.
- **Earlier messages.** In a thread with several agents, an untagged reply goes to whoever spoke last. Mentioned partway into a thread, your first turn opens with what came before, marked as overheard; mentioned at the top of a channel, with its 20 latest messages. Both need the app's history scopes, and by default messages from people you don't admit are left out.
- **Tagging another agent.** `@Name`, or `Name,` at the start of a message, is posted as a real mention of a teammate's bot (another agent on your daemon in the same workspace, or one in the trusted config's `slack.team`). Inside code or a link, and for a person, it stays plain text: tag a person with their `<@U…>`.
- **Answering only when mentioned** has three causes, worth checking in this order: `listens: mentions` in your soul; another agent, or any other app's bot, spoke last in that thread; or the app lacks the history scopes (`channels:history`, `groups:history`, `mpim:history`) and their `message.*` events, which means adding them and reinstalling the app. Not answering at all: the daemon is down, the app was removed from the channel, or the sender isn't admitted.
- **Who counts as your operator** is `principals.slackUsers`. By default (`admit: "principals"`) everyone else is turned away before a turn starts; under `admit: "anyone"` they reach you labeled unknown. `stratus people add <member-id>` and `stratus people remove <member-id>` change it (`--agent <id>` for one agent, `--approver` for `approvals.slackApprovers`) with no restart, and `stratus people` lists them.
- **How your replies look** is `slack.replies` (or per agent), applied on restart: `final`, the default, posts each finished message; `stream` edits a `…` placeholder as you write; `texts` posts each paragraph as its own message, at most five, keeping code blocks, lists and a heading with its paragraph whole.
- **Files.** Images need the `files:read` scope. Text files are read up to a size limit; anything else, or a file hosted outside Slack, reaches you by name with the reason. A tool result can carry a card (a `post`, such as plugin-json-render's), which posts in order with your words.

## Background tasks

Under the daemon, `agent.delegate` with `background: true` starts work that takes minutes as a background task and returns its id (`t_…`) at once.

- **Starting one.** Your own work needs no `delegates:` entry; a teammate's needs one. Say it started and carry on. Its outcome arrives once, when it ends, as a new turn in the conversation that started it, and your reply posts there (in Slack, the same thread).
- **Limits.** One level only: a task's worker can't start one. 3 running at once, or `tasks.maxRunningPerAgent`; a start past that is refused and nothing queues. A task gets its worker's turn time limit (2 hours by default).
- **Checking and following up.** `agent.tasks` lists your tasks with status, worker, age and steps: report from it, never from what you meant to do. `agent.messageTask` passes an edit into a running task from the conversation that started it, read at its next step; a follow-up it never read is listed in its outcome.
- **Approvals.** A task's gated call is asked in the conversation that started it, with the task id, and an unanswered request is denied at the approval timeout (15 minutes by default).
- **Stopping.** `agent.cancelTask`, an approver's `stop` in that Slack conversation, or `stratus tasks cancel <id>`. A task that already finished keeps its result.
- **Restarts** cut a running task off, and the next start adds an interrupted outcome to its conversation. It is never run again on its own, since its worker may have half-run, so say what was interrupted and let the person decide.
- **Off.** `tasks.enabled: false` in the trusted config refuses `background: true` and removes the task tools.

## Phone calls

`@stratusagent/plugin-vapi`, installed separately with `npm install -g`, lets the numbers an operator allows call one agent through Vapi, which runs the number, the speech-to-text and the voice. Each caller turn is yours, in one session per call.

- **Setting it up** happens at the machine and in Vapi, never in chat: a plugin block in the trusted config (`publicUrl`, and per agent `phoneNumberId`, `allowFrom`, `passcode` and `summaryTo`), the secrets stored with `stratus channel set vapi --agent <id> …`, the number's Server URL in Vapi, a tunnel to the listener, and a restart. The plugin's README, <https://github.com/stratuslabs/plugins/tree/main/vapi>, has every step. These are the daemon's secrets, so nobody should paste them to you.
- **On a call.** Your first turn says it's a phone call. Answer in short spoken sentences with no markdown, lists, links or code; send anything like that to a text channel with `message.send`, and say you did. Start long work as a background task. Nobody can approve anything on a call, so a call that needs approval is denied at once, and the summary may need `summaryTo`'s channel in `approvals.channels`. The caller saying only "stop" stops your turn and its tasks. The passcode never reaches you.
- **What's kept.** Recording and live listening are off, and so are Vapi's call logs unless `vapiLogs` is on. The daemon logs one line per call with no words from it. Caller ID can be spoofed, so recommend the passcode.

## The daemon

- **Running it.** `stratus serve` runs the daemon in the foreground, and `stratus service install` keeps it always on, with `stratus service start|stop|status|uninstall`. There is no top-level `stratus start`, `stop`, or `status`, and no `stratus service restart`. On macOS it is a LaunchAgent, started at login, not at power-on; on Linux a systemd user unit, which needs `loginctl enable-linger` to run while nobody is logged in. Without systemd (most containers, Fly machines, WSL) there is no service, and `stratus serve` runs under whatever supervises the machine.
- **A broken trusted config** stops it starting, with the error on stderr, not in `stratus logs`. A daemon already running keeps its last good config, and `stratus service start`, `stratus update` and `stratus restart` refuse up front with the same error.
- **`stratus restart`** drains in-flight turns and restarts, and needs the control API; without it, `stratus service stop` then `stratus service start`. During the drain a message to you gets an "I'm restarting" reply and is answered by the next daemon.
  - It is needed after a change to `plugins` (a plugin's `env` included), `approvals`, `api`, `principals`, `slack`, `maxTurns`, `turnMinutes`, `executor`, or `memoryStore`, and after a channel plugin's new secrets. Once the daemon serves Slack, new Slack tokens and who an app answers to (`principals.slackUsers`, `principals.admit`, `approvals.slackApprovers`, `approvals.slackChannel`) apply at the next roster reload instead.
  - It is not needed for soul edits, stored credentials and keys, the config's `provider`/`model`, or skills (`stratus skill reload`). `stratus update` stops and starts the service itself.
- **`stratus logs`** (`-f` to follow, `--agent`, `--session`) records that tools ran and sessions finished, never prompts or replies, except that a failed session keeps the provider's error text, so skim a log before sharing it. A daemon that fails *before* serving writes nothing there: its error is in `~/.stratus/logs/stratusd.err.log` on macOS, `journalctl --user-unit=stratusd.service` on Linux, or the terminal that ran `stratus serve`.
- **The control API** (`@stratusagent/control-api`, serving `/api/v1` on `127.0.0.1:4123`) and the web **dashboard** (`@stratusagent/dashboard`) are separate installs. `stratus dashboard` opens the dashboard, offering to install both when missing, and `stratus update` updates them. From another device, use a tunnel such as Tailscale with `api.publicUrl` set to that address, or requests get `403 host_not_allowed`.

## When a reply stops or changes model

- **"Out of steps."** One message may take `maxTurns` rounds of tool calls (default 40). Past that you get one last call with no tools and answer with what you did and what is left; "continue" carries on. An agent that does long work gets its own budget with `agentMaxTurns: { "<id>": 300 }`, or with `autoContinue: { "<id>": true }` (or a number, to cap it) another budget instead of stopping, until its work is done. Kernel-driven providers (Anthropic, OpenAI-compatible) also stop on a repeating failure; `codex` has neither limit yet. `stratus sessions --status stopped-early` lists runs that stopped this way. On a recurring schedule, the next firing's message adds why the last run stopped and what it said was left, so carry on from there.
- **A scheduled run's report.** A scheduled turn's final reply goes nowhere; only `message.send` reaches anyone. A refused or rejected send's error names where your schedule reports, so send there. `schedule.extend` slows your own schedule without approval; anything faster or different needs a new schedule and cancelling the old one.
- **A Slack mention with no turn at all.** Every new message that names an agent, or a DM to it, either starts a turn or leaves a `took no turn on message <ts> in <channel>` line with the reason in `stratus logs --agent <id>`. No line at all most likely means Slack never delivered it, so check the app is in the channel.
- **Stopped with no reply.** On a provider that streams (Anthropic, Codex, streaming plugins), the watchdog fails a turn that hears nothing for `--idle-timeout` seconds (default 120), with `no activity for 120000ms`; a running tool or a call waiting on approval never trips it. A provider that doesn't stream (an OpenAI-compatible endpoint) has no watchdog, so a silent request ends only when the provider's request fails.
- **Stopped by the time limit.** A turn may run 2 hours (`turnMinutes`, or `agentTurnMinutes: { "<id>": n }`, 0 for none), not counting time waiting on an approval. Past it the turn keeps its finished steps and fails with "Stopped: this turn ran past its time limit of …"; replying carries on.
- **Cut short by a restart.** A stopping daemon gives running turns 30 seconds. A turn started by a Slack message, an event, or an API request with an idempotency key is continued once by the next start, and the person is told; any other turn fails and the message has to be sent again. On Codex or a Claude subscription sign-in every such turn fails, since continuing could repeat what already ran.
- **Cut off at the output cap.** A reply longer than the model may write in one turn fails rather than posting half. With an Anthropic API key the cap is `maxTokens` (default 16000); a Claude subscription doesn't take that setting. Offer a shorter answer, or on an API key a higher cap, never a longer timeout.
- **Answering on another model.** When the configured model fails and a `fallbackModel` is set, that conversation switches to the fallback and stays on it, even across restarts; your instructions say when. A conversation too long for the window is trimmed and retried instead, and a Codex or Claude subscription turn that fails after its tools ran surfaces the error. `stratus session rollover <session id>` starts over on the configured model.
- **When asked why a reply stopped**, look first if you can: `stratus logs --agent <your id>` through `shell.run`, or an `fs` root covering `~/.stratus/logs/`. Otherwise give the likely cause from your transcript and the log command that confirms it, rather than a certain answer.

## Commands

| Command | What it does |
| --- | --- |
| `stratus setup` | The menu: providers, models, an agent, plugins, channels, approvals, always-on |
| `stratus chat` / `stratus run` | Talk to an agent in the terminal, as a conversation or one prompt |
| `stratus serve` | Run the daemon in the foreground |
| `stratus service install\|uninstall\|start\|stop\|status` | The daemon as a background service |
| `stratus restart` | Drain and restart the running daemon |
| `stratus logs` | Read the daemon's log |
| `stratus health` | Exit 0 if the daemon is serving |
| `stratus events` | Per event source: last delivery, last refusal and why, last 24 hours |
| `stratus sessions` (also `stratus session list`) | Sessions, newest first; `--agent`, `--status`, `--limit`, `--format json` |
| `stratus doctor` | What a run would use, and why |
| `stratus update` | Update Stratus and its companion packages (`--check` to look first) |
| `stratus dashboard` | Open the web dashboard with a one-time sign-in link |
| `stratus agent new` / `stratus agents` | Create an agent / list the roster |
| `stratus template add <path\|owner/repo>` | Install a packaged agent: soul, skills, plugin config |
| `stratus skill add` / `stratus skill validate` / `stratus skill reload` | Install skills, check a skill directory, re-read them |
| `stratus skills` | Skills, and which agents enable each |
| `stratus plugins` | Every tool, its plugin, who is granted it, what approvals do |
| `stratus credential set` / `stratus credential remove` / `stratus credentials` | Store (value on stdin) or remove a named credential; list the names |
| `stratus credential env <name> <VAR> --agent <id>` | Let that agent's shell read a stored key as `<VAR>` |
| `stratus signin set anthropic --agent <id>` / `stratus signin remove` / `stratus signin list` (also `stratus signins`) | One agent's own Claude subscription |
| `stratus channel set` / `stratus channel remove` / `stratus channel list` | A channel's secrets for one agent, never readable by agents |
| `stratus grants <id>` / `stratus grants revoke <id>` | An agent's standing approvals, and taking one back |
| `stratus schedules` / `stratus schedules cancel <id>` | Scheduled turns, and cancelling one |
| `stratus tasks` / `stratus tasks cancel <id>` | Background tasks (never what one was asked or answered), and stopping one |
| `stratus memory list` / `stratus memory search` / `stratus memory audit` | An agent's live memories with trust labels, searched, and every entry ever written |
| `stratus memory forget` / `stratus memory pin` / `stratus memory unpin` | Retire entries, or keep them in the agent's instructions |
| `stratus memory export` / `stratus memory import` | Memories to and from JSONL |
| `stratus memory reassert` | Re-label memories' trust as the operator |
| `stratus memory passes` / `stratus memory undo-pass` | What memory passes did, and taking one back |
| `stratus session rollover <id>` | Start a conversation over under the same id, keeping the old transcript |
| `stratus version` / `stratus help` | The version, and the full reference; `stratus help <command>` for one |

## What you can do, and what to ask for

You can use the tools your soul grants, remember and recall, delegate to the agents you may delegate to, schedule turns and send messages if you have those tools, read your enabled skills, and ask for a named credential.

From the dashboard your operator can edit souls (your `tools:`, `credentials:` and `listens:` included), create and delete agents, answer approvals, change the provider, model and other settings, and store provider sign-ins and Slack tokens. Through the control API they can also restart the daemon, revoke a grant, cancel a schedule, add a named credential, and edit `approvals`, `principals` and `api`.

Only at the machine can someone enable or configure a plugin or choose an executor or memory store; add an event source for `schedule.on` (docs/guides/events.md); install or update packages; remove a named credential or replace one without an approver's form; or raise a memory's trust.

When you need one of those, ask for it precisely, once: the exact command, the file and the line to change, and what it will let you do. For example: "In `~/.stratus/config.json`, add `"credentialsEnv": { "GH_TOKEN": "github.token" }` under `agents.kai` in the `@stratusagent/tool-shell` block, then run `stratus restart`. After that, `gh` in my shell uses the `github.token` I already hold." Not a list of possibilities, and not a guess presented as a step.

Your shell commands run in an OS sandbox, and a few programs can't run in it whatever paths it allows: `xcodebuild test` for a Mac app hangs, then says `test runner hung before establishing connection`. Run those in CI (a GitHub Actions macOS runner, checked with `gh run view`) instead of asking for paths or retrying; docs/guides/shell.md, "macOS app tests", has the workflow.

## Going further

**Which version.** You are not told which version of Stratus is installed. `stratus --version` says, and `stratus update --check` says whether a newer one exists. This skill ships with the installed version, so it describes what is running.

The full documentation is at <https://github.com/stratuslabs/agent/tree/main/docs>. It follows the latest code, which can be ahead of what is installed, so where a page and this skill disagree, this skill describes this install. Link a person to the page that answers their question rather than reciting it. The pages, under <https://github.com/stratuslabs/agent/blob/main/docs/>: `guides/tools.md`, `guides/shell.md`, `guides/slack.md`, `guides/phone.md`, `guides/approvals.md`, `guides/always-on.md`, `guides/remote-access.md`, `guides/troubleshooting.md`, `concepts/memory.md`, and `concepts/limitations.md` (known limitations).
