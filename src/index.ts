/**
 * Bridge plugin: load Claude Code plugins directly on the DeepSeek Harness.
 * One loader instance discovers plugin roots (explicit `plugins` plus
 * `roots` scanned up to `maxScanDepth`), parses every mapped component, and
 * mounts each onto its native harness seam:
 *
 * - `skills/<name>/SKILL.md` → a `claude-plugin` skill provider
 * - `commands/<name>.md` → slash commands steering a rendered prompt into the agent
 * - `hooks/hooks.json` → a `hooks-claude-code` bridge instance per plugin
 * - `.mcp.json` servers → one `mcp-client` instance per server
 * - `agents/<name>.md` → one `tool-subagent` instance per agent (needs `subagentProvider`)
 *
 * Every mount is effect-owned by this plugin fiber, so disposal unloads the
 * whole plugin surface. Parsing failures and duplicate identities fail loud
 * at load; fields with no harness seam (`allowed-tools`, agent `model` /
 * `description` overrides, `sse` transport) and agent bodies whose `{{…}}`
 * groups the persona seam cannot carry are warned about and skipped.
 * @module @deepseek-ai/dsh-claude-plugin-loader
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-skill'
import type { Config as McpClientConfig } from '@deepseek-ai/dsh-mcp-client'
import * as hooksClaudeCode from '@deepseek-ai/dsh-hooks-claude-code'
import * as mcpClient from '@deepseek-ai/dsh-mcp-client'
import * as toolSubagent from '@deepseek-ai/dsh-tool-subagent'
import {
  DEFAULT_MAX_SCAN_DEPTH,
  MAX_SCAN_DEPTH,
  discoverPluginRoots,
  hasInterpolationGroup,
  loadPlugin,
} from './manifest.ts'
import type { ClaudeAgentFile, ClaudeCommandFile, LoadedPlugin } from './manifest.ts'
import { buildCommandDefinition, mapMcpServer, sanitizeMcpServerName } from './mapping.ts'
import { createClaudePluginSkillProvider } from './skills.ts'
import type { PluginSkillEntry } from './skills.ts'

export const name = 'claude-plugin-loader'

/** Default per-tool-call timeout forwarded to mounted MCP clients (ms). */
const DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS = 60_000

/** Plugin config: where Claude plugins live and which seams serve them. */
export interface Config {
  /**
   * Explicit plugin roots, each required to exist and contain
   * `.claude-plugin/plugin.json`; kept in config order.
   */
  plugins?: string[]
  /**
   * Directories scanned recursively up to `maxScanDepth` levels for plugin
   * roots (for example a marketplace cache). Hidden directories,
   * `node_modules`, and symlinks are never entered.
   */
  roots?: string[]
  /** How many directory levels below each `roots` entry to scan (default 4). */
  maxScanDepth?: number
  /**
   * `ctx.subagents` provider name that mounts plugin agents as delegation
   * tools (for example `spawn`). Agents are skipped with a warning when
   * unset.
   */
  subagentProvider?: string
  /** Per-tool-call timeout forwarded to every mounted MCP client (ms). */
  mcpToolCallTimeoutMs?: number
  /** Whether an MCP server startup failure fails the loader activation. */
  mcpFailOnStartupError?: boolean
}

export const Config: z<Config> = z.object({
  plugins: z.array(z.string()).default(undefined as unknown as string[]),
  roots: z.array(z.string()).default(undefined as unknown as string[]),
  maxScanDepth: z.number().step(1).min(0).max(MAX_SCAN_DEPTH).default(DEFAULT_MAX_SCAN_DEPTH),
  subagentProvider: z.string(),
  mcpToolCallTimeoutMs: z.number().step(1).min(1).default(DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS),
  mcpFailOnStartupError: z.boolean().default(false),
})

/**
 * Discover, load, and cross-validate every plugin from the configured
 * sources. Duplicate plugin names, command names, agent names, and mapped
 * MCP server names all fail loud here.
 * @param config - plugin source configuration.
 * @returns the loaded plugins in deterministic order (explicit config order,
 *   then scan order).
 */
export function resolvePlugins(config: Pick<Config, 'plugins' | 'roots' | 'maxScanDepth'>): LoadedPlugin[] {
  const roots = discoverPluginRoots(
    config.plugins ?? [],
    config.roots ?? [],
    config.maxScanDepth ?? DEFAULT_MAX_SCAN_DEPTH,
  )
  const plugins = roots.map(root => loadPlugin(root))
  const pluginNames = new Map<string, string>()
  const commandNames = new Map<string, string>()
  const agentNames = new Map<string, string>()
  const mcpServerNames = new Map<string, string>()
  for (const plugin of plugins) {
    const pluginName = plugin.metadata.name
    const existing = pluginNames.get(pluginName)
    if (existing !== undefined) throw new Error(`duplicate Claude plugin name "${pluginName}" in "${existing}" and "${plugin.root}"`)
    pluginNames.set(pluginName, plugin.root)
    for (const command of plugin.components.commands) {
      const owner = commandNames.get(command.name)
      if (owner !== undefined) throw new Error(`duplicate Claude plugin command "${command.name}" in plugins "${owner}" and "${pluginName}"`)
      commandNames.set(command.name, pluginName)
    }
    for (const agent of plugin.components.agents) {
      const owner = agentNames.get(agent.name)
      if (owner !== undefined) throw new Error(`duplicate Claude plugin agent "${agent.name}" in plugins "${owner}" and "${pluginName}"`)
      agentNames.set(agent.name, pluginName)
    }
    for (const serverKey of Object.keys(plugin.components.mcpServers)) {
      const serverName = sanitizeMcpServerName(pluginName, serverKey)
      const owner = mcpServerNames.get(serverName)
      if (owner !== undefined) throw new Error(`MCP servers "${owner}" and "${pluginName}:${serverKey}" both map to serverName "${serverName}"`)
      mcpServerNames.set(serverName, `${pluginName}:${serverKey}`)
    }
  }
  return plugins
}

