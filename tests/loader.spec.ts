import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Loader from '../src/index.ts'
import { resolvePlugins } from '../src/index.ts'
import type { Config } from '../src/index.ts'

/**
 * Loader orchestration unit tests: real filesystem fixtures over temp
 * directories plus fake seam services, with the three mounted target plugins
 * mocked to record their configs. Real target-plugin behavior is owned by
 * each package's own suite; this file pins the loader's wiring: which seam
 * receives which component under which config.
 */

const pluginCalls = vi.hoisted(() => ({
  mcp: [] as unknown[],
  hooks: [] as unknown[],
  subagent: [] as unknown[],
}))

// Cordis classifies any callable with a prototype as a constructor and runs
// `new apply(...)`; a plain method survives that path, while a vi.fn over an
// arrow implementation trips vitest's constructor warning and fails the fiber.
vi.mock('@deepseek-ai/dsh-mcp-client', () => ({
  name: 'mock-mcp-client',
  // A null schema keeps cordis' config validation pass-through.
  Config: null,
  inject: [],
  apply(_ctx: unknown, config: unknown) { pluginCalls.mcp.push(config) },
}))
vi.mock('@deepseek-ai/dsh-hooks-claude-code', () => ({
  name: 'mock-hooks-claude-code',
  // A null schema keeps cordis' config validation pass-through.
  Config: null,
  inject: [],
  apply(_ctx: unknown, config: unknown) { pluginCalls.hooks.push(config) },
}))
vi.mock('@deepseek-ai/dsh-tool-subagent', () => ({
  name: 'mock-tool-subagent',
  // A null schema keeps cordis' config validation pass-through.
  Config: null,
  inject: [],
  apply(_ctx: unknown, config: unknown) { pluginCalls.subagent.push(config) },
}))

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  pluginCalls.mcp.length = 0
  pluginCalls.hooks.length = 0
  pluginCalls.subagent.length = 0
})

/** Create a tracked temp directory that `afterEach` removes. */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-claude-plugin-loader-'))
  dirs.push(dir)
  return dir
}

/**
 * Stage one plugin root with a manifest and plugin-relative component files.
 * @returns the plugin root directory.
 */
function writePlugin(dir: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest))
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return dir
}

/** One fresh plugin root in a new temp directory. */
function pluginRoot(manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  return writePlugin(tempDir(), manifest, files)
}

const SKILL = 'skills/hello/SKILL.md'
const SKILL_TEXT = '---\nname: hello\ndescription: Say hello\n---\nGreet the user.'
const COMMAND = 'commands/greet.md'
const COMMAND_TEXT = '---\ndescription: Greet\n---\nPlease greet $ARGUMENTS'
const AGENT = 'agents/worker.md'
const AGENT_TEXT = 'You are a worker.'
const FULL_PLUGIN = {
  [SKILL]: SKILL_TEXT,
  [COMMAND]: COMMAND_TEXT,
  [AGENT]: AGENT_TEXT,
  'hooks/hooks.json': '{}',
  '.mcp.json': '{"mcpServers":{"main":{"command":"node","args":["server.js"]}}}',
}

/**
 * Mount the loader on a fresh context whose seams are the given fakes, then
 * flush the asynchronous `ctx.inject` children.
 * @returns the context with `loader` and the provided fakes still installed.
 */
async function mount(config: Config, seams: {
  skills?: { registerProvider: ReturnType<typeof vi.fn> }
  commands?: { register: ReturnType<typeof vi.fn> }
  shell?: object
} = {}): Promise<{ ctx: Context; warn: ReturnType<typeof vi.fn> }> {
  const ctx = new Context()
  ctx.provide('tools', {})
  ctx.provide('subagents', {})
  ctx.provide('systemPrompt', {})
  if (seams.skills !== undefined) ctx.provide('skills', seams.skills)
  if (seams.commands !== undefined) ctx.provide('commands', seams.commands)
  if (seams.shell !== undefined) ctx.provide('shell', seams.shell)
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  await ctx.plugin(Loader, config)
  await new Promise(resolve => setImmediate(resolve))
  return { ctx, warn }
}

