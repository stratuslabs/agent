# Phone calls

An agent can answer the phone. The
[`@stratusagent/plugin-vapi`](https://github.com/stratuslabs/plugins/tree/main/vapi)
plugin connects a [Vapi](https://vapi.ai) phone number to one agent. Vapi
runs the number, the speech-to-text and the voice. Every caller turn reaches
the agent as a turn of its own, in one session per call, so it answers with
its own soul, memory and tools, and it can post a summary to a channel when
the call ends.

The plugin's README is the setup reference: every setting, every secret,
the fields to fill in on Vapi, and one way to reach the listener through a
Cloudflare Tunnel. This page says what you need and what a call is like.

## What you need

- A Vapi account with a phone number. One number rings one agent.
- A public HTTPS address that reaches the daemon's machine. The plugin
  listens on `127.0.0.1:4131`, and Vapi reaches it at
  `<publicUrl>/vapi/events` and `<publicUrl>/vapi/llm/chat/completions`. A
  tunnel or a reverse proxy with HTTPS gets it there; the README walks
  through a Cloudflare Tunnel behind Cloudflare Access.
- The numbers allowed to call, in E.164 form (`+14155550123`), and a keypad
  passcode. Caller ID can be spoofed, so the allow list alone isn't
  authentication.

## Setting it up

1. Install the plugin where the daemon runs:
   `npm install -g @stratusagent/plugin-vapi`.
2. Add its block under `plugins` in the trusted config: `publicUrl`, and
   under `agents.<id>` the agent's `phoneNumberId`, `allowFrom` and
   `passcode: true`. Add `summaryTo` there for a summary after each call.
3. Store the line's secrets for that agent, in one command. Each value is
   asked for without echoing it:

   ```sh
   stratus channel set vapi --agent blair webhookSecret llmKey publicKey passcode
   ```

   Name `passcode` when the config says `passcode: true`. Add `apiKey` to
   the same command to have the daemon check the number's settings at
   start, and `accessClientId accessClientSecret` when a Cloudflare Access
   service token guards the listener. Every name you list needs a value,
   and running the command again replaces everything stored for that agent
   on `vapi`, so name every secret each time. These are the daemon's
   secrets, like Slack's tokens, and the agent can't read them (see
   [Channels](./extending.md#channels)).
4. In Vapi, add an HMAC credential with the same `webhookSecret`, then set
   the phone number's Server URL to `<publicUrl>/vapi/events` with that
   credential and leave its assistant empty. The README has the exact
   fields.
5. Restart the daemon (`stratus restart`). With `apiKey` stored, its log
   says at start whether the number sends its calls to the plugin.

## On a call

- The agent's first turn tells it that it's on a phone call: short spoken
  sentences, nothing that can't be said aloud. A link, code or a file goes
  to a text channel with `message.send`.
- Replies stream back a sentence at a time. After a few seconds of silence
  the caller hears "One moment." When a turn runs long, the caller hears
  that the agent is still working, and what it says after that is spoken
  when the turn ends.
- Saying only "stop" stops the agent's running turn and the background
  tasks it started on the call.
- Nobody can approve anything on a phone, so a tool call that needs
  approval is denied at once.
- A call cut off by a daemon restart isn't resumed. Calling back starts a
  new session.

## The summary after a call

With `summaryTo`, the agent gets one more turn when the call ends and posts
a summary there with `message.send`, written from its own session. Under
the default `open` approvals posture, that post runs without asking. Under
a posture that would ask first, nobody can approve it, so the post is
denied and the daemon's log says so. To let it post, list the summary's
channel in the agent's `approvals.channels` (see
[Channels your agents may read and post in](./approvals.md#channels-your-agents-may-read-and-post-in)).
With `approvals.externalContent: "gate"`, a call that read outside content
(a web page, a search result, an MCP reply) can't post its summary at all,
because the gate withdraws that grant too.

## What Vapi sees

Vapi hears the call: the audio, its transcription and the spoken replies
pass through it. The plugin turns off recording, packet capture and live
listening for every call it answers, and Vapi's call logs and transcript
too, unless `vapiLogs` is on. The daemon's log gets one line per call (its
id, how long it lasted, why it ended and how many caller turns it had),
never what was said. The agent's session is the record of the call.
