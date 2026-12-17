// The package's one public surface: every export below is re-exported by
// name from the module that owns it. The rules other packages are told to
// reuse rather than re-derive each have one home here — `runtime.ts` for
// `resolveRuntimeConfig`, `served.ts` for `applySoulPins` and
// `servedRuntimes`, `provider-names.ts` for what a provider is called and
// which environment variable holds its key.

/** The providers this package builds itself — the kernel's list, re-exported from where callers were told to find it. */
export { BUILTIN_PROVIDER_NAMES, type BuiltinProviderName } from '@stratusagent/core';

/**
 * The names a trusted config's `executor` / `memoryStore` key means the
 * built-ins by, and what an operator writes to reset one explicitly after
 * trying a plugin's. The kernel's constants, re-exported from where
 * callers were told to find them.
 */
export { BUILTIN_EXECUTOR_NAME, BUILTIN_MEMORY_STORE_NAME } from '@stratusagent/core';

export { syncDirectory, writeFileSynced } from './durable-write.ts';
export {
  CHATGPT_PLAN_SCOPE,
  CHATGPT_SIGN_IN_LOCK_WAIT_MS,
  type ChatGPTSignInFile,
  type ChatGPTSignInLocation,
  chatgptSignInLocation,
  chatgptSignInStatus,
  describeChatGPTSignIn,
  type ChatGPTSignInSummary,
  createChatGPTSignInFile,
  hasChatGPTSignIn,
  openChatGPTSignInFile,
} from './chatgpt-sign-in.ts';
export { createFileMemoryStore, createShardedFileMemoryStore, type FileMemoryStoreOptions } from './memory.ts';
export {
  MEMORY_PASSES_FILENAME,
  MEMORY_SHADOW_FILENAME,
  agentMemoryPassesFileIn,
  agentMemoryShadowFileIn,
  createMemoryPassLedger,
  createMemoryShadowFile,
  memoryPassActivations,
  memoryPassEntries,
  memoryPassMessageCounts,
  memoryPassOpenClaims,
  memoryPassTidyClaimed,
  memoryPassSettleRecord,
  memoryPassSummaries,
  memoryPassWatermark,
  memoryShadowEntriesOf,
  undoMemoryPass,
  type MemoryPassActivation,
  type MemoryPassClaim,
  type MemoryPassEnd,
  type MemoryPassLedger,
  type MemoryPassLedgerOptions,
  type MemoryPassRecord,
  type MemoryPassSlice,
  type MemoryPassSummary,
  type MemoryShadowEntry,
  type MemoryShadowFile,
} from './memory-passes.ts';
export {
  applyPerAgentWorkspaces,
  repairWorkspacesIfPending,
  surveyLegacyWorkspaces,
  workspaceRepairPending,
  type LegacyWorkspaceState,
} from './migrations/workspaces.ts';

export {
  AGENTS_DIR_ENV,
  AGENTS_FOLDER_RECORD,
  AGENTS_HOME_MARKER,
  VISIBLE_SOUL_FILENAME,
  claimAgentsHome,
  planAgentsHome,
  type AgentsHomePlan,
  type MovedHomeLink,
  resolveAgentsHome,
  REMOVED_AGENTS_DIRNAME,
  retireSoulFile,
  surfaceAgentsHome,
  visibleAgentDirIn,
  visibleSoulPathIn,
  visibleWorkspacePathIn,
  writeNewSoulFile,
} from './agents-home.ts';

export {
  type StateEnvironment,
  readProcessEnv,
  readWorkingDirectory,
  readHomeDirectory,
  readNonEmptyString,
} from './environment.ts';

export {
  DEFAULT_CONFIG_FILENAME,
  stratusHomePath,
  globalConfigPath,
  logsDirPath,
  backupsDirPath,
  credentialsPath,
  credentialAuditPath,
  chatgptSignInPath,
  chatgptSignInLockPath,
  agentsDirPath,
  legacyMemoryFilePath,
  legacyMemoryFileIn,
  legacySessionDbPath,
  legacySessionDbIn,
  legacyWorkspacesDirPath,
  legacyWorkspacesDirIn,
  legacyAgentWorkspaceIn,
  skillsDirPath,
  agentWorkspacePath,
  agentWorkspaceIn,
  agentStateDirPath,
  agentStateDirIn,
  pluginStateDirPath,
  agentsDirIn,
  agentSessionDbPath,
  agentSessionDbIn,
  agentMemoryFilePath,
  agentMemoryFileIn,
  fleetDbPath,
  fleetDbIn,
  assertPathSafeAgentId,
  foldedAgentId,
  gatewayTokenPath,
  intakeStatePath,
  promotedVersionPath,
  gatewayInfoPath,
  grantsLockPath,
  homeLockPath,
  updateLockPath,
} from './paths.ts';