describe('resolvePlugins', () => {
  it('rejects duplicate plugin names across loaded plugins', () => {
    const a = pluginRoot({ name: 'dup' })
    const b = pluginRoot({ name: 'dup' })
    expect(() => resolvePlugins({ plugins: [a, b] })).toThrow(/duplicate Claude plugin name "dup"/)
  })

  it('rejects duplicate command names across plugins', () => {
    const a = pluginRoot({ name: 'alpha' }, { [COMMAND]: COMMAND_TEXT })
    const b = pluginRoot({ name: 'beta' }, { [COMMAND]: COMMAND_TEXT })
    expect(() => resolvePlugins({ plugins: [a, b] })).toThrow(/duplicate Claude plugin command "greet"/)
  })

  it('rejects duplicate agent names across plugins', () => {
    const a = pluginRoot({ name: 'alpha' }, { [AGENT]: AGENT_TEXT })
    const b = pluginRoot({ name: 'beta' }, { [AGENT]: AGENT_TEXT })
    expect(() => resolvePlugins({ plugins: [a, b] })).toThrow(/duplicate Claude plugin agent "worker"/)
  })

  it('rejects MCP server keys that sanitize to the same server name', () => {
    const a = pluginRoot({ name: 'a b' }, { '.mcp.json': '{"mcpServers":{"c":{"command":"node"}}}' })
    const b = pluginRoot({ name: 'a-b' }, { '.mcp.json': '{"mcpServers":{"c":{"command":"node"}}}' })
    expect(() => resolvePlugins({ plugins: [a, b] })).toThrow(/both map to serverName "a-b-c"/)
  })

  it('returns loaded plugins in deterministic order with metadata', () => {
    const dir = tempDir()
    const explicit = writePlugin(join(dir, 'explicit'), { name: 'first' })
    const nest = join(dir, 'scan')
    writePlugin(join(nest, 'zeta'), { name: 'zeta' })
    writePlugin(join(nest, 'alpha'), { name: 'alpha' })
    const plugins = resolvePlugins({ plugins: [explicit, explicit], roots: [nest], maxScanDepth: 4 })
    expect(plugins.map(plugin => plugin.metadata.name)).toEqual(['first', 'alpha', 'zeta'])
  })
})

