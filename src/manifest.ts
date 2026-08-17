/**
 * Claude plugin source-tree discovery and parsing: locate `.claude-plugin/plugin.json`
 * roots, read the manifest, and parse each mapped component file (skills, commands,
 * agents, hooks, MCP servers) into typed records. File parsing is the loader's
 * hostile-input boundary: every format error fails loud at load with the absolute
 * path of the offending file, so a broken plugin never mounts a partial surface.
 * Claude-valid files the harness cannot serve (agent bodies with `{{…}}` groups)
 * parse here and are skipped at mount with a warning.
 * @module @deepseek-ai/dsh-claude-plugin-loader/manifest
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { isSkillName } from '@deepseek-ai/dsh-skill'

/** Directory inside a plugin root that holds the `plugin.json` manifest. */
export const PLUGIN_MANIFEST_DIR = '.claude-plugin'
/** Manifest filename inside {@link PLUGIN_MANIFEST_DIR}. */
export const PLUGIN_MANIFEST_FILE = 'plugin.json'
/**
 * Default recursion depth for `roots` scanning. Deep enough for the marketplace
 * cache layout `cache/<org>/<plugin>/<version>/` (4 levels below the root).
 */
export const DEFAULT_MAX_SCAN_DEPTH = 4
/** Upper bound for `roots` recursion, keeping startup discovery bounded. */
export const MAX_SCAN_DEPTH = 16
/** Command and agent name grammar shared with the harness slash-command registry. */
export const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u
/** Directory names never descended into during `roots` scanning. */
const SKIPPED_DIR_NAMES = new Set(['node_modules'])

/**
 * Parsed `plugin.json` metadata. Only `name` is required by the Claude Code
 * plugin manifest; the rest is passthrough metadata surfaced to diagnostics.
 */
export interface PluginMetadata {
  /** Unique plugin name; duplicate names across loaded plugins are rejected. */
  readonly name: string
  readonly description?: string
  readonly version?: string
  readonly author?: string | { readonly name?: string; readonly email?: string; readonly url?: string }
  readonly homepage?: string
  readonly repository?: string | { readonly type?: string; readonly url?: string }
  readonly license?: string
  readonly keywords?: readonly string[]
}

/** Parsed `skills/<name>/SKILL.md` file. */
export interface ClaudeSkillFile {
  /** Kebab-case skill name from the `name` frontmatter field (required). */
  readonly name: string
  /** Routing description from the `description` frontmatter field (required). */
  readonly description: string
  /** Optional `argument-hint` guidance, surfaced as the harness `whenToUse`. */
  readonly argumentHint?: string
  /**
   * Frontmatter `allowed-tools` list. The harness has no per-skill tool
   * restriction seam, so this is warned about and otherwise ignored.
   */
  readonly allowedTools?: readonly string[]
  /** Frontmatter `disable-model-invocation` (default false, Claude Code default). */
  readonly disableModelInvocation: boolean
  /** Frontmatter `user-invocable` (default false, the Claude Code plugin default). */
  readonly userInvocable: boolean
  /** Markdown instruction body after the frontmatter. */
  readonly body: string
  /** Absolute path to `SKILL.md`. */
  readonly path: string
  /** Absolute directory holding the skill's resources. */
  readonly dir: string
}

/** Parsed `commands/<name>.md` file. */
export interface ClaudeCommandFile {
  /** Command name from the file basename. */
  readonly name: string
  /** Frontmatter `description`, else the first non-empty body line. */
  readonly description: string
  /** Optional `argument-hint`, advertised as the command input hint. */
  readonly argumentHint?: string
  /** Prompt template body; see `renderCommandBody` for `$ARGUMENTS` substitution. */
  readonly body: string
  /** Absolute path to the command file. */
  readonly path: string
}

/** Parsed `agents/<name>.md` file. */
export interface ClaudeAgentFile {
  /** Agent name from the frontmatter `name`, else the file basename. */
  readonly name: string
  /** Frontmatter `description`; not surfaced by the harness (warned, ignored). */
  readonly description?: string
  /** Frontmatter `tools` comma list, mapped to the subagent tool-filter allow-list. */
  readonly tools?: readonly string[]
  /** Frontmatter `model` override; not surfaced by the harness (warned, ignored). */
  readonly model?: string
  /**
   * System-prompt body mounted as the subagent persona. Bodies containing a
   * `{{…}}` group are skipped at mount with a warning: the persona seam
   * interpolates them as prompt variables and would fail at child render.
   */
  readonly body: string
  /** Absolute path to the agent file. */
  readonly path: string
}

