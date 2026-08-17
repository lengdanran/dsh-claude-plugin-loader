import { describe, expect, it, vi } from 'vitest'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { buildCommandDefinition, mapMcpServer, renderCommandBody, sanitizeMcpServerName } from '../src/mapping.ts'

/**
 * Pure conversion unit tests: template rendering, server-name sanitizing, and
 * `.mcp.json` mapping are total functions over validated inputs, so they need
 * no cordis context or filesystem fixtures.
 */

const STDIO_OPTIONS = {
  pluginName: 'demo',
  pluginRoot: '/plugins/demo',
  serverKey: 'main',
  toolCallTimeoutMs: 30_000,
  failOnStartupError: false,
}

describe('renderCommandBody', () => {
  it('substitutes $ARGUMENTS with the trimmed input', () => {
    expect(renderCommandBody('Review: $ARGUMENTS', '  the diff  ', '/p')).toBe('Review: the diff')
  })

  it('substitutes $ARGUMENTS with the empty string when there is no input', () => {
    expect(renderCommandBody('Review: $ARGUMENTS', '', '/p')).toBe('Review: ')
  })

  it('prefers $ARGUMENTS over positional references', () => {
    expect(renderCommandBody('$ARGUMENTS over $1', 'a b', '/p')).toBe('a b over $1')
  })

  it('substitutes positional references from whitespace-split arguments', () => {
    expect(renderCommandBody('First $1, second $2, third $3', 'one two', '/p')).toBe('First one, second two, third ')
  })

  it('substitutes missing positionals with the empty string and reads none from empty input', () => {
    expect(renderCommandBody('Only $3 here', '', '/p')).toBe('Only  here')
  })

  it('treats $10 as literal text and falls back to appending the input', () => {
    expect(renderCommandBody('Keep $10', 'x', '/p')).toBe('Keep $10 x')
  })

  it('appends the input to a body without placeholders', () => {
    expect(renderCommandBody('Translate this', '你好', '/p')).toBe('Translate this 你好')
  })

  it('leaves a placeholder-free body unchanged without input', () => {
    expect(renderCommandBody('Translate this', '', '/p')).toBe('Translate this')
  })

  it('substitutes ${CLAUDE_PLUGIN_ROOT} after rendering', () => {
    expect(renderCommandBody('Read ${CLAUDE_PLUGIN_ROOT}/notes.md $ARGUMENTS', 'now', '/plugins/demo'))
      .toBe('Read /plugins/demo/notes.md now')
  })

  it('substitutes ${CLAUDE_PLUGIN_ROOT} in a body without argument placeholders', () => {
    expect(renderCommandBody('Read ${CLAUDE_PLUGIN_ROOT}/notes.md', '', '/plugins/demo'))
      .toBe('Read /plugins/demo/notes.md')
  })
})

describe('sanitizeMcpServerName', () => {
  it('derives a lowercase name from the plugin name and server key', () => {
    expect(sanitizeMcpServerName('My Plugin', 'Awesome Server!')).toBe('my-plugin-awesome-server')
  })

  it('collapses and trims runs of separators', () => {
    expect(sanitizeMcpServerName('a', '-b-')).toBe('a-b')
  })

  it('truncates the name to 32 characters', () => {
    expect(sanitizeMcpServerName('x'.repeat(20), 'y'.repeat(20))).toHaveLength(32)
    expect(sanitizeMcpServerName('x'.repeat(20), 'y'.repeat(20))).toBe('x'.repeat(20) + '-' + 'y'.repeat(11))
  })

  it('rejects a source that sanitizes to nothing', () => {
    expect(() => sanitizeMcpServerName('!!!', '###')).toThrow(/could not derive an MCP server name/)
  })
})

