# @stratusagent/executor-local

Concrete local-process executor for Stratus Agent.

This package sits on top of the core executor contract and runs compatible tools through real local child processes instead of only direct in-memory function calls.

## Included

- `defineLocalCommandTool(...)` for tools that resolve to a local command invocation
- `createLocalCommandExecutor(...)` for running those tools through `child_process.spawn`
- structured stdout, stderr, exit code, timeout, and duration capture
- a per-stream output cap — 10 MB unless the executor (`maxOutputBytes` option) or the invocation (`maxOutputBytes`) says otherwise — enforced as the output is read. A stream past it keeps its first half and last half of the cap, since a long output's end is where a build says why it failed, with a note where the middle was cut naming how many bytes went; the execution carries `stdoutTruncated` / `stderrTruncated` and the count in `stdoutCutBytes` / `stderrCutBytes`. Only the last half of the cap is held while the command runs
- `redact` on the invocation: values (a secret the tool put in `env`) replaced by `[redacted]` in stdout and stderr before any result is built, failed, timed-out and aborted ones included. A cut at the cap that lands inside one of them takes what is left of it on either side too (three characters or fewer stay). Exact copies only: output that encodes or splits a value shows what it printed
- `annotateFailure(execution, context)`, asked when a command exits non-zero, for fields the tool adds to the failed result beside the execution record (a key the record already has keeps the record's value; a hook that throws, returns anything but an object, or takes more than 2 s adds nothing)
- `shownAs` on the invocation, for a tool whose `command` only wraps the one it means (a sandbox runner around a shell): results name it as their `command` and leave the wrapper's `args` out, failed, timed-out and aborted ones included. The process runs as spawned, and the execution the tool's own hooks see keeps both
- fallback to direct execution for normal in-memory tools

## Example

```ts
import { createLocalCommandExecutor, defineLocalCommandTool } from '@stratusagent/executor-local';

const echoTool = defineLocalCommandTool({
  name: 'demo.echo',
  createCommand(input) {
    return {
      command: process.execPath,
      args: ['-e', `console.log(JSON.stringify(${JSON.stringify({ text: 'hello' })}))`],
    };
  },
  parseResult(result) {
    return JSON.parse(result.stdout);
  },
});

const executor = createLocalCommandExecutor();
```
