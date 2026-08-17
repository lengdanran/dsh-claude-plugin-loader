/**
 * Pure Claude-to-harness conversions: slash-command template rendering,
 * `.mcp.json` server mapping, and command-definition construction. Every
 * function here is total over its validated inputs and free of cordis
 * effects, so the mapping rules are testable in isolation.
 * @module @deepseek-ai/dsh-claude-plugin-loader/mapping
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import type { Config as McpClientConfig } from '@deepseek-ai/dsh-mcp-client'
import type { ClaudeCommandFile } from './manifest.ts'

/** Placeholder Claude Code substitutes with the plugin's root directory. */
const CLAUDE_PLUGIN_ROOT = '${CLAUDE_PLUGIN_ROOT}'

/**
 * Substitute `${CLAUDE_PLUGIN_ROOT}` occurrences in one string.
 * @param value - template string.
 * @param pluginRoot - the plugin's absolute root directory.
 * @returns the substituted string.
 */
function substitute(value: string, pluginRoot: string): string {
  return value.replaceAll(CLAUDE_PLUGIN_ROOT, pluginRoot)
}

/**
 * Render a command body for one invocation, matching Claude Code's argument
 * rules: `$ARGUMENTS` receives the full input, positional `$1`…`$9` receive
 * whitespace-split arguments (missing ones become the empty string), and a
 * body referencing neither appends the input when non-empty.
 * @param body - prompt template.
 * @param rawInput - exact text following the command name, separator whitespace included.
 * @param pluginRoot - the plugin's absolute root directory.
 * @returns the rendered prompt text.
 */
export function renderCommandBody(body: string, rawInput: string, pluginRoot: string): string {
  const input = rawInput.trim()
  let rendered: string
  if (body.includes('$ARGUMENTS')) {
    rendered = body.replaceAll('$ARGUMENTS', input)
  } else if (/\$[1-9](?!\d)/u.test(body)) {
    const positionals = input === '' ? [] : input.split(/\s+/u)
    rendered = body.replace(/\$([1-9])(?!\d)/gu, (_match, digit: string) => positionals[Number(digit) - 1] ?? '')
  } else if (input !== '') {
    rendered = `${body.trimEnd()} ${input}`
  } else {
    rendered = body
  }
  return rendered.includes(CLAUDE_PLUGIN_ROOT) ? substitute(rendered, pluginRoot) : rendered
}

/**
 * Derive a valid MCP `serverName` namespace from a plugin name and server key.
 * The name is lowercased, restricted to `[a-z0-9_-]`, collapsed, truncated to
 * 32 characters, and must not come out empty.
 * @param pluginName - the plugin's manifest name.
 * @param serverKey - the server's key in `.mcp.json`.
 * @returns the sanitized server name.
 */
