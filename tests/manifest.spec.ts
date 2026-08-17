import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PLUGIN_MANIFEST_DIR,
  PLUGIN_MANIFEST_FILE,
  discoverPluginRoots,
  hasInterpolationGroup,
  loadPlugin,
  parseAgentFile,
  parseCommandFile,
  parseMarkdownFile,
  parseMcpJson,
  parseSkillFile,
} from '../src/manifest.ts'

/**
 * Parsing and discovery unit tests over real filesystem fixtures in temp
 * directories. Everything here exercises the loader's hostile-input boundary:
 * each malformed file fails loud with the offending path.
 */

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Create a tracked temp directory that `afterEach` removes. */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-claude-plugin-manifest-'))
  dirs.push(dir)
  return dir
}

/**
 * Stage one plugin root: `manifest` is either a JSON string or a value to
 * serialize, and `files` maps plugin-relative paths to file contents.
 * @returns the plugin root directory.
 */
function writePlugin(dir: string, manifest: unknown, files: Record<string, string> = {}): string {
  mkdirSync(join(dir, PLUGIN_MANIFEST_DIR), { recursive: true })
  const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest)
  writeFileSync(join(dir, PLUGIN_MANIFEST_DIR, PLUGIN_MANIFEST_FILE), text)
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return dir
}

describe('parseMarkdownFile', () => {
  it('returns empty frontmatter and the full text as body without a fence', () => {
    const text = 'plain body\nno fence'
    expect(parseMarkdownFile(text, 'memory')).toEqual({ frontmatter: {}, body: text })
  })

  it('returns empty frontmatter and the full text as body with an unclosed fence', () => {
    const text = '---\nname: x\nbody stays'
    expect(parseMarkdownFile(text, 'memory')).toEqual({ frontmatter: {}, body: text })
  })

  it('parses a closed fence and drops leading blank lines from the body', () => {
    const text = '---\nname: demo\n---\n\n\nBody text'
    expect(parseMarkdownFile(text, 'memory')).toEqual({ frontmatter: { name: 'demo' }, body: 'Body text' })
  })

  it('strips a UTF-8 BOM before locating the fence', () => {
    const text = '\uFEFF---\nname: demo\n---\nBody'
    expect(parseMarkdownFile(text, 'memory')).toEqual({ frontmatter: { name: 'demo' }, body: 'Body' })
  })

  it('accepts CRLF line endings', () => {
    const text = '---\r\nname: demo\r\n---\r\nBody'
    expect(parseMarkdownFile(text, 'memory')).toEqual({ frontmatter: { name: 'demo' }, body: 'Body' })
  })

  it('rejects invalid frontmatter YAML', () => {
    expect(() => parseMarkdownFile('---\nname: [unclosed\n---\nBody', 'memory.md'))
      .toThrow(/invalid frontmatter in memory\.md/)
  })

  it('treats an empty frontmatter block as absent', () => {
    expect(parseMarkdownFile('---\n---\nBody', 'memory')).toEqual({ frontmatter: {}, body: 'Body' })
  })

  it('rejects scalar frontmatter', () => {
    expect(() => parseMarkdownFile('---\njust a string\n---\nBody', 'memory.md'))
      .toThrow(/frontmatter in memory\.md must be a mapping of fields/)
  })

  it('rejects list frontmatter', () => {
    expect(() => parseMarkdownFile('---\n- a\n- b\n---\nBody', 'memory.md'))
      .toThrow(/frontmatter in memory\.md must be a mapping of fields/)
  })
})