/**
 * Mount every parsed component of the loaded plugins onto its harness seam.
 * Skills and commands register through `ctx.inject` children (like plan-mode),
 * so a deployment without those services simply never materializes them.
 * @param ctx - cordis context carrying the target seams.
 * @param config - resolved loader configuration.
 */
export function apply(ctx: Context, config: Config): void {
  if ((config.plugins ?? []).length === 0 && (config.roots ?? []).length === 0) {
    ctx.logger.warn('claude-plugin-loader: neither `plugins` nor `roots` is configured — no Claude plugins will load')
    return
  }
  const plugins = resolvePlugins(config)

  const skillEntries: PluginSkillEntry[] = []
  const commandEntries: { readonly command: ClaudeCommandFile; readonly pluginRoot: string }[] = []
  const agentEntries: { readonly agent: ClaudeAgentFile; readonly pluginName: string }[] = []
  const mcpMounts: { readonly config: McpClientConfig }[] = []
  for (const plugin of plugins) {
    for (const skill of plugin.components.skills) {
      skillEntries.push({
        pluginName: plugin.metadata.name,
        ...plugin.metadata.version !== undefined ? { pluginVersion: plugin.metadata.version } : {},
        pluginRoot: plugin.root,
        skill,
      })
    }
    for (const command of plugin.components.commands) {
      commandEntries.push({ command, pluginRoot: plugin.root })
    }
    for (const agent of plugin.components.agents) {
      if (hasInterpolationGroup(agent.body)) {
        ctx.logger.warn(`claude-plugin-loader: agent "${agent.name}" in plugin "${plugin.metadata.name}" has a {{...}} group in its body, which the persona seam would interpolate as a prompt variable — the agent is skipped`)
        continue
      }
      agentEntries.push({ agent, pluginName: plugin.metadata.name })
    }
    const restrictedSkills = plugin.components.skills.filter(skill => (skill.allowedTools ?? []).length > 0)
    if (restrictedSkills.length > 0) {
      ctx.logger.warn(`claude-plugin-loader: plugin "${plugin.metadata.name}" restricts ${restrictedSkills.length} skill(s) with "allowed-tools", which the harness has no seam for — the skills load unrestricted`)
    }
    const agentOverrides = plugin.components.agents.filter(agent => agent.description !== undefined || agent.model !== undefined)
    if (agentOverrides.length > 0) {
      ctx.logger.warn(`claude-plugin-loader: plugin "${plugin.metadata.name}" sets agent description/model overrides, which the harness does not surface`)
    }
    for (const [serverKey, entry] of Object.entries(plugin.components.mcpServers)) {
      const mapped = mapMcpServer(entry, {
        pluginName: plugin.metadata.name,
        pluginRoot: plugin.root,
        serverKey,
        toolCallTimeoutMs: config.mcpToolCallTimeoutMs ?? DEFAULT_MCP_TOOL_CALL_TIMEOUT_MS,
        failOnStartupError: config.mcpFailOnStartupError ?? false,
      })
      if (mapped.kind === 'skip') {
        ctx.logger.warn(`claude-plugin-loader: ${mapped.reason}`)
        continue
      }
      mcpMounts.push(mapped)
    }
  }

  if (skillEntries.length > 0) {
    ctx.inject(['skills'], (skillCtx) => {
      skillCtx.skills.registerProvider(() => createClaudePluginSkillProvider(skillEntries))
    })
  }
  if (commandEntries.length > 0) {
    ctx.inject(['commands'], (commandCtx) => {
      for (const entry of commandEntries) {
        commandCtx.commands.register(buildCommandDefinition(entry.command, entry.pluginRoot))
      }
    })
  }
  for (const plugin of plugins) {
    const hooksFile = plugin.components.hooksFile
    if (hooksFile === undefined) continue
    if (ctx.get('shell') === undefined) {
      ctx.logger.warn(`claude-plugin-loader: plugin "${plugin.metadata.name}" ships hooks, but no shell service is loaded — hooks are skipped`)
      continue
    }
    ctx.plugin(hooksClaudeCode, { configPath: hooksFile, pluginRoot: plugin.root })
  }
  if (mcpMounts.length > 0) {
    ctx.inject(['tools'], (toolCtx) => {
      for (const mount of mcpMounts) toolCtx.plugin(mcpClient, mount.config)
    })
  }
  if (agentEntries.length > 0) {
    if (config.subagentProvider === undefined) {
      ctx.logger.warn(`claude-plugin-loader: ${agentEntries.length} plugin agent(s) found but "subagentProvider" is not configured — agents are skipped`)
    } else {
      const provider = config.subagentProvider
      ctx.inject(['tools', 'subagents', 'systemPrompt'], (subagentCtx) => {
        for (const { agent } of agentEntries) {
          subagentCtx.plugin(toolSubagent, {
            provider,
            toolName: `subagent_${agent.name}`,
            persona: agent.body,
            ...agent.tools !== undefined && agent.tools.length > 0 ? { toolFilter: { allow: [...agent.tools] } } : {},
          })
        }
      })
    }
  }
}
