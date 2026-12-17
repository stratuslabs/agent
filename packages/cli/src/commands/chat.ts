import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { escapeControlCharacters, RunAbortedError, type Session } from '@stratusagent/core';
import { defaultPosture, unflaggedApprovals } from '../trusted-config.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { formatEvent } from '../events.ts';
import { interruptedExitCode, STOP_SIGNALS, stopTurnOnInterrupt } from '../interrupt.ts';
import { escapeControlCharactersKeepingLines, writeError, writeLine } from '../io.ts';
import { defaultApprovalMode, type ParsedChatCommand } from '../parse.ts';
import { stratusHeaderLines } from '../prompter.ts';
import { noAgentToRun, resolveRuntimeConfig, warnOnCredentialOverride, warnOnSkippedConfig, warnOnUntrustedConfig, createAgentRuntime } from '../runtime.ts';

const lastAssistantReply = (session: Session): string => {
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index];
    if (message && message.role === 'assistant' && message.content.trim().length > 0) {
      return message.content;
    }
  }
  return '(no reply)';
};

const CHAT_HELP = [
  '  /help   show this',
  '  /exit   leave the chat (Ctrl+C and Ctrl+D work too)',
  'Everything else is a message to your agent. The conversation persists',
  'across turns, and facts they remember stick forever. A pasted block is',
  'one message: paste it, then press Enter to send it.',
].join('\n');

