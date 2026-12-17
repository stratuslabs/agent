# Schedules and outbound messages

Everything else in these docs answers when spoken to. Two toolsets make an
always-on daemon into agents that act on their own:

- **`schedule.every` / `schedule.at`** — recurring (an interval like
  `"30m"` or a five-field cron expression, local time) or one-shot
  (ISO-8601 with a time, in the future, in the host's local time unless
  it ends in `Z` or an offset; a date with no time, or a shape like
  `01/02/2031` that reads differently by locale, is refused, and so is a
  day its month doesn't have, like `2031-02-30`, rather than rolled into
  the next month), with
  the prompt each firing runs and, optionally, the
  destination its reports are pre-authorized to post to. Where they say
  local time, both tools name the host's time zone (for example
  `America/New_York`, or `UTC` on most servers), since nothing else the
  agent sees tells it which zone a "2 PM" would land in.
- **`schedule.on`** — an event trigger: when a signed delivery from an
  operator-configured source passes the agent's filter, the prompt runs with
  the event appended. See [Events](./events.md#triggers).
- **`schedule.list` / `schedule.cancel`** — an agent's own audit and undo.
- **`schedule.extend`** — slow one of the agent's own recurring schedules,
  with no approval: `{ id, every }` with a longer interval, or
  `{ id, cron }` with a cron that fires only at times the current one does
  (`10 */2 * * *` for `10,40 * * * *`). See
  [Slowing a schedule](#slowing-a-schedule).
- **`message.send`** — post to a channel or DM outside the current
  conversation:
  `{ destination: { channel: "slack", to: "C0123456789" }, text, thread? }`.
  The result carries the posted message's `id` (on Slack, its `ts`) and the
  `thread` to name to reply under it: the post itself for a top-level send,
  the same root for a reply. Pass that `thread` to every later send, so a
  schedule can post a summary and put the detail in its thread. The thread
  is where the words go, not a different destination: a schedule approved
  for a channel may reply in that channel's threads, and nowhere else.
  On Slack, a reply into a thread the agent is already talking in also
  enters that thread's conversation, marked as the agent's own post, so an
  untagged answer under the report is read with the report in context. It
  carries the sending turn's trust label: a report written after reading a
  web page counts as external content in the thread too.
  Without it a scheduled turn works in silence.
- **`message.read`** — read a channel's recent messages, or one thread,
  outside the current conversation:
  `{ source: { channel: "slack", to: "C0123456789" }, thread?, after?, before?, limit? }`.
  What lets a scheduled turn catch up on a channel nobody mentioned it in.
  `gated`, with `external` output, and judged by its source like a send:
  **Always allow** lasts for the session, and a schedule approved with a
  destination may read that one conversation unattended. On Slack it reads only channels the agent's own
  app is a member of, and never DMs — see the
  [Slack adapter](../../packages/channel-slack/README.md#reading-a-channel).
  Images on the messages read are shown to the agent with the result, at
  most 5 and 10 MB per read; each message's `shownImages` and `imageNotes`
  say which were shown and why any other was not.

Souls opt in like any other tool:

```markdown
---
name: Blair
tools:
  - schedule.*
  - message.send
  - message.read
---
```

## The approval belongs to the schedule, not to the firing

Creating a schedule is `gated`: a human approves "every morning, check the
repo, report to #eng" once — cadence, prompt, and destination together. A
`message.send` from that schedule's firings *to that destination* then runs
unattended, in headless mode included: it is the decision already made, not
a new one. Anywhere else — another channel, a DM, a schedule that declared
no destination — stays gated exactly as in an inbound turn, so under
`headless` it is refused and under `remote` it asks in Slack. A scheduled turn has no thread
of its own, so it asks in the configured `approvals.slackChannel`, or, with
none set, in the schedule's own Slack destination (under its report thread,
if it has one), where only approvers can answer. A schedule with no Slack
destination and no `slackChannel` is denied at its first such call, and the
daemon log says why. Note that a plain **Allow once** on `schedule.every` therefore
mints something durable — the request shows the cadence, prompt, and
destination, because that is what is being approved. See
[Approvals](./approvals.md) for the modes.

A call that can't be set is answered before anyone is asked: a time already
past, a timestamp with no time or a day its month doesn't have, a bad
interval or cron, an empty prompt, a malformed destination or event filter.
The agent gets the reason and fixes the call, so nobody approves something
that then fails. What only the daemon can check (a destination the agent
can't post to, an event source nobody configured) still answers after the
approval. A one-shot whose time passes while a person decides is refused as
having passed during the wait, and nothing is scheduled.

## The rest of the shape, briefly

- **Cron reads the daemon's local clock**, daylight saving included, the
  way cron itself does. When clocks fall back and repeat an hour, a cron
  whose minute or hour field starts with `*` (`0 * * * *`, `*/30 1 * * *`)
  fires in both passes, so an hourly schedule never goes two hours without
  a run; a fixed-time cron (`30 1 * * *`) fires once, in the first pass.
  When clocks spring forward, a time that doesn't exist that night runs at
  the next real one (`30 2 * * *` at 03:30).
- **Each firing is its own session** (`schedule:<id>:<slot>`), dispatched
  through the same path a channel message takes, marked `scheduled: true`
  in metadata. Continuity across firings is what
  [agent memory](../concepts/memory.md) is for, with one exception below.
  That prefix is **reserved**:
  a firing's session carries the destination grant approved with the
  schedule, so nothing outside the scheduler may dispatch into one. The
  daemon refuses it, and the control API answers `400 session_id_reserved`
  rather than accepting a turn that could never run.
- **A firing is told it is one.** The "How you run" part of its prompt says
  the turn is the agent's own schedule or event trigger firing, not a
  person writing; that its final reply is posted nowhere; that tool names,
  arguments and facts written into the prompt may be out of date; and that
  a run with nothing new ends without posting when its prompt allows that.
  Every turn on the firing's session hears it, a background task's outcome
  notice included. A sub-agent or task the firing starts is its own job and
  isn't told. The daemon sets it from the session id, which only the
  scheduler can dispatch into, never from a message or metadata.
- **A run that stopped early is the next firing's starting point.** When a
  firing of an `every` or cron schedule runs out of steps (or keeps hitting
  one failure) and answers with its wrap-up, the next firing's message is
  the schedule's prompt followed by that wrap-up: when the last run stopped,
  why, what it said was done and left (up to 4 KB), and to carry on from
  there. Nothing is posted anywhere. From the second stop in a row the
  message also says it's a repeat and, when the schedule has a destination,
  that one line there is fine if it blocks someone; the agent decides, the
  daemon never posts it. The checkpoint is the stopped session itself, read
  when the next firing is claimed, so a daemon killed in between still
  resumes. A resumed firing is labeled no higher than the run it carries
  on from, so a run that read a web page can't pass that page's text on at
  the schedule's own label. A one-shot has no next firing and isn't
  resumed.
- **A report that never arrived is said where it should have gone.** A
  firing's reply goes nowhere; only `message.send` reaches anyone. When the
  channel rejects a firing's send (a wrong id, a thread that isn't there),
  or the approval policy refuses one (headless, to a destination the
  schedule wasn't approved for), the error ends by naming where its
  schedule reports
  (`This scheduled run reports to slack:C0123456789, in thread …`), so the
  agent can retry there. The log and `permission.decided` keep the
  policy's own reason. If the run still completes with a `message.send`
  that failed or was refused and none that reached the schedule's
  destination, the daemon posts one notice there (under the report thread,
  if it has one): the agent, the first line of the error, the schedule id
  and the session id. It never posts the run's reply, which was written for nobody. A run
  that never tried to send, or sent only somewhere else, posts nothing, as
  before, but the daemon log gets one warning naming the schedule and the
  session (`schedule <id>: session <session> finished without posting to its
  destination …`), so a report that was expected and never came leaves a
  trace. A run that posts only when it has news logs that line on its quiet
  firings. Nothing is posted or logged for a schedule cancelled while its
  run went on. The notice follows the turn, so a daemon stopping at that
  moment can lose it, and the log says so. Event triggers work the same
  way, judged on the firing's own turn: firings for one subject share a
  session, and an earlier turn's post or failed send isn't this one's.
- **A run that fails is said where it reports, once per outage.** When a
  firing fails (a provider's usage limit, a lost sign-in, the turn's time
  limit) the daemon posts one line where the schedule reports:
  `<agent>'s scheduled runs here are failing: <the error's first line>. They
  keep trying on schedule. I'll say here when one gets through.` That is one
  line per agent and report location, however many of the agent's schedules
  report there and however often they fail, and a restart doesn't repeat
  it. The first of them to complete afterwards posts
  `<agent>'s scheduled runs here are running again.` A one-shot that fails
  says so itself, since it won't run again. A stop someone asked for (from
  the dashboard or the control API, or the agent's deletion) and a firing
  the daemon's own stop or restart cut short post nothing. A notice that
  can't be posted is a warning: the next failure tries the failing line
  again, and the next run that gets through tries the running-again line
  again. Cancelling
  the last of an agent's schedules that report somewhere forgets an outage
  there. Event triggers count toward the same outage.
- **A schedule never overlaps itself.** Its next slot waits while its
  previous firing is still running or waiting on a person, so each firing
  reads a finished predecessor. With the default per-agent cap of one this
  is what already happens; it matters when the cap is raised.
- **Schedules are immutable, except that their agent can slow them.**
  Editing is cancel-plus-create, so the approval's scope is exactly the
  row's lifetime. `schedule.extend` only drops firings inside that scope;
  see [Slowing a schedule](#slowing-a-schedule).
- **A one-shot's row lives exactly as long as its firing.** The slot is
  spent before the firing starts and the row is retired when the firing
  finishes — including a firing that was parked on a human when the daemon
  stopped and finished after the restart. Until then it is listed without a
  next firing, because it is still the scope of that approval.
- **A destination is validated at creation** — the agent's Slack app must
  be able to see the conversation and be a member of it — so a schedule
  that could never report is refused while somebody is present to hear why,
  not at 6am. The same membership check runs on every send: no cold-DMing.
- **Schedules survive restarts** (they live in the fleet's own database,
  `~/.stratus/fleet.db` — fleet-wide on purpose, so the tick, this list, and
  a cancel by bare id all see every agent's rows),
  a slot is consumed *before* its firing dispatches so a crash mid-firing
  never double-runs it, and a missed window gets at most one late
  catch-up — windows that passed entirely are skipped with a log line.
  A firing that starts a minute or more after its slot, for this or any
  other reason, is told so: after the prompt, its message says when it was
  due and how late it started, so a 2pm reminder that runs at 5pm isn't
  taken for an on-time one.
- **Two limits hold unattended spend down**: an interval floor (default one
  minute) and a per-agent cap on concurrent scheduled turns (default one —
  a firing that would exceed it waits, tick by tick, for the running turn
  to finish, and fires late once it has; if its whole window passes first
  it is skipped with a log line that says the cap deferred it, the same
  rule as a window missed while the daemon was down). See [Limits](#limits)
  to raise the cap for one agent.

## Limits

An agent whose schedules are separate work loops can run more than one at
once. Set it per agent in `~/.stratus/config.json` (or a file named by
`--config`), and restart the daemon:

```json
{
  "concurrentScheduledTurns": { "atlas": 2 }
}
```

- Only **different** schedules share the extra room. One schedule never
  starts a firing while its previous one is still running or waiting on an
  approval, whatever the number.
- Agents not listed keep one at a time.
- Event triggers have their own cap of one per agent, apart from this one,
  and it doesn't change.
- Two turns at once can spend twice as fast, and both work in the same
  workspace, so give an agent room only when its loops touch different
  things. A project-local `stratus.config.json` can't set it, and the
  startup log names each agent that has a limit of its own.

## Slowing a schedule

An agent that ran a loop fast for a while, and has run out of work, can wind
it back without anyone approving a new schedule. `schedule.extend` is `safe`
for the reason `schedule.cancel` is: it only ever drops firings a person
already approved, and a headless agent needs it while nobody is there.

- **Slower only.** An interval schedule takes a longer `every`. A cron
  schedule takes a `cron` whose every firing is one the current cron has:
  same or fewer minutes and hours, and days inside its days (with both day
  fields set, a day matches on either, as in cron itself), and no leading
  `*` in its minute or hour field when the current one has none, since it
  would fire in both passes of a repeated hour. The same times spelled
  another way, a cron that never fires, a switch between interval
  and cron, a one-shot and an event trigger are refused, and so is another
  agent's schedule. To run more often or change anything else, set a new
  schedule (approval) and cancel the old one.
- **The next run.** An interval keeps its phase: the next slot is the last
  one plus the new interval, never sooner than the slot it had. A cron's
  next run is its next matching time.
- **What stays.** The prompt, the destination and its thread, the trust
  label and who approved it. The row keeps the cadence a person approved as
  `approvedCadence`, set on the first slowdown and never changed by a later
  one.
- **Who hears it.** The daemon posts one line where the schedule reports
  (`ava slowed schedule <id> from every 30m to every 2h. Next run: …`), and
  logs it. A schedule that reports nowhere is only logged, and a note that
  can't be posted is a warning, not a failed call.
- **Where it shows.** `schedule.list`, `stratus schedules` and the control
  API's `GET /schedules` show `approvedCadence` next to `cadence`
  (`every 2h (approved as every 30m)`).

## The operator's view

What the fleet has set is never only the agents' business:

```bash
stratus schedules                    # every agent's schedules, straight from the daemon's database
stratus schedules cancel <id>        # stop the next firing; the destination grant dies with the row
```

The listing shows each prompt on one line, with newlines and other control
characters spelled out (`\n`, `\u001b`), since an agent wrote it: a prompt
can't add a line of its own or hide part of itself from your terminal.
`stratus schedules --format json` gives every prompt as stored.

Cancelling — from the CLI, the control API (`DELETE /schedules/:id`), or
the agent's own `schedule.cancel` — revokes the pre-authorized destination
in the same stroke, and a running daemon notices without a restart. The
daemon log records that a schedule was created, fired, or cancelled (ids
and destinations, never prompt contents beyond the row itself).
