/**
 * Unit & integration tests for the native WebSocket CDP client.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { connectCdp, NativeCdpBrowser, NativeCdpContext, NativeCdpPage } from '../src/cdp-client.ts'
import { resolveMoliBinary } from '../src/moli-resolve.ts'
import { MoliProcessManager } from '../src/moli-process.ts'

describe('Native CDP Client', () => {
  let moliPath = ''
  let processManager: MoliProcessManager | undefined

  beforeAll(async () => {
    try {
      moliPath = await resolveMoliBinary()
    } catch {
      // Moli not available
    }
  })

  afterAll(async () => {
    if (processManager) {
      await processManager.stop()
    }
  })

  it('rejects with descriptive error on unreachable endpoint', async () => {
    await expect(connectCdp('127.0.0.1:1', 500)).rejects.toThrow(/127\.0\.0\.1:1/)
  })

  it('connects to real Moli CDP and performs browser/context/page operations', async () => {
    if (!moliPath) return

    processManager = new MoliProcessManager()
    const endpoint = await processManager.ensure(moliPath)

    const browser = await connectCdp(endpoint, 5000)
    expect(browser).toBeInstanceOf(NativeCdpBrowser)

    const context = await browser.newContext()
    expect(context).toBeDefined()

    const page = await context.newPage()
    expect(page).toBeInstanceOf(NativeCdpPage)
    expect(page.url()).toBe('about:blank')

    const evalRes = await page.evaluate!('1 + 1')
    expect(evalRes).toBe(2)

    const titleRes = await page.evaluate!('document.title = "Test Page"; document.title')
    expect(titleRes).toBe('Test Page')

    const content = await page.content()
    expect(content).toContain('<title>Test Page</title>')

    await page.close()
    await context.close()
    await browser.close()
  })
})

describe('Native CDP client failure cleanup', () => {
  function fakeBrowser(send: (method: string, params: Record<string, unknown>, sessionId?: string) => Promise<unknown>): {
    browser: NativeCdpBrowser
    registerSession: ReturnType<typeof vi.fn>
    unregisterSession: ReturnType<typeof vi.fn>
  } {
    const registerSession = vi.fn()
    const unregisterSession = vi.fn()
    const browser = {
      send: vi.fn(send),
      registerSession,
      unregisterSession,
    } as unknown as NativeCdpBrowser
    return { browser, registerSession, unregisterSession }
  }

  it('closes and unregisters a target when page initialization fails (and omits unused Runtime.enable)', async () => {
    const calls: string[] = []
    const { browser, registerSession, unregisterSession } = fakeBrowser(async (method) => {
      calls.push(method)
      if (method === 'Target.createTarget') return { targetId: 'target-1' }
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' }
      if (method === 'Network.enable') throw new Error('network unavailable')
      return {}
    })
    const context = new NativeCdpContext(browser)

    await expect(context.newPage()).rejects.toThrow('network unavailable')
    expect(calls).not.toContain('Runtime.enable')
    expect(registerSession).toHaveBeenCalledOnce()
    expect(unregisterSession).toHaveBeenCalledWith('session-1', 'target-1')
    expect(calls).toContain('Target.closeTarget')
  })

  it('does not leave a navigation timeout rejection behind when Page.navigate fails early', async () => {
    const { browser } = fakeBrowser(async (method) => {
      if (method === 'Page.navigate') return { errorText: 'blocked by client' }
      return {}
    })
    const context = new NativeCdpContext(browser)
    const page = new NativeCdpPage(context, 'target-2', 'session-2')
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(page.goto('https://example.com', { timeout: 10 })).rejects.toThrow('blocked by client')
      await new Promise(resolve => { setTimeout(resolve, 30) })
      expect(unhandled).toEqual([])
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  })

  it('preserves the final frame URL after an HTTP redirect', async () => {
    let page!: NativeCdpPage
    const { browser } = fakeBrowser(async (method) => {
      if (method === 'Page.navigate') {
        page.handleEvent('Page.frameNavigated', {
          frame: { id: 'main-frame', url: 'https://final.example.com/article' },
        })
        page.handleEvent('Page.domContentEventFired', {})
        return { frameId: 'main-frame' }
      }
      return {}
    })
    const context = new NativeCdpContext(browser)
    page = new NativeCdpPage(context, 'target-3', 'session-3')

    await page.goto('https://origin.example.com/redirect', { timeout: 100 })
    expect(page.url()).toBe('https://final.example.com/article')
  })

  it('resolves waitForLoadState(networkidle) cleanly within a 500ms budget without racing the timeout', async () => {
    const { browser } = fakeBrowser(async () => ({}))
    const context = new NativeCdpContext(browser)
    const page = new NativeCdpPage(context, 'target-4', 'session-4')

    // Simulate a request that just completed: the idle window scales inside the
    // 500ms timeout (300ms) rather than racing 500ms vs 500ms.
    page.handleEvent('Network.requestWillBeSent', { requestId: 'req-1' })
    page.handleEvent('Network.loadingFinished', { requestId: 'req-1' })

    const t0 = Date.now()
    await expect(page.waitForLoadState('networkidle', { timeout: 500 })).resolves.toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(480)
  })

  it('resolves waitForLoadState(networkidle) immediately when network has already been idle', async () => {
    const { browser } = fakeBrowser(async () => ({}))
    const context = new NativeCdpContext(browser)
    const page = new NativeCdpPage(context, 'target-5', 'session-5')
    ;(page as unknown as { lastNetworkActivityAt: number }).lastNetworkActivityAt = Date.now() - 1_000

    const t0 = Date.now()
    await expect(page.waitForLoadState('networkidle', { timeout: 500 })).resolves.toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(50)
  })

  it('honors per-call timeoutMs on NativeCdpBrowser.send()', async () => {
    const browser = new NativeCdpBrowser('ws://fake', 'ws://fake')
    ;(browser as unknown as { ws: { send: () => void; close: () => void } }).ws = {
      send: () => {},
      close: () => {},
    }
    const t0 = Date.now()
    await expect(browser.send('Page.navigate', { url: 'https://example.com' }, undefined, 40)).rejects.toThrow(
      'CDP command timed out: Page.navigate',
    )
    expect(Date.now() - t0).toBeLessThan(500)
  })

  it('rejects in-flight goto() and clears its poll/timeout timers immediately when page.close() runs', async () => {
    vi.useFakeTimers()
    try {
      const { browser } = fakeBrowser(async (method) => {
        if (method === 'Page.navigate') return { frameId: 'main-frame' }
        return {}
      })
      const context = new NativeCdpContext(browser)
      const page = new NativeCdpPage(context, 'target-6', 'session-6')

      const navPromise = page.goto('https://example.com/slow', { timeout: 90_000 }).then(
        () => { throw new Error('expected goto to reject on close') },
        (error: unknown) => error,
      )
      // Flush Page.navigate microtasks so goto registers both pollTimer & timeoutTimer.
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(2)

      await page.close()
      const err = await navPromise
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('Target closed')
      // Both the 250ms poll interval and 90s navigation timeout must be cleared!
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects in-flight waitForLoadState() and clears its timers immediately when page.close() runs', async () => {
    vi.useFakeTimers()
    try {
      const { browser } = fakeBrowser(async () => ({}))
      const context = new NativeCdpContext(browser)
      const page = new NativeCdpPage(context, 'target-7', 'session-7')

      const waitPromise = page.waitForLoadState('load', { timeout: 60_000 }).then(
        () => { throw new Error('expected waitForLoadState to reject on close') },
        (error: unknown) => error,
      )
      expect(vi.getTimerCount()).toBeGreaterThan(0)

      await page.close()
      const err = await waitPromise
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('Target closed')
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Native CDP client heartbeat', () => {
  /**
   * A NativeCdpBrowser wired to a scripted fake WebSocket. The heartbeat's
   * send() goes through the browser's own pending-request machinery, so the
   * fake answers (or hangs on) probes by method name.
   */
  function browserOverFakeWs(options: {
    respondTo?: (method: string) => boolean
    respondWithError?: (method: string) => boolean
    fireCloseEvent?: boolean
  }): {
    browser: NativeCdpBrowser
    sent: string[]
    disconnectListener: Promise<void>
    disconnectCount: () => number
  } {
    const sent: string[] = []
    const fakeWs = {
      close: () => {
        if (options.fireCloseEvent === true) fakeWs.onclose?.()
      },
      send: (payload: string) => {
        const msg = JSON.parse(payload) as { id: number; method: string }
        sent.push(msg.method)
        if (options.respondTo?.(msg.method) === true || options.respondWithError?.(msg.method) === true) {
          const response = JSON.stringify(options.respondWithError?.(msg.method) === true
            ? { id: msg.id, error: { code: -32601, message: 'Method not found' } }
            : { id: msg.id, result: {} })
          setTimeout(() => fakeWs.onmessage?.({ data: response }), 0)
        }
      },
      onopen: null as null | (() => void),
      onerror: null as null | ((err: unknown) => void),
      onclose: null as null | (() => void),
      onmessage: null as null | ((evt: { data: string }) => void),
    }
    const browser = new NativeCdpBrowser('ws://fake', 'ws://fake')
    ;(browser as unknown as { ws: unknown }).ws = fakeWs
    // init() normally binds onmessage -> handleMessage; do it directly (with
    // `this` bound to the browser) so the fake's probe responses resolve the
    // browser's pending requests.
    const handleMessage = (browser as unknown as { handleMessage: (msg: unknown) => void }).handleMessage.bind(browser)
    fakeWs.onmessage = (evt: { data: string }) => {
      try { handleMessage(JSON.parse(evt.data)) } catch {}
    }
    let notifyDisconnect!: () => void
    let disconnected = 0
    const disconnectListener = new Promise<void>(resolve => { notifyDisconnect = resolve })
    browser.on('disconnected', () => {
      disconnected++
      notifyDisconnect()
    })
    return { browser, sent, disconnectListener, disconnectCount: () => disconnected }
  }

  it('declares a half-open connection dead after consecutive unanswered heartbeats', async () => {
    // Peer never answers anything (half-open): probes stay pending.
    const { browser, sent, disconnectListener } = browserOverFakeWs({ respondTo: () => false })
    const tick = () => (browser as unknown as { heartbeatTick: () => void }).heartbeatTick()

    tick() // probe #1 sent, pending
    expect(sent).toContain('Target.getTargets')
    expect(browser.isConnected()).toBe(true)

    tick() // #1 unanswered: 1 miss (< max)
    expect(browser.isConnected()).toBe(true)

    tick() // #2 unanswered: 2 misses (>= max) -> declared dead
    expect(browser.isConnected()).toBe(false)
    await disconnectListener
  })

  it('treats a CDP method error as a live heartbeat response', async () => {
    const { browser } = browserOverFakeWs({ respondWithError: () => true })
    const tick = () => (browser as unknown as { heartbeatTick: () => void }).heartbeatTick()

    for (let i = 0; i < 4; i++) {
      tick()
      await new Promise(resolve => { setTimeout(resolve, 5) })
    }
    expect(browser.isConnected()).toBe(true)
    ;(browser as unknown as { stopHeartbeat: () => void }).stopHeartbeat()
  })

  it('notifies disconnected listeners once when close synchronously fires onclose', async () => {
    const { browser, disconnectCount } = browserOverFakeWs({ fireCloseEvent: true })
    await browser.close()
    expect(browser.isConnected()).toBe(false)
    expect(disconnectCount()).toBe(1)
    await browser.close()
    expect(disconnectCount()).toBe(1)
  })

  it('resets the miss counter when the peer answers, staying connected', async () => {
    const { browser, sent } = browserOverFakeWs({ respondTo: () => true })
    const tick = () => (browser as unknown as { heartbeatTick: () => void }).heartbeatTick()

    for (let i = 0; i < 5; i++) {
      tick()
      // Let the fake's queued setTimeout(0) response arrive and reset the
      // pending flag before the next tick (setImmediate would fire first).
      await new Promise(resolve => { setTimeout(resolve, 5) })
    }
    expect(sent.filter(m => m === 'Target.getTargets').length).toBeGreaterThanOrEqual(5)
    expect(browser.isConnected()).toBe(true)
    ;(browser as unknown as { stopHeartbeat: () => void }).stopHeartbeat()
  })
})
