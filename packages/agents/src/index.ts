// The package's one public surface: every export below is re-exported by
// name from the module that owns it. What an agent *is* — its identity,
// its soul file, its skills — sits at the top level; `tools/` holds the
// tool factories an agent is given (memory, delegation, schedules,
// message.send), each with the tool names it owns.

export {
  AVATAR_STYLE,
  generateAgentName,
  generateAvatarTheme,
  AGENT_ID_PATTERN,
  MAX_AGENT_ID_LENGTH,
  isValidAgentId,
  isValidDelegateEntry,
  MAX_SESSION_ID_LENGTH,
  isValidSessionId,
  agentIdWithSuffix,
  chosenAgentName,
} from './identity.ts';

export { type DefineAgentInput, defineAgent } from './define.ts';

export {
  isDelegateAllowed,
  type ParsedSoul,
  type ParseSoulOptions,
  type SoulFront,
  FRONT_TASK_TOOLS,
  DEFAULT_FRONT_TOOLS,
  FRONT_MAX_STEPS,
  frontToolEntries,
  parseSoul,
  formatSoul,
} from './soul.ts';

export {
  SKILL_ID_PATTERN,
  SKILL_ID_MAX_LENGTH,
  isValidSkillId,
  isLoadableSkillId,
  SKILL_ID_RULE,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_COMPATIBILITY_MAX_LENGTH,
  type ParsedSkillDocument,
  parseSkillDocument,
  type ValidateSkillDocumentOptions,
  type SkillValidation,
  validateSkillDocument,
  type LazySkillInput,
  createLazySkill,
} from './skills.ts';

export {
  type ScheduleDestination,
  canonicalDestination,
  sameConversation,
  type ScheduleCadence,
  type ScheduleRecord,
  parseInterval,
  parseCronExpression,
  nextFireAfter,
  isSchedulableSlot,
  planScheduleExtension,
  describeCadence,
  SCHEDULE_ID_METADATA_KEY,
  SCHEDULED_TURN_METADATA_KEY,
  type ScheduleCreateInput,
  type SchedulerHandle,
  describeSchedule,
} from './schedules.ts';

export {
  type InboundEvent,
  type EventFilter,
  type QuietHours,
  DEFAULT_EVENT_MAX_PER_HOUR,
  parseEventFilter,
  matchesEventFilter,
  parseQuietHours,
  isWithinQuietHours,
} from './events.ts';

export {
  type AgentRouteRule,
  type AgentRouter,
  createAgentRouter,
  createAgentTeam,
} from './router.ts';

export {
  MEMORY_TOOL_NAME,
  createRememberTool,
  RECALL_TOOL_NAME,
  createRecallTool,
  FORGET_TOOL_NAME,
  createForgetTool,
  PIN_TOOL_NAME,
  createPinTool,
  rememberInput,
  type MemoryToolOptions,
} from './tools/memory.ts';

export {
  createMemoryPassTools,
  type MemoryPassToolOptions,
  type MemoryPassToolState,
  type MemoryPassWrite,
} from './tools/memory-pass.ts';

export {
  DELEGATE_TOOL_NAME,
  DELEGATED_BY_METADATA_KEY,
  ROOT_SESSION_ID_METADATA_KEY,
  DELEGATION_DEPTH_METADATA_KEY,
  DELEGATED_SESSION_ID_MARKER,
  DEFAULT_MAX_DELEGATION_DEPTH,
  TASK_ID_METADATA_KEY,
  isDelegatedSession,
  delegatingSessionIdOf,
  outstandingDelegationFor,
  withoutDelegation,
  type DelegateDispatch,
  type DelegateBackgroundStart,
  type DelegateBackgroundStarted,
  type DelegateToolOptions,
  createDelegateTool,
} from './tools/delegate.ts';

export {
  TASKS_TOOL_NAME,
  CANCEL_TASK_TOOL_NAME,
  MESSAGE_TASK_TOOL_NAME,
  createTaskTools,
  type TaskCancelAnswer,
  type TaskMessageAnswer,
  type TaskMessageInput,
  type TaskSummary,
  type TaskToolsHost,
} from './tools/tasks.ts';

export {
  SCHEDULE_EVERY_TOOL_NAME,
  SCHEDULE_AT_TOOL_NAME,
  SCHEDULE_ON_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_CANCEL_TOOL_NAME,
  SCHEDULE_EXTEND_TOOL_NAME,
  createScheduleTools,
} from './tools/schedule.ts';

export {
  MESSAGE_SEND_TOOL_NAME,
  type OutboundMessenger,
  createMessageSendTool,
  MESSAGE_SAY_TOOL_NAME,
  MESSAGE_SAY_MAX_LENGTH,
  type ConversationSayer,
  createMessageSayTool,
  type DefaultThreadResolver,
  type ReportDestinationResolver,
  reportsToHint,
  MESSAGE_READ_TOOL_NAME,
  MESSAGE_READ_MAX_LIMIT,
  MESSAGE_READ_BOOKMARK_BUDGET,
  MESSAGE_READ_IMAGE_BYTES,
  MESSAGE_READ_MAX_IMAGES,
  MESSAGE_READ_TEXT_BUDGET,
  type ConversationReader,
  type ConversationReadRefusal,
  createMessageReadTool,
  directMessageReadRefusal,
} from './tools/message.ts';

export {
  CHANNEL_ARCHIVE_TOOL_NAME,
  CHANNEL_CREATE_TOOL_NAME,
  CHANNEL_INVITE_TOOL_NAME,
  CHANNEL_JOIN_TOOL_NAME,
  type ConversationArchiveRefusal,
  type ConversationArchiver,
  type ConversationCreator,
  type ConversationInviter,
  type ConversationJoiner,
  createChannelArchiveTool,
  createChannelCreateTool,
  createChannelInviteTool,
  createChannelJoinTool,
} from './tools/channel.ts';

export {
  CREDENTIAL_REQUEST_TOOL_NAME,
  type CredentialRequester,
  createCredentialRequestTool,
} from './tools/credentials.ts';
export {
  COMMAND_OPTION_VARIABLES,
  GIT_REPOSITORY_VARIABLES,
  SHELL_STARTUP_VARIABLES,
  credentialVariableProblem,
} from './credential-env.ts';
export { GATEWAY_ONLY_TOOL_NAMES } from './tools/gateway-only.ts';
export { loadStratusSkill, STRATUS_SKILL_PATH } from './builtin-skills.ts';