/** Parsed `.mcp.json` content: server key to raw JSON entry (validated during mapping). */
export type McpServersFile = Readonly<Record<string, Readonly<Record<string, unknown>>>>

/** Mapped components present in one plugin root. */
export interface PluginComponents {
  readonly skills: readonly ClaudeSkillFile[]
  readonly commands: readonly ClaudeCommandFile[]
  readonly agents: readonly ClaudeAgentFile[]
  /** Absolute path to `hooks/hooks.json`, or `undefined` when absent. */
  readonly hooksFile?: string
  /** Parsed `.mcp.json` servers; empty when the file is absent. */
  readonly mcpServers: McpServersFile
}

/** One discovered Claude plugin: root directory, manifest, and mapped components. */
export interface LoadedPlugin {
  /** Absolute plugin root containing `.claude-plugin/`. */
  readonly root: string
  readonly metadata: PluginMetadata
  readonly components: PluginComponents
}

/**
 * Read and parse one file as JSON.
 * @param path - absolute file path, used verbatim in error messages.
 * @returns the parsed JSON value.
 */
function readJsonFile(path: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error: unknown) {
    throw new Error(`could not read "${path}": ${String(error)}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error: unknown) {
    throw new Error(`"${path}" is not valid JSON: ${String(error)}`)
  }
}

/**
 * Extract a required-or-absent string frontmatter field.
 * @param data - parsed frontmatter mapping.
 * @param key - field name.
 * @param label - file label used in error messages.
 * @returns the field value, or `undefined` when absent.
 */
function stringField(data: Readonly<Record<string, unknown>>, key: string, label: string): string | undefined {
  const value = data[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`"${key}" in ${label} must be a string`)
  return value
}

/**
 * Extract a boolean frontmatter field.
 * @param data - parsed frontmatter mapping.
 * @param key - field name.
 * @param label - file label used in error messages.
 * @returns the field value, or `undefined` when absent.
 */
function booleanField(data: Readonly<Record<string, unknown>>, key: string, label: string): boolean | undefined {
  const value = data[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`"${key}" in ${label} must be a boolean`)
  return value
}

/**
 * Extract a comma-separated string or YAML string list frontmatter field.
 * @param data - parsed frontmatter mapping.
 * @param key - field name.
 * @param label - file label used in error messages.
 * @returns the trimmed list, or `undefined` when absent.
 */
function stringListField(data: Readonly<Record<string, unknown>>, key: string, label: string): string[] | undefined {
  const value = data[key]
  if (value === undefined) return undefined
  if (typeof value === 'string') {
    const items = value.split(',').map(item => item.trim()).filter(item => item !== '')
    return items.length > 0 ? items : undefined
  }
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
    const items = value.map(item => item.trim()).filter(item => item !== '')
    return items.length > 0 ? items : undefined
  }
  throw new Error(`"${key}" in ${label} must be a comma-separated string or a string list`)
}

/**
 * Split a Markdown file into YAML frontmatter and body. Frontmatter is a
 * leading block fenced by `---` lines; an unclosed fence or no fence leaves
 * the whole text as the body, matching Claude Code's reading.
 * @param text - raw file content.
 * @param label - file label used in error messages.
 * @returns the parsed frontmatter mapping (empty when absent) and the remaining body.
 */
export function parseMarkdownFile(text: string, label: string): { frontmatter: Readonly<Record<string, unknown>>; body: string } {
  const lines = text.replace(/^\uFEFF/u, '').split(/\r\n|\n|\r/u)
  if (lines[0] !== '---') return { frontmatter: {}, body: text }
  const closing = lines.findIndex((line, index) => index > 0 && line === '---')
  if (closing === -1) return { frontmatter: {}, body: text }
  const yamlText = lines.slice(1, closing).join('\n')
  const body = lines.slice(closing + 1).join('\n').replace(/^\n+/u, '')
  let parsed: unknown
  try {
    parsed = parseYaml(yamlText)
  } catch (error: unknown) {
    throw new Error(`invalid frontmatter in ${label}: ${String(error)}`)
  }
  if (parsed === null || parsed === undefined) return { frontmatter: {}, body }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`frontmatter in ${label} must be a mapping of fields`)
  return { frontmatter: parsed as Record<string, unknown>, body }
}

/**
 * Validate raw `plugin.json` content.
 * @param raw - parsed JSON value.
 * @param label - manifest path used in error messages.
 * @returns the validated metadata.
 */
function parseMetadata(raw: unknown, label: string): PluginMetadata {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${label} must contain a JSON object`)
  const data = raw as Readonly<Record<string, unknown>>
  const name = data.name
  if (typeof name !== 'string' || name.trim() === '') throw new Error(`${label} has no string "name"`)
  const description = stringField(data, 'description', label)
  const version = stringField(data, 'version', label)
  const homepage = stringField(data, 'homepage', label)
  const license = stringField(data, 'license', label)
  const authorValue = data.author
  let author: PluginMetadata['author']
  if (authorValue !== undefined) {
    if (typeof authorValue === 'string') {
      author = authorValue
    } else if (typeof authorValue === 'object' && authorValue !== null && !Array.isArray(authorValue)) {
      const authorData = authorValue as Readonly<Record<string, unknown>>
      const authorName = stringField(authorData, 'name', label)
      const authorEmail = stringField(authorData, 'email', label)
      const authorUrl = stringField(authorData, 'url', label)
      author = {
        ...authorName !== undefined ? { name: authorName } : {},
        ...authorEmail !== undefined ? { email: authorEmail } : {},
        ...authorUrl !== undefined ? { url: authorUrl } : {},
      }
    } else {
      throw new Error(`"author" in ${label} must be a string or an object`)
    }
  }
  const repositoryValue = data.repository
  let repository: PluginMetadata['repository']
  if (repositoryValue !== undefined) {
    if (typeof repositoryValue === 'string') {
      repository = repositoryValue
    } else if (typeof repositoryValue === 'object' && repositoryValue !== null && !Array.isArray(repositoryValue)) {
      const repositoryData = repositoryValue as Readonly<Record<string, unknown>>
      const repositoryType = stringField(repositoryData, 'type', label)
      const repositoryUrl = stringField(repositoryData, 'url', label)
      repository = {
        ...repositoryType !== undefined ? { type: repositoryType } : {},
        ...repositoryUrl !== undefined ? { url: repositoryUrl } : {},
      }
    } else {
      throw new Error(`"repository" in ${label} must be a string or an object`)
    }
  }
  const keywords = stringListField(data, 'keywords', label)
  return {
    name: name.trim(),
    ...description !== undefined ? { description } : {},
    ...version !== undefined ? { version } : {},
    ...author !== undefined ? { author } : {},
    ...homepage !== undefined ? { homepage } : {},
    ...repository !== undefined ? { repository } : {},
    ...license !== undefined ? { license } : {},
    ...keywords !== undefined ? { keywords } : {},
  }
}

