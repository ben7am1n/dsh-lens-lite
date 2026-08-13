import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local'
import * as LensLite from '../src/index.ts'
import type { CheckerConfig, Config } from '../src/index.ts'

/**
 * Behavior suite for post-edit diagnostics, driven through the real
 * `tools/post-execute` waterfall against the real local subprocess provider.
 * The "checkers" are `node -e` programs, so the assertions cover actual
 * spawning, exit-code classification, stream selection, and timeouts without
 * depending on any toolchain being installed.
 */

const NODE = process.execPath

/** A checker built from an inline node program, with the bounds tests need. */
function nodeChecker(program: string, overrides: Partial<CheckerConfig> = {}): CheckerConfig {
  return {
    name: 'probe',
    extensions: ['.ts'],
    argv: [NODE, '-e', program],
    cwd: '.',
    timeoutMs: 30000,
    graceMs: 2000,
    maxOutputBytes: 65536,
    cleanExitCodes: [0],
    streams: ['stdout', 'stderr'],
    ...overrides,
  }
}

/** Boot a context with the local subprocess provider and the plugin under test. */
async function harness(config: Partial<Config> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SubprocessLocal)
  // The declared `Config` is the post-validation shape; callers pass the
  // partial a cordis.yml would, and the schema fills the rest.
  await ctx.plugin(LensLite, config as Config)
  return ctx
}

/** A successful `write` result naming `path`, the shape the fs tools return. */
function writeResult(path: string): Readonly<ToolExecutionResult> {
  return { isError: false, value: { path, operation: 'update' }, content: [{ type: 'text', text: 'ok' }] } as ToolExecutionResult
}

/** A minimal execution record; only the fields this plugin reads are populated. */
function execution(name: string, args: Record<string, unknown>): ToolExecution {
  return {
    name,
    arguments: args,
    signal: new AbortController().signal,
  } as unknown as ToolExecution
}

/** Drive one post-execute pass and return the resulting decision. */
function postExecute(
  ctx: Context, exec: ToolExecution, result: Readonly<ToolExecutionResult>,
  downstream: PostToolDecision = { kind: 'accept' },
): Promise<PostToolDecision> {
  return ctx.waterfall('tools/post-execute', exec, result, () => Promise.resolve(downstream))
}

/** Joined text of every context a decision attached. */
function attachedText(decision: PostToolDecision): string {
  return (decision.additionalContexts ?? [])
    .map(message => message.content.map(block => block.type === 'text' ? block.text : '').join(''))
    .join('\n---\n')
}

/** A real `.ts` file on disk, so paths in assertions are honest absolute paths. */
async function scratchFile(extension = '.ts'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lens-lite-'))
  const path = join(dir, `subject${extension}`)
  await writeFile(path, 'export const x = 1\n')
  return path
}

