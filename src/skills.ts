/**
 * Skill provider serving pre-parsed Claude plugin skills. Bodies are parsed
 * eagerly at loader startup (fail loud), so `list` and `get` are immediate
 * lookups over an in-memory catalog. One provider instance serves every
 * loaded plugin; candidate order follows the deterministic plugin order, so
 * duplicate skill names across plugins resolve to the earlier plugin.
 * @module @deepseek-ai/dsh-claude-plugin-loader/skills
 */

import type {
  SkillCandidate,
  SkillDefinition,
  SkillLookupOptions,
  SkillProvider,
} from '@deepseek-ai/dsh-skill'
import type { ClaudeSkillFile } from './manifest.ts'

/** Registry name of the Claude plugin skill provider. */
export const CLAUDE_PLUGIN_SKILL_PROVIDER = 'claude-plugin'

/**
 * Rank of Claude plugin skills in the registry's lower-wins ladder: below
 * user-level `dsh` skills (400) so a user's own skills shadow plugin skills,
 * and above bundled skills (600) so plugins extend a stock deployment.
 */
export const CLAUDE_PLUGIN_SKILL_RANK = 350

/** One provider entry: a parsed skill file plus its owning plugin's identity. */
export interface PluginSkillEntry {
  /** Owning plugin's manifest name, exposed as `source` and `metadata.plugin`. */
  readonly pluginName: string
  readonly pluginVersion?: string
  /** Absolute plugin root, available for diagnostics. */
  readonly pluginRoot: string
  readonly skill: ClaudeSkillFile
}

/**
 * Build the provider-shared candidate projection of one entry.
 * @param entry - provider entry.
 * @param index - entry position, used as the opaque `locator`.
 * @returns the skill candidate.
 */
function buildCandidate(entry: PluginSkillEntry, index: number): SkillCandidate {
  const { skill } = entry
  return {
    name: skill.name,
    description: skill.description,
    ...skill.argumentHint !== undefined ? { whenToUse: skill.argumentHint } : {},
    invocation: { modelInvocable: !skill.disableModelInvocation, userInvocable: skill.userInvocable },
    source: `claude-plugin:${entry.pluginName}`,
    provider: CLAUDE_PLUGIN_SKILL_PROVIDER,
    rank: CLAUDE_PLUGIN_SKILL_RANK,
    locator: index,
    path: skill.path,
    resourceBase: { kind: 'directory', path: skill.dir },
    metadata: {
      plugin: entry.pluginName,
      ...entry.pluginVersion !== undefined ? { pluginVersion: entry.pluginVersion } : {},
    },
  }
}

/**
 * Build the complete definition of one entry (candidate metadata plus body).
 * @param entry - provider entry.
 * @returns the skill definition.
 */
function buildDefinition(entry: PluginSkillEntry): SkillDefinition {
  const { skill } = entry
  return {
    name: skill.name,
    description: skill.description,
    ...skill.argumentHint !== undefined ? { whenToUse: skill.argumentHint } : {},
    invocation: { modelInvocable: !skill.disableModelInvocation, userInvocable: skill.userInvocable },
    source: `claude-plugin:${entry.pluginName}`,
    provider: CLAUDE_PLUGIN_SKILL_PROVIDER,
    content: skill.body,
    path: skill.path,
    resourceBase: { kind: 'directory', path: skill.dir },
    metadata: {
      plugin: entry.pluginName,
      ...entry.pluginVersion !== undefined ? { pluginVersion: entry.pluginVersion } : {},
    },
  }
}

/**
 * Create a skill provider over the given pre-parsed entries.
 * @param entries - provider entries in deterministic plugin order.
 * @returns the provider, ready for `ctx.skills.registerProvider()`.
 */
export function createClaudePluginSkillProvider(entries: readonly PluginSkillEntry[]): SkillProvider {
  return {
    name: CLAUDE_PLUGIN_SKILL_PROVIDER,
    list(_options: SkillLookupOptions): Promise<readonly SkillCandidate[]> {
      return Promise.resolve(entries.map((entry, index) => buildCandidate(entry, index)))
    },
    get(candidate: SkillCandidate, _options: SkillLookupOptions): Promise<SkillDefinition | undefined> {
      const entry = typeof candidate.locator === 'number' ? entries[candidate.locator] : undefined
      return Promise.resolve(entry === undefined ? undefined : buildDefinition(entry))
    },
  }
}