describe('parseSkillFile', () => {
  it('parses a skill with its required fields and invocation defaults', () => {
    const file = '/plugin/skills/hello/SKILL.md'
    expect(parseSkillFile(file, '---\nname: hello\ndescription: Say hello\n---\nGreet the user.\n')).toEqual({
      name: 'hello',
      description: 'Say hello',
      disableModelInvocation: false,
      userInvocable: false,
      body: 'Greet the user.',
      path: file,
      dir: dirname(file),
    })
  })

  it('reads the optional fields and explicit invocation flags', () => {
    const file = '/plugin/skills/tool/SKILL.md'
    const skill = parseSkillFile(file, [
      '---',
      'name: tool',
      'description: Use tools',
      'argument-hint: pass a tool name',
      'allowed-tools: read, write',
      'disable-model-invocation: true',
      'user-invocable: true',
      '---',
      'Body',
    ].join('\n'))
    expect(skill).toEqual({
      name: 'tool',
      description: 'Use tools',
      argumentHint: 'pass a tool name',
      allowedTools: ['read', 'write'],
      disableModelInvocation: true,
      userInvocable: true,
      body: 'Body',
      path: file,
      dir: dirname(file),
    })
  })

  it('reads allowed-tools as a YAML list', () => {
    const skill = parseSkillFile('/x/SKILL.md', '---\nname: a\ndescription: d\nallowed-tools:\n  - read\n---\nBody')
    expect(skill.allowedTools).toEqual(['read'])
  })

  it('omits allowed-tools when it splits to no entries', () => {
    expect(parseSkillFile('/x/SKILL.md', '---\nname: a\ndescription: d\nallowed-tools: ""\n---\nBody'))
      .not.toHaveProperty('allowedTools')
    expect(parseSkillFile('/x/SKILL.md', '---\nname: a\ndescription: d\nallowed-tools: []\n---\nBody'))
      .not.toHaveProperty('allowedTools')
  })

  it('rejects a missing or empty skill name', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\ndescription: d\n---\nBody')).toThrow(/skill "\/p\/SKILL\.md" has no "name"/)
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: ""\ndescription: d\n---\nBody')).toThrow(/has no "name"/)
  })

  it('rejects a non-kebab-case skill name', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: Bad Name\ndescription: d\n---\nBody'))
      .toThrow(/skill name "Bad Name" in "\/p\/SKILL\.md" is not a valid kebab-case skill name/)
  })

  it('rejects a missing or empty description', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: a\n---\nBody')).toThrow(/has no "description"/)
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: a\ndescription: ""\n---\nBody')).toThrow(/has no "description"/)
  })

  it('rejects an empty body', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: a\ndescription: d\n---\n')).toThrow(/has an empty body/)
  })

  it('rejects a non-string description', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: a\ndescription: 42\n---\nBody')).toThrow(/"description" in \/p\/SKILL\.md must be a string/)
  })

  it('rejects a non-boolean invocation flag', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: a\ndescription: d\nuser-invocable: yes\n---\nBody'))
      .toThrow(/"user-invocable" in \/p\/SKILL\.md must be a boolean/)
  })

  it('rejects a malformed allowed-tools field', () => {
    expect(() => parseSkillFile('/p/SKILL.md', '---\nname: a\ndescription: d\nallowed-tools: 42\n---\nBody'))
      .toThrow(/"allowed-tools" in \/p\/SKILL\.md must be a comma-separated string or a string list/)
  })
})

describe('parseCommandFile', () => {
  it('uses the frontmatter description when present', () => {
    expect(parseCommandFile('/plugin/commands/review.md', '---\ndescription: Review the diff\n---\nReview this change.')).toEqual({
      name: 'review',
      description: 'Review the diff',
      body: 'Review this change.',
      path: '/plugin/commands/review.md',
    })
  })

  it('falls back to the first non-empty body line', () => {
    expect(parseCommandFile('/plugin/commands/review.md', 'First line is the description\nSecond line')).toEqual({
      name: 'review',
      description: 'First line is the description',
      body: 'First line is the description\nSecond line',
      path: '/plugin/commands/review.md',
    })
  })

  it('skips whitespace-only lines when falling back', () => {
    const command = parseCommandFile('/plugin/commands/review.md', '   \n\t \nReal first line')
    expect(command.description).toBe('Real first line')
  })

  it('falls back to the body when the frontmatter description is blank', () => {
    const command = parseCommandFile('/plugin/commands/review.md', '---\ndescription: ""\n---\nBody first line')
    expect(command.description).toBe('Body first line')
  })

  it('reads the argument-hint', () => {
    const command = parseCommandFile('/plugin/commands/review.md', '---\nargument-hint: pass a path\n---\nBody')
    expect(command.argumentHint).toBe('pass a path')
  })

  it('rejects an invalid command file name', () => {
    expect(() => parseCommandFile('/plugin/commands/BadName.md', 'Body')).toThrow(/not a valid command name/)
  })

  it('rejects an empty body', () => {
    expect(() => parseCommandFile('/plugin/commands/review.md', '---\n---\n')).toThrow(/has an empty body/)
  })

  it('rejects a non-string description', () => {
    expect(() => parseCommandFile('/plugin/commands/review.md', '---\ndescription: 42\n---\nBody')).toThrow(/must be a string/)
  })
})

describe('parseAgentFile', () => {
  it('derives the name from the file basename', () => {
    expect(parseAgentFile('/plugin/agents/worker.md', 'You are a worker.')).toEqual({
      name: 'worker',
      body: 'You are a worker.',
      path: '/plugin/agents/worker.md',
    })
  })

  it('reads the frontmatter name, tools, description, and model', () => {
    const agent = parseAgentFile('/plugin/agents/w.md', '---\nname: worker\ntools: read, write\ndescription: a worker\nmodel: sonnet\n---\nBody')
    expect(agent).toEqual({
      name: 'worker',
      tools: ['read', 'write'],
      description: 'a worker',
      model: 'sonnet',
      body: 'Body',
      path: '/plugin/agents/w.md',
    })
  })

  it('omits blank description and model overrides', () => {
    const agent = parseAgentFile('/plugin/agents/w.md', '---\ndescription: ""\nmodel: ""\n---\nBody')
    expect(agent).not.toHaveProperty('description')
    expect(agent).not.toHaveProperty('model')
  })

  it('rejects an invalid agent name', () => {
    expect(() => parseAgentFile('/plugin/agents/w.md', '---\nname: Bad Name\n---\nBody')).toThrow(/not a valid agent name/)
  })

  it('rejects an empty body', () => {
    expect(() => parseAgentFile('/plugin/agents/w.md', '---\n---\n')).toThrow(/has an empty body/)
  })

  it('parses a body containing a {{...}} group verbatim; the mount step skips it with a warning', () => {
    const agent = parseAgentFile('/plugin/agents/w.md', 'Render as {{value}} here.')
    expect(agent.body).toBe('Render as {{value}} here.')
  })

  it('detects interpolation groups without closing-order false positives', () => {
    expect(hasInterpolationGroup('a {{x}} b')).toBe(true)
    expect(hasInterpolationGroup('}} then {{')).toBe(false)
    expect(hasInterpolationGroup('{{ unclosed')).toBe(false)
    expect(hasInterpolationGroup('plain')).toBe(false)
  })

  it('accepts an unclosed opening brace as literal prose', () => {
    const agent = parseAgentFile('/plugin/agents/w.md', 'Use {{ literal braces without closure')
    expect(agent.body).toBe('Use {{ literal braces without closure')
  })

  it('accepts closing braces that precede the opening brace', () => {
    const agent = parseAgentFile('/plugin/agents/w.md', 'close }} first, then {{ open')
    expect(agent.body).toBe('close }} first, then {{ open')
  })
})

