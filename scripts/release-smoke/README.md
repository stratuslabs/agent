# Release smoke check

CI runs it on a GitHub-hosted macOS runner
(`.github/workflows/release-smoke.yml`) in two places:

- On a release pull request, one whose head branch is `release-<version>`
  or `<name>/release-<version>`, as the `release smoke` job.
- On the tag, in the Release workflow. Its publish job needs the check to
  pass, so the `release` environment's approval is only asked for after it
  has.

To run it yourself, on a branch from the Actions tab (**Release smoke
check**, Run workflow) or locally:

```sh
pnpm install --frozen-lockfile
pnpm smoke:release
```

It builds this checkout, packs every publishable package the way npm
would publish it (`deploy/docker/pack.mjs`), installs the tarballs into a
temporary prefix, and starts `stratus serve` against a scratch home shaped
like a real host. Then it checks:

| Check | What it would have caught |
| --- | --- |
| Every package tarball contains `LICENSE`, and an Apache-2.0 one also `NOTICE` | A package whose `files` leaves out the NOTICE, so the Apache 2.0 attribution never reaches npm |
| The daemon starts with no startup warnings, and `stratus doctor` passes | A default that leaves a host-shaped config warning or broken |
| A sandboxed `shell.run` runs a tool from the agent's `~/.stratus/integrations/<id>/toolchain/bin`, reads its git config there, and runs `node` | 0.13.0's sandbox, which denied that directory even when `readablePaths` named it, so git and gh failed in every command |
| A named credential stored with `stratus credential set` reaches the plugin tool that declares it | A break in the credential allowlist or the plugin seam |
| `schedule.every` creates a schedule, `stratus schedules` lists it, and it fires a turn | A scheduler or schedule store that no longer loads or fires |

The turns are driven over the control API by a test-only plugin in
`plugin/`: a scripted `smoke` provider that makes exactly the tool call a
message names, a `smoke.credential` tool that reports a hash of the
credential, never its value, and a `smoke.child` tool that runs a child
process for a few seconds and says whether it finished or was sent SIGTERM
(the systemd smoke test stops its unit while one runs). No model, no
network beyond the npm registry for the install, and no real secrets.
Every command runs with `HOME` set to the scratch home, so the real
`~/.stratus` is not read or written.

## Reading the result

Each check prints `PASS`, `FAIL` or `NOT RUN`, then a summary line.

- Exit `0`: every check passed.
- Exit `1`: a check failed. The daemon's output follows the failures.
- Exit `2`: nothing failed, but a check could not run. This is not a pass,
  and it fails the CI job too. The usual cause is a shell that is itself
  sandboxed, such as an agent's `shell.run`: macOS cannot start a sandbox
  inside another one. Run it from a plain terminal or in CI.

`--repo <dir>` checks another checkout, such as a tag's worktree, with this
copy of the script. A checkout with no `node_modules` gets
`pnpm install --frozen-lockfile` first. `--no-build` skips `pnpm build`.
`--keep` leaves the scratch directory behind and prints where it is.
Otherwise, at the end, it stops the daemon, waits for it to exit (killing it
after 20 seconds), and then removes the scratch directory. A directory it
still can't remove is reported and doesn't change the result, since the
checks are what the run is for.

## The background task check

`background-task.mjs` drives the same `smoke` provider through one
background task: an agent calls `agent.delegate` with `background: true` on
itself, gets a task id at once, and the task must end `completed`, with
its outcome `delivered` to that conversation and answered there exactly
once. The Docker and systemd smoke tests in CI run it
(`deploy/docker/smoke.sh`, `deploy/systemd/smoke.sh`) after copying
`plugin/` into their install for that run only. It takes the control API's
base URL and the agent id as arguments and the operator token from
`SMOKE_TOKEN`.

## The front check

`front-agent.mjs` drives an agent whose soul has a `front:` block, on the
same `smoke` provider, which answers a message holding `SMOKE_WHO` with the
model it was built for, whether the turn ran as the front, and the tools it
was offered. The block still names a model of its own, as an older build's
did, and that model must be ignored. A message in a conversation must be
answered as the front, on the agent's own model, without the tools the front
does not get; the background task it starts must run on that model with the
agent's own tools, not as the front; and the task's outcome must be answered
in the conversation by the front again. The Docker
and systemd smoke tests run it right after the background task check, on a
second agent, `front-smoke`. It takes the same arguments.

## What it does not cover

- **Slack.** It connects no channel, so it does not prove an agent admits
  its listed principals in Slack. `stratus doctor` warns when a Slack agent
  has nobody listed; the canary below covers the live path.
- **Linux.** It runs on Linux, but it needs `bwrap` for the shell check, and
  CI does not install it yet.
- **The real hosts' configs.** The scratch home has their shape, not their
  contents.

## After tagging: the canary

Update one host first and leave the others on the previous version. Run
about an hour of normal work on it: Slack replies, at least one schedule
firing, and a sandboxed `shell.run` that uses git and gh. Update the next
host only once that is clean. The release PR template
(`.github/PULL_REQUEST_TEMPLATE/release.md`) asks for both results.