describe('finding reporting', () => {
  it('attaches a failing checker output as tool-result context', async () => {
    const path = await scratchFile()
    const ctx = await harness({ checkers: [nodeChecker('console.log("TS1005: oops"); process.exit(1)')] })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(decision.kind).toBe('accept')
    expect(attachedText(decision)).toContain('TS1005: oops')
    expect(attachedText(decision)).toContain(path)
    await ctx.fiber.dispose()
  })

  it('stays silent when the checker exits clean', async () => {
    const path = await scratchFile()
    const ctx = await harness({ checkers: [nodeChecker('console.log("nothing to report")')] })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(decision.additionalContexts).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('reads only the streams the checker declares', async () => {
    const path = await scratchFile()
    const program = 'console.log("on-stdout"); console.error("on-stderr"); process.exit(1)'
    const ctx = await harness({ checkers: [nodeChecker(program, { streams: ['stderr'] })] })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(attachedText(decision)).toContain('on-stderr')
    expect(attachedText(decision)).not.toContain('on-stdout')
    await ctx.fiber.dispose()
  })

  it('treats a configured non-zero code as clean', async () => {
    const path = await scratchFile()
    const ctx = await harness({
      checkers: [nodeChecker('console.log("advisory"); process.exit(3)', { cleanExitCodes: [0, 3] })],
    })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(decision.additionalContexts).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('runs every checker claiming the extension and labels each block', async () => {
    const path = await scratchFile()
    const ctx = await harness({
      checkers: [
        nodeChecker('console.log("from-one"); process.exit(1)', { name: 'one' }),
        nodeChecker('console.log("from-two"); process.exit(1)', { name: 'two' }),
      ],
    })
    const decision = await postExecute(ctx, execution('edit', { file_path: path }), writeResult(path))

    const text = attachedText(decision)
    expect(text).toContain('## one')
    expect(text).toContain('from-one')
    expect(text).toContain('## two')
    expect(text).toContain('from-two')
    await ctx.fiber.dispose()
  })
})

describe('selection', () => {
  it('ignores tools outside the watched list', async () => {
    const path = await scratchFile()
    const ctx = await harness({
      tools: ['write'],
      checkers: [nodeChecker('console.log("should not run"); process.exit(1)')],
    })
    const decision = await postExecute(ctx, execution('read', { file_path: path }), writeResult(path))

    expect(decision.additionalContexts).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('ignores a file whose extension no checker claims', async () => {
    const path = await scratchFile('.md')
    const ctx = await harness({ checkers: [nodeChecker('console.log("no"); process.exit(1)')] })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(decision.additionalContexts).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('ignores a failed edit', async () => {
    const path = await scratchFile()
    const ctx = await harness({ checkers: [nodeChecker('console.log("no"); process.exit(1)')] })
    const failed = {
      isError: true, error: { message: 'nope' }, content: [{ type: 'text', text: 'nope' }],
    } as unknown as ToolExecutionResult
    const decision = await postExecute(ctx, execution('write', { file_path: path }), failed)

    expect(decision.additionalContexts).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('prefers the canonical result path over the model-supplied argument', async () => {
    const path = await scratchFile()
    const ctx = await harness({ checkers: [nodeChecker('console.log("hit"); process.exit(1)')] })
    // The argument names a `.md` file no checker claims; the resolved canonical
    // path is the `.ts` file that was actually written.
    const decision = await postExecute(
      ctx, execution('write', { file_path: '/tmp/decoy.md' }), writeResult(path))

    expect(attachedText(decision)).toContain(path)
    await ctx.fiber.dispose()
  })
})

describe('chain semantics', () => {
  it('keeps a downstream listener s contexts and appends its own after them', async () => {
    const path = await scratchFile()
    const ctx = await harness({ checkers: [nodeChecker('console.log("mine"); process.exit(1)')] })
    const theirs = { kind: 'accept', additionalContexts: [
      { role: 'user', content: [{ type: 'text', text: 'theirs' }], source: { kind: 'user' } },
    ] } as unknown as PostToolDecision
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path), theirs)

    const contexts = decision.additionalContexts ?? []
    expect(contexts).toHaveLength(2)
    expect(contexts[0]?.source).toEqual({ kind: 'user' })
    expect(contexts[1]?.source).toMatchObject({ kind: 'plugin', plugin: 'lens-lite', form: 'notice' })
    expect(attachedText(decision)).toContain('mine')
    await ctx.fiber.dispose()
  })

  it('does not lint a call a downstream listener blocked', async () => {
    const path = await scratchFile()
    const ctx = await harness({ checkers: [nodeChecker('console.log("should not run"); process.exit(1)')] })
    const blocked: PostToolDecision = { kind: 'block', feedback: [{ type: 'text', text: 'denied' }] }
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path), blocked)

    expect(decision).toEqual(blocked)
    await ctx.fiber.dispose()
  })
})

describe('robustness', () => {
  it('reports a timeout instead of hanging the result', async () => {
    const path = await scratchFile()
    const ctx = await harness({
      checkers: [nodeChecker('setTimeout(() => {}, 60000)', { timeoutMs: 300, graceMs: 100 })],
    })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(attachedText(decision)).toContain('timed out after 300ms')
    await ctx.fiber.dispose()
  })

  it('reports an unresolvable executable once, then goes quiet', async () => {
    const path = await scratchFile()
    const ctx = await harness({
      checkers: [nodeChecker('', { argv: ['definitely-not-a-real-binary-xyz', '{file}'] })],
    })
    const first = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))
    const second = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(attachedText(first)).toContain('checker unavailable')
    expect(second.additionalContexts).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('caps model-visible diagnostics and says how much was dropped', async () => {
    const path = await scratchFile()
    const ctx = await harness({
      maxDiagnosticChars: 100,
      checkers: [nodeChecker('console.log("E".repeat(5000)); process.exit(1)')],
    })
    const decision = await postExecute(ctx, execution('write', { file_path: path }), writeResult(path))

    expect(attachedText(decision)).toContain('more chars truncated')
    expect(attachedText(decision).length).toBeLessThan(1000)
    await ctx.fiber.dispose()
  })
})

describe('fail-loud config', () => {
  it('rejects a checker with an empty argv', async () => {
    await expect(harness({ checkers: [nodeChecker('', { argv: [] })] })).rejects.toThrow('empty `argv`')
  })

  it('rejects a checker claiming no extensions', async () => {
    await expect(harness({ checkers: [nodeChecker('', { extensions: [] })] })).rejects.toThrow('claims no `extensions`')
  })

  it('rejects duplicate checker names', async () => {
    await expect(harness({ checkers: [nodeChecker(''), nodeChecker('')] })).rejects.toThrow('duplicate checker name')
  })

  it('rejects a non-positive timeout', async () => {
    await expect(harness({ checkers: [nodeChecker('', { timeoutMs: 0 })] })).rejects.toThrow('invalid timeoutMs')
  })
})
