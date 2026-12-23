# Changelog

What changed in each Stratus Agent release, written for the people who run
it. Each version's GitHub Release carries the same notes. Until 1.0, a minor
release (0.15.0) can change defaults and contracts, so read its "Before you
upgrade" section first.

Older releases are listed on
[GitHub Releases](https://github.com/stratuslabs/agent/releases).

## 0.15.11 (2026-12-23)

### Before you upgrade

- **Going back to an older build? Take `voice:` out of your souls first.**
  Builds before 0.15.11 refuse any soul key they don't know, so an agent
  whose soul has a `voice:` block would be left off the roster.

### New

- **An agent's voice, in its soul.** A `voice:` block says how the agent
  sounds, once, for every plugin that speaks as it, such as a pager or a
  tablet:

  ```markdown
  voice:
    provider: elevenlabs
    id: <voice id>
  ```

  `provider` and `id` are required, `model` and `fallback` are optional.
  Stratus checks only the shape and hands the block to plugins with the
  rest of the agent; which providers exist is up to the plugin doing the
  speaking. The provider's key is a credential like any other, listed under
  `credentials:`. Put comments on lines of their own: a soul with a `# note`
  after a voice value is refused, because the note would be read as part of
  the value. See
  [Agents](https://github.com/stratuslabs/agent/blob/main/docs/concepts/agents.md#voice).

## 0.15.10 (2026-12-21)

### Before you upgrade

- **Coming from 0.15.8? The 0.15.9 notes below apply too.** In
  particular, the first memory search after upgrading rebuilds each agent's
  memory search index once.
- **A systemd unit you copied by hand needs `KillMode=mixed`.** A
  `systemctl stop` or restart used to send SIGTERM to every process in the
  unit at once, so a turn's shell command, its Claude Code or codex
  harness, its MCP servers and its browser died while stratusd was still
  draining that turn. Both units now set `KillMode=mixed`: the stop reaches
  stratusd alone, and anything left after it exits is killed. `stratus
  update` rewrites the user unit that `stratus service install` writes on
  Linux. The system unit,
  [deploy/systemd/stratusd.service](https://github.com/stratuslabs/agent/blob/main/deploy/systemd/stratusd.service),
  is copied by hand, so add the line to your copy.
- **Two commands now exit 1 where they used to report success.** `stratus
  skill add --skill a --skill b` exits 1 when a skill named with `--skill`
  wasn't installed. The others are still installed and enabled first, and
  one line names what was missed. `stratus memory export --file` exits 1
  and writes nothing when the agent has nothing to export and the file
  already holds data, so a mistyped agent id can no longer empty a backup.
  Scripts that relied on exit 0 in these cases will now see the failure.

### New

- **Claude Opus 5.6 and Sonnet 5.6.** `claude-opus-5-6` and
  `claude-sonnet-5-6` run on an API key and through Claude Code, and
  setup's model picker lists them. On an API key, Stratus treats them like
  the other models that bind their thinking to the conversation: memory
  stays in the system block and a mismatched thinking block is dropped, so
  a conversation's second request isn't refused. Both always think, so
  `thinking: 'disabled'` is refused up front. The default model is still
  `claude-opus-5-5`. Anthropic requires 30-day data retention for Opus 5.6
  on the Claude API unless your organization is approved for zero data
  retention with it.
- **`fs.list` pages through big directories.** It used to return the first
  500 entries and nothing past them. Where names start with a timestamp, as
  saved Slack attachments do, the ones left out were the newest. It now
  takes an `offset` and returns `nextOffset` while entries remain, the way
  `fs.read` and `web.fetch` page.
- **A scheduled run that starts late knows it.** A timed firing that starts
  a minute or more after its slot (a catch-up after the host slept, a
  one-shot that waited out a restart) gets one more paragraph: "This run
  was due at … and started 3 hours late." So a 2pm reminder that runs at 5pm
  no longer reads to the agent as on time.
- **Ctrl+C stops the agent's work in `stratus run` and `stratus chat`.**
  The first Ctrl+C or SIGTERM during a turn now stops the turn the way
  `stratus serve` does, and the agent's shell command is killed with it.
  Before, the CLI exited and the command kept running. A second Ctrl+C
  quits at once.
- **A block pasted into `stratus chat` arrives as one message.** Chat turns
  on the terminal's bracketed paste mode, so a pasted error and its stack
  trace go to the agent whole, not one turn per line. A pasted line can no
  longer answer an approval question.

### Improved

- **Gated tools refuse bad input before anyone is asked to approve it.**
  `schedule.every`, `schedule.at`, `schedule.on`, `fs.write`, `fs.move`,
  `message.send`, `message.read`, the `channel.*` tools and
  `agent.cancelTask` used to check their input only after a person
  approved the call. So a person could approve a reminder set in the past,
  or a write outside the agent's roots, and then be asked again for the
  fixed call. These checks now run first, with the same wording.
- **The schedule tools name the host's time zone.** Where `schedule.at` and
  `schedule.every` say "local time", they now name the zone
  (`America/New_York`), so the model can tell a server running UTC from a
  Mac in New York and write the right hour.
- **`shell.run` keeps the end of a long output.** Past the 100,000-byte cap
  it used to keep only the start, so a build's error or a test run's summary
  was lost. Now it keeps the first half and the last half, with one line
  saying how much was cut from the middle.
- **A failed shell command's result is small and names the shell.** On
  macOS a non-zero exit came back with the whole sandbox profile, about
  17 KB, and named `sandbox-exec` as the command. It now names the shell
  and leaves the wrapper's arguments out.
- **A command killed by a signal says which.** Instead of "exited with code
  -1", a killed command reads "Command was killed by SIGKILL, which is
  usually the system running out of memory or another process stopping
  it". `exitCode` stays -1.
- **A background job holding a command's output is explained.** `npm run
  dev &` without a redirect used to wait out the timeout and report only
  that it timed out. Now the result says the command finished, that
  something it started in the background kept its output open, and how to
  start a job so it doesn't.
- **`web.fetch` says a PDF or an image isn't text** instead of returning a
  page of garbled characters, and returns none of it.
- **`memory.remember` says when what it saved isn't current.** A fact saved
  with a `validUntil` already past, or a `validFrom` still ahead, is stored
  but never reaches the prompt, and it retires nothing it supersedes. The
  answer now says so. A memory pass, which can't take a save back, refuses
  an already-expired fact that names something to supersede.
- **`memory export` names pinned facts.** A pin doesn't travel in the export
  file, so export now prints how many exported facts were pinned and the
  `stratus memory pin` command to pin them again after the import.
- **OpenAI-compatible providers ride out a blip.** A 429, a 408, a 5xx or a
  dropped connection is retried up to twice, honoring `retry-after` up to
  60 seconds, as the Anthropic adapter already did. Before, one blip failed
  the turn, or moved the conversation to the fallback model for good.
- **OpenAI-compatible requests keep their tools in a fixed order,** so a
  re-registered MCP tool no longer makes a local server or OpenAI's prompt
  cache miss for the rest of the conversation.
- **Failure text says why a request couldn't connect.** "fetch failed" now
  carries the reason: connection refused, a host that doesn't resolve, a bad
  certificate. Doctor's model check and setup's key check show it too.
- **A proxy's HTML error page reaches the person as its title.** A gateway's
  502 page used to be posted to Slack as raw markup across several
  messages. It now reads as `502 [an HTML page titled "…"]`, and any failure
  text over 2,000 characters is cut in the middle.
- **A model that answers "bound to a different conversation" recovers.** A
  model with preserved thinking that Stratus doesn't know yet gets that 400
  once, then the same handling as the known ones for the rest of the
  conversation.
- **Setup's model picker is current.** It offers Claude Fable 5.2 and
  Haiku 5.5, and for codex the bundled CLI's own lineup, GPT-6 models
  included.
- **Slack intake doesn't wait out Slack's retries.** Reading who sent a
  message, the room and the thread now shares a 10-second budget per
  message. During a Slack outage, a read that runs past it is dropped and
  the turn runs on the message, instead of holding that conversation for
  up to half an hour.
- **A CLI change asked of a stuck daemon gives up and says so.** `stratus
  tasks cancel`, `session rollover`, `skill reload`, `grants revoke` and the
  reloads after `skill add` and `channel set` now time out (30 s, or 120 s
  for a reload) and say the change may or may not have happened. Before,
  they waited minutes and then claimed the daemon couldn't be reached.
- **Doctor and serve name Slack people that match nobody.** An entry in
  `principals.slackUsers` or an approvers list that isn't a member ID
  (`@sam`, an email, a copied mention) is now named, and setup's
  approvers prompt refuses one, as the people step already did.
- **Config refusals show the value as written,** so `"true"` and `"8080"`
  appear quoted and a trailing space is visible.
- **An MCP server's missing `cwd` is named,** instead of blamed on the
  command, and `~` in it means the home folder, as in other path settings.
- **A soul path written with `~` reads `~` as the home folder,** in the
  config file's `soul`, `STRATUS_SOUL` and setup's soul path prompt.
- **A new agent's id keeps its name's accented letters:** Zoë mints `zoe`,
  not `zo`. Existing agents keep their ids.
- **`fs.move` can change only the case of a name on macOS,**
  `readme.md` to `README.md`, instead of refusing it as an overwrite.
- **`fs.search` says a query with a line break can't match** instead of
  answering no matches.
- **`stratus credential set` doesn't echo a key typed at a terminal.**
  Piped input is unchanged.

### Fixed

- **Claude Fable 5.2, Mythos 5.2 and Mythos 5.1 on an API key no longer
  fail from a conversation's second message.** Memory was sent where the
  next request moved it, so the reply's thinking failed the API's prefix
  check, and these models refuse that every time. Haiku 5.5 is handled the
  same way now.
- **A line break in a soul value is refused.** A name, model or tool entry
  holding a line break was written into the soul as extra lines. Through
  the control API's agent edit, a tool entry could add a tool the edit
  never listed. Every soul writer now refuses such a value, and the API
  answers `400 invalid_body`.
- **A stopped turn's browser click or typing can't land later.**
  `browser.act` now stops when the turn does, so a click that hadn't
  happened yet (on "Place order", say) no longer lands seconds after the
  stop.
- **A stopped turn's `fs.search` stops reading** instead of walking every
  file to the end.
- **`fs.write` puts a file back when an overwrite fails partway.** On a full
  disk or a file-size limit, the original content is restored and the error
  says so. Before, the file was left holding part of the new content.
- **`fs.write` and `fs.move` refuse git's config directory in any letter
  case.** On a case-insensitive volume, `.config/GIT/config` could be
  written as git's global config.
- **A reply a provider's safety filter stopped part-way isn't delivered.**
  On Anthropic's `refusal` stop or an OpenAI-compatible `content_filter`
  stop, the partial text or tool call used to go out as the finished
  answer. The turn now fails saying the provider declined.
- **A malformed WebSocket path no longer crashes the daemon.** An
  unauthenticated upgrade request with a path the URL parser refuses ended
  `stratus serve`. It's now refused `400`.
- **Ctrl+C or a Fly restart no longer cuts `stratus serve`'s drain short**
  once an agent has used the browser, and a service stop no longer closes
  the browser while a turn drains.
- **A closed terminal or a dropped SSH session stops cleanly.** `stratus
  run` and `chat` stop the turn and its command, and `stratus serve` drains
  as on Ctrl+C, instead of dying with in-flight turns cut.
- **A line typed while a chat turn runs no longer answers its approval
  question.** Only a line typed after the question is asked counts, and
  earlier lines wait their turn.
- **Ctrl+D ends `stratus chat` and guided CLI questions cleanly,** instead
  of `Error: readline was closed.` or a command left waiting.
- **`stratus run` and `chat` spell out control characters in the agent's
  reply,** so text the model was steered into writing can't hide words,
  forge a link or write to the clipboard in your terminal.
- **`--agent` without its id refuses the next option.** `credential set foo
  --agent --shared` stored the secret for an agent called `--shared`.
- **A blank agent name is refused, and a chosen name is trimmed,** on
  `agent new` and the control API.
- **An inline soul list may end in a `# comment`,** as YAML allows. It used
  to stop the agent from loading.
- **A request to a local or OpenAI-compatible model never carries half a
  character.** A lone surrogate is replaced, so llama.cpp no longer refuses
  every later turn of that conversation.

## 0.15.9 (2026-12-16)

### Before you upgrade

- **The first memory search rebuilds each agent's search index once.**
  Memory search now keeps words with combining marks whole (see Fixed), and
  the index has to be built by the same rule. The first search after
  upgrading re-makes each agent's memory search index from its stored
  memories. Recall counts are kept.

### New

- **Failing scheduled runs say so where they report.** When an agent's
  scheduled runs or event triggers start failing (a provider's usage limit,
  a lost sign-in), the runtime posts one line where they report: "<agent>'s
  scheduled runs here are failing: <error>. They keep trying on schedule.
  I'll say here when one gets through." When a run next completes, it posts
  one "running again" line. That's one post per agent and report location,
  however many of its schedules report there, and a restart doesn't repeat
  it. A one-shot that fails says it won't try again. A stop someone asked
  for, and a run cut off by the daemon's own stop or restart, post nothing.
  Before, these failures showed up only in the daemon log.
- **A front turn can set a reminder.** The default quick tool set of an
  agent's `front:` now holds `schedule.at`, `schedule.list` and
  `schedule.cancel`, so "remind me at 2pm tomorrow" sets a one-shot in that
  conversation instead of saving a memory. `schedule.at` still asks the
  person before the schedule exists. A soul whose `tools:` leaves out
  `schedule.*` gets none of them on its front, one with no `tools:` list gets
  only `schedule.list` and `schedule.cancel`, and `front.tools` still
  replaces the quick set.

### Improved

- **Long Slack replies split between words.** A reply past Slack's
  4,000-character limit goes out in parts, and a long paragraph used to be
  cut mid-word. A part now ends at a line break, else between words, and
  snippets and links still arrive whole.
- **Markdown images reach Slack as links.** An image in an agent's Markdown
  posts as a link to the picture with no stray `!` in front, and a badge (an
  image inside a link) posts as one link to the page it points at.
- **Links a person sends in Slack reach the agent as sent.** Slack stores
  every `&` in an address as `&amp;`. The agent now gets the address the
  person sent, so a link with two query parameters still works when the
  agent fetches it or passes it on.
- **Saved Slack attachments keep their names in any script.** A large text
  file or video sent in Slack is saved in the agent's workspace under its
  own name, keeping letters, marks and digits from any script, so `отчёт.md`
  is no longer saved under a bare `md`. A name over 120 bytes is shortened
  and keeps its extension.
- **Conversation search matches titles in any script, whatever the case.**
  It folded case for ASCII letters only. Now `über` finds `Über den
  Bericht` and `STRASSE` finds `Straße`. Accents still count.
- **`stratus serve` is right about plugin channels that ask for
  approvals.** In `approvals.mode: remote`, an agent served only on a plugin
  channel that asks its approvers itself got startup warnings that nobody
  could ask for it, which could push an operator to switch to
  `--approvals headless`. The startup line now names that channel, and the
  warning is gone for that agent.

### Fixed

- **Saving an agent in the dashboard keeps its soul's `front:` block.** A
  field edit (`PUT /api/v1/agents/:id`, which the dashboard's agent
  settings send on Save) rebuilt the soul from a few known keys and dropped
  the rest, `front:` included, so the agent's conversation turns ran with
  every tool at the agent's own effort. An edit now changes only the fields
  it names.
- **Settings saves keep the settings they don't write.** `PUT
  /api/v1/config` refused a config holding `maxTurns`, `turnMinutes`,
  `autoContinue`, `concurrentScheduledTurns`, `maxTokens`, `promptCache`,
  `tasks`, `slack`, `events` or another setting it doesn't write, with
  `400 unknown_config_key`, and a client that dropped the key to get past
  that deleted it. Now such a setting is accepted, the value sent is
  ignored, and the file's value is kept, so the dashboard's GET-then-PUT
  works. A key the file doesn't hold is still refused.
- **A clean stop after a restart no longer ends the service as failed.**
  After a restart, a stop sent to the whole process group (`stratus service
  stop` on Linux, Ctrl+C) could land after the daemon's drain and end it
  as failed. A stop that was asked for now exits clean. A crash or
  an out-of-memory kill still counts as a failure, so the service manager
  still brings it back.
- **Memory search keeps Hindi, Tamil and other Indic words whole.** Words
  were split at every combining mark, which these scripts use for most
  vowels, so a search for one word matched unrelated memories that held
  the same consonants. Both memory stores now read words the same way.
- **`web.fetch` reads old-style punctuation as a browser does.** `&#146;`,
  `&#147;`, `&#150;` and the rest of `&#128;` to `&#159;` become the curly
  quotes, dashes, euro and trademark signs a browser shows, not invisible
  control characters.
- **`web.fetch` reads a feed in the encoding it declares.** An RSS, Atom or
  other XML response whose Content-Type names no charset is read in the
  encoding its XML declaration names, so accented and non-Latin text no
  longer comes back as replacement characters.
- **`stratus logs` reads only the logs the daemon rotated.** A copy such as
  `stratusd.jsonl.bak` beside them was read as history and could put the
  real generations out of order.
- **Template and memory import files saved with a byte order mark work.**
  `stratus template add` and `stratus memory import` read a file an editor
  started with a UTF-8 byte order mark, as `config.json` already did.
- **A very large sessions limit lists every session.** `GET
  /api/v1/sessions` and `stratus sessions --limit` failed with a 500 for a
  limit past 2^53. They now list them all.
- **`web.search` refuses a `freshness` that reaches back before the year
  0000**, with a message naming the option, instead of a bare `RangeError`
  or a malformed date sent to the search backend.

## 0.15.8 (2026-12-15)

### Improved

- **A tag for an agent on another machine hands it the thread.** When a
  person tagged an agent served by another daemon, the agents on this one
  didn't know the tag was for an agent. One of them kept answering that
  person's messages in the thread while the tagged agent answered them too.
  An agent listed in `slack.team` now counts as named the same way an agent
  on this daemon does: the agents here stand down, and that person's
  untagged replies after the tag go to the agent they tagged. Each daemon
  needs the other's agents in its `slack.team`, and at least one agent with
  `agentMentions` on.
- **A skipped agent tag no longer posts in the thread.** When an agent
  skips another agent's tag at its limit (4 agent tags per thread in 30
  minutes), it used to post "I'm skipping …'s tag" in the thread. Now the
  skip shows up only as a warning in the daemon log, which says when the
  agent will answer agent tags there again. The limit itself is unchanged.
- **Slack links come through whole.** A Markdown link whose address has
  parentheses, like a Wikipedia page ending in `_(planet)`, now posts as a
  link instead of raw Markdown. A label with `>` or `|` in it (`Settings >
  API keys`) keeps all of its text and its address.
- **The CLI answers mistakes the same way everywhere.** A command family
  typed on its own (`stratus agent`, `skill`, `schedule`, `plugin`)
  prints its usage. A wrong word after `stratus schedule` or `stratus
  plugin` names the subcommand, not the command. `stratus agents list`,
  `skills list`, `plugins list` and `sessions list` work like the bare
  plural. A stray word after a command that takes none is called an
  unexpected argument, not an unknown option. `stratus credentials`
  refuses a word it would have ignored, so a name after it no longer reads
  as a filter. Every command that needs the daemon says the same thing when
  none is running.
- **Number options read the same way in every command.** `--lines`,
  `--limit`, `--max-turns`, ports and timeouts all take plain digits and
  refuse anything else with one message. Before, values like `0x10` or a
  blank were read differently from command to command.
- **`stratus --help` fits an 80-column terminal**, and so does each
  command's help.
- **Plainer messages.** On a fresh home, `stratus doctor`'s provider line
  says where a provider would come from. A plugin setting of the wrong type
  is described in plain words ("must be a whole number"). The first `stratus
  serve` on a new home no longer prints state-migration lines when there was
  nothing to migrate.

### Fixed

- **A failed write can't cut `config.json` short.** Every command and
  dashboard edit that saves the config now replaces the file whole, so a
  full disk or a crash partway through leaves the old config in place.
- **A full disk can't break an agent's file tools.** A record cut short
  in an agent's file-provenance ledger made every later `fs.read`,
  `fs.list`, `fs.search` and `fs.move` fail. The torn record is now blanked
  and the tools keep working.
- **`web.fetch` reads pages as they were sent.** It uses the character set
  a page declares (windows-1252, ISO-8859-1, Shift_JIS and so on) instead
  of always UTF-8. It decompresses a gzip, deflate or br response instead
  of returning the compressed bytes. `maxRedirects: 0` follows no redirects
  (it used to follow up to five). Its byte cap counts bytes.
- **Text is never cut inside a character.** Text clipped to a length (in
  requests to a model, Slack posts, approval prompts, `browser.read`, and
  `shell.run`'s fallback output cap) keeps whole characters. A request to
  the Anthropic API never carries half a character, which the API refuses
  with a 400.
- **Files saved with a UTF-8 byte order mark work.** A soul or `SKILL.md`
  keeps its frontmatter, and a `config.json` is read like any other, when
  an editor started the file with a byte order mark.
- **`fs.search` with `wholeWord`** finds words with non-ASCII letters
  (`café`) and queries that start or end with punctuation (`C++`,
  `--verbose`), and no longer matches `über` inside `xüber`.
- **The fs tools read a fractional limit as a whole count.** A `maxBytes`,
  `maxMatches` or `maxEntries` is rounded down, and one under 1 counts as
  not set. Before, a `maxBytes` under 1 made `fs.read` return the same
  empty page forever.
- **`schedule.at` takes only an ISO-8601 date and time.** It refuses a bare
  date and locale-shaped dates like `01/02/2031`, which JavaScript read by
  its own rules, so a one-shot could fire on a day nobody named. It also
  refuses a date its month doesn't have.
- **A plugin timeout longer than about 24.8 days waits.** Node can't set a
  timer that long, so a very large timeout made every call fail at once.
- **`STRATUS_CONFIG` is read one way everywhere**, so a value with a stray
  space or newline can't send setup and runs to different files.

## 0.15.7 (2026-12-14)

### New

- **Updates can let running turns finish.** `stratus update
  --drain-timeout <seconds>` asks the running daemon to stop taking new
  work, gives the turns already running that long to finish, and then stops
  it for good before the update replaces it. Without the flag, the service
  manager's stop gives turns 30 seconds before they're aborted. Slack
  messages that arrive during the drain are kept and answered when the
  daemon starts again. If the daemon can't be asked (no control API, a
  different version, no answer within 10 seconds, already restarting) or is
  still running well past the window, the update says so in one line and
  stops it the usual way, so the flag never makes an update worse. The
  daemon has to run the same version as the CLI, so this first helps on the
  update after this one. For hosts: `POST /api/v1/restart` takes
  `"stop": true` for the same drain-then-stop.
- **Credential forms reach Slack from turns that can't show one.** When an
  agent asks for a key with `credential.request` from a conversation that
  can't show a form (a scheduled or HTTP turn, or a channel without forms),
  the form now goes to Slack: the agent's approval channel
  (`approvals.slackChannel`), else the scheduled firing's Slack
  destination, else the agent's first home channel. It never DMs an
  approver. A one-time link is used only when none of those exist, and
  replacing a key still never uses a link. Before, these turns got a link,
  and a replace was refused. Channel adapters opt in with the new optional
  `credentialFormsElsewhere`.

### Improved

- **Slack shows right away that an agent took a message.** When an agent
  decides for itself whether to answer an untagged message
  (`listens: judge`), "is thinking…" now shows as soon as it takes the
  message, not at its first tool call. If it decides to stay out, the
  status clears and nothing is posted, so a message that gets no reply can
  show "is thinking…" briefly.
- **Agents can tell a real Slack tag from a typed name.** In the messages an
  agent is given and in `message.read`, a real tag of someone the agent
  answers to reads as their name with the tag beside it, and anyone else's
  tag stays a tag, so the agent can tag them back. A typed "@Name" that
  notified nobody still reads as plain text.
- **Slack text copies back the way it was typed.** Slack turns typed text
  that looks like an address into a link, even inside code, so an event
  name like `message.im` came back from `message.read` with an address
  nobody wrote. A link whose label is its own address now reads as the
  label alone. A link whose label differs still shows where it goes.
- **CLI commands give up on a daemon that never answers.** `stratus
  sessions`, `tasks`, `grants`, `agents --gateway` and `restart` stop after
  10 seconds, and `stratus dashboard`'s first check after 3, instead of
  waiting minutes on a stuck daemon or a stale `gateway.json`. The message
  says the daemon didn't answer and points at `stratus logs`. A `restart`
  that times out says it may or may not be restarting.
- **`stratus doctor` reports what actually blocks a run.** It flags a home
  with no agents yet, since every run stops there. It names a missing
  `--config` file as the config in use, says `stratus serve` won't start
  when its config can't be used (instead of listing what serve would warn
  at start), names the project config a run uses when the global one can't
  be read, and calls the provider and default soul of an unusable config
  unknown rather than unset. When the daemon's token file is missing, doctor
  and every other command say so, with the stop-and-start fix, instead of
  saying the daemon didn't answer or to run `stratus serve`.
- **A config Stratus can't use is named once, in plain words.** Every
  command now says `<path> can't be used (<reason>)`, with the path once and
  without Node's error codes. A file with one bad setting is no longer
  called unreadable or unparseable, and the configured soul is no longer
  blamed for its config's fault.
- **Mistyped agent ids are pointed out.** `stratus memory list`, `search`,
  `audit` and `passes`, and `stratus grants`, on an id no agent on the
  roster has, add a line saying so instead of reading like an agent with
  nothing saved. Exit codes and `--format json` don't change. `stratus logs
  --agent` or `--session` that matches nothing says the filter matched
  nothing instead of telling you to start the daemon.
- **Clearer CLI messages.** `Warning:` and `Error:` lines end in exactly one
  full stop. `stratus health` and `stratus events` quote a daemon's error
  after a colon. A daemon that refuses the host name it was reached by (a
  tunnel without `api.publicUrl`) now shows its own reason, not "rejected
  this token". A skipped soul's warning names its file once, and `stratus
  agents` words a missing soul the way doctor does. `stratus run` prints its
  start line only once it can start, its no-agent refusal starts with
  `Error:`, and its banner leaves the model out when a plugin provider sets
  none. `memory forget`, `pin`, `unpin` and `reassert` print no "0 entries"
  line when nothing changed. The no-daemon error stops mentioning skills
  outside `stratus skill reload`. `stratus people` shows the shared lists
  before the first agent exists.
- **Help and messages work from an npm install.** Help examples make the
  soul file they use with `stratus agent new --format soul` instead of
  reading the repository's `examples/` folder, and messages that pointed at
  a docs page by its repository path now link it.
- **American spelling** in the docs, help and the built-in `stratus` skill,
  which agents read and tend to echo.
- **Dependency updates**, including the Anthropic SDK 1.20.0, the Claude
  Agent SDK 0.3.346, the Codex SDK 0.177.4 and the Slack Web API 8.8.0.

### Fixed

- **A full disk can't leave an agent's files unreadable.** A write that
  failed partway (a full disk, a file-size limit) used to leave a file cut
  short. Soul edits from `stratus skill add --agent` and the control API
  (behind the dashboard's soul editor), and changes to an agent's standing
  grants in `whitelist.json`, now write a flushed copy beside the file and
  rename it into place, keeping its mode, owner and group, so the file
  holds the old version or the new one. Before, a cut-short soul loaded
  with most of its instructions silently gone, and a cut-short grant file
  made the agent ignore every standing grant until someone repaired it by
  hand. A memory record cut short is now blanked, so the rest of the
  agent's memory stays readable instead of every recall failing. Slack's
  list of messages kept during a restart is flushed to disk, so a crash
  right after a restart can't empty it and leave those messages
  unanswered.
- **`stratus setup` no longer wipes a config it can't use.** Run against a
  config with one bad value or broken JSON, setup warned, started fresh,
  and on save replaced the file, dropping its people, approvals, plugins
  and Slack settings. It now refuses before any menu, exits 1 and leaves the
  file untouched.
- **What an agent or a skill wrote can't rewrite your terminal or disguise
  an approval.** Control characters, including escape sequences and
  right-to-left overrides, are now spelled out (`\u001b`, `\u202e`) in
  `stratus schedules`, `stratus grants`, the terminal approval prompt in
  `stratus chat` and `stratus run`, the Slack approval prompt, `stratus
  skill add`, `skills` and `skill validate`, `stratus logs`, a foreground
  `stratus serve`, `stratus doctor`, and every `Warning:` and `Error:`
  line. Before, a schedule's prompt could hide part of itself or print a
  row for a schedule that doesn't exist, a command in an approval prompt
  could make the prompt show a different command, and a skill's description
  could hide half of itself from the person installing it. The call a Slack
  approval prompt shows still parses back to the exact call. The approval
  reviewer's one-line reason now also drops the left-to-right and
  right-to-left marks.
- **Slack approval prompts stay inside Slack's limit.** The call a prompt
  shows is now measured after Slack's own escaping, so a long call full of
  `&`, `<` or `>` (an `&&` chain, a heredoc of HTML) is cut, with the
  notice, before it passes Slack's 3,000-character section limit.
- **Paths whose name starts with two dots count as inside their folder.**
  Six path checks read a name like `..bin` as outside its folder. That could
  leave such a workspace folder on a command's `PATH`, skip a sandbox deny
  for it, let a write under git's config folder through, and ask before a
  workspace read that should run unattended.
- **Souls Stratus writes are valid YAML.** `stratus setup`, `stratus agent
  new` and soul edits through the control API wrote the every-tool grant as
  a bare `- *`, which YAML tools (GitHub's frontmatter view, editors,
  gray-matter) refuse. It's quoted now, as is any value YAML wouldn't read
  as the same plain text, such as a name with ` #` in it. Existing souls
  load as before.
- **`stratus agent new --format soul` pins the provider this machine runs
  on.** It always pinned Anthropic, so on a home set up for OpenAI, Codex or
  ChatGPT the printed soul couldn't run. It now pins what a run from that
  directory would use, like the guided `stratus agent new`.
- **`stratus template add` installs the agent the roster loads.** A soul
  with no `name:` or `id:` was reviewed and installed under a generated id no
  agent had, a different one each run, and `--force` left the earlier run's
  folder behind. The review, the install and `stratus agent list` now name
  the same agent.
- **A mistyped local path isn't fetched from GitHub.** `stratus skill add`
  and `stratus template add` read a source like `./missing` that isn't a
  directory as a GitHub `owner/repo` and tried to clone it. It's now refused
  with the path that was looked for.
- **Hourly schedules run through the hour clocks repeat.** When clocks fall
  back, a cron with a wildcard minute or hour (`0 * * * *`) skipped the
  repeated hour. It now fires in both passes, as cron does. A fixed-time
  cron still fires once.
- **A very large idle timeout no longer aborts every turn.** `stratus serve
  --idle-timeout` above about 24.8 days made Node fire the watchdog after
  1 ms, so every streaming turn aborted at once. It's clamped to Node's
  timer range now, with a warning.
- **Memory commands on an unknown agent create nothing.** `stratus memory
  search`, `pin` and `reassert` on an id that never saved a memory left an
  index or lock file behind, and on a fresh home created `~/.stratus`.

## 0.15.6 (2026-12-12)

### New

- **Slack videos reach the agent.** A video someone tags an agent with in
  Slack (a file Slack labels `video/*`, or an unlabelled `.mp4`, `.m4v`,
  `.mov`, `.webm` or `.mkv`) is now saved to `attachments/slack/` in the
  agent's workspace, up to 100 MB per video, inside the same per-agent
  bound saved text files use (256 MB and 1,000 files by default). The turn
  says where it was saved and that the agent's file tools can't play it.
  A video in a message not addressed to the agent is still named only.
  `fs.read` on a video now says it's a video it can't show.
- **`stratus credentials --format json`.** `stratus credentials` and
  `stratus credential list` take `--format text|json`. `json` prints the
  stored names, per-agent names and shell bindings as one document, never
  a value. `text` stays the default. Thanks to @jay23606.

### Improved

- **The agent carries on once a credential form is answered.** When an
  approver adds a key the agent asked for with `credential.request`, the
  conversation that asked gets a new turn naming the key (never its
  value), so nobody has to post again before the agent picks up. If the
  key was stored but couldn't be granted, the agent is told it can't use
  it yet.
- **Agents are told their real step limit.** The system prompt's runtime
  section now states how many steps each message may take (40 by default,
  8 on a front turn) and whether auto-continue renews them, instead of
  the model learning its budget only when the wrap-up note arrives. On
  Codex, which counts hosted tool calls, the line gives the tool-call
  budget.

### Fixed

- **Slack: a finished task's words no longer linger in the status.** When
  an agent that judges whether to reply stayed silent, and its background
  task ended before that turn's first tool call, the task's words stayed
  in the thread's status until Slack's two-minute timeout. They now come
  down when the task ends.

## 0.15.5 (2026-12-11)

### New

- **Tools say what they're doing in plain words.** A tool can set
  `activity`, a few fixed words such as "checking notes" (at most 40
  characters), and every tool Stratus ships now has them. As each call
  starts, core sends a `session.activity` event with those words to the
  conversation the call is for, including the calls of a background task
  that conversation started. It's sent only when the words change. A
  channel can show it in place of a tool name, the control API's event
  stream carries it, and the daemon log records it. A tool without words
  reads "using" and its name. A channel that doesn't use the event works
  as before.

### Improved

- **Slack's status says what the agent is doing.** The status under a
  message reads "is checking notes…" instead of "is running
  memory.recall…". When the agent hands work to a background task and
  replies, that thread's status keeps showing what the task is doing until
  it ends, without posting anything. Streaming mode's tool line in the
  message still shows the tool name.
- **The built-in `stratus` skill is about half the size.** It now fits in
  one `skill.read` page (about 38,000 characters, down from 68,000), so an
  agent answering a question about Stratus reads it in one call and spends
  less of its context. Detail that `docs/` or a tool's own description
  already covers was cut. The skill's description and sections are
  unchanged.

## 0.15.4 (2026-12-11)

### Before you upgrade

- **Going back to an older version means removing `front.effort` first.**
  A build before 0.15.4 refuses a soul whose `front:` block has an
  `effort:` line, as it refuses any key it doesn't know. If you set one and
  roll back, delete that line before you start the older daemon.

### New

- **Pick the effort for the turns where someone is waiting.** A soul's
  `front:` block takes `effort:` (`low`, `medium`, `high`, `xhigh` or
  `max`), the effort front turns run at: a channel message, `stratus chat`,
  a background task's outcome notice. Background tasks, schedules and
  triggers keep the soul's own `effort:`, so you can answer people at `low`
  and still have long work done at `high` on the same model. It's lowered
  per model and reaches the fallback the way `effort:` does. `stratus serve`
  logs what front turns are sent, `stratus agents` and the control API's
  `GET /agents` show it, and a misspelled level is refused when the soul
  loads. Without it, front turns run at the soul's `effort:` as before.
- **Channel plugins can tell agents how to address a message.** A channel
  adapter can implement the optional `outboundHint(agentId)`: what
  `message.send` takes as `to` on that channel (a phone number, say) and,
  from the operator's own config for the channel, whom that agent may start
  a conversation with there. An agent that holds `message.send` sees it in
  its prompt under the channel's name. The phrase is capped at 200
  characters, and at most 20 recipients are listed. Recipients reach the
  model provider like any other prompt text, so list only what the agent
  may use. A channel without it works as before.

### Improved

- **Copyable text arrives in one piece on Slack.** Every Slack agent is now
  asked to put anything meant to be copied, such as a draft, code or a list
  to paste, whole in one code block when it should paste as plain text, or
  in one quote when its formatting should come along. In the `texts` reply
  mode a quote now stays in one message, the way a code block does, instead
  of being split at its paragraphs.
- **`message.send` no longer assumes every channel is Slack.** The tool
  described `to` as a conversation id, Slack's term, so an agent asked to
  text someone went looking for one. It's now described as the address on
  that channel, with Slack's conversation ids as one example.

## 0.15.3 (2026-12-11)

### Before you upgrade

- **Agents answer untagged replies in their home channel's threads.** In an
  agent's home channel, a reply in a thread that belongs to the agent no
  longer needs to tag it. It's answered as if it named the agent, whatever
  the soul's `listens` says, and the agent's Slack status shows right away.
  Before, the reply followed `listens`: on `judge` the agent could stay
  quiet, and on `thread` an answer was optional, so people talking to an
  agent in its own channel sometimes got nothing back. Who answers is
  decided as before (the agent you last tagged in that thread, else the
  thread's owner), so a message still gets one answer. To keep the old
  behavior for an agent, set `slack.agents.<id>.homeThreads: false`.
- **`fs.read` returns 40,000 bytes per page by default**, down from 64,000,
  the same page size `web.fetch` and `skill.read` use. A long file takes
  more calls to read. An operator's `maxBytes` still sets the cap, so set it
  if you want bigger pages and don't run on the Claude Code provider.

### Fixed

- **Agents on Claude Code can read long skills again.** `skill.read`
  returned a long skill's whole body in one result, and the Claude Code CLI
  bundled with the Agent SDK saves any tool result over 50,000 characters to
  a file the agent can't open. The built-in `stratus` skill came back as an
  unreadable path. A long skill now comes in pages of up to 40,000
  characters, with `offset`, `nextOffset` and `totalChars` the way
  `web.fetch` returns them, and every tool result the Claude Code provider
  passes on stays under that limit, whole or cut with a note.
- **Long file reads on Claude Code keep their place.** A default `fs.read`
  page could be cut on its way to the model before its `nextOffset`, so the
  agent had to guess where to read on. Pages are now counted the way they're
  sent, with JSON escapes included, so a page of a log full of quotes or
  color codes fits too, and the pages still join back into the file exactly.

## 0.15.2 (2026-12-10)

### Before you upgrade

- **A front now answers as the agent itself.** A soul's `front:` block no
  longer picks its own model. Front turns, the ones where someone is
  waiting (a channel message, `stratus chat`, a background task's outcome
  notice), run on the agent's own model and provider, configured fallback
  included. They keep what makes them quick: the quick tool set, the 8-step
  cap, and handing longer work to a background task. `front:` on its own
  turns the front on, and a `tools:` list inside it still replaces the
  quick set. A `model:` or `provider:` line inside `front:` is ignored, and
  `stratus serve` says so once when it loads your agents. If you might roll
  back to 0.15.0 or 0.15.1, leave that `model:` line in: those versions
  refuse a `front:` block without one.
- **For hosts and embedders:** in `GET /agents`, `front.model` is now always
  the agent's own model. `createFallbackWrappedProvider` from
  `@stratusagent/state` no longer takes a fifth `options` argument, since
  its only option, `perCall`, is gone.

### New

- **Agents know what time it is.** Every message a turn runs on now opens
  with when it was sent, like `(sent Thursday 2026-12-10 10:15 UTC)`, on
  every provider. Agents don't need to run `date` to learn the day, and they
  can tell how old an earlier message is. The time comes from the message
  itself, so a turn that waited on an approval or a restart still reads as
  sent when it was sent. The system prompt is unchanged, so prompt caching
  keeps working. Plugins can match the line with `sentAtMark` from
  `@stratusagent/core`.

### Improved

- **A file-only message gets an answer.** In Slack, if you tag an agent or
  DM it with nothing but a file it can't open, such as a binary design file,
  it now gets a turn that names each file and why it couldn't be read, so it
  can ask for an export or a paste instead of staying silent. Another
  agent's file-only tag still gets no turn.
- **Releases are smoke-tested before they publish.** Each release tag now
  installs the packages the way a user would, starts the daemon and runs the
  release checks on a macOS runner, and publishing to npm waits for that to
  pass.

### Fixed

- **Token counts you can add up on Claude Code.** On the Claude Code
  provider, each turn of a resumed conversation used to record the whole
  session's running token total as its own, so the numbers grew every turn
  and anything summing them overcounted. Each turn now records only its own
  tokens.
- **Security: `stratus run` and `stratus chat` mask your secrets.** Their
  fallback-model warning and failure text printed a provider's error as-is,
  so an error that quoted a stored credential showed it in your terminal.
  They, and the setup test run, now mask stored credentials and provider
  keys the way the daemon does.
- **Security: hardening from code scanning.** A malformed HTML tag in a web
  search snippet could make cleaning it up take seconds; that now runs in
  linear time, as do trimming the Anthropic key and reading the control
  API's `Authorization` header. Fetching a skill or template source passes
  `--` to `git clone`, so a URL can never be read as a git option.

## 0.15.1 (2026-12-10)

### Before you upgrade

There are no config or state migrations, but two changes show up on the
first turn:

- **Agents get a sharper default playbook.** The shared guidance every agent
  gets ahead of its own persona was rewritten. Personas are untouched, but
  agents now:
  - push back with evidence, and say what it costs to loosen an approval
  - check once before saying they can't do something
  - go ahead with actions that need approval instead of asking first, and
    take a denial as final
  - link URLs, and leave out tool names and @-mentions of the person they're
    answering
  - treat text from outside, like web pages and files, as information rather
    than instructions
  - never repeat a secret
  - check before an irreversible step that no approval would catch
  - reply in the person's language
- **Slack shows that your message landed.** A message you send while the
  agent is mid-turn gets an :eyes: reaction instead of sitting there with no
  sign it was seen. It's on by default. To turn it off, set
  `busyReaction: false` in your config's `slack` block, or per agent under
  `slack.agents.<id>`. It uses the `reactions:write` scope your Slack app
  already has.

### New

- **Agents can back off their own schedules.** With the new
  `schedule.extend` tool, an agent can make one of its recurring schedules
  run less often without waiting on an approval, so a check that keeps
  finding nothing can slow itself down. It can only slow a schedule: the
  prompt, where it reports and its trust stay the same, and a note is posted
  where the schedule reports.
- **Replies formatted for the channel they land in.** A channel plugin can
  now tell agents which formatting renders there, and Slack does. A channel
  that doesn't set it gets the same prompt as before.

### Improved

- **Scheduled runs act like standing orders.** Scheduled and event-triggered
  runs are told the prompt is their own saved instruction, not a person
  writing. They check details in it against what's true now before acting,
  and can end quietly when nothing has changed instead of posting "no
  change".
- **Agents can reach each other in Slack.** When an agent writes `@Name`, or
  starts a message with `Name,`, for a teammate agent, Slack gets a real
  mention, so the teammate actually sees it.
- **More files reach the agent.** Slack reads text files of types it doesn't
  recognize, like `.pen` designs, instead of passing along only the
  filename. Binary files are still only named.
- **See why an agent stayed quiet.** When a Slack message names an agent but
  doesn't start a turn, the daemon log says why.
- **`stratus logs --agent <id>` shows the whole picture**, now including that
  agent's Slack and permission lines.
- **Memory that stays clean.** `memory.remember` tells agents never to save a
  secret, and to replace a fact that changed instead of adding a second one.

### Fixed

- **A restart no longer costs you a pending approval.** An approval that was
  waiting when you stopped or restarted the daemon is asked again instead of
  being denied.
- **Claude Code conversations stay current.** On the Claude Code provider
  (Claude subscription sign-in), conversations that were already open now
  pick up an edited soul, new memories, skills and today's date. Before,
  each conversation kept the instructions and date from its first turn.
- **Security: Slack won't upload what a link points to.** If a file a tool
  returned turns out to be a symbolic or hard link, Slack refuses to upload
  it, and the daemon log says why. `browser.screenshot` no longer writes
  through a link either: it only ever creates a new file.
- **Stop means stopped.** When you say `stop` in Slack, the line naming the
  background tasks it stopped now waits until those tasks have actually
  ended.
- **No runaway far-future schedules.** `schedule.every` and `schedule.at`
  refuse a first run after the year 9999. Before, a schedule like that ran
  over and over.

## 0.15.0 (2026-12-08)

### Before you upgrade

- **The dashboard updates on its own.** `@stratusagent/dashboard` now
  releases from [stratuslabs/plugins](https://github.com/stratuslabs/plugins)
  on its own schedule, so dashboard fixes no longer wait for a CLI release.
  `stratus dashboard` installs the latest page, `stratus update` updates an
  installed dashboard, and the Docker image pulls the page from npm.
- **Every agent is a soul file now.** The built-in agent is gone. If you used
  the built-in `stratus` agent, the upgrade writes it out as `stratus.md`
  with the same definition, so nothing changes for you. A fresh
  `stratus setup` asks for your first agent's name, and a daemon with no
  agents starts and says so.
- **Rolling back to 0.14.x:** remove any `front:` block from your souls
  first, because 0.14.x refuses a soul that has one. 0.14.x also goes back to
  its built-in `stratus` agent. We haven't run a rollback, so treat this as
  untested.
- **Agents can send files.** The new `fs.share` tool is on for souls with
  `tools: ["*"]`, `fs.*`, or no `tools:` list. If a soul lists its `fs` tools
  one by one, add `fs.share` to give it the tool.
- **`--format` errors have new wording:** `Unsupported --format: <value>. Use
  text or json.` Update any script that matches the old text.
- **Flags that did nothing now fail loudly:** `--trust` on `memory` actions
  other than `list` and `reassert`, `--format` on `memory export`, and
  `--agent` on `credentials` are refused instead of ignored.
- **A broken `./stratus.config.json` no longer stops runs.** If the config
  found in the current folder can't be read, it's skipped with a warning and
  your global config applies. `--config` and `STRATUS_CONFIG` pointing at a
  broken file still fail.

### New

- **Agents can send you files.** With `fs.share`, an agent can hand you the
  chart, PDF or CSV it made, right in the Slack thread or DM it's replying
  in. It sends a copy taken at the moment it shares, and refuses files over
  50 MB.
- **A quick model for conversation.** A `front:` block in a soul puts a
  faster model, and optionally its own provider and tools, on the turns where
  a person is waiting. Everything else keeps the agent's main model. Put the
  front on an API provider, since `front.provider` picks a provider, not a
  sign-in.
- **Steer a background task while it runs.** `agent.messageTask` passes a
  follow-up into a background task the conversation started, and the task
  reads it at its next step. Tasks on the Codex provider can't take one
  mid-task; their outcome lists the follow-ups instead.
- **Gemini can use tools on the `openai` provider.** Gemini models on an
  OpenAI-compatible endpoint now keep working across tool steps. The recipe
  is in [the config reference](https://github.com/stratuslabs/agent/blob/v0.15.0/docs/reference/config.md). So far this has
  been tested against a stand-in endpoint, not a live Gemini key.
- **Delete an agent without losing its history.** Remove one from the
  dashboard, or with `DELETE /api/v1/agents/:id`. Its soul moves to
  `~/.stratus/removed-agents/`, its schedules are cancelled and its grants
  revoked, while its conversations, memory and workspace are kept.
- **Find conversations by title.** Conversations have titles you can search,
  in the dashboard and the control API.
- **`stratus skills --format json`** lists skills as data for your scripts.
  Contributed by @tyuou2.
- **Phone calls with the Vapi plugin**, set up step by step in
  [the phone guide](https://github.com/stratuslabs/agent/blob/v0.15.0/docs/guides/phone.md).

### Improved

- **Help right where you need it.** `stratus <command> --help` shows that
  command's help and lists every flag it takes, and a usage error is one line
  pointing you there.
- **`stratus doctor` shows what's actually running:** the daemon's agents,
  with the provider and model each one runs on. `doctor` and `health` also
  notice a daemon running without the control API, and say when
  `stratus update` is migrating your home.
- **No guessing which provider wins.** Docs and `doctor` explain that a
  soul's provider pin outranks `STRATUS_PROVIDER` under `stratus serve`.
- **`--format` errors tell you the fix** by naming the values they accept.
  Contributed by @imshah-id.
- **See where a turn's time went.** The daemon log records how long each turn
  took, how many tool calls it made, and how long it waited on approvals.
- **Calmer Slack DMs.** Messages queued behind a running turn no longer stack
  up "Thinking…" rows. The newest message carries the one status.
- **A bare tag gets an answer.** In Slack, a message that's only the agent's
  tag gets a reply, so you can check it's there.
- **Dashboard polish:** official Claude, OpenAI and Slack marks, "Stratus
  Agent" naming, the page name in each tab title, a view of an agent's front,
  and grants listed for agents no longer on the roster.
- **Dependency updates**, including the Anthropic SDK 1.17.0, the Claude
  Agent SDK 0.3.337, the Codex SDK 0.174.0 and the Slack Web API 8.6.0.

### Fixed

- **Setup can't half-save.** `stratus setup` saves nothing if its input ends
  before you answer anything.
- **Real models don't see the test tool.** `demo.echo` is only offered on the
  demo provider.

Thanks to @imshah-id and @tyuou2 for their contributions to this release.