describe('apply', () => {
  it('warns and mounts nothing when neither plugins nor roots are configured', async () => {
    const { warn } = await mount({})
    expect(warn).toHaveBeenCalledExactlyOnceWith('claude-plugin-loader: neither `plugins` nor `roots` is configured — no Claude plugins will load')
    expect(pluginCalls.hooks).toEqual([])
    expect(pluginCalls.mcp).toEqual([])
    expect(pluginCalls.subagent).toEqual([])
  })

  it('mounts every component of a full plugin onto its seam', async () => {
    const root = pluginRoot({ name: 'demo', version: '1.0.0' }, FULL_PLUGIN)
    const skills = { registerProvider: vi.fn() }
    const commands = { register: vi.fn() }
    const { warn } = await mount({ plugins: [root], subagentProvider: 'spawn' }, { skills, commands, shell: {} })
    expect(warn).not.toHaveBeenCalled()
    expect(skills.registerProvider).toHaveBeenCalledOnce()
    // The registered factory materializes the skill provider on demand.
    const providerFactory = skills.registerProvider.mock.calls[0]![0] as () => { name: string }
    expect(providerFactory()).toMatchObject({ name: 'claude-plugin' })
    expect(commands.register).toHaveBeenCalledOnce()
    const definition = commands.register.mock.calls[0]![0] as { name: string; description: string }
    expect(definition).toMatchObject({ name: 'greet', description: 'Greet' })
    expect(pluginCalls.hooks).toEqual([{ configPath: join(root, 'hooks', 'hooks.json'), pluginRoot: root }])
    expect(pluginCalls.mcp).toEqual([expect.objectContaining({ transport: 'stdio', serverName: 'demo-main', command: 'node' })])
    expect(pluginCalls.subagent).toEqual([{ provider: 'spawn', toolName: 'subagent_worker', persona: 'You are a worker.' }])
  })

  it('omits the tool filter for agents that declare no tools', async () => {
    const root = pluginRoot({ name: 'demo' }, { [AGENT]: 'You are a plain worker.' })
    await mount({ plugins: [root], subagentProvider: 'spawn' }, { shell: {} })
    expect(pluginCalls.subagent).toEqual([{ provider: 'spawn', toolName: 'subagent_worker', persona: 'You are a plain worker.' }])
  })

  it('forwards agent tools as a tool filter', async () => {
    const root = pluginRoot({ name: 'demo' }, { [AGENT]: '---\ntools: read, write\n---\nA tool-using worker.' })
    await mount({ plugins: [root], subagentProvider: 'spawn' }, { shell: {} })
    expect(pluginCalls.subagent).toEqual([{
      provider: 'spawn',
      toolName: 'subagent_worker',
      persona: 'A tool-using worker.',
      toolFilter: { allow: ['read', 'write'] },
    }])
  })

  it('skips hooks with a warning when no shell service is loaded', async () => {
    const root = pluginRoot({ name: 'demo' }, { 'hooks/hooks.json': '{}' })
    const { warn } = await mount({ plugins: [root] })
    expect(warn).toHaveBeenCalledExactlyOnceWith('claude-plugin-loader: plugin "demo" ships hooks, but no shell service is loaded — hooks are skipped')
    expect(pluginCalls.hooks).toEqual([])
  })

  it('skips sse MCP servers with a warning and still mounts the rest', async () => {
    const root = pluginRoot({ name: 'demo' }, {
      '.mcp.json': '{"mcpServers":{"legacy":{"type":"sse","url":"http://x"},"main":{"command":"node"}}}',
    })
    const { warn } = await mount({ plugins: [root] })
    expect(warn).toHaveBeenCalledExactlyOnceWith('claude-plugin-loader: MCP server "legacy" in plugin "demo" uses the "sse" transport, which the harness does not support')
    expect(pluginCalls.mcp).toEqual([expect.objectContaining({ serverName: 'demo-main' })])
  })

  it('warns about skill allowed-tools and agent description/model overrides', async () => {
    const root = pluginRoot({ name: 'demo' }, {
      [SKILL]: '---\nname: hello\ndescription: d\nallowed-tools: read\n---\nBody',
      [AGENT]: '---\ndescription: overridden\nmodel: sonnet\n---\nBody',
    })
    const { warn } = await mount({ plugins: [root], subagentProvider: 'spawn' }, { shell: {} })
    expect(warn.mock.calls.map(call => call[0] as string)).toEqual([
      'claude-plugin-loader: plugin "demo" restricts 1 skill(s) with "allowed-tools", which the harness has no seam for — the skills load unrestricted',
      'claude-plugin-loader: plugin "demo" sets agent description/model overrides, which the harness does not surface',
    ])
  })

  it('skips agents with a warning when subagentProvider is not configured', async () => {
    const root = pluginRoot({ name: 'demo' }, { [AGENT]: AGENT_TEXT })
    const { warn } = await mount({ plugins: [root] }, { shell: {} })
    expect(warn).toHaveBeenCalledExactlyOnceWith('claude-plugin-loader: 1 plugin agent(s) found but "subagentProvider" is not configured — agents are skipped')
    expect(pluginCalls.subagent).toEqual([])
  })

  it('skips agents whose {{...}} body the persona seam cannot carry, mounting the rest', async () => {
    const root = pluginRoot({ name: 'demo' }, {
      'agents/templated.md': '---\nname: templated\n---\nRender as {{value}} here.',
      'agents/plain.md': '---\nname: plain\n---\nYou are plain.',
    })
    const { warn } = await mount({ plugins: [root], subagentProvider: 'spawn' })
    expect(warn).toHaveBeenCalledExactlyOnceWith('claude-plugin-loader: agent "templated" in plugin "demo" has a {{...}} group in its body, which the persona seam would interpolate as a prompt variable — the agent is skipped')
    expect(pluginCalls.subagent).toEqual([expect.objectContaining({ toolName: 'subagent_plain' })])
  })

  it('mounts nothing for a plugin without components', async () => {
    const root = pluginRoot({ name: 'bare' })
    const skills = { registerProvider: vi.fn() }
    const commands = { register: vi.fn() }
    const { warn } = await mount({ plugins: [root], subagentProvider: 'spawn' }, { skills, commands, shell: {} })
    expect(warn).not.toHaveBeenCalled()
    expect(skills.registerProvider).not.toHaveBeenCalled()
    expect(commands.register).not.toHaveBeenCalled()
    expect(pluginCalls.hooks).toEqual([])
    expect(pluginCalls.mcp).toEqual([])
    expect(pluginCalls.subagent).toEqual([])
  })

  it('loads plugins discovered through roots scanning', async () => {
    const dir = tempDir()
    const nest = join(dir, 'market')
    writePlugin(join(nest, 'org', 'demo'), { name: 'demo' }, { [SKILL]: SKILL_TEXT })
    const skills = { registerProvider: vi.fn() }
    await mount({ roots: [nest], maxScanDepth: 3 }, { skills })
    expect(skills.registerProvider).toHaveBeenCalledOnce()
  })

  it('applies the MCP timeout and failure defaults when the config carries none', async () => {
    const root = pluginRoot({ name: 'demo' }, { '.mcp.json': '{"mcpServers":{"main":{"command":"node"}}}' })
    const ctx = new Context()
    ctx.provide('tools', {})
    ctx.provide('subagents', {})
    ctx.provide('systemPrompt', {})
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    Loader.apply(ctx, { plugins: [root] })
    await new Promise(resolve => setImmediate(resolve))
    expect(warn).not.toHaveBeenCalled()
    expect(pluginCalls.mcp).toEqual([expect.objectContaining({ toolCallTimeoutMs: 60_000, failOnStartupError: false })])
  })
})