export {
  claimFileLock,
  fileLockHeld,
  FileLockHeldError,
  type FileLock,
  GRANTS_LOCK_WAIT_MS,
  grantReadSerializer,
  grantWriteSerializer,
} from './file-lock.ts';

export {
  REGISTERED_PROVIDER_PREFIX,
  type RegisteredProviderName,
  type StratusProviderName,
  isBuiltinProviderName,
  isRegisteredProviderName,
  registeredProviderNameOf,
  CREDENTIAL_PROVIDER_NAMES,
  type CredentialProviderName,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_CHATGPT_MODEL,
  DEFAULT_OPENAI_MODEL,
  defaultModelFor,
  withoutTrailingSlashes,
  parseProviderName,
  defaultApiKeyEnvName,
} from './provider-names.ts';

/** Whether an optional package is on disk before Node is asked, since Node 24+ remembers a miss; see the module. */
export { packageOnDisk, packageResolvable } from './package-on-disk.ts';

export {
  type AgentApprovalConfig,
  MAX_APPROVAL_TIMEOUT_MS,
  type ApprovalsConfig,
  type ExternalContentApprovals,
  type ApprovalPosture,
  type ReviewApprovalConfig,
  type AgentPrincipalsConfig,
  type PrincipalsAdmit,
  type PrincipalsConfig,
  type AgentSlackConfig,
  type SlackConfig,
  type SlackReplyMode,
  type ApiConfig,
  type EventsConfig,
  type EventSourceConfig,
  type EventSourceVerify,
  type PluginConfigBlock,
  type PluginsConfig,
  type StratusConfigFile,
  type TasksConfig,
  type FallbackRuntime,
  type IgnoredUntrustedConfig,
  type RuntimeConfig,
  type SignedInRuntimeConfig,
  isSignedInRuntime,
  runtimeKeyValues,
  type RuntimeSelection,
} from './config.ts';

export {
  type StoredCredential,
  type CredentialsFile,
  loadCredentials,
  saveCredentials,
  type AgentSignInProviderName,
  type AgentSignIns,
  loadAgentSignIns,
  hasAgentSignInEntry,
  saveAgentSignIn,
  removeAgentSignIn,
  type SlackChannelCredential,
  type ChannelCredentials,
  loadChannelCredentials,
  saveChannelCredentials,
  loadChannelTransportSecrets,
  listChannelKinds,
  saveChannelTransportSecrets,
  removeChannelTransportSecrets,
  CHANNEL_KIND_PATTERN,
  type NamedCredentials,
  loadNamedCredentials,
  saveNamedCredentials,
  CREDENTIAL_NAME_PATTERN,
  withCredentialsFileLock,
  NamedCredentialExistsError,
  addNamedCredential,
  appendCredentialAudit,
  replaceNamedCredential,
  NamedCredentialMissingError,
  type NamedCredentialSource,
  namedCredentialSource,
  resolveDaemonCredential,
  createFileCredentialResolver,
  credentialValuesFor,
  storedSecretValues,
  type CredentialEnvBindings,
  type CredentialEnvBinding,
  loadCredentialEnvBindings,
  bindCredentialEnv,
  unbindCredentialEnv,
  removeNamedCredential,
} from './credentials.ts';

export { quoteShellArg } from './shell.ts';

export {
  migrateLegacyMemory,
  STATE_SCHEMA_VERSION,
  stateFilePath,
  type StateStamp,
  type StateMigration,
  STATE_MIGRATIONS,
  readStateStamp,
  mergeStateStamp,
  newerStateMessage,
  assertStateCompatible,
  pendingStateMigrations,
  type StateMigrationRunOptions,
  type StateMigrationOutcome,
  type AppliedStateMigration,
  runStateMigrations,
  PREDATES_SAFE_TOOLS_FACT,
  unlistedToolsFor,
} from './migrations/index.ts';

export { type StateBackup, backUpStateBeforeMigrating, describeStateBackup } from './state-backup.ts';

export {
  drainSharedMemory,
  hasBracketedLegacyState,
  hasBracketedLegacyStateIn,
  legacyStateHeld,
  legacyStateHeldIn,
} from './migrations/layout.ts';