export function sanitizeMcpServerName(pluginName: string, serverKey: string): string {
  const sanitized = `${pluginName}-${serverKey}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  if (sanitized === '') {
    throw new Error(`could not derive an MCP server name from plugin "${pluginName}" and server key "${serverKey}"`)
  }
  return sanitized
}

/** Outcome of mapping one `.mcp.json` server entry. */
export type McpMountResult =
  | { readonly kind: 'mount'; readonly config: McpClientConfig }
  | { readonly kind: 'skip'; readonly reason: string }

/**
 * Map one raw `.mcp.json` server entry to an `mcp-client` plugin config.
 * `stdio` (the default) maps to a stdio child process, `http` to Streamable
 * HTTP, and `sse` — which the harness has no transport for — is skipped.
 * `${CLAUDE_PLUGIN_ROOT}` is substituted in `command`, `args`, `env`, `cwd`,
 * `url`, and header values. Malformed entries throw.
 * @param entry - raw JSON server entry.
 * @param options - plugin identity, server key, and forwarded client tunables.
 * @returns the mapped mount or a documented skip.
 */
export function mapMcpServer(
  entry: Readonly<Record<string, unknown>>,
  options: {
    readonly pluginName: string
    readonly pluginRoot: string
    readonly serverKey: string
    /** Per-tool-call timeout forwarded to the mounted MCP client (ms). */
    readonly toolCallTimeoutMs: number
    /** Whether an MCP startup failure fails the loader activation. */
    readonly failOnStartupError: boolean
  },
): McpMountResult {
  const { pluginName, pluginRoot, serverKey, toolCallTimeoutMs, failOnStartupError } = options
  const serverName = sanitizeMcpServerName(pluginName, serverKey)
  const label = `MCP server "${serverKey}" in plugin "${pluginName}"`
  const type = entry.type ?? 'stdio'
  if (type !== 'stdio' && type !== 'sse' && type !== 'http') throw new Error(`${label} has unsupported "type" ${JSON.stringify(type)}`)
  if (type === 'sse') {
    return { kind: 'skip', reason: `${label} uses the "sse" transport, which the harness does not support` }
  }
  if (type === 'http') {
    const url = entry.url
    if (typeof url !== 'string' || url === '') throw new Error(`${label} has no string "url"`)
    const headers: Record<string, string> = {}
    const rawHeaders = entry.headers
    if (rawHeaders !== undefined) {
      if (typeof rawHeaders !== 'object' || rawHeaders === null || Array.isArray(rawHeaders)) throw new Error(`${label} has non-object "headers"`)
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (typeof value !== 'string') throw new Error(`${label} has a non-string "headers" value`)
        headers[key] = substitute(value, pluginRoot)
      }
    }
    return {
      kind: 'mount',
      config: { transport: 'streamable-http', serverName, url: substitute(url, pluginRoot), headers, toolCallTimeoutMs, failOnStartupError },
    }
  }
  const command = entry.command
  if (typeof command !== 'string' || command === '') throw new Error(`${label} has no string "command"`)
  const args: string[] = []
  const rawArgs = entry.args
  if (rawArgs !== undefined) {
    if (!Array.isArray(rawArgs) || rawArgs.some(arg => typeof arg !== 'string')) throw new Error(`${label} has non-string "args"`)
    args.push(...(rawArgs as string[]).map(arg => substitute(arg, pluginRoot)))
  }
  const env: Record<string, string> = {}
  const rawEnv = entry.env
  if (rawEnv !== undefined) {
    if (typeof rawEnv !== 'object' || rawEnv === null || Array.isArray(rawEnv)) throw new Error(`${label} has non-object "env"`)
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value !== 'string') throw new Error(`${label} has a non-string "env" value`)
      env[key] = substitute(value, pluginRoot)
    }
  }
  const rawCwd = entry.cwd
  if (rawCwd !== undefined && typeof rawCwd !== 'string') throw new Error(`${label} has a non-string "cwd"`)
  const cwd = rawCwd === undefined ? '' : substitute(rawCwd, pluginRoot)
  return {
    kind: 'mount',
    config: { transport: 'stdio', serverName, command: substitute(command, pluginRoot), args, env, cwd, toolCallTimeoutMs, failOnStartupError },
  }
}

/**
 * Build a harness slash-command definition for one parsed Claude command.
 * Invocation renders the template body and steers it into the receiving
 * agent as a user message, exactly like a typed command line.
 * @param command - parsed command file.
 * @param pluginRoot - the plugin's absolute root directory.
 * @returns the command definition.
 */
export function buildCommandDefinition(command: ClaudeCommandFile, pluginRoot: string): CommandDefinition {
  return {
    name: command.name,
    description: command.description,
    ...command.argumentHint !== undefined ? { input: { hint: command.argumentHint } } : {},
    handler: ({ agent, rawInput }) => {
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: renderCommandBody(command.body, rawInput, pluginRoot) }],
        source: { kind: 'user' },
      }))
      return { kind: 'success' }
    },
  }
}
