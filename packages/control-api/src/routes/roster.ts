import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  chosenAgentName,
  formatSoul,
  isValidAgentId,
  parseSoul,
  type ParsedSoul,
  isValidDelegateEntry,
} from '@stratusagent/agents';
import { LISTENS_MODES, isLanguageTag, isListensMode } from '@stratusagent/core';
import { RestartUnsupportedError, PauseMessageError } from '@stratusagent/gateway';
import { WhitelistUnreadableError } from '@stratusagent/permissions';
import {
  agentsDirPath,
  claimSoulFile,
  listAgentSummaries,
  loadSoulFile,
  parseProviderName,
  replaceSoulFile,
  retireSoulFile,
  withSoulFileLock,
  type AgentSummary,
} from '@stratusagent/state';

import { API_PREFIX, ApiError, optionalString, readJsonObject, requireString } from '../http.ts';
import type { Route, RouteContext } from '../routes.ts';
import { revokeEveryGrant } from './grants.ts';

/** Validate a provider name, reporting a bad one as the client's error. */
const validateProvider = (value: string, field: string): void => {
  try {
    parseProviderName(value, field);
  } catch (error) {
    // The shared parser throws a plain Error, which would surface as a 500 —
    // a value the caller typed is not a server fault.
    throw new ApiError(400, 'invalid_provider', error instanceof Error ? error.message : String(error));
  }
};

/**
 * A soul rendered with a request's fields in it. `formatSoul` refuses a
 * value it can't write on one line (a name, model or list entry holding a
 * line break), and a soul read from disk never holds one, so the refusal
 * is about a value the caller sent: the client's error, like a bad provider.
 */
const renderRequestedSoul = (soul: ParsedSoul): string => {
  try {
    return formatSoul(soul);
  } catch (error) {
    throw new ApiError(400, 'invalid_body', error instanceof Error ? error.message : String(error));
  }
};

/**
 * How strongly a summary claims its id, by the gateway's own rules.
 *
 * `listAgentSummaries` describes *files*, and two files can name one id: a
 * configured default soul shadowing a roster file. A last-write-wins map
 * would enrich a live agent with the persona, soul path, resolved runtime,
 * and flags of the file it is *not* running, so the pair is settled the way
 * `loadRoster` settles it: the configured default soul replaces whatever
 * shares its id.
 */
const idClaim = (summary: AgentSummary): number => (summary.default ? 1 : 0);

/** Summaries keyed by id, keeping the one the daemon is actually serving. */
export const summariesById = (summaries: AgentSummary[]): Map<string, AgentSummary> => {
  const byId = new Map<string, AgentSummary>();
  for (const summary of summaries) {
    const existing = byId.get(summary.id);
    if (!existing || idClaim(summary) > idClaim(existing)) {
      byId.set(summary.id, summary);
    }
  }
  return byId;
};

/** The soul file backing an agent, or a 404 naming the id. */
const soulForAgent = async (
  context: RouteContext,
  agentId: string,
): Promise<{ soul: ParsedSoul; path: string }> => {
  const summaries = await listAgentSummaries(context.env, () => {}, context.configPath);
  const summary = summaries.find((entry) => entry.id === agentId);
  if (!summary) {
    throw new ApiError(404, 'agent_not_found', `No agent with id ${agentId}.`);
  }
  if (!summary.soulPath) {
    throw new ApiError(
      409,
      'agent_not_editable',
      `${agentId} has no soul file to edit.`,
    );
  }
  return { soul: await loadSoulFile(summary.soulPath), path: summary.soulPath };
};

/**
 * An allowlist field, or a 400.
 *
 * Applied only when it happened to be an array, `{ "tools": "shell.run" }` —
 * an edit meant to *restrict* an unrestricted agent — returned 200 while
 * silently leaving every tool reachable. A permission edit that does not take
 * effect must never report success, and coercing arbitrary values with
 * `String` would write allowlist entries that match no tool at all.
 */
const allowlist = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new ApiError(400, 'invalid_allowlist', `"${field}" must be an array of strings.`);
  }
  return value as string[];
};

/**
 * A `delegates` edit, checked here rather than left to the soul round-trip:
 * an entry that is not an agent id or `*` is the client's error, and the
 * round-trip's failure would answer it as the server's.
 */
