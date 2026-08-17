import { describe, expect, it } from 'vitest'
import type { SkillCandidate, SkillProvider } from '@deepseek-ai/dsh-skill'
import { CLAUDE_PLUGIN_SKILL_PROVIDER, CLAUDE_PLUGIN_SKILL_RANK, createClaudePluginSkillProvider } from '../src/skills.ts'

/**
 * Provider contract unit tests: the pre-parsed catalog projects one candidate
 * per entry in deterministic order and resolves definitions by opaque
 * locator, ignoring anything the loader never produces.
 */

const BASE_ENTRY = {
  pluginName: 'demo',
  pluginRoot: '/plugins/demo',
  skill: {
    name: 'greet',
    description: 'Greet the user',
    disableModelInvocation: false,
    userInvocable: false,
    body: 'Say hello.',
    path: '/plugins/demo/skills/greet/SKILL.md',
    dir: '/plugins/demo/skills/greet',
  },
}

/** Unwrap the provider's `list` result to the candidate array shorthand. */
async function listedCandidates(provider: SkillProvider): Promise<readonly SkillCandidate[]> {
  const listed = await provider.list({})
  return 'candidates' in listed ? listed.candidates : listed
}

describe('createClaudePluginSkillProvider', () => {
  it('lists one candidate per entry in deterministic order', async () => {
    const second = {
      ...BASE_ENTRY,
      pluginVersion: '1.2.3',
      skill: {
        ...BASE_ENTRY.skill,
        name: 'plan',
        description: 'Plan the work',
        argumentHint: 'pass a topic',
        disableModelInvocation: true,
        userInvocable: true,
        path: '/plugins/demo/skills/plan/SKILL.md',
        dir: '/plugins/demo/skills/plan',
      },
    }
    const provider = createClaudePluginSkillProvider([BASE_ENTRY, second])
    expect(provider.name).toBe(CLAUDE_PLUGIN_SKILL_PROVIDER)
    const candidates = await listedCandidates(provider)
    expect(candidates).toEqual([
      {
        name: 'greet',
        description: 'Greet the user',
        invocation: { modelInvocable: true, userInvocable: false },
        source: 'claude-plugin:demo',
        provider: CLAUDE_PLUGIN_SKILL_PROVIDER,
        rank: CLAUDE_PLUGIN_SKILL_RANK,
        locator: 0,
        path: '/plugins/demo/skills/greet/SKILL.md',
        resourceBase: { kind: 'directory', path: '/plugins/demo/skills/greet' },
        metadata: { plugin: 'demo' },
      },
      {
        name: 'plan',
        description: 'Plan the work',
        whenToUse: 'pass a topic',
        invocation: { modelInvocable: false, userInvocable: true },
        source: 'claude-plugin:demo',
        provider: CLAUDE_PLUGIN_SKILL_PROVIDER,
        rank: CLAUDE_PLUGIN_SKILL_RANK,
        locator: 1,
        path: '/plugins/demo/skills/plan/SKILL.md',
        resourceBase: { kind: 'directory', path: '/plugins/demo/skills/plan' },
        metadata: { plugin: 'demo', pluginVersion: '1.2.3' },
      },
    ])
  })

  it('resolves a candidate back into its full definition', async () => {
    const provider = createClaudePluginSkillProvider([BASE_ENTRY])
    const [candidate] = await listedCandidates(provider)
    expect(await provider.get(candidate!, {})).toEqual({
      name: 'greet',
      description: 'Greet the user',
      invocation: { modelInvocable: true, userInvocable: false },
      source: 'claude-plugin:demo',
      provider: CLAUDE_PLUGIN_SKILL_PROVIDER,
      content: 'Say hello.',
      path: '/plugins/demo/skills/greet/SKILL.md',
      resourceBase: { kind: 'directory', path: '/plugins/demo/skills/greet' },
      metadata: { plugin: 'demo' },
    })
  })

  it('projects the optional fields into the resolved definition', async () => {
    const entry = {
      ...BASE_ENTRY,
      pluginVersion: '2.0.0',
      skill: {
        ...BASE_ENTRY.skill,
        argumentHint: 'pass a name',
      },
    }
    const provider = createClaudePluginSkillProvider([entry])
    const [candidate] = await listedCandidates(provider)
    expect(await provider.get(candidate!, {})).toEqual({
      name: 'greet',
      description: 'Greet the user',
      whenToUse: 'pass a name',
      invocation: { modelInvocable: true, userInvocable: false },
      source: 'claude-plugin:demo',
      provider: CLAUDE_PLUGIN_SKILL_PROVIDER,
      content: 'Say hello.',
      path: '/plugins/demo/skills/greet/SKILL.md',
      resourceBase: { kind: 'directory', path: '/plugins/demo/skills/greet' },
      metadata: { plugin: 'demo', pluginVersion: '2.0.0' },
    })
  })

  it('returns undefined for locators the provider never produces', async () => {
    const provider = createClaudePluginSkillProvider([BASE_ENTRY])
    const [candidate] = await listedCandidates(provider)
    expect(await provider.get({ ...candidate!, locator: 'foreign' }, {})).toBeUndefined()
    expect(await provider.get({ ...candidate!, locator: 99 }, {})).toBeUndefined()
  })
})