/**
 * Parse one `SKILL.md` file.
 * @param path - absolute file path.
 * @param text - raw file content.
 * @returns the parsed skill record.
 */
export function parseSkillFile(path: string, text: string): ClaudeSkillFile {
  const { frontmatter, body } = parseMarkdownFile(text, path)
  const name = stringField(frontmatter, 'name', path)
  if (name === undefined || name.trim() === '') throw new Error(`skill "${path}" has no "name" in its frontmatter`)
  if (!isSkillName(name)) throw new Error(`skill name "${name}" in "${path}" is not a valid kebab-case skill name`)
  const description = stringField(frontmatter, 'description', path)
  if (description === undefined || description.trim() === '') throw new Error(`skill "${path}" has no "description" in its frontmatter`)
  if (body.trim() === '') throw new Error(`skill "${path}" has an empty body`)
  const argumentHint = stringField(frontmatter, 'argument-hint', path)
  const allowedTools = stringListField(frontmatter, 'allowed-tools', path)
  return {
    name,
    description,
    ...argumentHint !== undefined ? { argumentHint } : {},
    ...allowedTools !== undefined ? { allowedTools } : {},
    disableModelInvocation: booleanField(frontmatter, 'disable-model-invocation', path) ?? false,
    userInvocable: booleanField(frontmatter, 'user-invocable', path) ?? false,
    body: body.trim(),
    path,
    dir: dirname(path),
  }
}

/**
 * First non-empty body line, trimmed. Used as the command description
 * fallback when the frontmatter carries no usable description.
 * @param body - command body text.
 * @returns the first non-empty line, or the empty string when none exists.
 */
