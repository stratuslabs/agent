import {
  newerStateMessage,
  readStateStamp,
  drainSharedMemory,
  runStateMigrations,
  describeStateBackup,
  type StateBackup,
  STATE_SCHEMA_VERSION,
  redactProviderReplayState,
} from '@stratusagent/state';
import { RunAbortedError } from '@stratusagent/core';
import { defaultPosture, unflaggedApprovals } from './trusted-config.ts';
import { runAgentNew } from './commands/agent-new.ts';
import { runAgents } from './commands/agents.ts';
import { runChat } from './commands/chat.ts';
import { runCredential } from './commands/credential.ts';
import { runChannel } from './commands/channel.ts';
import { runSignIn } from './commands/signin.ts';
import { runDashboard } from './commands/dashboard.ts';
import { runDoctor } from './commands/doctor.ts';
import { runGrants } from './commands/grants.ts';
import { runPeople } from './commands/people.ts';
import { runHealth } from './commands/health.ts';
import { runEvents } from './commands/events.ts';
import { runLogs } from './commands/logs.ts';
import { runMemory } from './commands/memory.ts';
import { runPlugins } from './commands/plugins.ts';
import { runRestart } from './commands/restart.ts';
import { runSchedules } from './commands/schedules.ts';
import { runServe } from './commands/serve.ts';
import { runService } from './commands/service.ts';
import { runSessionRollover } from './commands/session.ts';
import { runSessions } from './commands/sessions.ts';
import { runSetup } from './commands/setup.ts';
import { runSkillAdd, runSkillValidate, runSkillReload, runSkills } from './commands/skills.ts';
import { runTasks } from './commands/tasks.ts';
import { runTemplateAdd } from './commands/template.ts';
import { runUpdate } from './commands/update.ts';
import type { CliStreams, CliEnvironment } from './environment.ts';
import { HELP_TEXT, commandHelp, helpTopic, usagePointer } from './help.ts';
import { interruptedExitCode, stopTurnOnInterrupt } from './interrupt.ts';
import { jsonRecordStreams, wantsJsonLog } from './logs.ts';
import { writeError, writeLine, writeWarning, readPromptFromStdin } from './io.ts';
import { CLI_VERSION } from './npm.ts';
import { parseCommand, defaultApprovalMode, memoryCommandWritesState } from './parse.ts';
import {
  noAgentToRun,
  resolveRuntimeConfig,
  warnOnCredentialOverride,
  warnOnUntrustedConfig,
  warnOnSkippedConfig,
  runSingleLoop,
  printSessionSummary,
  formatRuntimeBanner,
} from './runtime.ts';

export interface CliRunOptions {
  argv: string[];
  streams?: CliStreams;
  env?: CliEnvironment;
}