export const runChat = async (
  command: ParsedChatCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  await warnOnSkippedConfig(command.configPath ? { configPath: command.configPath } : {}, env, streams);
  const runtime = await resolveRuntimeConfig({
    command: 'run',
    prompt: '',
    format: 'text',
    events: false,
    ...(command.approvals ? { approvals: command.approvals } : {}),
    ...(command.provider ? { provider: command.provider } : {}),
    ...(command.model ? { model: command.model } : {}),
    ...(command.baseUrl ? { baseUrl: command.baseUrl } : {}),
    ...(command.soul ? { soul: command.soul } : {}),
    ...(command.configPath ? { configPath: command.configPath } : {}),
  }, env);
  warnOnUntrustedConfig(runtime, streams);
  if (runtime.soul === undefined) {
    writeError(streams.stderr, await noAgentToRun(env));
    return 1;
  }
  const soul = runtime.soul;
  await warnOnCredentialOverride(runtime, streams, env);

  // Interactive means a terminal: piped input, and an injected stream that
  // isn't one, never get prompts, ANSI styling, or a terminal readline
  // wired to a stream that can't take it. Asked of the stream itself, as
  // `credential set` does, so a test can stand in for the terminal.
  const input = env.stdinStream ?? process.stdin;
  const interactive = env.setupInput === undefined
    && (input as { isTTY?: boolean }).isTTY === true;
  // Styling is for eyes: piped transcripts stay plain text.
  const bold = (text: string): string => (interactive ? `\u001b[1m${text}\u001b[0m` : text);
  const dim = (text: string): string => (interactive ? `\u001b[2m${text}\u001b[0m` : text);

  const rl = interactive
    ? createInterface({
        input,
        output: streams.stdout as unknown as NodeJS.WritableStream,
        prompt: '\u001b[36myou ›\u001b[0m ',
        terminal: true,
      })
    : createInterface({ input, terminal: false });
  // One reader owns stdin. Every line lands in this queue, and whoever is
  // waiting — the chat loop, or an approval question mid-turn — takes the
  // next one. A second readline would race for the same bytes, and
  // rl.question cannot be used while the interface is being iterated.
  const lineQueue: string[] = [];
  let inputClosed = false;
  let pendingApproval: ((answer: string) => void) | undefined;
  let notifyLine: (() => void) | undefined;
  // The prompt is drawn only at a terminal, and only while its input is
  // open. Ctrl+D closes the input (at an approval question, mid-turn, or
  // before the first prompt), and readline throws when asked to draw on a
  // closed input. A closed input ends the chat instead, once the lines
  // already sent have run, as the end of piped input does.
  const promptAgain = (): void => {
    if (interactive && !inputClosed) {
      rl.prompt();
    }
  };
  // A paste is one message. readline ends a line at every newline, and a
  // terminal sends a pasted block as one burst with a newline between its
  // lines, so read line by line a paste became one turn per line, and a
  // pasted line could answer an approval question the person never saw.
  // With bracketed paste on, the terminal marks where a paste starts and
  // ends (readline names the markers), the lines inside are held here,
  // and they go out together with the line the person ends with Enter. A
  // terminal without bracketed paste sends no markers, and reads as before.
  let pasting = false;
  let pasted: string[] | undefined;
  const onKeypress = (_sequence: string | undefined, key: { name?: string } | undefined): void => {
    if (key?.name === 'paste-start') {
      pasting = true;
    } else if (key?.name === 'paste-end') {
      pasting = false;
      // A paste that ended with its own newline leaves the cursor on an
      // empty line with no prompt, which reads as sent. Between turns,
      // say it isn't yet, and put the prompt back for what comes next.
      if (pasted !== undefined && rl.line === '' && notifyLine !== undefined) {
        const count = pasted.length;
        writeLine(streams.stdout, dim(`  (${count} pasted line${count === 1 ? '' : 's'} · Enter sends ${count === 1 ? 'it' : 'them'}, or type more first)`));
        promptAgain();
      }
    }
  };
  if (interactive) {
    input.on('keypress', onKeypress);
  }
  rl.on('line', (rawLine) => {
    if (pasting) {
      (pasted ??= []).push(rawLine);
      return;
    }
    if (pasted !== undefined) {
      // Never an approval answer: what was pasted is a message.
      lineQueue.push([...pasted, rawLine].join('\n'));
      pasted = undefined;
      notifyLine?.();
      return;
    }
    if (pendingApproval) {
      const resolve = pendingApproval;
      pendingApproval = undefined;
      resolve(rawLine);
      return;
    }
    lineQueue.push(rawLine);
    notifyLine?.();
  });
  rl.on('close', () => {
    inputClosed = true;
    if (pendingApproval) {
      const resolve = pendingApproval;
      pendingApproval = undefined;
      resolve('');
    }
    notifyLine?.();
  });

  const nextLine = (): Promise<string | undefined> => {
    if (lineQueue.length > 0) {
      return Promise.resolve(lineQueue.shift());
    }
    if (inputClosed) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      notifyLine = () => {
        notifyLine = undefined;
        resolve(lineQueue.shift());
      };
    });
  };

  // At a terminal, an approval is answered by the next line typed after
  // it is asked. A line already queued was sent before the question was
  // on screen, while the turn ran: it was meant for the agent, and it
  // stays queued for its own turn rather than answering a question the
  // person had not seen (a no that also lost the message, or a `y` that
  // approved a call nobody read). Piped input has nobody reading the
  // questions, and gives its answers in order, so there the next queued
  // line is the answer. A closed stream denies instead of hanging.
  const askApproval = (prompt: string): Promise<string> => {
    streams.stderr.write(prompt);
    if (!interactive && lineQueue.length > 0) {
      return Promise.resolve(lineQueue.shift()!);
    }
    if (inputClosed) {
      return Promise.resolve('');
    }
    return new Promise((resolve) => {
      pendingApproval = resolve;
    });
  };

  const { runner, agent, metadata, runtimeContext, disposePlugins } = await createAgentRuntime(streams, {
    runtime,
    ...(command.approvals !== undefined
      ? { approvals: command.approvals }
      : unflaggedApprovals(
        await defaultPosture(env, command.configPath, soul.agent.id),
        defaultApprovalMode(env),
      )),
    askApproval,
    ...(command.maxTurns !== undefined ? { maxTurns: command.maxTurns } : {}),
    ...(command.configPath ? { configPath: command.configPath } : {}),
    env,
    onEvent: (event) => {
      if (command.events) {
        const line = formatEvent(event);
        if (line) {
          writeLine(streams.stdout, dim(line));
        }
        return;
      }
      // Quiet by default — just a whisper when the agent reaches for a tool.
      if (event.type === 'tool.called') {
        writeLine(streams.stdout, dim(`  · using ${event.call.toolName}`));
      } else if (event.type === 'tool.denied') {
        writeLine(streams.stdout, dim(`  · ${event.call.toolName} denied`));
      }
    },
  });

  const modelLine = runtime.provider === 'demo'
    ? 'demo (offline)'
    : `${runtime.provider} · ${runtime.model ?? 'default model'}`;

  if (interactive) {
    streams.stdout.write('\u001b[2J\u001b[H');
    for (const line of stratusHeaderLines()) {
      writeLine(streams.stdout, line);
    }
    writeLine(streams.stdout);
    writeLine(streams.stdout, `Chatting with ${bold(agent.name)} — ${modelLine}.`);
    writeLine(streams.stdout, dim('The conversation persists across turns. /exit to leave, /help for more.'));
    writeLine(streams.stdout);
  }

  // Ctrl+C between turns closes the chat gracefully. Mid-turn it stops the
  // turn, its tools included, and then leaves (`stopTurnOnInterrupt`).
  let interruptTurn: ((signal: NodeJS.Signals) => void) | undefined;
  let stoppedBy: NodeJS.Signals | undefined;
  rl.on('SIGINT', () => {
    if (interruptTurn !== undefined) {
      interruptTurn('SIGINT');
      return;
    }
    rl.close();
  });

  // A stop signal between turns (a service manager's SIGTERM, a closed
  // terminal's hangup, a Ctrl+C that comes as a signal, not a key) ends the
  // chat the way /exit does, so its plugins are put down and a browser the
  // agent opened closes with it. Left to the default action, the chat would
  // die on the spot and leave the browser running. A second one quits at
  // once. Mid-turn the turn's own watcher takes it.
  const stopBetweenTurns = (signal: NodeJS.Signals): void => {
    if (interruptTurn !== undefined) {
      return;
    }
    if (stoppedBy !== undefined) {
      process.exit(interruptedExitCode(signal));
    }
    stoppedBy = signal;
    rl.close();
  };
  for (const signal of STOP_SIGNALS) {
    process.on(signal, stopBetweenTurns);
  }
  // Bracketed paste on for the chat, off when it ends. A chat ended by a
  // second Ctrl+C or another stop leaves through process.exit, so the exit
  // hook turns it off then too: left on, the shell that gets the terminal
  // back would be handed the markers with every paste.
  const pasteModeOff = (): void => {
    streams.stdout.write('\u001b[?2004l');
  };
  try {
    if (interactive) {
      streams.stdout.write('\u001b[?2004h');
      process.on('exit', pasteModeOff);
    }
    // One session for the whole sitting: the first message starts it, every
    // later message resumes it — the same plumbing a channel will use to
    // keep a thread alive.
    let sessionId: string | undefined;

    promptAgain();
    for (;;) {
      const rawLine = await nextLine();
      // A stop between turns closed the input; lines already queued from
      // piped input stay unsent.
      if (rawLine === undefined || stoppedBy !== undefined) {
        break;
      }
      const line = rawLine.trim();
      if (line.length === 0) {
        promptAgain();
        continue;
      }
      if (line === '/exit' || line === '/quit' || line === 'exit' || line === 'quit') {
        break;
      }
      if (line === '/help') {
        writeLine(streams.stdout, CHAT_HELP);
        promptAgain();
        continue;
      }

      if (!interactive) {
        writeLine(streams.stdout, `you › ${line}`);
      }
      const stop = new AbortController();
      const watch = stopTurnOnInterrupt(stop, (signal) => {
        stoppedBy = signal;
        writeLine(streams.stdout);
        writeLine(streams.stdout, dim('Interrupted. Stopping the turn… (Ctrl+C again quits now)'));
        // A question waiting on a line would hold the stop: no answer is a no.
        if (pendingApproval) {
          const resolve = pendingApproval;
          pendingApproval = undefined;
          resolve('');
        }
      });
      interruptTurn = watch.interrupt;
      try {
        let session: Session;
        if (sessionId === undefined) {
          const id = randomUUID();
          sessionId = id;
          session = await runner.run({ sessionId: id, agent, userMessage: line, metadata, runtime: runtimeContext, signal: stop.signal });
        } else {
          session = await runner.resume({ sessionId, userMessage: line, runtime: runtimeContext, signal: stop.signal });
        }
        writeLine(streams.stdout, `${bold(`${escapeControlCharacters(agent.name)} ›`)} ${escapeControlCharactersKeepingLines(lastAssistantReply(session))}`);
      } catch (error) {
        if (!(stoppedBy !== undefined && error instanceof RunAbortedError)) {
          writeError(streams.stderr, error instanceof Error ? error.message : String(error));
          writeLine(streams.stdout, dim('(that turn failed — the conversation is still here, try again)'));
        }
      } finally {
        interruptTurn = undefined;
        watch.release();
      }
      if (stoppedBy !== undefined) {
        break;
      }
      writeLine(streams.stdout);
      promptAgain();
    }
    rl.close();
    // A chat that held a browser open for an hour still has to put it down.
    await disposePlugins();

    if (stoppedBy !== undefined) {
      return interruptedExitCode(stoppedBy);
    }
    if (interactive) {
      writeLine(streams.stdout, dim(`Bye — ${agent.name} keeps what they remembered.`));
    }
    return 0;
  } finally {
    // Only once the plugins are put down: a signal in between would end
    // the process by the default action with them still up.
    for (const signal of STOP_SIGNALS) {
      process.off(signal, stopBetweenTurns);
    }
    if (interactive) {
      process.off('exit', pasteModeOff);
      pasteModeOff();
      input.off('keypress', onKeypress);
    }
  }
};
