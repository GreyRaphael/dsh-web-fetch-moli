/**
 * Ultra-lightweight native CDP (Chrome DevTools Protocol) client.
 *
 * Implements CdpBrowser, CdpContext, CdpPage, and CdpResponse using Node.js
 * native fetch and WebSocket — zero third-party dependencies.
 *
 * @module dsh-web-fetch-moli/cdp-client
 */

import type {
  CdpBrowser,
  CdpContext,
  CdpPage,
  CdpRequest,
  CdpResponse,
} from './types.ts'

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  sessionId?: string
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  timer: NodeJS.Timeout
}

/** A valid CDP error response: the command failed, but the peer answered. */
class CdpProtocolError extends Error {}

/** How often the liveness heartbeat round-trips a cheap CDP command. */
const HEARTBEAT_INTERVAL_MS = 15_000

/** Default timeout (ms) for an individual CDP protocol command. */
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000

/** Consecutive unanswered heartbeats before a half-open connection is declared dead. */
const HEARTBEAT_MAX_MISSES = 2

/**
 * Connect to a browser over CDP via native WebSocket.
 *
 * @param endpoint - HTTP or WS endpoint (e.g. '127.0.0.1:9222', 'http://127.0.0.1:9222', 'ws://...')
 * @param timeoutMs - connection timeout in milliseconds
 * @returns CdpBrowser instance
 */
export async function connectCdp(endpoint: string, timeoutMs = 30000): Promise<CdpBrowser> {
  let wsUrl = endpoint.trim()

  if (!wsUrl.startsWith('ws://') && !wsUrl.startsWith('wss://')) {
    const httpOrigin = wsUrl.startsWith('http://') || wsUrl.startsWith('https://')
      ? wsUrl
      : `http://${wsUrl}`

    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, timeoutMs)

    try {
      const versionRes = await fetch(`${httpOrigin}/json/version`, { signal: controller.signal })
      if (!versionRes.ok) {
        throw new Error(`HTTP ${versionRes.status}: ${versionRes.statusText}`)
      }
      const data = await versionRes.json() as { webSocketDebuggerUrl?: string }
      if (!data.webSocketDebuggerUrl) {
        throw new Error('endpoint returned no webSocketDebuggerUrl')
      }
      wsUrl = data.webSocketDebuggerUrl
    } catch (err: unknown) {
      throw new Error(`cannot connect to CDP endpoint at "${endpoint}": ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      clearTimeout(timer)
    }
  }

  const browser = new NativeCdpBrowser(wsUrl, endpoint)
  await browser.init(timeoutMs)
  return browser
}

export class NativeCdpBrowser implements CdpBrowser {
  private ws!: WebSocket
  private seq = 0
  private readonly pending = new Map<number, PendingRequest>()
  private readonly sessions = new Map<string, NativeCdpPage>()
  private readonly targetToPage = new Map<string, NativeCdpPage>()
  private readonly defaultCtx: NativeCdpContext
  private isClosed = false
  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatMisses = 0
  private heartbeatPending = false

  constructor(
    private readonly wsUrl: string,
    public readonly endpoint: string,
  ) {
    this.defaultCtx = new NativeCdpContext(this, undefined)
  }

  async init(timeoutMs: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { this.ws.close() } catch {}
        reject(new Error(`cannot connect to CDP endpoint at "${this.endpoint}": connection timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      try {
        this.ws = new WebSocket(this.wsUrl)
      } catch (err) {
        clearTimeout(timer)
        reject(new Error(`cannot connect to CDP endpoint at "${this.endpoint}": ${err instanceof Error ? err.message : String(err)}`))
        return
      }

      this.ws.onopen = () => {
        clearTimeout(timer)
        resolve()
      }

      this.ws.onerror = (err) => {
        clearTimeout(timer)
        reject(new Error(`cannot connect to CDP endpoint at "${this.endpoint}": WebSocket error ${String(err)}`))
      }

      this.ws.onclose = () => {
        this.handleDisconnect()
      }

      this.ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(String(evt.data)) as CdpMessage
          this.handleMessage(msg)
        } catch {
          // ignore malformed frame
        }
      }
    })

    // Enable Target domain on browser level to discover popups and targets
    await this.send('Target.setDiscoverTargets', { discover: true }).catch(() => {})
    this.startHeartbeat()
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<unknown> {
    if (this.isClosed) {
      throw new Error('Target closed')
    }

    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command timed out: ${method}`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })

      const payload: Record<string, unknown> = { id, method, params }
      if (sessionId) payload.sessionId = sessionId

      try {
        this.ws.send(JSON.stringify(payload))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  registerSession(sessionId: string, page: NativeCdpPage): void {
    this.sessions.set(sessionId, page)
    this.targetToPage.set(page.targetId, page)
  }

  unregisterSession(sessionId: string, targetId: string): void {
    this.sessions.delete(sessionId)
    this.targetToPage.delete(targetId)
  }

  private handleMessage(msg: CdpMessage): void {
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id)!
      clearTimeout(timer)
      this.pending.delete(msg.id)
      if (msg.error) reject(new CdpProtocolError(msg.error.message))
      else resolve(msg.result)
      return
    }

    // Event routing
    if (msg.sessionId) {
      const session = this.sessions.get(msg.sessionId)
      if (session) {
        session.handleEvent(msg.method ?? '', msg.params ?? {})
      }
      return
    }

    // Browser-level events
    if (msg.method === 'Target.targetCreated') {
      const targetInfo = msg.params?.targetInfo as { targetId?: string; openerId?: string; type?: string } | undefined
      if (targetInfo?.openerId && targetInfo.targetId) {
        const parentPage = this.targetToPage.get(targetInfo.openerId)
        if (parentPage) {
          parentPage.handlePopupCreated(targetInfo.targetId)
        }
      }
    }
  }

  private readonly disconnectListeners = new Set<() => void>()

  isConnected(): boolean {
    return !this.isClosed
  }

  on(event: 'disconnected', listener: () => void): void {
    if (event === 'disconnected') {
      this.disconnectListeners.add(listener)
    }
  }

  /**
   * Application-level liveness heartbeat: a silent half-open connection (NAT
   * timeout, idle proxy drop, wedged daemon) never delivers onclose/onerror,
   * so isConnected() would report a live connection while every command burns
   * its full 60s timeout. Each tick sends a cheap CDP round-trip; a probe
   * still unanswered by the next tick counts as a miss, and HEARTBEAT_MAX_MISSES
   * consecutive misses declare the connection dead — without waiting for the
   * command timeout to expire.
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return
    this.heartbeatTimer = setInterval(() => this.heartbeatTick(), HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref?.()
  }

  private heartbeatTick(): void {
    if (this.isClosed) {
      this.stopHeartbeat()
      return
    }
    if (this.heartbeatPending) {
      this.heartbeatMisses++
      if (this.heartbeatMisses >= HEARTBEAT_MAX_MISSES) {
        this.handleDisconnect()
        return
      }
    } else {
      this.heartbeatMisses = 0
    }
    this.heartbeatPending = true
    this.send('Target.getTargets', {}, undefined, HEARTBEAT_INTERVAL_MS).then(
      () => {
        // Any answer — result or CDP-level error — proves the peer is alive.
        this.heartbeatPending = false
      },
      (error: unknown) => {
        // A CDP-level error is still a response from a live peer. Transport
        // close and command timeout errors remain unanswered and count as misses.
        if (error instanceof CdpProtocolError && !this.isClosed) {
          this.heartbeatPending = false
          this.heartbeatMisses = 0
        }
      },
    )
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    this.heartbeatPending = false
    this.heartbeatMisses = 0
  }

  private handleDisconnect(): void {
    if (this.isClosed) return
    this.isClosed = true
    this.stopHeartbeat()
    try { this.ws.close() } catch {}
    for (const [, { reject, timer }] of this.pending) {
      clearTimeout(timer)
      reject(new Error('Target closed'))
    }
    this.pending.clear()
    for (const listener of this.disconnectListeners) {
      try { listener() } catch {}
    }
  }

  async newContext(): Promise<CdpContext> {
    if (this.isClosed) throw new Error('Target closed')
    const res = await this.send('Target.createBrowserContext') as { browserContextId?: string }
    return new NativeCdpContext(this, res.browserContextId)
  }

  contexts(): CdpContext[] {
    return [this.defaultCtx]
  }

  async close(): Promise<void> {
    this.handleDisconnect()
  }
}

export class NativeCdpContext implements CdpContext {
  private isClosed = false

  constructor(
    public readonly browser: NativeCdpBrowser,
    public readonly browserContextId?: string,
  ) {}

  async newPage(): Promise<CdpPage> {
    if (this.isClosed) throw new Error('Target closed')

    const createParams: Record<string, unknown> = { url: 'about:blank' }
    if (this.browserContextId) createParams.browserContextId = this.browserContextId

    let targetId: string | undefined
    let page: NativeCdpPage | undefined
    try {
      const targetRes = await this.browser.send('Target.createTarget', createParams) as { targetId: string }
      targetId = targetRes.targetId

      const attachRes = await this.browser.send('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string }
      page = new NativeCdpPage(this, targetId, attachRes.sessionId)
      this.browser.registerSession(attachRes.sessionId, page)

      await page.init()
      return page
    } catch (error: unknown) {
      // Profile-mode callers cannot dispose the default context, so creation
      // must clean up its own partially-created target and registered session.
      if (page !== undefined) await page.close().catch(() => {})
      else if (targetId !== undefined) await this.browser.send('Target.closeTarget', { targetId }).catch(() => {})
      throw error
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true
    if (this.browserContextId) {
      await this.browser.send('Target.disposeBrowserContext', { browserContextId: this.browserContextId }).catch(() => {})
    }
  }
}

export class NativeCdpPage implements CdpPage {
  private isClosed = false
  private currentUrl = 'about:blank'
  private mainFrameId = ''
  private readonly responseListeners = new Set<(response: CdpResponse) => void>()
  private readonly popupListeners = new Set<(page: CdpPage) => void>()
  private readonly closeListeners = new Set<() => void>()

  // Lifecycle waiters
  private domContentLoaded = false
  private domContentWaiters: Array<() => void> = []
  private loadFired = false
  private loadWaiters: Array<() => void> = []
  private inFlightRequests = new Set<string>()
  private lastNetworkActivityAt = Date.now()
  private networkIdleWaiters: Array<{ resolve: () => void; idleMs: number }> = []
  private networkIdleTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly ctx: NativeCdpContext,
    public readonly targetId: string,
    public readonly sessionId: string,
  ) {}

  private triggerDomContentLoaded(): void {
    if (this.domContentLoaded) return
    this.domContentLoaded = true
    const waiters = this.domContentWaiters.splice(0)
    for (const w of waiters) w()
  }

  private triggerLoadFired(): void {
    this.triggerDomContentLoaded()
    if (this.loadFired) return
    this.loadFired = true
    const waiters = this.loadWaiters.splice(0)
    for (const w of waiters) w()
  }

  async init(): Promise<void> {
    // Runtime.enable is intentionally omitted: Runtime.evaluate works without
    // it in both Moli and Chromium CDP, and this client consumes zero Runtime.*
    // events (avoiding console/executionContext event noise per page).
    const [, , tree] = await Promise.all([
      this.send('Page.enable'),
      this.send('Network.enable'),
      this.send('Page.getFrameTree') as Promise<{ frameTree?: { frame?: { id?: string; url?: string } } }>,
    ])

    if (tree?.frameTree?.frame?.id) {
      this.mainFrameId = tree.frameTree.frame.id
      if (tree.frameTree.frame.url) {
        this.currentUrl = tree.frameTree.frame.url
      }
    }
  }

  /** Run a best-effort poll evaluation bounded by `timeoutMs`, always clearing its timer. */
  private async evaluateWithTimeout(expression: string, timeoutMs: number): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        this.evaluate(expression),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs)
        }),
      ])
    } catch {
      return null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async send(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
    if (this.isClosed) throw new Error('Target closed')
    return this.ctx.browser.send(method, params, this.sessionId, timeoutMs)
  }

  async captureScreenshot(options?: {
    clip?: { x: number; y: number; width: number; height: number; scale: number }
  }): Promise<string> {
    if (this.isClosed) throw new Error('Target closed')
    const res = await this.send('Page.captureScreenshot', options ?? {}) as { data?: string }
    return res?.data ?? ''
  }

  url(): string {
    return this.currentUrl
  }

  context(): CdpContext {
    return this.ctx
  }

  mainFrame(): unknown {
    return this.mainFrameId
  }

  async goto(
    url: string,
    options?: { waitUntil?: 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number },
  ): Promise<CdpResponse | null> {
    if (this.isClosed) throw new Error('Target closed')

    const timeout = options?.timeout ?? 30000
    const waitUntil = options?.waitUntil ?? 'domcontentloaded'
    const expiresAt = Date.now() + timeout

    this.domContentLoaded = false
    this.loadFired = false
    this.inFlightRequests.clear()
    this.lastNetworkActivityAt = Date.now()
    if (this.networkIdleTimer) {
      clearTimeout(this.networkIdleTimer)
      this.networkIdleTimer = null
    }

    let targetResponse: CdpResponse | null = null
    const responseHandler = (res: CdpResponse) => {
      const resUrl = typeof res.url === 'function' ? res.url() : ''
      const resType = res.request?.()?.resourceType?.()
      const isNav = res.request?.()?.isNavigationRequest?.()
      if ((resType === 'document' || !resType) && (resUrl === url || isNav)) {
        targetResponse = res
      }
    }
    this.responseListeners.add(responseHandler)

    let pollTimer: NodeJS.Timeout | null = null
    let lifecycleDone = false
    let resolveLifecycle!: () => void
    let rejectLifecycle!: (error: Error) => void
    const lifecycle = new Promise<void>((resolve, reject) => {
      resolveLifecycle = resolve
      rejectLifecycle = reject
    })
    // Pre-attach rejection handler while Page.navigate is in flight so a
    // concurrent close() cannot raise an unhandledRejection before Promise.race.
    lifecycle.catch(() => {})
    const onDone = () => {
      if (lifecycleDone) return
      lifecycleDone = true
      resolveLifecycle()
    }
    const onClose = () => {
      if (lifecycleDone) return
      lifecycleDone = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      rejectLifecycle(new Error('Target closed'))
    }
    this.closeListeners.add(onClose)
    let networkIdleWaiter: { resolve: () => void; idleMs: number } | undefined

    const removeLifecycleWaiter = () => {
      if (waitUntil === 'domcontentloaded') {
        const index = this.domContentWaiters.indexOf(onDone)
        if (index !== -1) this.domContentWaiters.splice(index, 1)
      } else if (waitUntil === 'load') {
        const index = this.loadWaiters.indexOf(onDone)
        if (index !== -1) this.loadWaiters.splice(index, 1)
      } else if (networkIdleWaiter !== undefined) {
        const index = this.networkIdleWaiters.indexOf(networkIdleWaiter)
        if (index !== -1) this.networkIdleWaiters.splice(index, 1)
      }
    }

    if (waitUntil === 'domcontentloaded') {
      if (this.domContentLoaded) onDone()
      else this.domContentWaiters.push(onDone)
    } else if (waitUntil === 'load') {
      if (this.loadFired) onDone()
      else this.loadWaiters.push(onDone)
    } else {
      networkIdleWaiter = { resolve: onDone, idleMs: Math.min(500, Math.max(100, Math.floor(timeout * 0.6))) }
      this.networkIdleWaiters.push(networkIdleWaiter)
      this.checkNetworkIdle()
    }

    try {
      const navRes = await this.send('Page.navigate', { url }, Math.max(timeout, 5_000)) as { frameId?: string; errorText?: string }
      if (navRes?.errorText) {
        throw new Error(`cannot navigate to ${url}: ${navRes.errorText}`)
      }
      if (navRes?.frameId && !this.mainFrameId) this.mainFrameId = navRes.frameId
      if (this.isClosed) throw new Error('Target closed')

      // Active readyState polling fallback in case browser engine (e.g. Moli)
      // delays or misses emitting Page.domContentEventFired / Page.loadEventFired.
      if (!lifecycleDone) {
        let inFlight = false
        pollTimer = setInterval(async () => {
          if (lifecycleDone || inFlight || this.isClosed) return
          inFlight = true
          try {
            const info = await this.evaluateWithTimeout(`
              (() => ({ state: document.readyState, href: location.href }))()
            `, 800) as { state?: string; href?: string } | null

            if (info && typeof info.state === 'string') {
              const hasNavigated = Boolean(info.href && !info.href.startsWith('about:blank'))
              if (hasNavigated) {
                if (typeof info.href === 'string') this.currentUrl = info.href
                if (info.state === 'interactive' || info.state === 'complete') {
                  this.triggerDomContentLoaded()
                }
                if (info.state === 'complete') {
                  this.triggerLoadFired()
                }
              }
            }
          } catch {
            // Best effort
          } finally {
            inFlight = false
          }
        }, 250)
      }

      const remaining = Math.max(0, expiresAt - Date.now())
      let timeoutTimer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          lifecycle,
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => {
              reject(new Error(`Navigation timeout of ${timeout}ms exceeded: ${url}`))
            }, remaining)
          }),
        ])
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      }

      // Page.frameNavigated (or the readyState fallback above) owns the final
      // URL. Only fall back to the requested/response URL when no event updated it.
      if (this.currentUrl === 'about:blank') {
        const completedResponse = targetResponse as CdpResponse | null
        const responseUrl = completedResponse !== null && typeof completedResponse.url === 'function'
          ? completedResponse.url()
          : ''
        this.currentUrl = responseUrl || url
      }
      return targetResponse
    } finally {
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      this.closeListeners.delete(onClose)
      removeLifecycleWaiter()
      this.responseListeners.delete(responseHandler)
    }
  }

  async waitForLoadState(state: 'domcontentloaded' | 'load' | 'networkidle', options?: { timeout?: number }): Promise<void> {
    if (this.isClosed) throw new Error('Target closed')
    if (state === 'domcontentloaded' && this.domContentLoaded) return
    if (state === 'load' && this.loadFired) return

    const timeout = options?.timeout ?? 30000
    let pollTimer: NodeJS.Timeout | null = null

    await new Promise<void>((resolve, reject) => {
      let networkIdleWaiter: { resolve: () => void; idleMs: number } | undefined
      let settled = false

      const cleanup = () => {
        clearTimeout(timer)
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = null
        }
        this.closeListeners.delete(onClose)
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        if (state === 'domcontentloaded') {
          const idx = this.domContentWaiters.indexOf(onDone)
          if (idx !== -1) this.domContentWaiters.splice(idx, 1)
        } else if (state === 'load') {
          const idx = this.loadWaiters.indexOf(onDone)
          if (idx !== -1) this.loadWaiters.splice(idx, 1)
        } else if (state === 'networkidle' && networkIdleWaiter !== undefined) {
          const idx = this.networkIdleWaiters.indexOf(networkIdleWaiter)
          if (idx !== -1) this.networkIdleWaiters.splice(idx, 1)
        }
        reject(new Error(`Timeout of ${timeout}ms exceeded waiting for "${state}"`))
      }, timeout)

      const onDone = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }

      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('Target closed'))
      }
      this.closeListeners.add(onClose)

      let inFlight = false
      if (state === 'domcontentloaded') {
        this.domContentWaiters.push(onDone)
        pollTimer = setInterval(async () => {
          if (settled || inFlight || this.isClosed) return
          inFlight = true
          try {
            const rs = await this.evaluateWithTimeout('document.readyState', 800)
            if (rs === 'interactive' || rs === 'complete') {
              this.triggerDomContentLoaded()
            }
          } catch {} finally {
            inFlight = false
          }
        }, 250)
      } else if (state === 'load') {
        this.loadWaiters.push(onDone)
        pollTimer = setInterval(async () => {
          if (settled || inFlight || this.isClosed) return
          inFlight = true
          try {
            const rs = await this.evaluateWithTimeout('document.readyState', 800)
            if (rs === 'complete') {
              this.triggerLoadFired()
            }
          } catch {} finally {
            inFlight = false
          }
        }, 250)
      } else if (state === 'networkidle') {
        const idleMs = Math.min(500, Math.max(100, Math.floor(timeout * 0.6)))
        networkIdleWaiter = { resolve: onDone, idleMs }
        this.networkIdleWaiters.push(networkIdleWaiter)
        this.checkNetworkIdle()
      }
    })
  }

  private checkNetworkIdle(): void {
    if (this.inFlightRequests.size > 2 || this.networkIdleWaiters.length === 0) return
    const elapsedIdle = Math.max(0, Date.now() - this.lastNetworkActivityAt)
    let nextDelay = Infinity
    for (let i = this.networkIdleWaiters.length - 1; i >= 0; i--) {
      const waiter = this.networkIdleWaiters[i]!
      const remaining = waiter.idleMs - elapsedIdle
      if (remaining <= 0) {
        this.networkIdleWaiters.splice(i, 1)
        waiter.resolve()
      } else if (remaining < nextDelay) {
        nextDelay = remaining
      }
    }
    if (nextDelay < Infinity && !this.networkIdleTimer) {
      this.networkIdleTimer = setTimeout(() => {
        this.networkIdleTimer = null
        this.checkNetworkIdle()
      }, nextDelay)
    }
  }

  async content(): Promise<string> {
    if (this.isClosed) throw new Error('Target closed')
    const res = await this.send('Runtime.evaluate', {
      expression: 'document.documentElement ? document.documentElement.outerHTML : ""',
      returnByValue: true,
    }) as { result?: { value?: unknown } }
    return typeof res?.result?.value === 'string' ? res.result.value : ''
  }

  async evaluate(expression: string): Promise<unknown> {
    if (this.isClosed) throw new Error('Target closed')

    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }) as { result?: { value?: unknown }; exceptionDetails?: unknown }

    if (res?.exceptionDetails) {
      throw new Error(`Evaluation failed: ${JSON.stringify(res.exceptionDetails)}`)
    }

    return res?.result?.value
  }

  on(event: 'popup' | 'response', listener: ((page: CdpPage) => void) | ((response: CdpResponse) => void)): void {
    if (event === 'popup') {
      this.popupListeners.add(listener as (page: CdpPage) => void)
    } else if (event === 'response') {
      this.responseListeners.add(listener as (response: CdpResponse) => void)
    }
  }

  async handlePopupCreated(popupTargetId: string): Promise<void> {
    if (this.popupListeners.size === 0) return
    let popupPage: NativeCdpPage | undefined
    try {
      const attachRes = await this.ctx.browser.send('Target.attachToTarget', {
        targetId: popupTargetId,
        flatten: true,
      }) as { sessionId: string }

      popupPage = new NativeCdpPage(this.ctx, popupTargetId, attachRes.sessionId)
      this.ctx.browser.registerSession(attachRes.sessionId, popupPage)
      await popupPage.init()

      for (const listener of this.popupListeners) {
        try { listener(popupPage) } catch {}
      }
    } catch {
      // A failed attach/init must not leave an unowned popup target in the
      // user's persistent browser profile.
      if (popupPage !== undefined) await popupPage.close().catch(() => {})
      else await this.ctx.browser.send('Target.closeTarget', { targetId: popupTargetId }).catch(() => {})
    }
  }

  handleEvent(method: string, params: Record<string, unknown>): void {
    if (method === 'Page.domContentEventFired') {
      this.triggerDomContentLoaded()
    } else if (method === 'Page.loadEventFired') {
      this.triggerLoadFired()
    } else if (method === 'Page.frameNavigated') {
      const frame = params.frame as { id?: string; parentId?: string; url?: string } | undefined
      if (frame && (!frame.parentId || frame.id === this.mainFrameId)) {
        if (frame.id) this.mainFrameId = frame.id
        if (frame.url) this.currentUrl = frame.url
      }
    } else if (method === 'Network.responseReceived') {
      const responseData = params.response as {
        status?: number
        headers?: Record<string, string>
        url?: string
      } | undefined
      const frameId = params.frameId as string | undefined
      const resourceType = typeof params.type === 'string' ? params.type.toLowerCase() : undefined
      const isNav = (resourceType === 'document' || resourceType === undefined) && (!frameId || frameId === this.mainFrameId)

      if (responseData) {
        const headers: Record<string, string> = {}
        if (responseData.headers) {
          for (const [k, v] of Object.entries(responseData.headers)) {
            headers[k.toLowerCase()] = String(v)
          }
        }
        const resp = new NativeCdpResponse(
          responseData.status ?? 200,
          headers,
          responseData.url ?? this.currentUrl,
          resourceType,
          isNav,
          this.mainFrameId,
          async () => {
            try {
              const res = await this.send('Network.getResponseBody', { requestId: params.requestId }) as { body?: string; base64Encoded?: boolean }
              return res?.body ?? ''
            } catch {
              return ''
            }
          },
        )

        for (const listener of this.responseListeners) {
          try { listener(resp) } catch {}
        }
      }
    } else if (method === 'Network.requestWillBeSent') {
      const reqId = params.requestId as string | undefined
      if (reqId) {
        this.inFlightRequests.add(reqId)
        this.lastNetworkActivityAt = Date.now()
        if (this.networkIdleTimer) {
          clearTimeout(this.networkIdleTimer)
          this.networkIdleTimer = null
        }
      }
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      const reqId = params.requestId as string | undefined
      if (reqId) {
        this.inFlightRequests.delete(reqId)
        this.lastNetworkActivityAt = Date.now()
        this.checkNetworkIdle()
      }
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true
    if (this.networkIdleTimer) {
      clearTimeout(this.networkIdleTimer)
      this.networkIdleTimer = null
    }
    this.domContentWaiters = []
    this.loadWaiters = []
    this.networkIdleWaiters = []
    this.inFlightRequests.clear()
    this.responseListeners.clear()
    this.popupListeners.clear()
    const listeners = [...this.closeListeners]
    this.closeListeners.clear()
    for (const listener of listeners) {
      try { listener() } catch {}
    }
    this.ctx.browser.unregisterSession(this.sessionId, this.targetId)
    await this.ctx.browser.send('Target.closeTarget', { targetId: this.targetId }, undefined, 2_000).catch(() => {})
  }
}

export class NativeCdpResponse implements CdpResponse {
  constructor(
    private readonly _status: number,
    private readonly _headers: Record<string, string>,
    private readonly _url: string,
    private readonly _resourceType: string | undefined,
    private readonly _isNav: boolean,
    private readonly _mainFrameId: string,
    private readonly _bodyFetcher: () => Promise<string>,
  ) {}

  status(): number {
    return this._status
  }

  headers(): Record<string, string> {
    return this._headers
  }

  url(): string {
    return this._url
  }

  async text(): Promise<string> {
    return this._bodyFetcher()
  }

  request(): CdpRequest {
    const resourceType = this._resourceType
    return {
      // Honest absence: CDP may omit `type`; defaulting to 'document' here
      // would falsify subresource responses as navigations downstream.
      ...(resourceType === undefined ? {} : { resourceType: () => resourceType }),
      isNavigationRequest: () => this._isNav,
      frame: () => this._mainFrameId,
    }
  }
}