export {
  ConfigFileError,
  type IgnoredConfigKey,
  ignoredConfigKeys,
  loadConfigFile,
  parseConfigText,
  bindsLoopback,
  type HostLookup,
  isLoopbackAddress,
  normalizePublicUrl,
  validateConfigFile,
  resolveAgentApprovals,
  resolveAgentPrincipals,
  resolveAgentSlack,
  saveConfigFile,
} from './config-file.ts';

export {
  type ResolvedConfigLocation,
  type ConfigDiscovery,
  type SkippedConfigFile,
  type SelectedConfigFile,
  selectedConfigFile,
  discoverConfigLocation,
  resolveConfigLocation,
  discoverActiveConfig,
  type TrustedConfigBlock,
  readTrustedConfigBlock,
  trustedConfigError,
  readGlobalConfigBlock,
} from './config-location.ts';

export {
  LEGACY_DEFAULT_AGENT_ID,
  stratusPersona,
  EVERY_TOOL,
  resolveSoulPath,
  resolveSoul,
  resolveConfiguredSoul,
  soulLocation,
  loadSoulFile,
  grantSoulCredential,
  replaceSoulFile,
  withSoulFileLock,
  type RosterEntry,
  DuplicateAgentIdError,
  loadRosterSouls,
} from './souls.ts';

export {
  type OperatorSkillInfo,
  type LoadOperatorSkillsOptions,
  loadOperatorSkills,
  type SkillInstallCandidate,
  type SkillInstallSkip,
  type SkillInstallWarning,
  type ValidateSkillDirectoryOptions,
  type SkillDirectoryValidation,
  validateSkillDirectory,
  type InstallSkillsOptions,
  type DiscoverSkillsOptions,
  type InstallSkillsResult,
  discoverSkillsInDirectory,
  installSkillsFromDirectory,
} from './skills.ts';

export {
  apiKeyEnvNameFor,
  resolveEnvApiKey,
  ignoredUntrustedConfigKeys,
  discoverIgnoredUntrustedConfig,
  resolveRuntimeConfig,
  NoProviderConfiguredError,
  signedInProviders,
  languageFor,
} from './runtime.ts';

export {
  createDemoTool,
  createDemoProvider,
  DEMO_TOOL_NAME,
  toolsForRuntime,
  FALLBACK_ACTIVE_METADATA_KEY,
  PROVIDER_STATE_METADATA_KEYS,
  redactProviderReplayState,
  createFallbackWrappedProvider,
  describeServingModel,
  type RegisteredProviders,
  createRuntimeProvider,
  runsOnHarness,
  describeRuntimeEffort,
  runtimeAtEffort,
  providerPackagesUsedBy,
  PROVIDER_PACKAGE_NAMES,
  type ProviderPackage,
  CHATGPT_SIGN_IN_TIMEOUT_MS,
  listChatGPTSignInModels,
  runChatGPTSignIn,
  runChatGPTSignOut,
  type ChatGPTSignInRequest,
  type ChatGPTModelChoice,
  type ChatGPTSignInResult,
  type ChatGPTSignOutResult,
} from './provider-runtime.ts';

export {
  type SoulPinContext,
  applySoulPins,
  type ServedRuntime,
  servedRuntimes,
} from './served.ts';

export {
  KNOWN_CLAUDE_MODELS,
  KNOWN_CODEX_MODELS,
  type ProviderKeyVerdict,
  verifyProviderKey,
  type ProviderModelVerdict,
  probeProviderModel,
  type CatalogModel,
  type ModelCatalogSelection,
  collectAvailableModels,
} from './models.ts';

export { withLegacyDefaultMemories, createHomeMemoryStore } from './home-memory.ts';
export {
  declaredAgentIds,
  claimSoulFile,
  personaSnippet,
  type AgentSummary,
  listAgentSummaries,
} from './roster.ts';

/**
 * The rule that an agent's state directory is never a symlink, re-exported
 * from `@stratusagent/permissions`, which owns it. `gateway` depends on this
 * package and not on that one, and a second spelling of the check is exactly
 * what the one home exists to prevent.
 */
export {
  assertDerivedStatePath,
  assertDerivedStatePathSync,
  linkedDerivedComponent,
  linkedDerivedComponentMessage,
  linkedDerivedComponentSync,
  isSymlinkedStatePath,
  isSymlinkedStatePathSync,
  symlinkedStateDirectoryMessage,
  symlinkedStateFileMessage,
} from '@stratusagent/permissions';

export { createAgentWorkspaces } from './workspaces.ts';
export { createPluginStateDirectories } from './plugin-state.ts';
export { createHostProtectedPaths } from './protected-paths.ts';
