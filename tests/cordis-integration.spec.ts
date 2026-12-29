import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime from '@deepseek-ai/dsh-web'
import { apply, MOLI_FETCH_PROVIDER_ID, WEB_FETCH_MOLI_SETTINGS_NAMESPACE } from '../src/index.ts'
import { Config, resolveConfig, type ResolvedConfig } from '../src/config.ts'

describe('dsh-web-fetch-moli Cordis integration', () => {
  it('registers moli fetch provider into ctx.web', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    apply(ctx, { backend: 'cdp' } as Config)

    const web = ctx.web as any
    expect(web.fetchProviders.has(MOLI_FETCH_PROVIDER_ID)).toBe(true)
    const moliProvider = web.fetchProviders.get(MOLI_FETCH_PROVIDER_ID)
    expect(moliProvider.available()).toBe(true)
  })

  it('resolves moli when fetchProvider is configured to moli', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    apply(ctx, { backend: 'cdp' } as Config)

    const provider = (ctx.web as any).fetchProviders.get('moli')
    expect(provider.id).toBe('moli')
    expect(provider.available()).toBe(true)
  })

  /**
   * The budget is raised on `exec.definition` so the provider's own deadline
   * always expires first (`WEB_FETCH_TIMEOUT`), with `timeout-policy` as a
   * backstop. Equal budgets would race and let `TOOL_TIMEOUT` mask the specific
   * code. Reading `exec.definition` directly (rather than `ctx.tools.get()`)
   * also works under a PTC root where `ctx.tools.get('web_fetch')` is undefined.
   */
  it('aligns the web_fetch tool budget strictly above the provider deadline (including PTC roots)', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })

    const toolDef: { name: string; timeoutMs?: number } = { name: 'web_fetch', timeoutMs: 30000 }
    // Simulate a PTC root where ctx.tools.get('web_fetch') returns undefined
    // while `tools/execute` carries the resolved ToolDefinition on `exec.definition`.
    const toolsService = {
      get: (_name: string, _agent?: unknown) => undefined,
    }
    ctx.provide('tools', toolsService)

    apply(ctx, { backend: 'cdp', timeoutMs: 60000 } as Config)
    await Promise.resolve()

    expect(toolDef.timeoutMs).toBe(30000)

    let executed = false
    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => {
      executed = true
      return { status: 200 }
    })

    expect(executed).toBe(true)
    expect(toolDef.timeoutMs).toBeGreaterThan(60000)
  })

  /**
   * The registry object is shared, so a mutation that outlives the plugin leaks
   * into whatever mounts next and into every other agent scope reading the same
   * definition. Unload must put it back.
   */
  it('restores the tool budget on dispose instead of leaving it raised', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })

    const toolDef: { name: string; timeoutMs?: number } = { name: 'web_fetch', timeoutMs: 30000 }
    ctx.provide('tools', { get: (name: string) => name === 'web_fetch' ? toolDef : undefined })

    // Mount through a real fiber so the plugin's effects have an owner to be
    // disposed with; `apply()` alone would register them on ctx and never run
    // the cleanup this test is about.
    const fiber = await ctx.plugin({ name: 'dsh-web-fetch-moli-under-test', inject: ['web'], apply },
      { backend: 'cdp', timeoutMs: 60000 } as Config)

    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    expect(toolDef.timeoutMs).toBeGreaterThan(60000)

    await fiber.dispose()
    expect(toolDef.timeoutMs).toBe(30000)
  })

  /**
   * Cordis >= 4.3 awaits async effect disposers during unload, so the managed
   * daemon and CDP connections are gone before a restart mounts the next
   * instance. A fire-and-forget disposer would let `fiber.dispose()` settle first.
   */
  it('awaits provider cleanup when the plugin unloads', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    const fiber = await ctx.plugin({ name: 'dsh-web-fetch-moli-under-test', inject: ['web'], apply },
      { backend: 'cdp' } as Config)

    const provider = (ctx.web as any).fetchProviders.get(MOLI_FETCH_PROVIDER_ID)
    let cleaned = false
    provider.dispose = async () => {
      await new Promise(resolve => { setTimeout(resolve, 30) })
      cleaned = true
    }

    await fiber.dispose()
    expect(cleaned).toBe(true)
    expect((ctx.web as any).fetchProviders.has(MOLI_FETCH_PROVIDER_ID)).toBe(false)
  })

  it('aborts the provider lifecycle signal once the plugin starts unloading', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    const fiber = await ctx.plugin({ name: 'dsh-web-fetch-moli-under-test', inject: ['web'], apply },
      { backend: 'cdp' } as Config)

    const provider = (ctx.web as any).fetchProviders.get(MOLI_FETCH_PROVIDER_ID)
    const lifecycle = provider.lifecycleSignal as AbortSignal
    expect(lifecycle.aborted).toBe(false)
    await fiber.dispose()
    expect(lifecycle.aborted).toBe(true)
  })

  it('serves the settings form for its own row, with every field volatile', async () => {
    // What the settings domain serves is derived from the schema alone: a
    // field without `.volatile()` would be missing from the form, and a schema
    // with no volatile field would not be served at all.
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    apply(ctx, Config({ backend: 'cdp' }) as Config)

    const dict = (Config as unknown as { dict: Record<string, { meta?: { volatile?: boolean } }> }).dict
    expect(Object.keys(dict).sort()).toEqual([
      'autoScrollSentinel', 'backend', 'bypassCsp', 'cdpEndpoint', 'challengeRetries',
      'challengeWaitMs', 'denoise', 'ignoreCertificateErrors', 'maxConcurrency', 'moliPath',
      'shareBrowserContext', 'timeoutMs',
    ].sort())
    for (const field of Object.keys(dict)) expect(dict[field]?.meta?.volatile).toBe(true)
    expect(WEB_FETCH_MOLI_SETTINGS_NAMESPACE).toBe('web-fetch-moli')
  })

  it('reads a live edit at the next operation without re-registering the plugin', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    const toolDef: { name: string; timeoutMs?: number } = { name: 'web_fetch' }
    ctx.provide('tools', { get: (name: string) => name === 'web_fetch' ? toolDef : undefined })

    // Stands in for the Loader: the row keeps the same Config-shaped fields and
    // a committed edit swaps in a freshly resolved reference. A reader that
    // captured the section once would keep reporting 60s below.
    const live: { current: Config } = { current: Config({ backend: 'cdp', timeoutMs: 60_000 }) }
    apply(ctx, {
      get backend() { return live.current.backend },
      get timeoutMs() { return live.current.timeoutMs },
    })
    await Promise.resolve()

    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    expect(toolDef.timeoutMs).toBeGreaterThan(60_000)
    const firstBudget = toolDef.timeoutMs

    live.current = Config({ backend: 'cdp', timeoutMs: 120_000 })
    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    // The raised budget tracks the live value rather than sticking at the first
    // reading — a captured snapshot would leave it at `firstBudget` forever.
    expect(toolDef.timeoutMs).toBeGreaterThan(120_000)
    expect(toolDef.timeoutMs).not.toBe(firstBudget)

    // Lowering the setting back down also lowers the active tool budget instead of staying stuck high.
    live.current = Config({ backend: 'cdp', timeoutMs: 45_000 })
    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    expect(toolDef.timeoutMs).toBe(50_000)
  })

  it('publishes title and localized description through ctx.web.listProviders() (dsh >= 0.3.0-rc.1)', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })
    apply(ctx, { backend: 'cdp' } as Config)

    const listed = ctx.web.listProviders()
    const moli = listed.fetch.find(entry => entry.id === MOLI_FETCH_PROVIDER_ID)
    expect(moli).toBeDefined()
    expect(moli?.title).toBe('Moli')
    expect(typeof moli?.description).toBe('object')
    if (typeof moli?.description === 'object' && moli.description !== null) {
      expect(moli.description.en).toBeTruthy()
      expect(moli.description.zh).toBeTruthy()
    }
  })

  it('cordis.patch.yml targets dsh >= 0.3.0-rc.1 without overriding searchProvider or host tool-web', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf-8')
    expect(patch).toContain('fetchProvider: moli')
    expect(patch).not.toMatch(/^\s*searchProvider:/m)
    expect(patch).not.toMatch(/^\s*-\s*id:\s*tool-web\b/m)
  })

  it('falls back to the documented defaults in a direct mount that omits fields', () => {
    const resolved: ResolvedConfig = resolveConfig({})
    expect(resolved.backend).toBe('local')
    expect(resolved.timeoutMs).toBe(90_000)
    expect(resolved.maxConcurrency).toBeUndefined()
  })

  it('registers settings.configure({ auto: false }, ctx.fiber) and cleans it up on unload', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })

    const disposed = vi.fn()
    const configure = vi.fn(() => disposed)
    ctx.provide('settings', {
      configure,
      describe: () => [{ ns: 'web', value: { fetchProvider: 'moli' } }],
    })

    const fiber = await ctx.plugin({ name: 'dsh-web-fetch-moli-under-test', inject: ['web'], apply },
      { backend: 'cdp' } as Config)
    await Promise.resolve()

    expect(configure).toHaveBeenCalledTimes(1)
    expect(configure).toHaveBeenCalledWith({ auto: false }, fiber.ctx.fiber)

    await fiber.dispose()
    expect(disposed).toHaveBeenCalledTimes(1)
  })

  it('scopes web_fetch timeout budget adjustments to when moli is the active fetchProvider', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'http' })

    let activeFetchProvider: string | undefined = 'http'
    ctx.provide('settings', {
      configure: () => () => {},
      describe: () => [{ ns: 'web', value: { fetchProvider: activeFetchProvider } }],
    })

    const toolDef: { name: string; timeoutMs?: number } = { name: 'web_fetch', timeoutMs: 30_000 }
    ctx.provide('tools', { get: (name: string) => name === 'web_fetch' ? toolDef : undefined })

    const fiber = await ctx.plugin({ name: 'dsh-web-fetch-moli-under-test', inject: ['web'], apply },
      { backend: 'cdp', timeoutMs: 90_000 } as Config)
    await Promise.resolve()

    // While `http` is configured as fetchProvider, Moli must leave `web_fetch`'s 30s budget untouched.
    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    expect(toolDef.timeoutMs).toBe(30_000)

    // Switching web.fetchProvider to `moli` activates the raised budget.
    activeFetchProvider = 'moli'
    ;(ctx as any).emit('settings/document-updated', 'web', 1)
    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    expect(toolDef.timeoutMs).toBe(95_000)

    // Switching back to `http` restores the original 30s baseline immediately on the next call.
    activeFetchProvider = 'http'
    ;(ctx as any).emit('settings/document-updated', 'web', 2)
    await (ctx as any).waterfall('tools/execute', { name: 'web_fetch', definition: toolDef }, async () => ({ status: 200 }))
    expect(toolDef.timeoutMs).toBe(30_000)

    await fiber.dispose()
  })

  it('reconciles daemon and CDP pool on loader/volatile-update without churning on unrelated edits', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: 'moli' })

    const live: { current: Config } = { current: Config({ backend: 'local', cdpEndpoint: '127.0.0.1:9222' }) }
    const fiber = await ctx.plugin({ name: 'dsh-web-fetch-moli-under-test', inject: ['web'], apply }, {
      get backend() { return live.current.backend },
      get moliPath() { return live.current.moliPath },
      get cdpEndpoint() { return live.current.cdpEndpoint },
      get denoise() { return live.current.denoise },
      get maxConcurrency() { return live.current.maxConcurrency },
    })

    const provider = (ctx.web as any).fetchProviders.get(MOLI_FETCH_PROVIDER_ID)
    const moliProcess = provider.moliProcess as { currentEndpoint?: string; stop: () => Promise<void> }
    const cdpPool = provider.cdpPool as { currentEndpoint?: string; reset: () => Promise<void> }

    // Seed fake active daemon + pooled socket pointing at it.
    ;(moliProcess as any).endpoint = 'http://127.0.0.1:41234'
    ;(cdpPool as any).endpoint = 'http://127.0.0.1:41234'
    const stopSpy = vi.spyOn(moliProcess, 'stop').mockImplementation(async () => {
      ;(moliProcess as any).endpoint = undefined
    })
    const resetSpy = vi.spyOn(cdpPool, 'reset').mockImplementation(async () => {
      ;(cdpPool as any).endpoint = ''
    })

    // 1. Unrelated edit (`denoise`) leaves daemon and CDP pool untouched.
    live.current = Config({ backend: 'local', denoise: false })
    ;(fiber.ctx as any).emit('loader/volatile-update', [['denoise']])
    await new Promise(resolve => { setImmediate(resolve) })
    expect(stopSpy).not.toHaveBeenCalled()
    expect(resetSpy).not.toHaveBeenCalled()

    // 2. Switching backend from `local` to `cdp` stops the local daemon and drops its pooled socket.
    live.current = Config({ backend: 'cdp', cdpEndpoint: '127.0.0.1:9222' })
    ;(fiber.ctx as any).emit('loader/volatile-update', [['backend']])
    await new Promise(resolve => { setImmediate(resolve) })
    expect(stopSpy).toHaveBeenCalledTimes(1)
    expect(resetSpy).toHaveBeenCalledTimes(1)

    // 3. Updating `cdpEndpoint` resets a pooled socket connected to the old endpoint.
    ;(cdpPool as any).endpoint = 'http://127.0.0.1:9222'
    live.current = Config({ backend: 'cdp', cdpEndpoint: '127.0.0.1:9333' })
    ;(fiber.ctx as any).emit('loader/volatile-update', [['cdpEndpoint']])
    await new Promise(resolve => { setImmediate(resolve) })
    expect(resetSpy).toHaveBeenCalledTimes(2)

    await fiber.dispose()
  })
})