function firstContentLine(body: string): string {
  for (const line of body.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/**
 * Parse one `commands/<name>.md` file.
 * @param path - absolute file path.
 * @param text - raw file content.
 * @returns the parsed command record.
 */
export function parseCommandFile(path: string, text: string): ClaudeCommandFile {
  const { frontmatter, body } = parseMarkdownFile(text, path)
  const name = basename(path, '.md')
  if (!COMMAND_NAME.test(name)) throw new Error(`command file name "${name}" in "${path}" is not a valid command name`)
  const frontmatterDescription = stringField(frontmatter, 'description', path)
  const description = frontmatterDescription !== undefined && frontmatterDescription.trim() !== ''
    ? frontmatterDescription
    : firstContentLine(body)
  if (body.trim() === '') throw new Error(`command "${path}" has an empty body`)
  const argumentHint = stringField(frontmatter, 'argument-hint', path)
  return {
    name,
    description,
    ...argumentHint !== undefined ? { argumentHint } : {},
    body: body.trim(),
    path,
  }
}

/**
 * Whether a persona body contains a `{{…}}` group. The harness's subagent
 * persona seam interpolates such groups as prompt variables and fails at
 * child render, so the mount step skips these agents with a warning instead.
 * @param body - the agent's body text.
 * @returns whether an interpolation group is present.
 */
export function hasInterpolationGroup(body: string): boolean {
  const open = body.indexOf('{{')
  return open >= 0 && body.indexOf('}}', open + 2) >= 0
}

/**
 * Parse one `agents/<name>.md` file.
 * @param path - absolute file path.
 * @param text - raw file content.
 * @returns the parsed agent record.
 */
export function parseAgentFile(path: string, text: string): ClaudeAgentFile {
  const { frontmatter, body } = parseMarkdownFile(text, path)
  const name = stringField(frontmatter, 'name', path) ?? basename(path, '.md')
  if (!COMMAND_NAME.test(name)) throw new Error(`agent name "${name}" in "${path}" is not a valid agent name`)
  const trimmed = body.trim()
  if (trimmed === '') throw new Error(`agent "${path}" has an empty body`)
  const description = stringField(frontmatter, 'description', path)
  const model = stringField(frontmatter, 'model', path)
  const tools = stringListField(frontmatter, 'tools', path)
  return {
    name,
    ...description !== undefined && description.trim() !== '' ? { description } : {},
    ...model !== undefined && model.trim() !== '' ? { model } : {},
    ...tools !== undefined ? { tools } : {},
    body: trimmed,
    path,
  }
}

/**
 * Parse `.mcp.json` content into a server map. Entries are validated for
 * object shape here; transport and field validation happen during mapping.
 * @param text - raw file content.
 * @param label - file path used in error messages.
 * @returns the server map; empty when the file carries no `mcpServers`.
 */
export function parseMcpJson(text: string, label: string): McpServersFile {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error: unknown) {
    throw new Error(`"${label}" is not valid JSON: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`"${label}" must contain a JSON object`)
  const servers = (parsed as Readonly<Record<string, unknown>>).mcpServers
  if (servers === undefined) return {}
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) throw new Error(`"mcpServers" in ${label} must be an object`)
  for (const [key, value] of Object.entries(servers)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`MCP server "${key}" in ${label} must be an object`)
  }
  return servers as McpServersFile
}

/**
 * Whether a directory is a Claude plugin root.
 * @param dir - directory to check.
 * @returns whether `dir/.claude-plugin/plugin.json` exists.
 */
function isPluginRoot(dir: string): boolean {
  return existsSync(join(dir, PLUGIN_MANIFEST_DIR, PLUGIN_MANIFEST_FILE))
}

/**
 * Recursively collect plugin roots under one scan root.
 * Descending stops at plugin roots and never enters hidden directories,
 * `node_modules`, or symlinks, so the walk cannot leave the source tree.
 * @param root - scan root.
 * @param maxScanDepth - how many levels below the root to descend.
 * @param label - scan root label used in error messages.
 * @returns absolute plugin roots in deterministic depth-first order.
 */
function scanForPluginRoots(root: string, maxScanDepth: number, label: string): string[] {
  const found: string[] = []
  const visit = (dir: string, depth: number): void => {
    if (isPluginRoot(dir)) {
      found.push(dir)
      return
    }
    if (depth >= maxScanDepth) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error: unknown) {
      throw new Error(`could not read "${dir}" while scanning ${label}: ${String(error)}`)
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (entry.name.startsWith('.') || SKIPPED_DIR_NAMES.has(entry.name)) continue
      visit(join(dir, entry.name), depth + 1)
    }
  }
  visit(root, 0)
  return found
}

/**
 * Assert that a path is an existing plugin root, then return it resolved.
 * @param path - candidate plugin root.
 * @returns the resolved absolute root.
 */
function assertExplicitPluginRoot(path: string): string {
  const resolved = resolve(path)
  if (!existsSync(resolved)) throw new Error(`Claude plugin root "${resolved}" does not exist`)
  if (!existsSync(join(resolved, PLUGIN_MANIFEST_DIR, PLUGIN_MANIFEST_FILE))) {
    throw new Error(`Claude plugin root "${resolved}" has no ${PLUGIN_MANIFEST_DIR}/${PLUGIN_MANIFEST_FILE}`)
  }
  return resolved
}

/**
 * Discover plugin roots from explicit `plugins` entries (kept in config order,
 * each required to exist and carry a manifest) plus `roots` entries scanned
 * recursively up to `maxScanDepth` (deterministic depth-first order). The two
 * sources are deduplicated by resolved path.
 * @param plugins - explicit plugin roots.
 * @param roots - scan roots.
 * @param maxScanDepth - recursion depth below each scan root.
 * @returns unique absolute plugin roots.
 */
export function discoverPluginRoots(plugins: readonly string[], roots: readonly string[], maxScanDepth: number): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  const push = (dir: string): void => {
    if (!seen.has(dir)) {
      seen.add(dir)
      ordered.push(dir)
    }
  }
  for (const plugin of plugins) push(assertExplicitPluginRoot(plugin))
  for (const root of roots) {
    const resolved = resolve(root)
    if (!existsSync(resolved)) throw new Error(`Claude plugin scan root "${resolved}" does not exist`)
    for (const found of scanForPluginRoots(resolved, maxScanDepth, `"${resolved}"`)) push(found)
  }
  return ordered
}

/**
 * Read and parse the mapped components of one plugin root.
 * @param root - absolute plugin root.
 * @returns the parsed components.
 */
function readComponents(root: string): PluginComponents {
  const skills: ClaudeSkillFile[] = []
  const skillsDir = join(root, 'skills')
  if (existsSync(skillsDir)) {
    const entries = readdirSync(skillsDir, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue
      const file = join(skillsDir, entry.name, 'SKILL.md')
      if (!existsSync(file)) continue
      skills.push(parseSkillFile(file, readFileSync(file, 'utf8')))
    }
  }
  const commands: ClaudeCommandFile[] = []
  const commandsDir = join(root, 'commands')
  if (existsSync(commandsDir)) {
    const entries = readdirSync(commandsDir, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.md')) continue
      const file = join(commandsDir, entry.name)
      commands.push(parseCommandFile(file, readFileSync(file, 'utf8')))
    }
  }
  const agents: ClaudeAgentFile[] = []
  const agentsDir = join(root, 'agents')
  if (existsSync(agentsDir)) {
    const entries = readdirSync(agentsDir, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.md')) continue
      const file = join(agentsDir, entry.name)
      agents.push(parseAgentFile(file, readFileSync(file, 'utf8')))
    }
  }
  const hooksFile = join(root, 'hooks', 'hooks.json')
  const mcpFile = join(root, '.mcp.json')
  return {
    skills,
    commands,
    agents,
    ...existsSync(hooksFile) ? { hooksFile } : {},
    mcpServers: existsSync(mcpFile) ? parseMcpJson(readFileSync(mcpFile, 'utf8'), mcpFile) : {},
  }
}

/**
 * Load one plugin root: parse its manifest and every mapped component.
 * Any parse failure throws with the offending path.
 * @param root - plugin root directory (explicit or discovered).
 * @returns the loaded plugin.
 */
export function loadPlugin(root: string): LoadedPlugin {
  const resolved = resolve(root)
  const manifestPath = join(resolved, PLUGIN_MANIFEST_DIR, PLUGIN_MANIFEST_FILE)
  if (!existsSync(manifestPath)) throw new Error(`Claude plugin root "${resolved}" has no ${PLUGIN_MANIFEST_DIR}/${PLUGIN_MANIFEST_FILE}`)
  return {
    root: resolved,
    metadata: parseMetadata(readJsonFile(manifestPath), manifestPath),
    components: readComponents(resolved),
  }
}
