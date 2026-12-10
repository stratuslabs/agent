## Release

<!-- Version, from what, and whether it is a patch or a minor and why.
     List every default change and contract change a host must read
     before upgrading, then the rest of what merged since the last tag. -->

## Release smoke check

<!-- Required before merge. CI runs it on macOS as the `release smoke` job
     when this PR's branch is named release-<version> (or
     <name>/release-<version>), and again on the tag before publishing.
     Link the passing run for this PR's head. If CI can't run it (no macOS
     runner for a long stretch), run it from a plain terminal on macOS, not
     from a shell that is itself sandboxed (an agent's shell.run is):

       pnpm install --frozen-lockfile
       pnpm smoke:release

     and paste the summary line and every FAIL or NOT RUN line. Exit 0 is
     the only pass. See scripts/release-smoke/README.md. -->

- CI run (or OS, Node, commit for a local run):
- Result:

## After tagging: canary

<!-- Update one host first and leave the others on the previous version.
     Run about an hour of normal work on it: Slack replies, at least one
     schedule firing, a sandboxed shell.run that uses git and gh. Update
     the next host only once that is clean. Record the outcome here or in
     a comment, with the host's `stratus --version`. -->

- Canary host and version:
- Outcome:
