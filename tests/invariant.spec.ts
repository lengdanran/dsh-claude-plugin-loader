import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import InvariantRegistry from '@deepseek-ai/dsh-invariants'
import * as LoaderInvariant from '../src/invariant.ts'

describe('claude-plugin-loader invariant companion', () => {
  it('registers the package ownership with an empty installer', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry, { enabled: true })
    await expect(ctx.plugin(LoaderInvariant).await()).resolves.toBeDefined()
    await ctx.fiber.dispose()
  })
})