const delegatesAllowlist = (value: unknown): string[] => {
  const entries = allowlist(value, 'delegates');
  const bad = entries.find((entry) => !isValidDelegateEntry(entry));
  if (bad !== undefined) {
    throw new ApiError(
      400,
      'invalid_delegates',
      `"delegates" entry ${JSON.stringify(bad)} is not an agent id or *. Each entry names an agent on the roster, or * for any of them.`,
    );
  }
  return entries;
};

export const rosterRoutes: Route[] = [
  // ---- roster --------------------------------------------------------------
  {
    method: 'GET',
    pattern: `${API_PREFIX}/agents`,
    async handler(context) {
      // The roster the daemon is *serving*, enriched with what the files
      // say — not the other way round.
      //
      // `listAgentSummaries` reads the agents directory, so a soul dropped on
      // disk since the last reload appears in it immediately. Listing from
      // there would advertise an agent that this same API then refuses to
      // dispatch to, because the gateway has never registered the id; a
      // duplicate or unparseable file produces the same mismatch. Anything
      // this endpoint lists can be talked to.
      const summaries = await listAgentSummaries(context.env, () => {}, context.configPath);
      const byId = summariesById(summaries);
      // Activity comes from the running daemon's session store, which the
      // shared builder has no access to: the CLI's listing is about identity
      // and configuration, this one is about a daemon that is serving.
      const activity = context.gateway.store.lastActivityByAgent();

      return {
        agents: context.gateway.agents().map((agent) => {
          const summary = byId.get(agent.id);
          const seen = activity[agent.id];
          return {
            // A registered agent whose file has since moved or broken still
            // lists, from the definition the daemon is actually running.
            id: agent.id,
            name: agent.name,
            default: summary?.default ?? false,
            // Always false: every agent has a soul file. Kept for readers
            // built against the field.
            builtIn: false,
            // Omitted rather than guessed when no file backs this agent.
            // The gateway keeps dispatching from a cached soul when its file
            // is deleted or momentarily unparseable, and that soul may pin a
            // provider — so claiming `demo` here would report the wrong
            // billing for turns that are really running, at exactly the
            // moment someone is looking to find out why.
            ...(summary?.runsOn ? { runsOn: summary.runsOn } : {}),
            ...(summary?.front ? { front: summary.front } : {}),
            memories: summary?.memories ?? 0,
            ...(summary?.soulPath ? { soulPath: summary.soulPath } : {}),
            ...(summary?.provider ? { provider: summary.provider } : {}),
            ...(summary?.model ? { model: summary.model } : {}),
            ...(summary?.persona ? { persona: summary.persona } : {}),
            ...(agent.avatar ? { avatar: agent.avatar } : summary?.avatar ? { avatar: summary.avatar } : {}),
            // A timestamp and a count, never a verdict. What counts as
            // "recently active" is a rendering decision, and a daemon that
            // baked a window in would need upgrading to change it.
            ...(seen ? { lastActiveAt: seen.lastActiveAt, activeSessions: seen.activeSessions } : { activeSessions: 0 }),
          };
        }),
      };
    },
  },
  {
    method: 'GET',
    pattern: `${API_PREFIX}/agents/:id`,
    async handler(context) {
      // One agent in full, which the roster listing deliberately is not: it
      // carries `persona`, a one-line snippet for a table row. An editor that
      // saved that snippet back would truncate the real instructions to their
      // first line — so anything editing an agent reads it here first.
      const agentId = context.params.id ?? '';
      const { soul, path: soulPath } = await soulForAgent(context, agentId);
      return {
        agent: soul.agent,
        // The raw markdown, so a client offering a source view edits the same
        // bytes `PUT /agents/:id` accepts back as `soul`.
        soul: await readFile(soulPath, 'utf8'),
        soulPath,
        ...(soul.provider ? { provider: soul.provider } : {}),
        ...(soul.model ? { model: soul.model } : {}),
        ...(soul.language ? { language: soul.language } : {}),
        ...(soul.effort ? { effort: soul.effort } : {}),
      };
    },
  },
  {
    method: 'POST',
    pattern: `${API_PREFIX}/agents`,
    async handler(context) {
      const body = await readJsonObject(context.request);
      const instructions = requireString(body, 'instructions');
      // Spaces alone are no name, like an empty string: one is generated.
      const name = optionalString(body, 'name')?.trim();
      const provider = optionalString(body, 'provider');
      const model = optionalString(body, 'model');
      if (provider !== undefined) {
        // Validated through the shared parser, so the API cannot write a soul
        // the resolver would later refuse.
        validateProvider(provider, 'provider');
      }

      const notes: string[] = [];
      // Under the soul lock, so an id a delete has just freed can't be
      // claimed until that delete has taken back its schedules and grants.
      const claimed = await withSoulFileLock(() => claimSoulFile(
        context.env,
        { ...(name ? { name } : {}), instructions },
        (agent) => renderRequestedSoul({
          agent,
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        }),
        (message) => notes.push(message),
        context.configPath,
      ));

      // The new soul is dispatchable immediately: 07 creates an agent and
      // expects to talk to it without restarting the daemon.
      await context.gateway.reloadRoster();
      context.response.statusCode = 201;
      return {
        agent: claimed.agent,
        soulPath: claimed.soulPath,
        ...(notes.length > 0 ? { notes } : {}),
      };
    },
  },
  {
    method: 'PUT',
    pattern: `${API_PREFIX}/agents/:id`,
    async handler(context) {
      const agentId = context.params.id ?? '';
      const body = await readJsonObject(context.request);
      // Read, edited, and written under the soul lock `grantSoulCredential`
      // shares, so a credential granted from Slack while this edit is in
      // flight is not written over by a version read before it landed.
      const written = await withSoulFileLock(async () => {
        const { soul: current, path: soulPath } = await soulForAgent(context, agentId);

        const raw = optionalString(body, 'soul');
        let next: ParsedSoul;
        if (raw !== undefined) {
          // A raw edit still round-trips through the parser: the app offers a
          // markdown view, and a soul the daemon cannot read must be refused
          // here rather than discovered on the next dispatch.
          try {
            next = parseSoul(raw, { seed: soulPath });
          } catch (error) {
            throw new ApiError(400, 'invalid_soul', `That soul does not parse: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          const provider = optionalString(body, 'provider');
          const model = optionalString(body, 'model');
          // Like a pin: an empty string clears it back to the default, an
          // absent key leaves it alone, and anything but a mode is refused.
          const listens = optionalString(body, 'listens');
          if (listens !== undefined && listens.length > 0 && !isListensMode(listens)) {
            throw new ApiError(
              400,
              'invalid_listens',
              `listens must be one of ${LISTENS_MODES.join(', ')}, not ${JSON.stringify(listens)}.`,
            );
          }
          if (provider !== undefined && provider.length > 0) {
            validateProvider(provider, 'provider');
          }
          // A rename is written trimmed. A blank one is refused, not taken
          // as "generate one": the soul would read back with a name nobody
          // chose, and an absent key already keeps the current name.
          const requestedName = optionalString(body, 'name');
          let name: string | undefined;
          if (requestedName !== undefined) {
            try {
              name = chosenAgentName(requestedName);
            } catch (error) {
              throw new ApiError(400, 'invalid_body', error instanceof Error ? error.message : String(error));
            }
          }
          // The same shape as a pin: absent keeps the soul's, an empty string
          // clears it back to the config's or the default, and only a tag is
          // written. Rebuilt from fields, a soul that lost this key would move
          // the agent onto another language with nobody having asked.
          const language = optionalString(body, 'language');
          if (language !== undefined && language.length > 0 && !isLanguageTag(language)) {
            throw new ApiError(
              400,
              'invalid_language',
              `language must be a language tag like en-US or en-GB, not ${JSON.stringify(language)}.`,
            );
          }
          // Cleared by an empty string, which the spread below cannot do: a
          // key the current definition carries has to be taken off it.
          const { listens: _kept, ...currentAgent } = current.agent;
          // Everything else the soul holds is carried whole and only what
          // this edit names changes. Rebuilt from a list of keys instead, the
          // soul lost each key added after the list: its effort pin, and its
          // front: block, which turned a front back into a full-tools turn.
          const { provider: _provider, model: _model, language: _language, ...kept } = current;
          next = {
            ...kept,
            agent: {
              ...(listens === undefined ? current.agent : currentAgent),
              ...(name !== undefined ? { name } : {}),
              ...(optionalString(body, 'instructions') !== undefined
                ? { instructions: optionalString(body, 'instructions') as string }
                : {}),
              ...(body.tools !== undefined ? { tools: allowlist(body.tools, 'tools') } : {}),
              ...(body.skills !== undefined ? { skills: allowlist(body.skills, 'skills') } : {}),
              ...(body.credentials !== undefined ? { credentials: allowlist(body.credentials, 'credentials') } : {}),
              ...(body.delegates !== undefined ? { delegates: delegatesAllowlist(body.delegates) } : {}),
              ...(isListensMode(listens) ? { listens } : {}),
            },
            // An empty string clears a pin; an absent key leaves it alone.
            ...(provider === undefined ? (current.provider ? { provider: current.provider } : {}) : (provider ? { provider } : {})),
            ...(model === undefined ? (current.model ? { model: current.model } : {}) : (model ? { model } : {})),
            ...(language === undefined
              ? (current.language ? { language: current.language } : {})
              : (language ? { language } : {})),
          };
        }

        if (next.agent.id !== agentId) {
          // An id is the key for sessions, memory, and credentials. Letting an
          // edit change it would not rename an agent — it would hand this
          // agent's history to a different identity.
          throw new ApiError(
            409,
            'agent_id_immutable',
            `That soul declares id ${next.agent.id}, not ${agentId}. Ids key sessions, memory, and credentials, so they cannot be edited in place.`,
          );
        }
        if (!isValidAgentId(next.agent.id)) {
          throw new ApiError(400, 'invalid_agent_id', `${next.agent.id} is not a usable agent id.`);
        }

        // A raw edit writes the bytes it was given.
        //
        // `formatSoul` canonicalizes — frontmatter order, quoting, list layout,
        // trailing whitespace — so reserializing a source edit hands back a
        // file the author did not write, and silently discards an edit that was
        // only formatting. It has already been through `parseSoul` above, which
        // is the check that matters; there is nothing left for a round-trip to
        // prove about text that came in as text.
        //
        // A field edit still renders, and still round-trips before it lands:
        // `formatSoul` is the inverse of `parseSoul`, and the only honest way
        // to promise that is to perform it. A soul that survives the write but
        // not the next read is an agent that vanishes on restart.
        let rendered: string;
        if (raw !== undefined) {
          rendered = raw;
        } else {
          rendered = renderRequestedSoul(next);
          try {
            parseSoul(rendered, { seed: soulPath });
          } catch (error) {
            throw new ApiError(500, 'soul_round_trip_failed', `Refusing to write a soul that will not parse back: ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        // Replaced, never rewritten in place: a dispatch reading the soul
        // meanwhile, or a write that fails partway, must not get half of it.
        await replaceSoulFile(soulPath, rendered);
        return { next, soulPath };
      });
      await context.gateway.reloadRoster();
      return { agent: written.next.agent, soulPath: written.soulPath };
    },
  },
  {
    method: 'DELETE',
    pattern: `${API_PREFIX}/agents/:id`,
    async handler(context) {
      const agentId = context.params.id ?? '';
      // Its schedules would fail at every firing with no agent to run, so
      // they go; a cancel also revokes the destination grant on the row.
      const cancelSchedules = (): string[] => context.gateway.schedules()
        .filter((record) => record.agentId === agentId)
        .map((record) => record.id)
        .filter((id) => context.gateway.cancelSchedule(id));
      // And its standing grants: a new agent later given this id must ask
      // again, not inherit what this one was allowed. An unreadable grant
      // file already honors no grant, and the soul can't move back from
      // here, so that is said rather than thrown.
      const revokeGrants = async (): Promise<{ revoked: number; note?: string }> => {
        if (!context.grants) {
          return { revoked: 0 };
        }
        try {
          return { revoked: await revokeEveryGrant(context.grants, agentId) };
        } catch (error) {
          if (!(error instanceof WhitelistUnreadableError)) {
            throw error;
          }
          return { revoked: 0, note: error.message };
        }
      };
      // Under the soul lock, like an edit: a field edit already in flight
      // would otherwise write the soul back after it had moved aside. The
      // schedules and grants go under it too, because creating an agent
      // takes the same lock: a new agent given this id can't appear until
      // they're gone, so the cleanup never reaches it.
      let mayHaveMoved = false;
      let failure: unknown;
      let first: { soulMovedTo: string; schedulesCancelled: string[]; grants: { revoked: number; note?: string } } | undefined;
      try {
        first = await withSoulFileLock(async () => {
          const summaries = await listAgentSummaries(context.env, () => {}, context.configPath);
          const summary = summariesById(summaries).get(agentId);
          if (!summary || !context.gateway.agents().some((agent) => agent.id === agentId)) {
            throw new ApiError(404, 'agent_not_found', `No agent with id ${agentId}.`);
          }
          if (!summary.soulPath) {
            throw new ApiError(409, 'agent_not_removable', `${agentId} has no soul file to delete.`);
          }
          // The config names this soul (`soul`), so the daemon would refuse
          // to start without it. The fix is in the config, not here.
          if (summary.default) {
            throw new ApiError(
              409,
              'agent_not_removable',
              `${agentId} is the default agent your config names (its soul setting points at ${summary.soulPath}). Point the config at another soul, or remove that setting, then delete it.`,
            );
          }
          // Only a soul on the roster's own directory: anything else is a
          // file this daemon was pointed at, not one it owns.
          if (path.resolve(path.dirname(summary.soulPath)) !== path.resolve(agentsDirPath(context.env))) {
            throw new ApiError(409, 'agent_not_removable', `${agentId}'s soul is ${summary.soulPath}, outside the agents directory, so it isn't this daemon's to move.`);
          }
          // A running turn, or one parked on an approval, belongs to somebody.
          // Stop or answer it first; deleting under it would leave the person
          // waiting on an agent that no longer exists.
          const active = context.gateway.store.lastActivityByAgent()[agentId]?.activeSessions ?? 0;
          if (active > 0) {
            throw new ApiError(
              409,
              'agent_busy',
              `${agentId} has ${active} conversation${active === 1 ? '' : 's'} running or waiting on an approval. Stop ${active === 1 ? 'it' : 'them'} or answer the approval, then delete it.`,
            );
          }
          // From here the soul may have moved even if a step throws (the
          // archive can land and the link's removal fail), so the reload and
          // the second cleanup below run whatever happens. Both are harmless
          // if it never moved: the agent is still on the roster then.
          mayHaveMoved = true;
          // Moved aside, never deleted: putting it back restores the agent.
          const soulMovedTo = await retireSoulFile(context.env, summary.soulPath, agentId);
          return { soulMovedTo, schedulesCancelled: cancelSchedules(), grants: await revokeGrants() };
        });
      } catch (error) {
        if (!mayHaveMoved) {
          throw error;
        }
        failure = error;
      }
      // Off the roster and out of every channel, so it stops answering at
      // once: from here a dispatch to it is refused, and nothing new can be
      // made for it (a schedule checks the roster right before it's written).
      await context.gateway.reloadRosterAndChannels();
      // A turn that started between the busy check and that reload was
      // refused by neither. It ran on with the soul it had cached, and may
      // have made a schedule, or a grant through an "Always allow", after
      // the cleanup above. So it's stopped, and the cleanup runs once more
      // now that nothing can add to it: also after a failed step above, so
      // that can't leave a racing turn running. Under the lock, so no new
      // agent takes the id meanwhile; and not at all if the id is on the
      // roster (a new agent claimed it, or the soul never moved), because
      // then what runs under it is its own.
      let late: { schedulesCancelled: string[]; grants: { revoked: number; note?: string } } | undefined;
      try {
        late = await withSoulFileLock(async () => {
          if (context.gateway.agents().some((agent) => agent.id === agentId)) {
            return undefined;
          }
          for (const row of context.gateway.store.list(agentId)) {
            if (row.status === 'running' || row.status === 'pending_approval') {
              context.gateway.abortTurns(row.id, `${agentId} was deleted.`);
            }
          }
          return { schedulesCancelled: cancelSchedules(), grants: await revokeGrants() };
        });
      } catch (error) {
        // The first failure is the one to report; this one followed it.
        if (failure === undefined) {
          throw error;
        }
      }
      if (failure !== undefined || first === undefined) {
        throw failure;
      }
      const grantsNote = first.grants.note ?? late?.grants.note;
      return {
        agentId,
        soulMovedTo: first.soulMovedTo,
        schedulesCancelled: [...first.schedulesCancelled, ...(late?.schedulesCancelled ?? [])],
        ...(context.grants && grantsNote === undefined ? { grantsRevoked: first.grants.revoked + (late?.grants.revoked ?? 0) } : {}),
        ...(grantsNote !== undefined ? { grantsNote } : {}),
      };
    },
  },
  {
    method: 'POST',
    pattern: `${API_PREFIX}/roster/reload`,
    async handler(context) {
      const { agents, channels } = await context.gateway.reloadRosterAndChannels();
      return {
        agents: agents.map((agent) => ({ id: agent.id, name: agent.name })),
        // What each channel that can reload did: a secret stored for one
        // that `reloaded` is live now, and any other kind waits for a restart.
        channels,
      };
    },
  },
  {
    method: 'POST',
    pattern: `${API_PREFIX}/skills/reload`,
    async handler(context) {
      try {
        return { skills: await context.gateway.reloadSkills() };
      } catch (error) {
        // The daemon is fine and still serving the previous set; what is
        // wrong is a file on disk, which the message names. Not a 500,
        // which every client reads as the daemon being broken.
        throw new ApiError(422, 'skills_reload_refused', error instanceof Error ? error.message : String(error));
      }
    },
  },
  // ---- intake ---------------------------------------------------------------
  {
    method: 'GET',
    pattern: `${API_PREFIX}/intake`,
    async handler(context) {
      return context.gateway.intake();
    },
  },
  {
    method: 'PUT',
    pattern: `${API_PREFIX}/intake`,
    async handler(context) {
      const body = await readJsonObject(context.request);
      if (typeof body.paused !== 'boolean') {
        throw new ApiError(400, 'invalid_body', '"paused" must be true or false.');
      }
      const message = optionalString(body, 'message');
      if (!body.paused) {
        if (message !== undefined) {
          throw new ApiError(400, 'invalid_body', '"message" applies only when pausing.');
        }
        return context.gateway.resumeIntake();
      }
      try {
        return await context.gateway.pauseIntake(message !== undefined ? { message } : {});
      } catch (error) {
        // Only the message is the caller's fault. A pause that could not be
        // written down (a full disk, a read-only home) is the daemon's, and
        // stays a 500 so a caller can tell the two apart.
        if (error instanceof PauseMessageError) {
          throw new ApiError(400, 'invalid_body', error.message);
        }
        throw error;
      }
    },
  },
  {
    method: 'POST',
    pattern: `${API_PREFIX}/promote`,
    async handler(context) {
      try {
        await context.gateway.promote();
      } catch (error) {
        throw new ApiError(409, 'not_promotable', error instanceof Error ? error.message : String(error));
      }
      return { held: context.gateway.held() };
    },
  },
  {
    method: 'POST',
    pattern: `${API_PREFIX}/restart`,
    async handler(context) {
      const body = await readJsonObject(context.request);
      const reason = optionalString(body, 'reason');
      const drainTimeoutMs = body.drainTimeoutMs;
      if (drainTimeoutMs !== undefined && (typeof drainTimeoutMs !== 'number' || !Number.isInteger(drainTimeoutMs) || drainTimeoutMs < 0)) {
        throw new ApiError(400, 'invalid_body', '"drainTimeoutMs" must be a non-negative whole number of milliseconds when present.');
      }
      if (body.stop !== undefined && typeof body.stop !== 'boolean') {
        throw new ApiError(400, 'invalid_body', '"stop" must be true or false when present.');
      }
      const stop = body.stop === true;
      // Before anything is announced: a refused restart leaves the daemon
      // serving, where one refused after the drain leaves nothing serving.
      // Not for a stop, which starts no replacement to refuse the config:
      // its caller starts the daemon again and answers for that start.
      if (!stop) {
        try {
          await context.gateway.checkRestart();
        } catch (error) {
          throw new ApiError(409, 'not_restartable', error instanceof Error ? error.message : String(error));
        }
      }
      let status;
      try {
        status = context.gateway.restart({
          ...(reason !== undefined ? { reason } : {}),
          ...(typeof drainTimeoutMs === 'number' ? { drainTimeoutMs } : {}),
          ...(stop ? { stop: true } : {}),
        });
      } catch (error) {
        if (error instanceof RestartUnsupportedError) {
          throw new ApiError(501, 'restart_unsupported', error.message);
        }
        throw new ApiError(409, 'not_restartable', error instanceof Error ? error.message : String(error));
      }
      // Accepted, not done: the drain runs after this response leaves, and
      // this connection is one of the things it closes.
      context.response.statusCode = 202;
      // `stop` in the status is the answer a caller asking to stop checks:
      // a restart already under way reports its own terms, without it.
      return status.stop === true ? { stopping: true, ...status } : { restarting: true, ...status };
    },
  },
];