export const runCli = async ({ argv, streams: given = process, env = {} }: CliRunOptions): Promise<number> => {
  // Chosen before anything can write — see `jsonRecordStreams`.
  const jsonLog = wantsJsonLog(argv);
  const streams = jsonLog ? jsonRecordStreams(given) : given;
  // True only while argv is parsed. The help answers a mistake in how the
  // command was typed, so it follows an error only the parser threw: a
  // command that fails after parsing (a turn at its provider, a provider
  // package that is not installed, a daemon that does not answer) was typed
  // fine, and its error already says what failed.
  let parsingArguments = false;
  try {
    const resolvedEnv = argv.includes('--stdin') && env.stdin === undefined
      ? {
          ...env,
          stdin: await readPromptFromStdin(env.stdinStream ?? process.stdin),
        }
      : env;

    parsingArguments = true;
    const command = parseCommand(argv, resolvedEnv);
    parsingArguments = false;

    if (command.command === 'help') {
      // `stratus doctor --help` and `stratus help doctor` both mean the
      // doctor's part; `stratus --help` and a bare `stratus`, all of it.
      const topic = helpTopic(argv[0] === 'help' ? argv.slice(1) : argv);
      writeLine(streams.stdout, topic === undefined ? HELP_TEXT : commandHelp(topic));
      return 0;
    }

    // Above the migration check below, like help: reporting which build
    // this is must not depend on the state it would migrate.
    if (command.command === 'version') {
      writeLine(streams.stdout, `stratus ${CLI_VERSION}`);
      return 0;
    }

    // Above the migrations too. A probe is run every few seconds for the
    // life of a deployment by whatever supervises the daemon, and it asks
    // the running process a question over HTTP — the home's format is the
    // daemon's business, and a liveness check must not be the thing that
    // advances it (or fails because it could not).
    if (command.command === 'health') {
      return await runHealth(command, streams, resolvedEnv);
    }
    // Likewise only a question over HTTP to the running daemon.
    if (command.command === 'events') {
      return await runEvents(command, streams, resolvedEnv);
    }

    // Migrations run on first use of a newer build — every command, every
    // install path — not only via `stratus update`: state that migrates
    // only sometimes is worse than state that never migrates, because the
    // two populations diverge silently. `update` is excluded because it
    // owns the migration step at its own place in the upgrade sequence
    // (after the service stop and the package upgrade), and `--check` has
    // to be able to report what is pending rather than having just done it.
    if (command.command !== 'update') {
      const stamp = await readStateStamp(resolvedEnv);
      const writesState = command.command === 'serve'
        || command.command === 'setup'
        || command.command === 'chat'
        || command.command === 'run'
        || command.command === 'skill-add'
        || command.command === 'template-add'
        || command.command === 'dashboard'
        || (command.command === 'credential' && command.action !== 'list')
        || (command.command === 'signin' && command.action !== 'list')
        || (command.command === 'channel' && command.action !== 'list')
        || (command.command === 'schedules' && command.action === 'cancel')
        || (command.command === 'memory' && memoryCommandWritesState(command.action))
        || command.command === 'session'
        || (command.command === 'service' && (command.action === 'install' || command.action === 'start'));
      if (stamp.schemaVersion > STATE_SCHEMA_VERSION) {
        // Anything that writes under ~/.stratus refuses, not only the
        // daemon: a downgraded build's setup, chat, or run can discard
        // fields and invariants the newer format relies on — the exact
        // hazard the stamp exists to close. Read-only commands warn and
        // continue, because reading logs or the roster is how someone
        // diagnoses their way OUT of this state; so do `service stop`,
        // `status`, and `uninstall`, for the same reason. (`agent new`
        // only prints an identity — it writes nothing.)
        if (writesState) {
          writeLine(streams.stderr, newerStateMessage(stamp.schemaVersion));
          writeLine(streams.stderr, `Refusing \`stratus ${command.command}\` — it writes state the newer format owns. Read-only commands (logs, agents, doctor, service status/stop) still work.`);
          return 1;
        }
        writeWarning(streams.stderr, newerStateMessage(stamp.schemaVersion));
      } else {
        try {
          const onBackup = (backup: StateBackup): void => writeLine(streams.stderr, describeStateBackup(backup));
          for (const migration of await runStateMigrations(resolvedEnv, { onBackup })) {
            if (migration.detail !== undefined) {
              writeLine(streams.stderr, `state migration ${migration.id}: ${migration.detail}`);
            }
          }
          // Here rather than in the registry, and on every command rather
          // than once: the shared memory file is append-only and a daemon
          // of the older build can recreate it after any single pass, so
          // folding it into the agents' own files is a drain that keeps
          // converging, not a migration that records itself as done. See
          // `drainSharedMemory`. Silent when there is nothing there, which
          // is every run on a home that has finished upgrading.
          const drained = await drainSharedMemory(resolvedEnv);
          if (drained !== undefined) {
            writeLine(streams.stderr, `shared memory drained: ${drained}`);
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          // A command that writes state must not run on a home whose stamp
          // could not be written: the labels it would persist are what the
          // stamp protects, and a stamp still reading the old schema lets a
          // downgraded build in afterwards to read an `external` fact as
          // ordinary memory — the exact hole the stamp closes. A read-only
          // command warns and continues, because reading is how someone
          // diagnoses their way out; silence here is how the migrated and
          // unmigrated populations diverge.
          if (writesState) {
            writeLine(streams.stderr, `State migration failed (${reason}).`);
            writeLine(streams.stderr, `Refusing \`stratus ${command.command}\` — it writes state the migration stamps. Fix ~/.stratus (is state.json writable?) or run \`stratus update\`; read-only commands (logs, agents, doctor, memory list, service status/stop) still work.`);
            return 1;
          }
          writeLine(streams.stderr, `Warning: state migration failed (${reason}). Continuing on unmigrated state — \`stratus update\` retries it.`);
        }
      }
    }

    // Every handler is awaited, never bare-returned: a bare `return
    // promise` inside try/catch settles the async function before the
    // catch can see it, so a command that fails at runtime — a gateway
    // that cannot open its store, a missing credential — would escape as
    // a raw rejection instead of the error line and exit code below.
    if (command.command === 'agent-new') {
      return await runAgentNew(command, streams, resolvedEnv);
    }

    if (command.command === 'agents') {
      return await runAgents(command, streams, resolvedEnv);
    }

    if (command.command === 'template-add') {
      return await runTemplateAdd(command, streams, resolvedEnv);
    }

    if (command.command === 'skill-add') {
      return await runSkillAdd(command, streams, resolvedEnv);
    }

    if (command.command === 'skill-validate') {
      return await runSkillValidate(command, streams, resolvedEnv);
    }

    if (command.command === 'skills') {
      return await runSkills(command, streams, resolvedEnv);
    }

    if (command.command === 'plugins') {
      return await runPlugins(command, streams, resolvedEnv);
    }

    if (command.command === 'credential') {
      return await runCredential(command, streams, resolvedEnv);
    }

    if (command.command === 'signin') {
      return await runSignIn(command, streams, resolvedEnv);
    }

    if (command.command === 'channel') {
      return await runChannel(command, streams, resolvedEnv);
    }

    if (command.command === 'skill-reload') {
      return await runSkillReload(command, streams, resolvedEnv);
    }

    if (command.command === 'restart') {
      return await runRestart(command, streams, resolvedEnv);
    }

    if (command.command === 'schedules') {
      return await runSchedules(command, streams, resolvedEnv);
    }

    if (command.command === 'grants') {
      return await runGrants(command, streams, resolvedEnv);
    }

    if (command.command === 'people') {
      return await runPeople(command, streams, resolvedEnv);
    }

    if (command.command === 'memory') {
      return await runMemory(command, streams, resolvedEnv);
    }

    if (command.command === 'session') {
      return await runSessionRollover(command, streams, resolvedEnv);
    }

    if (command.command === 'sessions') {
      return await runSessions(command, streams, resolvedEnv);
    }

    if (command.command === 'tasks') {
      return await runTasks(command, streams, resolvedEnv);
    }

    if (command.command === 'doctor') {
      return await runDoctor(command, streams, resolvedEnv);
    }

    if (command.command === 'logs') {
      return await runLogs(command, streams, resolvedEnv);
    }

    if (command.command === 'service') {
      return await runService(command, streams, resolvedEnv);
    }

    if (command.command === 'update') {
      return await runUpdate(command, streams, resolvedEnv);
    }

    if (command.command === 'chat') {
      return await runChat(command, streams, resolvedEnv);
    }

    if (command.command === 'setup') {
      return await runSetup(command, streams, resolvedEnv);
    }

    if (command.command === 'dashboard') {
      return await runDashboard(command, streams, resolvedEnv);
    }

    if (command.command === 'serve') {
      return await runServe(command, streams, resolvedEnv);
    }

    await warnOnSkippedConfig(command, resolvedEnv, streams);
    const runtime = await resolveRuntimeConfig(command, resolvedEnv);
    warnOnUntrustedConfig(runtime, streams);
    if (runtime.soul === undefined) {
      writeError(streams.stderr, await noAgentToRun(resolvedEnv));
      return 1;
    }
    await warnOnCredentialOverride(runtime, streams, resolvedEnv);

    // Watched from the turn's start: before it, Ctrl+C ends the CLI as it
    // always has, since nothing the agent started is running yet.
    const stop = new AbortController();
    let stoppedBy: NodeJS.Signals | undefined;
    let release = (): void => {};
    const session = await runSingleLoop(command.prompt, streams, {
      events: command.events && command.format === 'text',
      runtime,
      onReady: () => {
        // Once the runtime is built: a provider or plugin refused while it
        // is built would otherwise follow a line saying the run had started.
        if (command.format === 'text') {
          writeLine(streams.stdout, formatRuntimeBanner(runtime));
        }
        ({ release } = stopTurnOnInterrupt(stop, (signal) => {
          stoppedBy = signal;
          writeLine(streams.stderr, 'Stopping the turn… (Ctrl+C again quits now)');
        }));
      },
      // `--stdin` has already read the terminal, so nothing could take a
      // y/N there — what the parser refuses for an explicit `ask`.
      // Unflagged, the trusted config's posture decides: open runs gated
      // tools without asking (and says nothing, since the operator chose
      // it); guarded keeps the terminal's y/N.
      ...(command.approvals !== undefined
        ? { approvals: command.approvals }
        : unflaggedApprovals(
          await defaultPosture(resolvedEnv, command.configPath, runtime.soul.agent.id),
          defaultApprovalMode(resolvedEnv, argv.includes('--stdin')),
        )),
      ...(command.maxTurns !== undefined ? { maxTurns: command.maxTurns } : {}),
      ...(command.configPath ? { configPath: command.configPath } : {}),
      env: resolvedEnv,
      signal: stop.signal,
    }).catch((error: unknown) => {
      if (stoppedBy !== undefined && error instanceof RunAbortedError) {
        return undefined;
      }
      throw error;
    }).finally(() => release());
    if (session === undefined) {
      writeLine(streams.stderr, 'Stopped.');
      return interruptedExitCode(stoppedBy ?? 'SIGINT');
    }

    if (command.format === 'json') {
      writeLine(streams.stdout, JSON.stringify({
        provider: runtime.provider,
        // Replay state (Claude's raw thinking turns) stays in the stored
        // session but never in user-facing output.
        session: redactProviderReplayState(session),
      }, null, 2));
      return 0;
    }

    printSessionSummary(session, streams);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (parsingArguments) {
      // As the parser wrote it: its messages end in what was typed or in
      // the usage to type next (`Unknown option: --bogus`, `Try: stratus
      // skills`), and a full stop there would read as part of either.
      writeLine(streams.stderr, `Error: ${message}`);
    } else {
      writeError(streams.stderr, message);
    }
    // One line pointing at the help, not the help itself: four hundred
    // lines under the error scroll the error off the screen, and the
    // person who mistyped `doctor` wants the doctor's options, not every
    // command's. Not under a log shipper, where the error is the record.
    if (parsingArguments && !jsonLog) {
      writeLine(streams.stderr, usagePointer(argv));
    }
    return 1;
  }
};