describe('parseMcpJson', () => {
  it('parses a server map', () => {
    expect(parseMcpJson(JSON.stringify({ mcpServers: { a: { command: 'node' } } }), '/p/.mcp.json'))
      .toEqual({ a: { command: 'node' } })
  })

  it('returns an empty map when mcpServers is absent', () => {
    expect(parseMcpJson('{}', '/p/.mcp.json')).toEqual({})
  })

  it('rejects invalid JSON', () => {
    expect(() => parseMcpJson('{nope', '/p/.mcp.json')).toThrow(/"\/p\/\.mcp\.json" is not valid JSON/)
  })

  it('rejects a non-object root', () => {
    expect(() => parseMcpJson('"text"', '/p/.mcp.json')).toThrow(/must contain a JSON object/)
    expect(() => parseMcpJson('[]', '/p/.mcp.json')).toThrow(/must contain a JSON object/)
  })

  it('rejects a non-object mcpServers value', () => {
    expect(() => parseMcpJson(JSON.stringify({ mcpServers: 'x' }), '/p/.mcp.json'))
      .toThrow(/"mcpServers" in \/p\/\.mcp\.json must be an object/)
  })

  it('rejects a non-object server entry', () => {
    expect(() => parseMcpJson(JSON.stringify({ mcpServers: { a: 'x' } }), '/p/.mcp.json'))
      .toThrow(/MCP server "a" in \/p\/\.mcp\.json must be an object/)
  })
})

