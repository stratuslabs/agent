# Slack

Talk to your agents in Slack — **each agent as its own Slack app**, with its
own avatar, presence, and DMs. Threads are resumable conversations that
survive daemon restarts (a turn parked on an approval when the daemon stopped or died is re-asked afterwards, one that was still running is continued, and either reply still lands in the thread; a Slack redelivery of a message already answered starts no second turn), and a reply arrives once it is finished, with Slack's own "is thinking…" status while the agent works. Socket Mode
means no public ingress: a Mac Mini behind NAT is fine.

## Install the channel

```bash
npm install -g @stratusagent/channel-slack
```

The CLI ships **no** transport, so an install that never touches Slack never
carries the Slack SDKs (~9 MB). You rarely have to type this: connect an
agent in `stratus setup` → **Channels** and
[**Save & finish** offers the install](../start/setup.md#what-save--finish-offers),
because storing tokens is already the decision to use Slack.

If tokens are stored for an agent but the package isn't installed,
`stratus serve` says so and starts anyway, serving every other channel.

## Connect an agent

`stratus setup` → **Channels** walks each agent onto Slack: it prints the
app manifest with the agent's name already filled in, takes both tokens
without echoing them, verifies each against Slack, and stores them for the
daemon. Nothing to hand-edit.

The full app setup — creating the app from the manifest, scopes, Socket
Mode, and how the adapter behaves (who a message is for, free-form DMs,
streaming edits, session keys) — is documented in the
[`@stratusagent/channel-slack` README](../../packages/channel-slack/README.md),
which is canonical for the Slack surface.

### Adding and removing teammates

Who may talk to an agent, and who may approve its calls, are lists of Slack
member IDs in the trusted config (in Slack: the person's profile → ⋯ →
Copy member ID). `stratus people` shows them for each agent and changes
them without editing the file:

```sh
stratus people                              # each agent's admit setting, people and approvers
stratus people add U0123ABCD                # may talk to every agent on the shared list
stratus people add U0123ABCD --approver     # and may approve their calls
stratus people add U0123ABCD --agent blair  # blair only
stratus people remove U0123ABCD             # off every list, approvers included
stratus people remove U0123ABCD --approver  # still talks to them, no longer approves
```

`--agent` on an agent that uses the shared list gives it a list of its own,
starting as a copy of the shared one so nobody loses access. Later changes to
the shared list don't reach it, and `stratus people add` names the agents it
didn't reach. A running daemon applies the change at once, with no restart
and the Slack app still connected (one from 0.14.12 or before needs
`stratus restart`), and the command says whether it did.
Approvers are only asked when `approvals.mode` is `remote`; the command says
so when it isn't.

`stratus people add` refuses anything that isn't a member ID. One written into
the file by hand, such as `@dylan`, an email, a copied `<@U…>` mention or a
lowercased ID, matches nobody: `stratus doctor` names it by its key, and
`stratus serve` warns about it at start.

## Talking to an agent

Mention it — `@Blair what's blocking the release?` — and it answers in a
thread. **Inside that thread you do not have to mention it again**: replies
reach it the way replying to a colleague reaches them, and so do replies
from anyone else in the thread who may talk to it: the people listed in
`principals.slackUsers` by default, or everyone under `admit: "anyone"`
(see [Who counts as the operator](../../packages/channel-slack/README.md#who-counts-as-the-operator)). Outside a
thread it stays quiet; a channel message nobody addressed to it is not its
business.

A mention on its own, just `@Blair`, is answered too, in a channel, a thread
or a DM: the agent is told it was tagged with no message, so it can say it's
there. So is a mention or DM that carries only a file the agent can't open:
it is told which file and why, so it can say so and ask for it in a form it
can read. Another agent tagging it with nothing else, or with only such a
file, is not.

In a thread with more than one agent, an untagged reply goes to **the agent
the thread belongs to**: the first one to hold it, usually the one you
mentioned to start it. Mentioning another agent gets you its answer, and
your own untagged replies after that go to it too, until you name someone
else: `@Bea your turn`, then `and?`, is Bea's. The thread itself does not
move, so someone who has not named an agent in it is still answered by the
thread's owner.
Another app's bot that replied in the thread before any of your agents held
it owns the thread the same way, including an agent served by another daemon
or another machine. A thread an integration started (an alert, a deploy
note) belongs to the first agent you mention under it. A reply an agent
already took stays its own, even if Slack delivers it again after a
restart. The agent that stood down keeps
listening: what you say to its colleague in that thread, and what the
colleague answers, go into its own session, marked as said to somebody
else, so when you turn back to it, it answers as someone who followed
along. An agent mentioned partway into a thread opens with the thread's
parent and newest earlier messages, and one mentioned at the top of a channel
opens with the channel's most recent messages, when its app has the history
scopes. When Slack is slow to answer (an outage, say), the reads behind a
message (who sent it, the room, the earlier messages) get about ten seconds
in all, and then the agent answers without what hasn't arrived, rather than
holding your message while Slack's client retries for up to half an hour.
The full set of rules, and the
two edges around them, is [Who a message is
for](../../packages/channel-slack/README.md#who-a-message-is-for).

**It knows which room it is in.** Each turn tells the agent whether it is in
a direct message (with whom, when they are a principal), a group DM, a private channel, or a public
channel, and how many people are in it — so a
conversation that moves from a DM into `#general` is not answered as though
it were still a DM, and something said to it privately stays out of a
channel. The lookup behind it uses scopes the app manifest already asks for
([What the agent is told about the
room](../../packages/channel-slack/README.md#what-the-agent-is-told-about-the-room)).

### How an agent listens

That rule is a rule and not judgment: in a thread where people are mostly
talking to each other, an agent that answers every untagged reply will
answer ones that were not meant for it. `listens:` in the soul's frontmatter
picks how the agent handles a reply that did not name it — part of what the
agent *is*, next to `tools:` and `skills:`, not a deployment setting:

```markdown
---
name: Blair
listens: judge
---
```

- `thread` — the default, and the rule above: every untagged reply in a
  thread it is in. Cheap, predictable, and right for a thread with one
  person in it. An untagged reply may need nothing back ("thanks",
  "dope!"), so the agent is told it can stay quiet when it only
  acknowledges or reports, and then posts nothing: no `(no reply)`, and a
  `…` placeholder it opened is taken back. A question or a request still
  gets its answer, and tagging the agent or DMing it always does.
- `mentions` — only when named. The behavior before thread follow-through
  existed; some agents should be exactly this.
- `judge` — it hears everything, and **decides** whether an untagged
  message that is its own is one it should answer. Which messages are its
  own follows the `thread` rule above: the agent the sender last named,
  else the thread's owner, with no time limit, so an instruction an hour
  after its last answer still reaches it. The message runs a turn that is
  told nobody asked it anything and that it may say nothing, and a turn that
  says nothing leaves the thread untouched — no `…`, no `(no reply)`, and a
  line a failed attempt had started before the retry chose silence is
  deleted rather than left standing. So "thanks Blair, we've got it from
  here" works because it is a sentence the agent read, and a mention is
  still the way to be sure.

Judging costs a main-model call for each untagged message the agent owns,
answered or not, and exactly one agent takes each message. Every decision
is logged as one line, without the message text:
`slack: judge: blair took 1792….123 in C0… (owner)`. An agent that judges never takes a colleague's *reply* as
something to answer — two judging agents would otherwise talk to each other
— and in a thread that mixes a judging agent with one on the thread rule,
a judging agent that speaks takes the thread like any speaker — whoever's
reply sits lowest in the thread holds it — so the other stands down from
then on; a message typed while the judging agent was still deciding stays
the previous owner's. Editable without opening the
file: `PUT /agents/:id` takes `listens` like any other field.

An app installed before this shipped needs the `channels:history` /
`groups:history` / `mpim:history` scopes and the `message.*` events added
once (the manifest `stratus setup` prints already has them) — until then it
answers mentions and DMs and nothing else, which is also how you keep an
agent mention-only on purpose.

## A home channel

A channel can be the place you talk to one agent, so nobody has to `@` it
there. List it under that agent's `homeChannels` and every new top-level
message in it from someone the agent [admits](../../packages/channel-slack/README.md#who-counts-as-the-operator)
is addressed to it, exactly as if it had been mentioned: the reply opens a
thread under the message.

```jsonc
// ~/.stratus/config.json — trusted configs only
{
  "slack": {
    "agents": {
      "atlas": { "homeChannels": ["C0123ABCD"] }  // channel ids, not names
    }
  }
}
```

- A message there that names another agent is that agent's, not both.
- A thread there that is the agent's is its conversation too: an untagged
  reply from someone it admits is answered as if it named the agent, with
  the status up at once, whatever the soul's
  [`listens`](#how-an-agent-listens) says. A reply whose sender last tagged
  another agent in that thread is still that agent's. Set
  `"homeThreads": false` next to `homeChannels` to leave thread replies
  there to `listens`, as in any other channel.
- One channel has one home agent. If two agents in the same workspace list
  it, neither gets it: the daemon warns at startup and both answer there
  only when mentioned. It is per-agent only: the top-level `slack`
  block refuses `homeChannels` and `homeThreads`.
- Mentions of people are not mentions of agents, so `@Kai can you look?`
  posted top-level in the channel still goes to the home agent.
- Only the people listed in `principals.slackUsers` start a turn (the
  default `admit: "principals"`). Under `admit: "anyone"`, every member
  who can post in the channel does, which costs a model call each.
- It uses the same `channels:history` / `groups:history` scopes and
  `message.*` events as thread follow-through, and takes effect on restart.

## When agents tag each other

By default an agent ignores every other Slack bot, other agents included. To
let agents ask each other things in Slack, including agents on other
machines, turn on `agentMentions`:

```jsonc
// ~/.stratus/config.json (trusted configs only)
{
  "slack": {
    // Agents served by other daemons, by name: their Slack bot user ids,
    // in the same workspace as the agents that answer them.
    // This daemon's own agents are on the team already.
    "team": { "blair": "U0123ABCD", "nova": "U0456EFGH" },
    // On for every agent on this daemon...
    "agentMentions": true,
    "agents": {
      // ...or per agent, either way, with an optional list of who it answers.
      "nova": { "agentMentions": true, "agentMentionsFrom": ["blair"] }
    }
  }
}
```

- An agent with it on answers when a **team** agent names it: one of this
  daemon's agents, or one listed in `team`. With `agentMentionsFrom` set,
  only the agents listed there. Any other bot is always ignored. This holds
  under `admit: "principals"` too: turning it on is the opt-in.
- Only a mention counts. An untagged message from another agent is never a
  turn, and a bot's mention doesn't take over the thread from the people
  in it.
- A person tagging an agent listed in `team` hands it the thread the way
  tagging one of this daemon's agents does: the agent here stands down, and
  that person's untagged replies after it go to the agent they tagged, so
  two daemons don't both answer them. Each daemon needs the other's agents
  in its `team`, and at least one of its agents with `agentMentions` on.
- An agent addresses a teammate the way a person would: `@Name` anywhere,
  or `Name,` opening the message, goes out as a real mention of that
  agent's bot, in replies, `message.say` and `message.send` alike. A
  teammate is another of this daemon's agents in the same workspace, by its
  agent id, or one listed in `team`, by its name there, in any case. The
  name anywhere else, inside code or a link, or the agent's own name stays
  plain text. People aren't matched by name; a person is tagged with
  their `<@U…>`. That tag is in what the agent reads: a real mention of a
  principal reads `@Name (<@U…>)`, anyone else's `<@U…>`, in a message
  said to it, one it overhears and a `message.read`, so a typed "@Name"
  that notified nobody never looks like a tag.
- The reply goes in the thread the other agent posted in. Each daemon's own
  Slack app hears the mention, so this works across machines.
- A tag carries the files its sender posted just above it. An agent that
  posts a screenshot and then asks another agent about it sends them as two
  messages, so the tagged agent also gets the files on the sender's own
  messages directly above the tag, with nobody else speaking between and
  within the hour before it, read as if they were attached to the tag.
- A tagged message from another agent may need no answer: a report, a
  thanks. The agent is told it can stay quiet then, and posts nothing, or
  leaves one reaction on the message instead (see **Reactions** below).
  A question or a request still gets one.
- The reply isn't tagged automatically. The answering agent is told the
  asker's tag and includes it when the asker needs to see the answer; an
  untagged reply reaches only the people in the thread. For the asker to
  hear a tagged answer, it needs `agentMentions` on as well.
- What another agent says is labeled `unknown`, below an operator, even if
  its bot is listed as a principal. Nothing here can see what its words were
  built from. It can't stop a turn, and approvals still go to the people in
  `approvals`.
- Loop guard: each agent answers at most 4 agent mentions per thread in
  any 30 minutes. Each agent has its own count, so two agents going back
  and forth don't use up a third agent's. A tag past the limit gets no
  answer and nothing is posted in the thread; the daemon log has a warning
  that says when the agent answers agents there again. Older mentions stop counting after 30
  minutes, and a person the agent admits saying something in the thread
  clears its count at once. The count is kept in memory, so a restart
  resets it.
- It takes effect on restart.

## How replies appear

By default an agent posts finished messages, never a `…` that is then
rewritten in front of you. Whatever it writes before its first tool is
posted as that tool starts — "On it, checking the three PRs" reaches the
thread at once, not an hour later.

After that, what it writes between tools is not posted. That is the
model talking to itself while it works, and a thread of step-by-step
commentary is something you would have to scroll past. Nor is it added to
the reply. The finished reply follows as its own message; when the
agent's last words came before its last tool call, those words are the
reply. A turn nobody asked for (an agent that
[judges](#how-an-agent-listens)) posts none of its words before it
decides, first ones included: its reply is only what it writes after its
last tool, and nothing there means it stays out. A task that fails or is
stopped says so where the reply would have gone.

When an agent does need you before it finishes, it says so on purpose
with `message.say`: one short message into the conversation it is
replying in, such as "Need your OK to delete feature-x, it isn't merged."
The default prompt tells it to do that only when it needs you or the news
is worth your time, never to narrate its steps. The tool reaches only that
conversation, so it is `safe` and never waits on an approval. A turn can
send at most three, each one line of at most 500 characters and posted
as one message in every reply mode. In `stream` mode the
words already show as they are written, so the tool refuses there.

While it works, Slack shows its own loading status under the
agent's name: "is thinking…", or what the tool it is running is doing, in
the tool's own words ("is checking notes…", "is searching the web…"). The
same step also goes out as Slack's loading message ("Checking notes…"),
for Slack's newer agent sessions, which replace the status line with their
own text ("Finding answers…"). When the agent hands work to a background
task and replies, the status stays on in that thread with what the task is
doing, and comes down when the task ends. Nothing is posted per step: the
task's outcome comes back as a reply as usual.

An agent with a [front](../concepts/agents.md#front) hands work off without
a message saying so. The status is the acknowledgement: it stays up from
your message until the outcome posts, and the outcome is the one reply. If
the app can't show a status, it posts "Working on it. The answer will be
posted here." instead. A turn that starts no task still owes you a reply.

A turn nobody asked for (an agent that
[judges](#how-an-agent-listens)) shows it too, from the moment it takes the
message, while it decides whether to answer; one that stays silent clears
it. Slack takes the status down whenever the agent's app posts
in the thread, so the agent puts it back after its own posts, uploads,
answered approvals, and a `message.send` from another of its sessions.
In a DM, where its replies don't go in a thread, the status sits under your
newest message: send three more while a long tool runs and the status moves
down to the last one, rather than one "is thinking…" under each.

Messages you send while it is still working reach it at its next step:
once the tool it is running finishes, it reads them before it decides what
to do next, so "skip the tests" lands mid-task, and the reply it posts
answers them along with what you first asked. If it is already writing
its final reply, or has used every step its message allows, they wait,
and its next turn answers everything that queued in one reply. A message
that lands mid-task shares the steps the task has left rather than adding
more, so a busy thread can't keep one task running past the agent's
[step limit](../reference/config.md#how-many-turns-one-message-may-spend).
An agent on Claude through a subscription sign-in takes them the same way,
with the result of the tool it was running; one on Codex doesn't take
messages mid-task yet, and they wait for its next turn. In a DM each message
shows the status as soon as you send it, so a second message never makes
the agent look idle; in a channel thread the status keeps saying what the
running turn is doing until its reply posts. Either way, a message you send
while it is working gets an :eyes: reaction as soon as it arrives, so you
can see it landed before the agent reaches it. Another agent's message, or
an untagged one a `judge` agent only weighs, gets none. To turn the :eyes:
off, set `busyReaction` to `false` in the `slack` block of a trusted config,
for every agent or one, and restart the daemon:

```jsonc
// ~/.stratus/config.json — trusted configs only
{
  "slack": {
    "busyReaction": false,              // default true
    "agents": {
      "blair": { "busyReaction": true } // per agent, over the default
    }
  }
}
```

If you would rather watch the reply being written, set `stream`: the agent
posts a `…` placeholder at once, edits it as the reply arrives, shows
`⚙ tool…` lines while tools run, and finalizes it — how every reply looked
before `final` existed. A reply that tags another agent is the exception:
Slack passes an edit on to other agents as a change to an old message, and
an agent starts only on a new one, so the placeholder is taken back and the
reply posted as a new message at the bottom of the thread. If Slack won't delete the
placeholder, the reply is edited in as before and the tagged agent misses it.

To have an agent read more like someone texting, set `texts`: it works the
way `final` does, but each paragraph of a reply is posted as a message of
its own, in order, in the same thread. The words before a tool are split the
same way. A code block, a quote, a list, a heading with the paragraph under
it, and a line ending in a colon with what it introduces each stay in one
message. Every Slack agent is told to put anything meant to be copied, such
as a draft or a command, in one code block, or in one quote when its
formatting should come along, so it arrives whole. A reply is at most five
messages, and anything past the fifth paragraph stays together in the last
one. A reply that tags another agent is the exception and goes out as one
message, because the tagged agent reads only a message
that names it, so a split reply would reach it as the tagged paragraph
alone. Another agent here means an agent on this daemon, one on the agent's
`agentMentions` team, or anyone Slack says is a bot (asked once per user
through `users:read`, which the app already has). A reply that tags only
people is still split. Messages the agent sends with `message.send` and
error notices are posted as written.

Slack shows about 4,000 characters in one message, so a longer reply is
posted in parts, in every mode, and so is a longer `message.send`. A part
ends at a line break where there is one near the limit, else between words,
so a long paragraph never arrives with a word cut in two. When a
part tags another agent, it goes up as a file upload instead: the part is
the message, as it would have been, and the whole reply is attached as
`full-reply.md`. The tagged agent reads only the message that names it, and
reads a text file on that message as part of it, so it gets all of the
reply rather than the part with its name in it. People still read every
part in the thread. Posting one long message is no way around this: Slack
splits it into parts on its own side. If Slack refuses the upload, the part
is posted on its own, the log says so, and the tagged agent gets only that
part. In `stream` mode a reply whose first part tags another agent is
posted the same way, not edited into the placeholder.

```jsonc
// ~/.stratus/config.json — trusted configs only
{
  "slack": {
    "replies": "final",              // the default; or "stream" or "texts"
    "agents": {
      "blair": { "replies": "stream" }, // per agent, over the default
      "atlas": { "replies": "texts" }
    }
  }
}
```

Restart the daemon to apply it. The loading status needs nothing new from
your Slack app: `chat:write`, which every Stratus app already has, is enough
for it in channels. A workspace where Slack refuses the status gets one
warning in the daemon log, and replies still post — just without the status
ahead of them. Slack drops a status after two minutes with no message, so
the daemon sets it again while a long turn runs.

Slack shows a preview card under each link an agent posts. To turn that
off, set `linkPreviews` to `false`, for every agent or one: links stay
clickable, and a reply that names three PRs is three lines, not three
cards.

```jsonc
// ~/.stratus/config.json — trusted configs only
{
  "slack": {
    "linkPreviews": false,             // default true, Slack's own behavior
    "agents": {
      "blair": { "linkPreviews": true }  // per agent, over the default
    }
  }
}
```

Restart the daemon to apply it. In `stream` mode the setting is made when
the placeholder is posted; Slack's edit call takes no preview setting of its
own.

### Cards a tool posts

A tool can hand the thread a finished message of its own: a card with a
header, fields, a table, a chart and link buttons, built from Slack's
blocks, with plain text beside it (see
[what a tool returns](../architecture/plugins.md#what-a-tool-hands-its-conversation)).
The agent posts it in the turn's thread, in order with the turn's words
and files. Nothing new is needed from your Slack app: `chat:write` covers
it.

Before it goes out, the daemon checks the blocks. A card may hold headers,
sections, context, dividers, images from a web address, Slack's tables and
charts, and buttons that open a link. A button's id is renamed and its
value dropped, so a card's button can't stand in for an approval or a
credential form, and clicking it opens the link and does nothing else.
Anything a person would fill in or pick from (inputs, menus, date pickers,
`rich_text`), a button with no link, or a block type the daemon doesn't
know sends the card's text alone. So does a card Slack refuses. Either
way the log says why, without the card's content, and the text goes whole:
a long one is split across messages, as a long reply is. Mentions and broadcasts
in a card (`@here`, `@channel`, a mention of a person) are shown as text
and notify nobody; the reply is where an agent mentions someone.

A tool's card is never taken from a result labeled
[`external`](tools.md), such as an MCP server's: a server's words would
read as the agent's own. Approval and credential buttons also answer only
from their own message: a lookalike elsewhere settles nothing.

## Stopping a turn

Reply `stop` in the thread (or the DM) while the agent is working, or
`@agent stop` when more than one agent is in the thread. The agent's running
turn is cancelled, along with any of its turns queued behind it in that
conversation, and the reply reads "Stopped by @you." A tool call in progress
is cancelled the same way a timeout cancels it, and an approval it was
waiting on is cancelled and its card says so. A tool that doesn't stop when
asked (usually a plugin's) gets 2 seconds, then the turn ends without it.
Its result says it was left behind and may still be running.

The same `stop` ends the [background tasks](../reference/config.md#background-tasks)
that conversation started, and once every one of them has ended, one more
line names them: "Stopped by @you: background task `t_…`." Until then a
task may still be finishing a tool call. Each task's outcome then arrives in
the conversation as cancelled. With only tasks running, `stop` still stops them
rather than reaching the agent as a message.

Only the agent's approvers (`approvals.slackApprovers`) can stop it. From
anyone else, or when nothing is running, `stop` is an ordinary message. An
untagged `stop` goes to the agent that holds the thread, including one that
only answers mentions or judges; the others only hear it. Under `admit: "principals"`, an approver who is not a listed
principal can still stop the agent by naming it (`@agent stop`), and
nothing else they send is admitted.

A turn the daemon picked back up after a restart is stopped the same way,
and the thread reads "Stopped by @you." In the moment after a restart while
the daemon is still loading that turn, nothing is running yet, so a `stop`
sent then is handled as an ordinary message after the turn. A scheduled
firing runs in its own session, not the thread's, so a `stop` under a
schedule's report does not reach it.

## Sending an image

Attach a screenshot — a PNG, JPEG, GIF, or WebP — to a message, or drop one
into the thread on its own, and the agent is shown it. That takes the
`files:read` scope, which the manifest `stratus setup` prints includes; an
app installed before it needs the scope added under **OAuth & Permissions**
and a reinstall, and until then `stratus serve` warns, naming the scope,
whenever an image arrives.

An image over 5 MB or 8000 pixels a side, the model API's limits, is sent as
Slack's own preview of it, up to 1024 pixels a side, and the agent is told it
is seeing a scaled preview. Small text in a full-screen Retina screenshot may
not survive that, so send a crop of the part that matters.

Text files are read too. Attach a Markdown plan, a CSV, a JSON file, or a
log, and its contents reach the agent with your message, up to 100 KB a
file and 200 KB a message. A larger text file, up to 10 MB, is saved under
the agent's workspace in `attachments/slack/`, and the agent is told the
path so it can read it with its file tools. A file of a kind Slack doesn't
know, such as a `.pen` design, is downloaded and read the same way when its
contents turn out to be text. A video, such as a screen recording, is
saved there too, up to 100 MB, and the agent is told its path. Its file
tools can't play a video, so the note says to use a tool that reads video
if it has one, and otherwise to say it hasn't watched it. The saved file keeps the
sender's trust label, so reading it back counts as reading what that person
sent. An agent keeps up to 256 MB, and 1,000 files, of saved attachments; past that, a new one
reaches the agent by name only and the daemon log says which directory to
clear. Nothing is deleted for you. Anything else — a PDF, a Word file, an image over 5 MB or 8000 pixels
a side that Slack made no preview of, one that would take a single message's images past 20 MB together,
a text file over 10 MB, or a video over 100 MB — reaches the
agent by name, with the reason it was not read: not a kind of file read
here, too large, not downloaded (in time, or at all), or not readable as
text or an image. It answers honestly from that note rather than as if it
had read the file, and without guessing at a cause the note does not give.
A message the agent only overheard names its files as not opened.

Files are downloaded only from Slack's own file host, `https://files.slack.com`.
A remote file, which another app added as a link to a file it hosts somewhere
else, is never fetched: Slack hands out that app's own link in place of a
Slack one, and the bot token is not sent outside Slack. The agent gets it by
name, as not downloaded, and the daemon log names the host.

Which runtimes can actually look: agents on the **Anthropic API**, an
**OpenAI-compatible** provider, or a **Claude subscription** (the Claude Code
runtime) receive the image itself. On Claude Code that is the newest
message's images: a conversation replayed after the runtime lost its own
session names older ones rather than sending them again. The **Codex**
harness takes a text prompt, so an agent on it is told an image was attached,
and what it was called, and that it cannot see it. An
OpenAI-compatible model that takes only text — most local runtimes — needs
`"vision": false` in [config](../reference/config.md), which gives it that
same note; without it the endpoint rejects the request, and keeps rejecting
every later turn of that session, because the image is stored with the
message. The image is stored with the message in the session, so a later
turn in the same thread still has it — up to 20 MB and 20 images across the
thread, newest first, and fewer when the rest of the conversation — tool
results, a long transcript — needs the room in the same request. Past
either, the oldest images are let go of: the model is told one was there,
and what it was called, and the session keeps that note in place of the
pixels. The same happens to an image the model
API refuses outright: it is dropped from the session and the turn retried
without it, so one bad file cannot fail a thread from then on.

## Getting a file back

An agent can send you a file it made, such as a chart, a PDF, or a CSV
export, with the `fs.share` tool from
[`@stratusagent/tool-fs`](../../packages/tool-fs/README.md#fsshare-sends-a-file-back).
The file is uploaded into the thread the agent is replying in (in a DM, into
the DM), as a Slack attachment, and two files land in the order the agent
shared them. What is sent is the file as it was when the agent shared it. That uses the `files:write` scope, which the manifest
`stratus setup` prints has always included.

The agent can share only a file inside its `fs` roots, never one Stratus keeps
from every agent, and only up to 50 MB; it is told why when it can't. A soul
whose `tools:` is `"*"` or covers `fs.*`, or that has no `tools:` key, has
the tool already; one that names its fs tools one by one needs `fs.share`
added. If Slack refuses an upload, the daemon log names the file and
Slack's reason.

## Adding a credential from Slack

An agent that needs a key it does not hold can ask for one in the
conversation, with the `credential.request` tool. The daemon grants it to every agent,
whatever its `tools:` says, because the form goes to an approver who
decides everything after that. The one-time link it can fall back to is a
bearer credential, so a link needs the soul to list `credential.request`
(by name, a glob, or `"*"`); a soul with no `tools:` key gets forms only,
except on a home set up before 0.14.3. Once the conversation has read
external content, the request is a gated call that your approvals posture
decides before any form goes up; see
[After an agent reads the web](./approvals.md#after-an-agent-reads-the-web).
A form looks like this:

```
Kai is asking for a credential: github.token, for Kai only.
Kai says: To open pull requests on the website repo.
[Add credential]
```

**Add credential** opens a form. Whoever submits it is checked against the
agent's approvers, the same `approvals.slackApprovers` list that decides
[approval buttons](./approvals.md), on the click and again on the
submission; anyone else in the thread is told they cannot. What the form does:

- **It stores the key add-only**, through the same rule as the
  [control API](../../packages/control-api/README.md): a name already
  stored is refused, in the form, with the `stratus credential set` command
  that replaces it, and so is a name the daemon's environment already
  supplies, since a stored one would be read first and replace it.
  Removing a key stays on the machine, and so does replacing one, except
  through a replace request (below). A request whose name
  was stored since it was made (another form for the same shared key, or
  the machine) can never be answered, so the refusal also takes its button
  down; an empty value, or a PEM key whose line breaks were lost, leaves the
  form open for another try. The field takes several lines, so a key file
  such as a PEM private key can be pasted whole, line breaks included; line
  breaks at either end of a value are dropped. Slack caps the field at 3,000
  characters, so a longer key (a 4096-bit RSA key, say) goes through
  `stratus credential set <name> < key.pem` on the machine.
- **For the agent alone, unless it asked otherwise.** The agent chooses the
  scope when it asks (`scope: "shared"` stores one key for the whole fleet,
  which other agents can use once their own souls list it),
  and the message says which before anyone clicks.
- **It grants the key to the agent that asked**, by adding the name to that
  agent's soul under `credentials:`. A shared key is still granted only to
  that one agent; others need their own soul entry. The agent can use it
  from its next reply. A soul file given to another agent while the
  request waited stores nothing: the form says so, and the agent asks again.
  A key stored whose soul could not then be written is recorded like any
  other (`credential.provided`, with the error), and the message says the
  agent cannot use it until the name is added to its soul by hand.
- **The agent carries on by itself.** Once the key is stored, the agent
  gets a turn in the conversation that asked, queued behind any turn still
  running there, that names the key (never its value), so nobody has to
  tell it the form was submitted. It runs once per request, and a refused
  answer starts nothing. A key stored but not granted gets that turn too,
  telling the agent it can't use the key yet.
- **The value never enters the conversation.** It goes from the form to
  `~/.stratus/credentials.json` and nowhere else: not the thread, the
  transcript, the model, the event stream, or the daemon log. What the log
  records is the name, the scope, and who added it.
- **Slack hears back in time.** A submission is answered within Slack's
  three-second window. When storing takes longer, the form closes first,
  and if the key then could not be added, the submitter gets a private
  message saying why.
- **Replacing a key the agent holds** (`credential.request` with
  `replace: true`, for an expiring or revoked token) puts up the same kind
  of form, titled **Replace a credential**, with the same approver checks.
  It's only asked for a key the agent already holds and is granted, always as
  a form and never a link, and only where the key is stored: the agent's own
  entry, or a shared one when the agent asked with `scope: "shared"` (that
  changes the key for every agent granted it). A key the daemon's
  environment supplies can't be replaced from here. The new value is written
  beside the old file and renamed over it, so the old key stays until the
  new one is saved, and the next command or tool call uses the new one with
  no restart.
- **A key for the agent's shell says so.** When the agent asks with `env`
  (`credential.request` with `env: "GH_TOKEN"`, for a CLI or script that
  reads its token from a variable), the message and the form both say
  "Kai's shell commands will be able to read this as `GH_TOKEN`, so Kai can
  see the value". Answering stores the value and that binding together, and
  the agent's next command has `$GH_TOKEN`, with no config edit or restart.
  See [tool-shell](../../packages/tool-shell/README.md#stored-credentials-in-the-environment).
- **Every key added or replaced from a form or a link writes an audit
  line** to `~/.stratus/credential-audit.log`: when, which name, whose store,
  added or replaced, the approver's Slack id, form or link, and the variable
  when one was bound. It holds names only, never a value.

An agent asks in the conversation it is in when that conversation's channel
can show the form, which today is Slack. For Slack that means a turn the adapter
started from a Slack message, and the form goes to that message's thread:
session metadata saying `channel: slack` is not enough, since a control API
caller can write it. The agent hears that its operator was asked
only once the form is posted. With no approver configured for it, or a post
Slack refused, or a conversation no approver can see (a direct message with
someone who is not one, or a private channel or group DM with none of them
in it), nothing is posted or left pending, and the agent is told why,
so it never says it is waiting on someone who cannot see the question.

A conversation that can't show a form at all (a pager call, a scheduled or
HTTP turn, a conversation in another channel) gets the form in Slack, where
the agent's operator already gets asks: the agent's approval channel
(`approvals.slackChannel`) when one is set, else a scheduled firing's Slack
destination, else the agent's first home channel (`homeChannels`). Never a
direct message, and never wherever session metadata points. The form adds
a line saying where it was asked from ("Asked from a pager conversation, not
here."), the same approver checks apply, and the agent is told which channel
it went to, so it can tell the person to look there. A replacement works this
way too. A Slack conversation that can show forms and refused one (the
direct message above) is not moved: the agent tells the person why.

With nowhere in Slack to put it, and where the daemon serves the control
API, the agent is handed a one-time link to a form instead, and it can ask for one directly with `via: "link"`
([Remote access](./remote-access.md#adding-a-credential-from-a-link)). A
key that is already stored, or supplied by the daemon's environment, but not
granted is not asked for either: the agent is told to have it added to its
soul. Requests live in the daemon's memory, so after a restart
the first click on an old button answers that the request is no longer
pending and takes the button down for everyone, and the agent asks again. The form uses Slack's interactivity, which the app manifest in
the [`@stratusagent/channel-slack` README](../../packages/channel-slack/README.md)
already turns on for approval buttons; no scope is added.

## Worth knowing

- **A mention that got no turn.** Every new message that names an agent,
  or is a DM to it, either starts a turn or leaves one line in the daemon
  log saying why not, such as
  `slack: ava took no turn on message 1712.5 in C123, which names it: Slack marks it message_changed, not a new message someone posted (event message, subtype message_changed, edited yes)`.
  The usual reasons are an edit (Slack sends it as a change to the old
  message, and agents answer messages, not changes), another agent's tag
  that carries only a file the agent could not open, and a bot that is not one of the agent's
  team agents (or any bot, with agent mentions off). A sender who is not a
  listed principal and an agent at its tag limit have their own lines. The
  line never carries the message's text, and comes once per message however
  many times Slack delivers it. An edit that adds a mention leaves no line
  when the agent had already seen the message it changes, answered or only
  heard. A new mention with no turn and no line most likely never reached
  that agent's app: check that the app is in the channel.
- **Tokens are gateway infrastructure secrets.** They live under
  `channels.slack.<agentId>` in `~/.stratus/credentials.json` and are never
  resolved through the agent-scoped credential allowlist — an agent must not
  be able to read the tokens of the transport carrying it.
- **Name who your agent's operator is.** Any member of the workspace can DM
  an agent or mention it, and the adapter cannot tell them from you. Until
  you list your Slack user id under `principals` in `~/.stratus/config.json`,
  the agent answers nobody in Slack: only listed principals get a turn
  (`"admit": "principals"`, the default). `stratus setup` asks for your
  member ID when you connect an agent. Member IDs belong to one workspace,
  so setup also asks when the list the agent would use, its own or
  inherited, isn't confirmed for this workspace by a bot already using it
  there (Enter keeps it), and saves a first list for this agent alone
  while another Slack agent is in a different workspace. `stratus doctor` flags
  an agent nobody is listed for. `"admit": "anyone"` in the same block opens the
  door to every workspace member, labeled `unknown`, and every fact the
  agent remembers from them carries that label. How and why is in [Who counts as the
  operator](../../packages/channel-slack/README.md#who-counts-as-the-operator)
  and [Memory](../concepts/memory.md#where-a-fact-came-from).
- **Replies are translated to Slack's markup.** Agents write Markdown; Slack
  renders mrkdwn, where bold is `*one asterisk*` and headings do not exist. The
  adapter converts on the way out, leaving code spans and fences as written —
  so a soul does not need a "you are on Slack" rule to be readable there.
  Slack has no tables either, so a Markdown pipe table becomes a code block
  with its columns lined up, or, when that is wider than 60 characters, one
  line per row with each value named by its column. The
  full list of what is converted is in the
  [`@stratusagent/channel-slack` README](../../packages/channel-slack/README.md).
  Agents are told this as well, in a line at the end of the prompt's
  "Where you are" section: links, emphasis, lists, quotes, and code show,
  ordinary Markdown with `[label](url)` links is converted, and headings and
  tables come out as bold lines and a plain-text grid. So an agent links
  what it mentions instead of guessing whether Slack can show a link. The
  same line asks it to put anything meant to be copied, such as a draft or a
  command, in one code block (pastes as plain text) or one quote (keeps its
  formatting), so it can be copied in one go.
- **Bookmarks** — a `message.read` of a channel's top level also returns the
  channel's bookmarks. It needs the `bookmarks:read` scope, which the
  manifest asks for. An app created before it should have the scope added
  under **OAuth & Permissions** and be reinstalled; until then the read
  returns the messages and tells the agent the scope is missing. Details in
  [Reading a channel](../../packages/channel-slack/README.md#reading-a-channel).
- **Reactions** — an agent that stays quiet on a message said to it that
  needs no answer (a thanks, a report) may leave one reaction on it instead:
  :+1:, :laughing:, :heart: or :tada:. Never on a message it only overheard,
  and never in place of an answer a question or request is owed. A message
  from a person that arrives while the agent is busy gets :eyes: from the
  daemon, so the sender can see it landed. Both need the
  `reactions:write` scope, which the manifest asks for. An app created before
  it should have the scope added under **OAuth & Permissions** and be
  reinstalled; until then neither reaction appears, and the daemon log says
  once that the scope is missing.
- **Images in a read** — `message.read` shows the agent the images on the
  messages it reads, at most 5 and 10 MB per read, held to the same limits
  as an image someone sends it (Slack's preview for one over 5 MB). Each
  message says which images it showed and why any other was not, so the
  agent can read fewer messages to see the rest. It uses the `files:read`
  scope the manifest already asks for. Details in
  [Reading a channel](../../packages/channel-slack/README.md#reading-a-channel).
- **Reading your own DM** — in a DM, `message.read` can read that DM's
  earlier messages and threads, so an agent can look back past what its
  session holds. Every other DM stays unreadable, whatever is approved.
  Details in [Reading a channel](../../packages/channel-slack/README.md#reading-a-channel).
- **Creating channels** — `channel.create` makes a channel with the agent's
  own app, sets its topic and purpose, and invites people (Slack user ids)
  and other agents on this host. It needs the `channels:manage` scope for
  public channels and `groups:write` for private ones. The default manifest
  leaves both out, since most agents never create channels; add them under
  **OAuth & Permissions** for the agents that should, and reinstall. Without
  them the call says which scope is missing. It is a gated tool, so it goes
  through approvals like `message.send`. Details in
  [Creating a channel](../../packages/channel-slack/README.md#creating-a-channel).
- **Joining channels and inviting people** — `channel.join` joins an
  existing public channel with the agent's own app, by its id (`C…`, from
  the channel's link). An app can never join a private channel on its own:
  a member has to invite it. `channel.invite` invites people (Slack user
  ids) and other agents on this host to a channel the app is already in.
  Join needs the `channels:join` scope; invite needs `channels:write.invites`
  for public channels and `groups:write.invites` for private ones
  (`channels:manage` and `groups:write`, the `channel.create` scopes, also
  cover inviting). The default manifest leaves them all out; add them under
  **OAuth & Permissions** for the agents that should have them, and
  reinstall. Both are gated tools. Details in
  [Joining a channel and inviting people](../../packages/channel-slack/README.md#joining-a-channel-and-inviting-people).
- **Archiving a channel** — `channel.archive` archives a channel the
  agent's **own** app created (with `channel.create`, say), by its id. It
  refuses a channel another user or app created, a direct message, a channel
  shared with another workspace or organization, and the conversation the
  agent was asked from. Slack records the app's bot user as a channel's
  creator, so ownership is per Slack app: it relies on one app per agent,
  and it refuses every channel when another agent on the host uses the same
  app. An agent can't undo an archive (Slack doesn't let bot tokens
  unarchive); messages are kept, and a person can unarchive the channel in
  Slack. It uses the `channel.create` scopes, `channels:manage` (public) and
  `groups:write` (private), so no new scope. It is a gated tool. Details in
  [Archiving a channel](../../packages/channel-slack/README.md#archiving-a-channel).
- **Approval buttons** — with [`--approvals remote`](./approvals.md), a gated
  tool call parks the turn and asks in its thread with **Allow once** /
  **Always allow** / **Deny**. Clicks are authorized by *who clicked*, never
  by who can see the message.
- Nothing answers in Slack until the daemon runs — see
  [Always on](./always-on.md).
