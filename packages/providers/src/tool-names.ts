// The one rule for the names Stratus tools travel under outside the kernel.
//
// OpenAI function names and MCP tool names both have to match
// ^[a-zA-Z0-9_-]{1,64}$, so a kernel name like "demo.echo" is flattened on the
// way out and translated back when the model calls it. The request adapters
// (chat completions, Responses) and the harness bridges (Claude Code, Codex)
// all name tools here, so the same tool has the same name whichever way the
// model is reached, and two tools that flatten alike are told apart the same
// way everywhere.
import type { ToolDescriptor } from '@stratusagent/core';

export interface OpenAICompatibleToolNameMapping {
  toWire: Map<string, string>;
  fromWire: Map<string, string>;
}

export const sanitizeOpenAICompatibleToolName = (name: string): string => {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return sanitized.length > 0 ? sanitized : 'tool';
};

/**
 * Each tool's wire name, both ways. A name that flattens to one already
 * taken gets `_2`, `_3` and so on, in the order the tools are listed, so a
 * caller that wants stable names hands them over in a fixed order. A name
 * listed twice keeps its first wire name.
 */
export const createOpenAICompatibleToolNameMapping = (
  tools: readonly ToolDescriptor[] | undefined,
): OpenAICompatibleToolNameMapping => {
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();

  for (const tool of tools ?? []) {
    if (toWire.has(tool.name)) {
      continue;
    }

    const base = sanitizeOpenAICompatibleToolName(tool.name);
    let wireName = base;
    for (let suffix = 2; fromWire.has(wireName); suffix += 1) {
      wireName = `${base.slice(0, 60)}_${suffix}`;
    }

    toWire.set(tool.name, wireName);
    fromWire.set(wireName, tool.name);
  }

  return { toWire, fromWire };
};

export const toWireToolName = (name: string, mapping: OpenAICompatibleToolNameMapping): string =>
  mapping.toWire.get(name) ?? sanitizeOpenAICompatibleToolName(name);