describe('discoverPluginRoots', () => {
  it('keeps explicit plugins in config order, resolved and deduplicated', () => {
    const dir = tempDir()
    const a = writePlugin(join(dir, 'a'), { name: 'a' })
    const b = writePlugin(join(dir, 'b'), { name: 'b' })
    expect(discoverPluginRoots([a, b, a], [], 4)).toEqual([a, b])
  })

  it('rejects a missing explicit plugin root', () => {
    expect(() => discoverPluginRoots([join(tempDir(), 'nope')], [], 4)).toThrow(/does not exist/)
  })

  it('rejects an explicit root without a manifest', () => {
    expect(() => discoverPluginRoots([tempDir()], [], 4)).toThrow(/has no \.claude-plugin\/plugin\.json/)
  })

  it('rejects a missing scan root', () => {
    expect(() => discoverPluginRoots([], [join(tempDir(), 'nope')], 4)).toThrow(/scan root .* does not exist/)
  })

  it('finds a plugin root that is itself a scan root even at depth 0', () => {
    const dir = writePlugin(tempDir(), { name: 'self' })
    expect(discoverPluginRoots([], [dir], 0)).toEqual([dir])
  })

  it('scans nested plugin roots in deterministic order and deduplicates explicit entries', () => {
    const dir = tempDir()
    const explicit = writePlugin(join(dir, 'p-explicit'), { name: 'explicit' })
    const nest = join(dir, 'scan')
    writePlugin(join(nest, 'zeta'), { name: 'zeta' })
    writePlugin(join(nest, 'alpha'), { name: 'alpha' })
    expect(discoverPluginRoots([explicit], [nest], 4)).toEqual([explicit, join(nest, 'alpha'), join(nest, 'zeta')])
  })

  it('respects maxScanDepth', () => {
    const dir = tempDir()
    const nest = join(dir, 'scan')
    writePlugin(join(nest, 'shallow'), { name: 'shallow' })
    writePlugin(join(nest, 'level1', 'level2', 'deep'), { name: 'deep' })
    expect(discoverPluginRoots([], [nest], 1)).toEqual([join(nest, 'shallow')])
  })

  it('stops descending at a plugin root', () => {
    const dir = tempDir()
    const nest = join(dir, 'scan')
    const outer = writePlugin(join(nest, 'outer'), { name: 'outer' })
    writePlugin(join(outer, 'inner'), { name: 'inner' })
    expect(discoverPluginRoots([], [nest], 4)).toEqual([outer])
  })

  it('skips hidden directories, node_modules, symlinks, and files during the scan', () => {
    const dir = tempDir()
    const nest = join(dir, 'scan')
    writePlugin(join(nest, '.hidden'), { name: 'hidden' })
    writePlugin(join(nest, 'node_modules', 'pkg'), { name: 'pkg' })
    const target = writePlugin(join(dir, 'real'), { name: 'real' })
    symlinkSync(target, join(nest, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(nest, 'file.txt'), 'x')
    expect(discoverPluginRoots([], [nest], 4)).toEqual([])
  })

  it('fails loud when a scan root is not a readable directory', () => {
    const dir = tempDir()
    const file = join(dir, 'scan-root-file')
    writeFileSync(file, 'x')
    expect(() => discoverPluginRoots([], [file], 4)).toThrow(/could not read .* while scanning/)
  })
})

describe('loadPlugin', () => {
  it('rejects a root without a manifest', () => {
    expect(() => loadPlugin(tempDir())).toThrow(/has no \.claude-plugin\/plugin\.json/)
  })

  it('rejects an invalid-JSON manifest', () => {
    expect(() => loadPlugin(writePlugin(tempDir(), '{not json'))).toThrow(/is not valid JSON/)
  })

  it('rejects an unreadable manifest, like a directory at the manifest path', () => {
    const dir = tempDir()
    mkdirSync(join(dir, PLUGIN_MANIFEST_DIR, PLUGIN_MANIFEST_FILE), { recursive: true })
    expect(() => loadPlugin(dir)).toThrow(/could not read/)
  })

  it('rejects non-object manifest roots', () => {
    expect(() => loadPlugin(writePlugin(tempDir(), []))).toThrow(/must contain a JSON object/)
    expect(() => loadPlugin(writePlugin(tempDir(), null))).toThrow(/must contain a JSON object/)
    expect(() => loadPlugin(writePlugin(tempDir(), '"text"'))).toThrow(/must contain a JSON object/)
  })

  it('rejects a manifest without a usable string name', () => {
    expect(() => loadPlugin(writePlugin(tempDir(), {}))).toThrow(/has no string "name"/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: '' }))).toThrow(/has no string "name"/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 42 }))).toThrow(/has no string "name"/)
  })

  it('parses the full metadata surface and trims the name', () => {
    const dir = writePlugin(tempDir(), {
      name: ' Demo ',
      description: 'A demo',
      version: '1.2.3',
      homepage: 'https://example.com',
      license: 'MIT',
      author: { name: 'Ana', email: 'a@example.com', url: 'https://a.example.com' },
      repository: { type: 'git', url: 'https://repo.example.com' },
      keywords: ['demo', 'bridge'],
    })
    const plugin = loadPlugin(dir)
    expect(plugin.root).toBe(dir)
    expect(plugin.metadata).toEqual({
      name: 'Demo',
      description: 'A demo',
      version: '1.2.3',
      homepage: 'https://example.com',
      license: 'MIT',
      author: { name: 'Ana', email: 'a@example.com', url: 'https://a.example.com' },
      repository: { type: 'git', url: 'https://repo.example.com' },
      keywords: ['demo', 'bridge'],
    })
    expect(plugin.components).toEqual({ skills: [], commands: [], agents: [], mcpServers: {} })
  })

  it('accepts string author and repository and comma-separated keywords', () => {
    const plugin = loadPlugin(writePlugin(tempDir(), {
      name: 'p',
      author: 'Ana',
      repository: 'https://repo.example.com',
      keywords: 'a, b',
    }))
    expect(plugin.metadata.author).toBe('Ana')
    expect(plugin.metadata.repository).toBe('https://repo.example.com')
    expect(plugin.metadata.keywords).toEqual(['a', 'b'])
  })

  it('keeps empty author and repository objects', () => {
    const plugin = loadPlugin(writePlugin(tempDir(), { name: 'p', author: {}, repository: {} }))
    expect(plugin.metadata.author).toEqual({})
    expect(plugin.metadata.repository).toEqual({})
  })

  it('rejects malformed author and repository values', () => {
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', author: ['x'] })))
      .toThrow(/"author" in .* must be a string or an object/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', author: { name: 42 } })))
      .toThrow(/"name" in .* must be a string/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', repository: 42 })))
      .toThrow(/"repository" in .* must be a string or an object/)
  })

  it('rejects malformed scalar metadata fields', () => {
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', description: 42 }))).toThrow(/"description" in .* must be a string/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', version: 42 }))).toThrow(/"version" in .* must be a string/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', homepage: 42 }))).toThrow(/"homepage" in .* must be a string/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', license: 42 }))).toThrow(/"license" in .* must be a string/)
    expect(() => loadPlugin(writePlugin(tempDir(), { name: 'p', keywords: 42 })))
      .toThrow(/"keywords" in .* must be a comma-separated string or a string list/)
  })

  it('loads skills, commands, agents, hooks, and MCP servers from a full plugin', () => {
    const dir = writePlugin(tempDir(), { name: 'full' }, {
      'skills/greet/SKILL.md': '---\nname: greet\ndescription: Greet\n---\nSay hi.',
      'commands/review.md': '---\ndescription: Review\n---\nReview $ARGUMENTS',
      'agents/worker.md': 'You are a worker.',
      'hooks/hooks.json': '{"hooks":{}}',
      '.mcp.json': '{"mcpServers":{"s":{"command":"node"}}}',
    })
    const plugin = loadPlugin(dir)
    expect(plugin.components.skills.map(skill => skill.name)).toEqual(['greet'])
    expect(plugin.components.commands.map(command => command.name)).toEqual(['review'])
    expect(plugin.components.agents.map(agent => agent.name)).toEqual(['worker'])
    expect(plugin.components.hooksFile).toBe(join(dir, 'hooks', 'hooks.json'))
    expect(plugin.components.mcpServers).toEqual({ s: { command: 'node' } })
  })

  it('skips non-skill entries, hidden directories, and symlinks in skills/', () => {
    const dir = writePlugin(tempDir(), { name: 'p' }, {
      'skills/good/SKILL.md': '---\nname: good\ndescription: Good\n---\nBody',
    })
    const skillsDir = join(dir, 'skills')
    mkdirSync(join(skillsDir, '.hidden'))
    writeFileSync(join(skillsDir, '.hidden', 'SKILL.md'), '---\nname: hidden\ndescription: d\n---\nBody')
    mkdirSync(join(skillsDir, 'no-skill-file'))
    writeFileSync(join(skillsDir, 'a-file.txt'), 'x')
    const outside = writePlugin(join(dir, 'outside'), { name: 'outside' })
    symlinkSync(outside, join(skillsDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const plugin = loadPlugin(dir)
    expect(plugin.components.skills.map(skill => skill.name)).toEqual(['good'])
  })

  it('skips non-command entries, directories, and symlinks in commands/', () => {
    const dir = writePlugin(tempDir(), { name: 'p' }, {
      'commands/ok.md': 'Body',
    })
    const commandsDir = join(dir, 'commands')
    writeFileSync(join(commandsDir, 'notes.txt'), 'x')
    mkdirSync(join(commandsDir, 'folder'))
    writeFileSync(join(dir, 'elsewhere.md'), 'Body')
    symlinkSync(join(dir, 'elsewhere.md'), join(commandsDir, 'link.md'))
    const plugin = loadPlugin(dir)
    expect(plugin.components.commands.map(command => command.name)).toEqual(['ok'])
  })

  it('skips non-agent entries, directories, and symlinks in agents/', () => {
    const dir = writePlugin(tempDir(), { name: 'p' }, {
      'agents/ok.md': 'Body',
    })
    const agentsDir = join(dir, 'agents')
    writeFileSync(join(agentsDir, 'notes.txt'), 'x')
    mkdirSync(join(agentsDir, 'folder'))
    writeFileSync(join(dir, 'elsewhere.md'), 'Body')
    symlinkSync(join(dir, 'elsewhere.md'), join(agentsDir, 'link.md'))
    const plugin = loadPlugin(dir)
    expect(plugin.components.agents.map(agent => agent.name)).toEqual(['ok'])
  })
})
