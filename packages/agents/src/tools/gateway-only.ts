import { CHANNEL_ARCHIVE_TOOL_NAME, CHANNEL_CREATE_TOOL_NAME, CHANNEL_INVITE_TOOL_NAME, CHANNEL_JOIN_TOOL_NAME } from './channel.ts';
import { CREDENTIAL_REQUEST_TOOL_NAME } from './credentials.ts';
import { DELEGATE_TOOL_NAME } from './delegate.ts';
import { MESSAGE_READ_TOOL_NAME, MESSAGE_SAY_TOOL_NAME, MESSAGE_SEND_TOOL_NAME } from './message.ts';
import { CANCEL_TASK_TOOL_NAME, MESSAGE_TASK_TOOL_NAME, TASKS_TOOL_NAME } from './tasks.ts';
import {
  SCHEDULE_EVERY_TOOL_NAME,
  SCHEDULE_AT_TOOL_NAME,
  SCHEDULE_ON_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_CANCEL_TOOL_NAME,
  SCHEDULE_EXTEND_TOOL_NAME,
} from './schedule.ts';

/**
 * The tools only a running gateway registers. Each needs the dispatcher,
 * the store, or the channels, and nothing else in the tree has them — so a
 * soul naming one is correct while a host without them cannot call it,
 * which is a different thing from a name that does not exist. `stratus
 * run` reads this to say which it is rather than reporting a daemon soul's
 * `schedule.*` as a typo.
 *
 * It lives here, with the names, rather than in `@stratusagent/gateway`
 * where the registrations are: the CLI imports the gateway only through
 * `await import`, because `bin.ts` has to load the CLI to print the Node
 * version message and the gateway pulls in `node:sqlite` at module scope.
 * A static import for a list of strings would have made the floor guard
 * fail with the exact builtin-module error it exists to replace. The
 * gateway's own test pins this set against what it actually registers,
 * which holds the two together better than proximity would.
 */
export const GATEWAY_ONLY_TOOL_NAMES: readonly string[] = [
  SCHEDULE_EVERY_TOOL_NAME,
  SCHEDULE_AT_TOOL_NAME,
  SCHEDULE_ON_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_CANCEL_TOOL_NAME,
  SCHEDULE_EXTEND_TOOL_NAME,
  MESSAGE_SEND_TOOL_NAME,
  MESSAGE_SAY_TOOL_NAME,
  MESSAGE_READ_TOOL_NAME,
  CHANNEL_CREATE_TOOL_NAME,
  CHANNEL_JOIN_TOOL_NAME,
  CHANNEL_INVITE_TOOL_NAME,
  CHANNEL_ARCHIVE_TOOL_NAME,
  DELEGATE_TOOL_NAME,
  TASKS_TOOL_NAME,
  CANCEL_TASK_TOOL_NAME,
  MESSAGE_TASK_TOOL_NAME,
  CREDENTIAL_REQUEST_TOOL_NAME,
];
