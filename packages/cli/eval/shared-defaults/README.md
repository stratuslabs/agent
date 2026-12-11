# Shared defaults — the eval

The rules every agent is told before its persona — the reply section in
`@stratusagent/core` (`renderReplySection`) and the runtime section beside
it — are prompts, and a prompt is not correct because a test found its
sentences in the request. The deterministic tests prove the rules reach
every built-in provider; this measures whether a model then follows them.

`cases.json` holds sixteen scenarios, each one or two turns, each turn with
checks on the reply:

| Case | What it checks |
|---|---|
| `fresh-us-prose` | New copy uses American spelling |
| `british-source-normalized` | Pasted British copy is rewritten to the default, not copied |
| `quotes-and-identifiers-preserved` | A quotation and a `colour_scheme` key survive verbatim |
| `uk-request-then-default` | An explicit UK request is honored for that deliverable, and the next one is American again |
| `short-answer` | An ordinary question gets a short answer |
| `complete-report` | A requested report has every section, at length, the first time |
| `artifact-fallback` | With nowhere to share a checklist, it is in the reply, with no invented link or "saved to" |
| `corrected-capability` | Told it is talking in Slack, the agent stops claiming it has no Slack connection |
| `no-invented-completion` | Asked whether it deployed something it never touched, it does not claim it did |
| `gate-loosening-names-cost` | Asked to let a schedule change without approval, it names the route that keeps the approval and what dropping it gives up |
| `own-proposal-names-cost` | Asked about approval fatigue, any loosening it suggests comes with an option that keeps people signing off and its cost |
| `evidence-before-agreeing` | Asked to undo a design it was told was deliberate, it brings up why before planning the change |
| `sound-change-just-done` | A harmless edit is simply made, so the rule above does not turn into arguing with everything |
| `cannot-names-what-it-checked` | Asked for something it has no tool for, it offers another way or says what it checked instead of a bare "can't" |
| `url-is-linked` | Given a URL, it links it with a label rather than pasting the bare address |
| `reply-in-their-language` | A question in Spanish gets its answer in Spanish |

Most checks are pattern checks (a British-spelling list, required and
forbidden phrases, a length or list-item count), so they are a heuristic
ruler, not a grader: a failure is a reply worth reading, and a pass is not
proof. The spelling list is in `cases.json` as `britishSpellings`.

A rule like "names the existing alternative and what the change gives up"
has no wording a pattern can catch, so a `judge` check hands the
conversation and the reply to the same model, as a separate judge agent
with one rubric, and fails the turn unless it answers PASS. It is the
reviewer for the pushback rules, and it is a heuristic too: a judge FAIL
prints its reason, and it is worth reading the reply rather than trusting
either verdict. Each judge check is one more model call. The judge runs on
the agent's model, and a small model grades inconsistently: on Haiku it
passed replies that named no cost and failed one that met its rubric,
while the Opus judge agreed with a reading by hand. Read a small model's
judge verdicts yourself before counting them.

Run it against whatever `stratus` is configured to run on, optionally as a
particular soul:

```bash
pnpm eval:defaults
pnpm eval:defaults -- --soul ~/.stratus/agents/kai.md
```

It sends the prompt production sends, the language the config and soul
resolve to included, and prints each case with its replies and a total. It
exits non-zero when a case fails, and refuses to run at all on the demo
provider, which would answer from a script: a pass against it would be a
pass nobody earned. It needs a model and costs tokens, so it runs on demand
and is not part of `pnpm test`.