describe('mapMcpServer', () => {
  it('maps a stdio server with defaulted type and substituted fields', () => {
    const result = mapMcpServer({
      command: '${CLAUDE_PLUGIN_ROOT}/bin/server',
      args: ['--config', '${CLAUDE_PLUGIN_ROOT}/config.json'],
      env: { TOKEN: '${CLAUDE_PLUGIN_ROOT}/token' },
      cwd: '${CLAUDE_PLUGIN_ROOT}/work',
    }, STDIO_OPTIONS)
    expect(result).toEqual({
      kind: 'mount',
      config: {
        transport: 'stdio',
        serverName: 'demo-main',
        command: '/plugins/demo/bin/server',
        args: ['--config', '/plugins/demo/config.json'],
        env: { TOKEN: '/plugins/demo/token' },
        cwd: '/plugins/demo/work',
        toolCallTimeoutMs: 30_000,
        failOnStartupError: false,
      },
    })
  })

  it('maps an explicit stdio server with empty args, env, and cwd', () => {
    const result = mapMcpServer({ type: 'stdio', command: 'node' }, STDIO_OPTIONS)
    expect(result).toEqual({
      kind: 'mount',
      config: {
        transport: 'stdio',
        serverName: 'demo-main',
        command: 'node',
        args: [],
        env: {},
        cwd: '',
        toolCallTimeoutMs: 30_000,
        failOnStartupError: false,
      },
    })
  })

  it('maps an http server with substituted url and headers', () => {
    const result = mapMcpServer({
      type: 'http',
      url: 'https://example.com${CLAUDE_PLUGIN_ROOT}',
      headers: { Authorization: 'Bearer ${CLAUDE_PLUGIN_ROOT}' },
    }, STDIO_OPTIONS)
    expect(result).toEqual({
      kind: 'mount',
      config: {
        transport: 'streamable-http',
        serverName: 'demo-main',
        url: 'https://example.com/plugins/demo',
        headers: { Authorization: 'Bearer /plugins/demo' },
        toolCallTimeoutMs: 30_000,
        failOnStartupError: false,
      },
    })
  })

  it('defaults http headers to an empty object', () => {
    const result = mapMcpServer({ type: 'http', url: 'https://example.com' }, STDIO_OPTIONS)
    expect(result.kind).toBe('mount')
    if (result.kind === 'mount' && result.config.transport === 'streamable-http') {
      expect(result.config.headers).toEqual({})
    }
  })

  it('skips sse servers with a documented reason', () => {
    expect(mapMcpServer({ type: 'sse', url: 'https://example.com' }, STDIO_OPTIONS)).toEqual({
      kind: 'skip',
      reason: 'MCP server "main" in plugin "demo" uses the "sse" transport, which the harness does not support',
    })
  })

  it('rejects an unsupported transport type', () => {
    expect(() => mapMcpServer({ type: 'ws', command: 'node' }, STDIO_OPTIONS)).toThrow(/unsupported "type" "ws"/)
    expect(() => mapMcpServer({ type: 42, command: 'node' }, STDIO_OPTIONS)).toThrow(/unsupported "type" 42/)
  })

  it('rejects an http server without a string url', () => {
    expect(() => mapMcpServer({ type: 'http' }, STDIO_OPTIONS)).toThrow(/has no string "url"/)
    expect(() => mapMcpServer({ type: 'http', url: '' }, STDIO_OPTIONS)).toThrow(/has no string "url"/)
    expect(() => mapMcpServer({ type: 'http', url: 42 }, STDIO_OPTIONS)).toThrow(/has no string "url"/)
  })

  it('rejects malformed http headers', () => {
    expect(() => mapMcpServer({ type: 'http', url: 'u', headers: 'x' }, STDIO_OPTIONS)).toThrow(/non-object "headers"/)
    expect(() => mapMcpServer({ type: 'http', url: 'u', headers: ['x'] }, STDIO_OPTIONS)).toThrow(/non-object "headers"/)
    expect(() => mapMcpServer({ type: 'http', url: 'u', headers: { a: 1 } }, STDIO_OPTIONS)).toThrow(/non-string "headers" value/)
  })

  it('rejects a stdio server without a string command', () => {
    expect(() => mapMcpServer({}, STDIO_OPTIONS)).toThrow(/has no string "command"/)
    expect(() => mapMcpServer({ command: '' }, STDIO_OPTIONS)).toThrow(/has no string "command"/)
    expect(() => mapMcpServer({ command: 42 }, STDIO_OPTIONS)).toThrow(/has no string "command"/)
  })

  it('rejects malformed stdio args, env, and cwd', () => {
    expect(() => mapMcpServer({ command: 'node', args: 'x' }, STDIO_OPTIONS)).toThrow(/non-string "args"/)
    expect(() => mapMcpServer({ command: 'node', args: [1] }, STDIO_OPTIONS)).toThrow(/non-string "args"/)
    expect(() => mapMcpServer({ command: 'node', env: 'x' }, STDIO_OPTIONS)).toThrow(/non-object "env"/)
    expect(() => mapMcpServer({ command: 'node', env: ['x'] }, STDIO_OPTIONS)).toThrow(/non-object "env"/)
    expect(() => mapMcpServer({ command: 'node', env: { a: 1 } }, STDIO_OPTIONS)).toThrow(/non-string "env" value/)
    expect(() => mapMcpServer({ command: 'node', cwd: 42 }, STDIO_OPTIONS)).toThrow(/non-string "cwd"/)
  })

  it('propagates an underivable server name', () => {
    expect(() => mapMcpServer({ command: 'node' }, { ...STDIO_OPTIONS, pluginName: '!!!', serverKey: '###' }))
      .toThrow(/could not derive an MCP server name/)
  })
})

describe('buildCommandDefinition', () => {
  type Invocation = Parameters<NonNullable<CommandDefinition['handler']>>[0]

  it('builds a definition with the input hint and steers the rendered body into the agent', () => {
    const command = {
      name: 'review',
      description: 'Review the diff',
      argumentHint: 'pass a path',
      body: 'Review $ARGUMENTS now',
      path: '/p/commands/review.md',
    }
    const steer = vi.fn()
    const definition = buildCommandDefinition(command, '/plugins/demo')
    expect(definition).toMatchObject({
      name: 'review',
      description: 'Review the diff',
      input: { hint: 'pass a path' },
    })
    expect(typeof definition.handler).toBe('function')
    const result = definition.handler({
      commandId: 'review',
      agent: { steer },
      rawInput: '  the diff  ',
      signal: new AbortController().signal,
    } as unknown as Invocation)
    expect(result).toEqual({ kind: 'success' })
    expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      content: [{ type: 'text', text: 'Review the diff now' }],
      source: { kind: 'user' },
    }))
  })

  it('omits the input hint when the command declares none', () => {
    const definition = buildCommandDefinition({
      name: 'plain',
      description: 'Plain',
      body: 'Plain body',
      path: '/p/commands/plain.md',
    }, '/p')
    expect(definition).not.toHaveProperty('input')
  })
})
