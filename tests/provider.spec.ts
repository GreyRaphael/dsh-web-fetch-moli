/**
 * The provider over fake browser sessions: URL hygiene, content-type
 * branching, the denoise toggle, body caps, error taxonomy, the concurrency
 * queue (gated sessions), the CDP context modes (profile closing only its
 * tab, isolated closing page + context, abort leaving the shared default
 * context intact, the popup guard), plus one real-socket case for the CDP
 * connect failure path — and the bounded Cloudflare-challenge wait (A/B
 * baseline vs feature on, SPA clears, same-page retries, hard blocks,
 * aborts, the in-page verdict probe, and the budget-aware SPA settle).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getEventListeners } from 'node:events'
import { parseHTML } from 'linkedom'
import { TimeoutReason } from '@deepseek-ai/dsh-timeout'
import { WebError } from '@deepseek-ai/dsh-web'
import { CHALLENGE_DOM_VERDICT_PROBE, classifyChallengeHtml } from '../src/challenge.ts'
import type { ResolvedConfig } from '../src/config.ts'
import { CdpConnectionPool } from '../src/cdp-pool.ts'
import { MoliFetchProvider, WEB_FETCH_CHALLENGE_CODE } from '../src/provider.ts'
import type { MoliBrowserSession } from '../src/provider.ts'
import type { CdpBrowser, CdpContext, CdpPage, CdpResponse } from '../src/types.ts'

/** Everything a fake navigation can be told to produce. */
interface FakePageSpec {
  finalUrl?: string
  status?: number
  contentType?: string
  /** Extra response headers (e.g. a Cloudflare edge's `cf-ray`). */
  headers?: Record<string, string>
  /** Serve no `content-type` header at all (the classifier's missing-header arm). */
  omitContentType?: boolean
  html?: string
  textBody?: string
  gotoError?: Error
  networkIdleError?: boolean
  /** Never settle `goto` on its own — it rejects when the page closes. */
  hangGoto?: boolean
  /**
   * Single-shot challenge goto: 403 + `cf-mitigated: challenge` + the
   * interstitial HTML, cleared only by the scripted probe behavior below.
   */
  challenge?: boolean
  /**
   * Ordered goto results — the first `goto` uses [0], later ones repeat the
   * last entry; a `challenge: true` entry serves the interstitial.
   */
  gotoScript?: Array<{ status?: number; contentType?: string; html?: string; textBody?: string; challenge?: boolean }>
  /** The fake clears its challenge on the Nth probe (evaluate/content read). */
  clearAfterProbes?: number
  /** The fake never clears — a challenge only a human (or nothing) passes. */
  neverClears?: boolean
  /** A main-frame response emitted through 'response' listeners at clear time. */
  emitOnClear?: { status?: number; contentType?: string }
  /** Omit `evaluate` so the provider's probe falls back to content polling. */
  noEvaluate?: boolean
}

const ARTICLE_HTML = `<!doctype html><html><head><title>Fake page</title></head><body>
<nav>nav noise</nav>
<main><article><h1>Hello</h1><p>World</p><p>A second paragraph gives the article scorer enough text mass to find the main region.</p></article></main>
<footer>footer noise</footer>
</body></html>`

/** The interstitial a challenged navigation serves (markers must classify). */
const CHALLENGE_HTML = `<!doctype html><html lang="en"><head><title>Just a moment...</title></head><body>
<div class="main-wrapper"><div class="main-content">
<div id="challenge-stage"><div id="challenge-running">Verifying you are human. This may take a few seconds.</div></div>
<div class="footer"><div class="footer-inner"><span class="ray-id">Ray ID: FAKE0123456789</span></div></div>
</div>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1/fake" async></script>
<script>window._cf_chl_opt = { cvId: 3 };</script>
</body></html>`

/** Identity token shared by the page's mainFrame and its responses' requests. */
const mainFrameToken = Symbol('fake-main-frame')

/** A fake page's shared, observable lifecycle state. */
interface FakePageState {
  pageClosed: boolean
  /** How many `goto` calls the page served. */
  gotos: number
  /** Every script string the page's `evaluate` ran, in order. */
  scripts: string[]
  /** How many full-document `content()` reads the page served. */
  contentCalls: number
  /** Every page-hook CDP command sent before navigation, in order. */
  hookCommands: Array<{ method: string; params: Record<string, unknown> }>
}

/** Test-only observability riding on a fake session. */
interface FakeSessionProbe {
  closed: { pageClosed: boolean; context: boolean; browser: boolean; gotos: number }
  evaluatedScripts: string[]
  contentCalls: () => number
  /** Page-hook CDP commands the provider sent before navigating. */
  hookCommands: Array<{ method: string; params: Record<string, unknown> }>
}

/** Read a fake provider's last session counters (scripts run, documents read). */
function probeSession(provider: { lastSession: MoliBrowserSession | undefined }): FakeSessionProbe {
  return provider.lastSession as unknown as FakeSessionProbe
}

/** A substring only the settle probe's script carries. */
const SETTLE_SCRIPT_MARKER = 'ant-spin'

/**
 * Upper bound for a fetch whose teardown is deliberately wedged. The provider's
 * own grace budget is 1.5s; the assertion allows scheduling slack while staying
 * far below the 60s CDP command timeout the fix exists to bound.
 */
const CLOSE_GRACE_BUDGET_MS = 5_000

function fakeResponse(spec: FakePageSpec, entry?: NonNullable<FakePageSpec['gotoScript']>[number]): CdpResponse | null {
  if (spec.gotoError !== undefined) return null
  const challenge = entry?.challenge === true || (entry === undefined && spec.challenge === true)
  const headers: Record<string, string> = { ...spec.headers, 'content-type': entry?.contentType ?? spec.contentType ?? 'text/html; charset=utf-8' }
  if (spec.omitContentType === true) delete headers['content-type']
  if (challenge) headers['cf-mitigated'] = 'challenge'
  return {
    status: () => entry?.status ?? spec.status ?? (challenge ? 403 : 200),
    headers: () => headers,
    text: async () => entry?.textBody ?? spec.textBody ?? '',
    url: () => spec.finalUrl ?? 'https://final.example.com/docs',
    request: () => ({
      isNavigationRequest: () => true,
      resourceType: () => 'document',
      frame: () => mainFrameToken,
    }),
  }
}

/** Shared page behavior: the members the provider touches, close tracking. */
function makeFakePage(
  spec: FakePageSpec,
  state: FakePageState,
  popupListeners: Array<(page: CdpPage) => void> = [],
  hookSink?: Array<{ method: string; params: Record<string, unknown> }>,
): CdpPage {
  const gotoRejecters: Array<(error: Error) => void> = []
  const responseListeners: Array<(response: CdpResponse) => void> = []
  const scripted = spec.gotoScript ?? []
  let reads = 0
  let cleared = false

  const entryAt = (index: number): NonNullable<FakePageSpec['gotoScript']>[number] | undefined =>
    scripted.length === 0 ? undefined : scripted[Math.min(index, scripted.length - 1)]
  const currentEntry = (): NonNullable<FakePageSpec['gotoScript']>[number] | undefined =>
    entryAt(Math.max(0, state.gotos - 1))
  const onChallenge = (): boolean => {
    if (cleared) return false
    if (spec.neverClears === true) return true
    const entry = currentEntry()
    if (entry !== undefined) return entry.challenge === true
    return spec.challenge === true
  }
  /** One probe read of the challenged document; the fake clears at the Nth. */
  const noteRead = (): void => {
    if (cleared || !onChallenge() || spec.clearAfterProbes === undefined) return
    reads++
    if (reads >= spec.clearAfterProbes) {
      cleared = true
      if (spec.emitOnClear !== undefined) {
        const emit = spec.emitOnClear
        const headers = { 'content-type': emit.contentType ?? 'text/html; charset=utf-8' }
        const response: CdpResponse = {
          status: () => emit.status ?? 200,
          headers: () => headers,
          text: async () => '',
          url: () => spec.finalUrl ?? 'https://final.example.com/docs',
          request: () => ({ isNavigationRequest: () => true, resourceType: () => 'document', frame: () => mainFrameToken }),
        }
        for (const listener of [...responseListeners]) listener(response)
      }
    }
  }

  /** The document the LIVE page currently shows. */
  const currentHtml = (): string =>
    onChallenge() ? CHALLENGE_HTML : currentEntry()?.html ?? spec.html ?? ARTICLE_HTML

  const page: CdpPage = {
    goto: (): Promise<CdpResponse | null> => {
      // A closed page rejects navigation, like a real browser page.
      if (state.pageClosed) return Promise.reject(new Error('Target closed'))
      if (spec.gotoError !== undefined) return Promise.reject(spec.gotoError)
      if (spec.hangGoto === true) {
        return new Promise((_resolve, reject) => { gotoRejecters.push(reject) })
      }
      const entry = entryAt(state.gotos)
      state.gotos++
      return Promise.resolve(fakeResponse(spec, entry))
    },
    waitForLoadState: async () => {
      if (spec.networkIdleError === true) throw new Error('networkidle timeout')
    },
    url: () => spec.finalUrl ?? 'https://final.example.com/docs',
    content: async () => {
      state.contentCalls++
      noteRead()
      return currentHtml()
    },
    close: async () => {
      state.pageClosed = true
      for (const reject of gotoRejecters.splice(0)) reject(new Error('Target closed'))
    },
    on: (event: 'popup' | 'response', listener: ((page: CdpPage) => void) | ((response: CdpResponse) => void)) => {
      if (event === 'popup') popupListeners.push(listener as (page: CdpPage) => void)
      else responseListeners.push(listener as (response: CdpResponse) => void)
    },
    // Records the page hooks the provider sends. `setupPageHooks` swallows
    // errors, so a fake without `send` would let a missing option pass silently.
    send: async (method: string, params: Record<string, unknown> = {}) => {
      state.hookCommands.push({ method, params })
      hookSink?.push({ method, params })
      return {}
    },
    ...(spec.noEvaluate === true ? {} : {
      evaluate: async (script: string | ((...args: unknown[]) => unknown), _arg?: unknown): Promise<unknown> => {
        state.scripts.push(typeof script === 'string' ? script : '')
        noteRead()
        // The verdict probe classifies the live document in-page and returns
        // the verdict string; every other script (settle wait, sentinel
        // rounds) reports the page's challenge flag instead.
        if (script === CHALLENGE_DOM_VERDICT_PROBE) return classifyChallengeHtml(currentHtml())
        return onChallenge()
      },
    }),
    mainFrame: () => mainFrameToken,
  }
  return page
}

function fakeSession(spec: FakePageSpec): MoliBrowserSession {
  const pageState: FakePageState = { pageClosed: false, gotos: 0, scripts: [], contentCalls: 0, hookCommands: [] }
  const closed = { context: false, browser: false }
  const page = makeFakePage(spec, pageState)
  const context: CdpContext = {
    newPage: async () => page,
    close: async () => { closed.context = true },
  }
  const browser: CdpBrowser = {
    newContext: async () => context,
    close: async () => { closed.browser = true },
  }
  return {
    browser,
    context,
    page,
    closed: {
      get pageClosed() { return pageState.pageClosed },
      get gotos() { return pageState.gotos },
      get context() { return closed.context },
      get browser() { return closed.browser },
    },
    evaluatedScripts: pageState.scripts,
    contentCalls: () => pageState.contentCalls,
    hookCommands: pageState.hookCommands,
  } as unknown as MoliBrowserSession & FakeSessionProbe
}

/** The provider under test: a fixed config and an injected fake session. */
class FakeProvider extends MoliFetchProvider {
  /** The session the last fetch ran in (counters ride on it). */
  lastSession: MoliBrowserSession | undefined

  constructor(config: Partial<ResolvedConfig> = {}, private readonly spec: FakePageSpec = {}) {
    super(() => ({
      backend: 'local',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      maxConcurrency: 4,
      // Legacy default: the challenge path stays off unless a test opts in.
      challengeWaitMs: 0,
      challengeRetries: 0,
      ...config,
    }))
  }

  protected async openSession(): Promise<MoliBrowserSession> {
    this.lastSession = fakeSession(this.spec)
    return this.lastSession
  }
}

/**
 * The provider over a fake session whose `openSession` blocks on a test-held
 * gate: concurrency-queue behavior without real browser launches. `started`
 * records `openSession` entries in arrival order.
 */
class GatedProvider extends MoliFetchProvider {
  readonly started: number[] = []
  private gate: Promise<void> = Promise.resolve()
  private readonly mutableConfig: Partial<ResolvedConfig>

  constructor(config: Partial<ResolvedConfig>) {
    const mutableConfig = { ...config }
    super(() => ({
      backend: 'local',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      maxConcurrency: 4,
      challengeWaitMs: 0,
      challengeRetries: 0,
      ...mutableConfig,
    }))
    this.mutableConfig = mutableConfig
  }

  setMaxConcurrency(limit: number): void {
    this.mutableConfig.maxConcurrency = limit
  }

  /** Make every subsequent `openSession` await the given promise. */
  blockOn(gate: Promise<void>): void {
    this.gate = gate
  }

  protected async openSession(): Promise<MoliBrowserSession> {
    this.started.push(this.started.length)
    await this.gate
    return fakeSession({})
  }
}

/**
 * A fake shared CDP connection for provider-level tests: every fetch leases
 * a page (tab) over ONE browser — from its default context (profile mode)
 * or a throwaway context (isolated mode) — whose open/close counts are
 * tracked for assertions. The default context records (and tests assert it
 * never receives) a close.
 */
function fakeCdpConnection(spec: FakePageSpec = {}, options: { hangClose?: boolean } = {}) {
  const state = {
    connects: 0,
    isolatedContextsOpened: 0,
    isolatedContextsClosed: 0,
    /** Tabs opened in the default context (profile mode). */
    defaultPagesOpened: 0,
    /** close() calls on the default context — profile mode must keep at 0. */
    defaultContextClosed: 0,
    /** Every page any mode opened / fully closed (closes are idempotent). */
    pagesOpened: 0,
    pagesClosed: 0,
    browserClosed: false,
    /** Page-hook CDP commands every leased page received, in order. */
    hookCommands: [] as Array<{ method: string; params: Record<string, unknown> }>,
    /** Popup listeners the guard registered on the leased pages. */
    popupListeners: [] as Array<(page: CdpPage) => void>,
  }
  const makePage = (): CdpPage => {
    state.pagesOpened++
    const pageState: FakePageState = { pageClosed: false, gotos: 0, scripts: [], contentCalls: 0, hookCommands: [] }
    const page = makeFakePage(spec, pageState, state.popupListeners, state.hookCommands)
    const base = page.close.bind(page)
    return {
      ...page,
      close: async () => {
        if (pageState.pageClosed) return // a real page's second close is a no-op
        // Simulates a wedged daemon / half-dead remote peer: the CDP command is
        // sent but never answered, so the real client would wait out its 60s
        // command timeout. Teardown must not inherit that wait.
        if (options.hangClose === true) {
          state.pagesClosed++
          pageState.pageClosed = true
          return await new Promise<void>(() => {})
        }
        state.pagesClosed++
        await base()
      },
    }
  }
  const defaultContext: CdpContext = {
    newPage: async () => {
      state.defaultPagesOpened++
      return makePage()
    },
    close: async () => { state.defaultContextClosed++ },
  }
  const browser: CdpBrowser = {
    newContext: async () => {
      state.isolatedContextsOpened++
      const context: CdpContext = {
        newPage: async () => makePage(),
        close: async () => { state.isolatedContextsClosed++ },
      }
      return context
    },
    contexts: () => [defaultContext],
    close: async () => { state.browserClosed = true },
  }
  return {
    state,
    /** A pool whose connect always lands on this one connection. */
    pool: new CdpConnectionPool(async () => { state.connects++; return browser }),
  }
}

/**
 * A CDP-backend config source for tests that need the real `openSession`
 * (and therefore the real page-hook wiring) rather than `FakeProvider`'s
 * overridden session.
 */
function cdpConfig(overrides: Partial<ResolvedConfig> = {}): () => ResolvedConfig {
  return () => ({
    backend: 'cdp',
    moliPath: '',
    cdpEndpoint: '',
    shareBrowserContext: false,
    bypassCsp: true,
    ignoreCertificateErrors: false,
    autoScrollSentinel: true,
    denoise: true,
    challengeWaitMs: 0,
    challengeRetries: 0,
    ...overrides,
  })
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    const webError = error as WebError
    if (webError instanceof WebError) return webError.code
    throw error
  }
  throw new Error('expected the fetch to reject')
}

describe('MoliFetchProvider', () => {
  it('is always available (cheap check, no side effects)', () => {
    expect(new FakeProvider().available()).toBe(true)
    expect(new FakeProvider().id).toBe('moli')
  })

  it('rejects non-http schemes and credentialed URLs up front', async () => {
    await expect(codeOf(new FakeProvider().fetch({ url: 'ftp://example.com/x' }))).resolves.toBe('WEB_INVALID_URL')
    await expect(codeOf(new FakeProvider().fetch({ url: 'http://user:pass@example.com/' }))).resolves.toBe('WEB_BLOCKED_URL')
    await expect(codeOf(new FakeProvider().fetch({ url: 'not a url' }))).resolves.toBe('WEB_INVALID_URL')
  })

  /**
   * TLS verification is the default and the config is what flips it. Both
   * directions are asserted because `setupPageHooks` swallows CDP errors, so a
   * dropped option would silently leave the browser at whatever default it has
   * instead of surfacing as a failure.
   */
  it('sends the configured certificate policy to the page hooks', async () => {
    const strict = fakeCdpConnection()
    await new MoliFetchProvider(cdpConfig({ ignoreCertificateErrors: false }), strict.pool)
      .fetch({ url: 'https://example.com/x' })
    expect(strict.state.hookCommands
      .find(command => command.method === 'Security.setIgnoreCertificateErrors')?.params).toEqual({ ignore: false })

    const lax = fakeCdpConnection()
    await new MoliFetchProvider(cdpConfig({ ignoreCertificateErrors: true }), lax.pool)
      .fetch({ url: 'https://example.com/x' })
    expect(lax.state.hookCommands
      .find(command => command.method === 'Security.setIgnoreCertificateErrors')?.params).toEqual({ ignore: true })
  })

  it('still sends the unchanged CSP and service-worker hooks alongside it', async () => {
    const { state, pool } = fakeCdpConnection()
    await new MoliFetchProvider(cdpConfig({ bypassCsp: false }), pool).fetch({ url: 'https://example.com/x' })
    expect(state.hookCommands.find(command => command.method === 'Page.setBypassCSP')?.params).toEqual({ enabled: false })
    expect(state.hookCommands.find(command => command.method === 'Network.setBypassServiceWorker')?.params).toEqual({ bypass: true })
  })

  it('returns denoised markdown for html pages', async () => {
    const result = await new FakeProvider().fetch({ url: 'https://example.com/docs' })
    expect(result.url).toBe('https://final.example.com/docs')
    expect(result.statusCode).toBe(200)
    expect(result.truncated).toBe(false)
    expect(result.body.kind).toBe('text')
    const content = result.body.kind === 'text' ? result.body.content : ''
    // Either the kept article heading or the prepended page title leads it.
    expect(content).toMatch(/^# (Hello|Fake page)\b/m)
    expect(content).toContain('World')
    expect(content).not.toContain('nav noise')
    expect(content).not.toContain('footer noise')
  })

  it('returns raw html when the denoise toggle is off', async () => {
    const result = await new FakeProvider({ denoise: false }).fetch({ url: 'https://example.com/docs' })
    expect(result.body.kind).toBe('html')
    if (result.body.kind === 'html') {
      expect(result.body.content).toContain('<article>')
      expect(result.body.content).toContain('nav noise')
    }
  })

  it('decodes non-html text bodies verbatim', async () => {
    const result = await new FakeProvider({}, { contentType: 'application/json', textBody: '{"ok":true}' })
      .fetch({ url: 'https://example.com/api' })
    expect(result.body).toEqual({ kind: 'text', content: '{"ok":true}' })
  })

  it('refuses binary content types', async () => {
    const code = await codeOf(new FakeProvider({}, { contentType: 'image/png' }).fetch({ url: 'https://example.com/img' }))
    expect(code).toBe('WEB_UNSUPPORTED_CONTENT_TYPE')
  })

  /**
   * The structured-text arm has to match `@deepseek-ai/dsh-web-fetch-http`'s
   * classifier: RSS/Atom and JSON-LD are ordinary `web_fetch` targets, and
   * rejecting them reports `WEB_UNSUPPORTED_CONTENT_TYPE` for a resource the
   * platform decodes fine on the http backend.
   */
  it.each([
    ['application/xml', '<rss><channel><title>Feed</title></channel></rss>'],
    ['application/atom+xml', '<feed><title>Atom</title></feed>'],
    ['application/ld+json', '{"@context":"https://schema.org"}'],
    ['application/rss+xml; charset=utf-8', '<rss><channel/></rss>'],
    ['text/xml', '<?xml version="1.0"?><root/>'],
  ])('decodes %s as text instead of refusing it', async (contentType, textBody) => {
    const result = await new FakeProvider({}, { contentType, textBody }).fetch({ url: 'https://example.com/feed' })
    expect(result.body).toEqual({ kind: 'text', content: textBody })
  })

  it('still refuses a genuinely binary application/* subtype', async () => {
    // `+json`/`+xml` and `application/xml` are accepted; unrelated application
    // types are not, so the widened arm must not become a blanket accept.
    for (const contentType of ['application/pdf', 'application/octet-stream', 'application/zip']) {
      const code = await codeOf(new FakeProvider({}, { contentType }).fetch({ url: 'https://example.com/blob' }))
      expect(code).toBe('WEB_UNSUPPORTED_CONTENT_TYPE')
    }
  })

  /**
   * Deliberate divergence from the platform's RAW-HTTP provider, documented on
   * `classifyContentType`: this provider reads `page.content()`, so the browser
   * already produced a DOM the provider can serialize, and failing the fetch
   * would discard a page that actually rendered.
   */
  it('treats a missing content-type as html because the DOM already rendered', async () => {
    // `denoise: false` keeps the html arm observable: with denoise on, html is
    // converted to markdown text and the two arms would be indistinguishable.
    const result = await new FakeProvider({ denoise: false }, { omitContentType: true })
      .fetch({ url: 'https://example.com/notype' })
    expect(result.body.kind).toBe('html')
  })

  it('keeps a non-2xx status as a result, not an error', async () => {
    const result = await new FakeProvider({}, { status: 404, html: '<html><body><h1>Not found</h1></body></html>' })
      .fetch({ url: 'https://example.com/missing' })
    expect(result.statusCode).toBe(404)
  })

  it('caps the body and flags the cut', async () => {
    const big = Array.from({ length: 4000 }, (_, i) => `<p>paragraph ${String(i)} with some words</p>`).join('')
    const html = `<!doctype html><html><body><article><h1>Big</h1>${big}</article></body></html>`
    const result = await new FakeProvider({}, { html }).fetch({ url: 'https://example.com/big' })
    expect(result.truncated).toBe(true)
    expect((result.body as { content: string }).content.length).toBe(100_000)
  })

  /**
   * `truncated` is the caller's only honesty signal, so it has to cover the
   * pipeline's own degradation — a deep/broad DOM loses full extraction while
   * the body still has content, which a byte count alone cannot express. The
   * nesting here is far past MAX_PIPELINE_DOM_DEPTH, and the body stays small
   * enough that this is provably the depth path, not the character cap.
   */
  it('flags truncated when the pipeline degrades on a deeply nested DOM', async () => {
    const open = '<div>'.repeat(400)
    const close = '</div>'.repeat(400)
    const html = `<!doctype html><html><body>${open}<p>buried leaf</p>${close}</body></html>`
    expect(html.length).toBeLessThan(20_000) // well under MAX_PIPELINE_INPUT_CHARS
    const result = await new FakeProvider({}, { html }).fetch({ url: 'https://example.com/deep' })
    expect(result.truncated).toBe(true)
    expect(result.body.kind).toBe('text')
    expect((result.body as { content: string }).content).toContain('buried leaf')
  })

  it('does not flag truncated for an ordinary page the pipeline handled in full', async () => {
    const result = await new FakeProvider({}, { html: ARTICLE_HTML }).fetch({ url: 'https://example.com/docs' })
    expect(result.truncated).toBe(false)
  })

  it('maps navigation failures to WEB_PROVIDER_ERROR with the original message', async () => {
    const code = await codeOf(
      new FakeProvider({}, { gotoError: new Error('net::ERR_CONNECTION_REFUSED at https://example.com') })
        .fetch({ url: 'https://example.com/down' }),
    )
    expect(code).toBe('WEB_PROVIDER_ERROR')
  })

  it('leaves no lingering abort listener on the caller signal after a successful fetch', async () => {
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')

    await new FakeProvider().fetch({ url: 'https://example.com/x' }, controller.signal)

    const abortAdds = add.mock.calls.filter(([type]) => type === 'abort')
    const abortRemoves = remove.mock.calls.filter(([type]) => type === 'abort')
    // `@deepseek-ai/dsh-timeout` fuses signals with `AbortSignal.any` (weak
    // link, zero JS listeners retained on the caller's signal).
    expect(abortRemoves).toHaveLength(abortAdds.length)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('treats a foreign upstream TimeoutReason (e.g. TOOL_TIMEOUT) as WEB_ABORTED rather than WEB_FETCH_TIMEOUT', async () => {
    const controller = new AbortController()
    const slowProvider = new FakeProvider({ timeoutMs: 10_000 }, { hangGoto: true })
    const pending = codeOf(slowProvider.fetch({ url: 'https://example.com/outer-timeout' }, controller.signal))
    await new Promise(resolve => { setImmediate(resolve) })
    controller.abort(new TimeoutReason('TOOL_TIMEOUT', 50))
    await expect(pending).resolves.toBe('WEB_ABORTED')
  })

  it('translates a pre-aborted signal to WEB_ABORTED', async () => {
    const controller = new AbortController()
    controller.abort()
    const code = await codeOf(new FakeProvider().fetch({ url: 'https://example.com/x' }, controller.signal))
    expect(code).toBe('WEB_ABORTED')
  })

  /**
   * The owning plugin fiber's signal (`ctx.fiber.signal`, Cordis >= 4.3) is
   * folded into every fetch: unloading the plugin must stop in-flight renders
   * instead of letting them race the teardown.
   */
  it('aborts an in-flight fetch with WEB_ABORTED when the plugin lifecycle signal fires', async () => {
    const lifecycle = new AbortController()
    class LifecycleProvider extends MoliFetchProvider {
      constructor() {
        super(() => ({
          backend: 'local', moliPath: '', cdpEndpoint: '', shareBrowserContext: true,
          bypassCsp: true, ignoreCertificateErrors: false, autoScrollSentinel: true, denoise: true,
          maxConcurrency: 1, challengeWaitMs: 0, challengeRetries: 0,
        }), undefined, lifecycle.signal)
      }

      protected async openSession(): Promise<MoliBrowserSession> {
        return fakeSession({ hangGoto: true })
      }
    }
    const provider = new LifecycleProvider()
    const pending = codeOf(provider.fetch({ url: 'https://example.com/unload' }))
    await new Promise(resolve => { setImmediate(resolve) })
    lifecycle.abort()
    await expect(pending).resolves.toBe('WEB_ABORTED')
    await provider.dispose()
  })

  it('rejects immediately when the plugin lifecycle signal is already aborted', async () => {
    const lifecycle = new AbortController()
    lifecycle.abort()
    class DeadProvider extends MoliFetchProvider {
      constructor() {
        super(() => ({
          backend: 'local', moliPath: '', cdpEndpoint: '', shareBrowserContext: true,
          bypassCsp: true, ignoreCertificateErrors: false, autoScrollSentinel: true, denoise: true,
          maxConcurrency: 1, challengeWaitMs: 0, challengeRetries: 0,
        }), undefined, lifecycle.signal)
      }
    }
    await expect(codeOf(new DeadProvider().fetch({ url: 'https://example.com/x' }))).resolves.toBe('WEB_ABORTED')
  })

  it('survives a networkidle settle timeout (keeps domcontentloaded content)', async () => {
    const result = await new FakeProvider({}, { networkIdleError: true }).fetch({ url: 'https://example.com/spa' })
    expect(result.body.kind).toBe('text')
  })

  it('aborts with WEB_FETCH_TIMEOUT when configured timeoutMs expires', async () => {
    const slowProvider = new FakeProvider({ timeoutMs: 50 }, { hangGoto: true })
    const code = await codeOf(slowProvider.fetch({ url: 'https://example.com/slow' }))
    expect(code).toBe('WEB_FETCH_TIMEOUT')
  })

  it('enforces the deadline while openSession is still pending and cleans up a late session', async () => {
    let releaseOpen!: (session: MoliBrowserSession) => void
    const lateSession = fakeSession({})
    class SlowOpenProvider extends MoliFetchProvider {
      constructor() {
        super(() => ({
          backend: 'local', moliPath: '', cdpEndpoint: '', shareBrowserContext: true,
          bypassCsp: true, ignoreCertificateErrors: false, autoScrollSentinel: true, denoise: true,
          timeoutMs: 30, maxConcurrency: 1, challengeWaitMs: 0, challengeRetries: 0,
        }))
      }

      protected async openSession(): Promise<MoliBrowserSession> {
        return await new Promise(resolve => { releaseOpen = resolve })
      }
    }

    const provider = new SlowOpenProvider()
    const started = Date.now()
    const error = await provider.fetch({ url: 'https://example.com/slow-open' }).catch(value => value)
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_FETCH_TIMEOUT')
    expect(Date.now() - started).toBeLessThan(1_000)

    releaseOpen(lateSession)
    await new Promise(resolve => { setImmediate(resolve) })
    expect((lateSession as unknown as { closed: { pageClosed: boolean } }).closed.pageClosed).toBe(true)
    await provider.dispose()
  })
})

describe('MoliFetchProvider concurrency queue', () => {
  /** Flush pending microtasks/macrotasks without waiting on gated fetches. */
  async function flush(): Promise<void> {
    await new Promise(resolve => { setImmediate(resolve) })
  }

  /** Real-timer safety net: a timed-out test's `finally` never runs. */
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('renders up to maxConcurrency pages at once and queues the rest', async () => {
    const provider = new GatedProvider({})
    provider.blockOn(new Promise<void>(() => {}))
    const controllers = Array.from({ length: 5 }, () => new AbortController())
    const fetches = controllers.map((controller, i) =>
      provider.fetch({ url: `https://example.com/page-${String(i)}` }, controller.signal).catch(() => {}) as Promise<unknown>)
    await flush()
    // The four slot holders reached openSession; the fifth is still queued.
    expect(provider.started).toEqual([0, 1, 2, 3])
    controllers.forEach(controller => controller.abort())
    await flush()
    void fetches
  })

  it('honors a lower concurrency limit before promoting queued fetches', async () => {
    const config: Partial<ResolvedConfig> = { maxConcurrency: 3 }
    const releases: Array<() => void> = []
    class ResizableProvider extends MoliFetchProvider {
      readonly started: number[] = []

      constructor() {
        super(() => ({
          backend: 'local', moliPath: '', cdpEndpoint: '', shareBrowserContext: true,
          bypassCsp: true, ignoreCertificateErrors: false, autoScrollSentinel: true, denoise: true,
          challengeWaitMs: 0, challengeRetries: 0, ...config,
        }))
      }

      protected async openSession(): Promise<MoliBrowserSession> {
        this.started.push(this.started.length)
        await new Promise<void>(resolve => { releases.push(resolve) })
        return fakeSession({})
      }
    }

    const provider = new ResizableProvider()
    const fetches = Array.from({ length: 3 }, (_, i) =>
      provider.fetch({ url: `https://example.com/holder-${String(i)}` }))
    await flush()
    expect(provider.started).toEqual([0, 1, 2])

    const queued = provider.fetch({ url: 'https://example.com/queued' })
    await flush()
    config.maxConcurrency = 1
    const secondQueued = provider.fetch({ url: 'https://example.com/queued-after-resize' })
    await flush()

    releases[0]?.()
    await flush()
    expect(provider.started).toEqual([0, 1, 2])
    releases[1]?.()
    await flush()
    expect(provider.started).toEqual([0, 1, 2])

    releases[2]?.()
    await flush()
    expect(provider.started).toEqual([0, 1, 2, 3])
    releases[3]?.()
    await flush()
    expect(provider.started).toEqual([0, 1, 2, 3, 4])
    releases[4]?.()
    await Promise.all([...fetches, queued, secondQueued])
  })

  it('fails a queued fetch fast with a retry hint instead of hanging until abort', async () => {
    // Only the timeout functions are faked: flush() relies on a real setImmediate.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provider = new GatedProvider({ maxConcurrency: 1 })
    provider.blockOn(new Promise<void>(() => {}))
    void provider.fetch({ url: 'https://example.com/holder' }).catch(() => {}) // occupies the only slot
    await flush()
    expect(provider.started).toEqual([0])
    const queued = provider.fetch({ url: 'https://example.com/queued' }).catch(error => error)
    await vi.advanceTimersByTimeAsync(20_000)
    const error = await queued
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_FETCH_TIMEOUT')
    expect((error as WebError).message).toContain('rendering slots stayed busy')
    expect((error as WebError).message).toContain('maxConcurrency')
  })

  it('keeps the slot message when the caller cancels a queued fetch', async () => {
    const provider = new GatedProvider({ maxConcurrency: 1 })
    provider.blockOn(new Promise<void>(() => {}))
    void provider.fetch({ url: 'https://example.com/holder' }).catch(() => {}) // occupies the only slot
    await flush()
    const controller = new AbortController()
    const queued = provider.fetch({ url: 'https://example.com/queued' }, controller.signal).catch(error => error)
    await flush()
    controller.abort()
    const error = await queued
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_ABORTED')
    expect((error as WebError).message).toContain('waiting for a free rendering slot')
  })

  it('does not release a phantom slot when a queued fetch fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provider = new GatedProvider({ maxConcurrency: 1 })
    provider.blockOn(new Promise<void>(() => {}))
    void provider.fetch({ url: 'https://example.com/holder' }).catch(() => {}) // occupies the only slot
    await flush()
    const queued = provider.fetch({ url: 'https://example.com/queued' }).catch(error => error)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await queued).toBeInstanceOf(WebError)
    // The failed waiter held no slot: a later fetch still queues (and fails
    // on its own patience) rather than slipping into a phantom free slot.
    const later = provider.fetch({ url: 'https://example.com/later' }).catch(error => error)
    await vi.advanceTimersByTimeAsync(20_000)
    const laterFailure = await later
    expect(laterFailure).toBeInstanceOf(WebError)
    expect((laterFailure as WebError).message).toContain('rendering slots stayed busy')
    expect(provider.started).toEqual([0])
  })

  /**
   * Regression (slot leak): a queued handoff used to promote the next waiter
   * WITHOUT giving the finishing holder's slot back, so `active` grew by one
   * per handoff until every slot was a phantom and later fetches
   * queue-timed-out forever. This test runs the full release → handoff →
   * complete cycle many times over and then demands a fresh fetch start
   * immediately instead of queue-timing.
   */
  it('completing queued handoffs never leak slots (release promotes and decrements)', { timeout: 30_000 }, async () => {
    const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

    /** A provider whose sessions complete after a per-index delay, so fetches queue and then hand off. */
    class TimedProvider extends FakeProvider {
      private index = 0

      constructor(config: Partial<ResolvedConfig>, private readonly delayMs: (index: number) => number) {
        super(config)
      }

      protected async openSession(): Promise<MoliBrowserSession> {
        const index = this.index++
        const session = await super.openSession()
        // Delay only the session body: the semaphore slot is held for the
        // whole fetch, so the queue drains through staggered completions.
        await sleep(this.delayMs(index))
        return session
      }
    }

    const provider = new TimedProvider({ maxConcurrency: 3, timeoutMs: 25_000 }, index => 5 + (index % 4) * 3)
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) =>
      provider.fetch({ url: `https://example.com/handoff-${String(i)}` })))
    expect(results.every(result => result.status === 'fulfilled')).toBe(true)

    // All slots returned: a fresh fetch must start at once, not after the
    // 20s queue patience — prove it by finishing well inside that budget.
    const started = Date.now()
    const extra = await provider.fetch({ url: 'https://example.com/extra' })
    expect(extra.statusCode).toBe(200)
    expect(Date.now() - started).toBeLessThan(10_000)
    await provider.dispose()
  })
})

describe('MoliFetchProvider CDP backend', () => {
  it('isolated mode (checkbox off): one shared connection, each fetch a throwaway context it closes', async () => {
    const { state, pool } = fakeCdpConnection()
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: false,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    const first = await provider.fetch({ url: 'https://example.com/a' })
    const second = await provider.fetch({ url: 'https://example.com/b' })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)

    // Two fetches, two isolated tabs (page + context each), ONE connection.
    expect(state.connects).toBe(1)
    expect(state.isolatedContextsOpened).toBe(2)
    expect(state.isolatedContextsClosed).toBe(2)
    expect(state.pagesClosed).toBe(2)
    expect(state.defaultPagesOpened).toBe(0)
    expect(state.browserClosed).toBe(false)

    // Teardown (plugin unload) is what drops the shared connection.
    await provider.dispose()
    expect(state.browserClosed).toBe(true)
  })

  /**
   * Teardown runs in `fetch`'s `finally`, so an unbounded close delays the error
   * the caller is waiting for. `page.close()` issues a CDP command whose timeout
   * is a hardcoded 60s; against a wedged daemon that turns a fetch which already
   * hit its deadline into one that hangs for another minute. The lease arm — the
   * only arm production takes — must be bounded like the others.
   */
  it('bounds teardown so a hung page close cannot outlive the deadline', async () => {
    const { pool } = fakeCdpConnection({}, { hangClose: true })
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: false,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    const started = Date.now()
    const result = await provider.fetch({ url: 'https://example.com/x' })
    const elapsed = Date.now() - started
    // The fetch itself succeeded and closed on its own terms.
    expect(result.statusCode).toBe(200)
    // The hung close must be abandoned at the grace budget (1.5s), not awaited
    // for the 60s a real CDP command timeout would impose.
    expect(elapsed).toBeLessThan(CLOSE_GRACE_BUDGET_MS)
  })

  it('runs many concurrent isolated CDP fetches as tabs without queueing', async () => {
    const { state, pool } = fakeCdpConnection()
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: false,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    const results = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      provider.fetch({ url: `https://example.com/tab-${String(i)}` })))
    expect(results.every(result => result.statusCode === 200)).toBe(true)
    // All fifty rode the single connection as concurrent tabs — the CDP
    // default concurrency is high enough that none queued.
    expect(state.connects).toBe(1)
    expect(state.isolatedContextsOpened).toBe(50)
    expect(state.isolatedContextsClosed).toBe(50)
  })

  it('profile mode: each fetch is a tab of the shared default context, closed when done', async () => {
    const { state, pool } = fakeCdpConnection()
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    const first = await provider.fetch({ url: 'https://example.com/a' })
    const second = await provider.fetch({ url: 'https://example.com/b' })
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)

    // Two tabs of the ONE default context; both closed; the context and
    // the connection itself never closed.
    expect(state.connects).toBe(1)
    expect(state.defaultPagesOpened).toBe(2)
    expect(state.pagesOpened).toBe(2)
    expect(state.pagesClosed).toBe(2)
    expect(state.isolatedContextsOpened).toBe(0)
    expect(state.defaultContextClosed).toBe(0)
    expect(state.browserClosed).toBe(false)

    // Even plugin teardown only disconnects (the remote browser survives).
    await provider.dispose()
    expect(state.defaultContextClosed).toBe(0)
  })

  it('profile mode serves a concurrent burst as tabs of the one default context', async () => {
    const { state, pool } = fakeCdpConnection()
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      provider.fetch({ url: `https://example.com/tab-${String(i)}` })))
    expect(results.every(result => result.statusCode === 200)).toBe(true)
    expect(state.connects).toBe(1)
    expect(state.pagesOpened).toBe(12)
    expect(state.pagesClosed).toBe(12)
    expect(state.defaultContextClosed).toBe(0)
  })

  it('an aborted profile fetch closes only its tab — the shared default context survives', async () => {
    const { state, pool } = fakeCdpConnection({ hangGoto: true })
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    const controller = new AbortController()
    const pending = provider.fetch({ url: 'https://example.com/slow' }, controller.signal)
      .then(() => { throw new Error('expected rejection') }, (error: unknown) => error)
    await new Promise(resolve => { setImmediate(resolve) }) // reaches goto
    expect(state.pagesOpened).toBe(1)
    controller.abort()
    const error = await pending

    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_ABORTED')
    expect(state.pagesClosed).toBe(1)
    expect(state.defaultContextClosed).toBe(0) // other tabs of the profile unaffected
    expect(state.browserClosed).toBe(false)
  })

  it('closes popups a fetched page spawns so no tab outlives the fetch', async () => {
    const { state, pool } = fakeCdpConnection()
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }), pool)

    await provider.fetch({ url: 'https://example.com/popup-spawner' })
    expect(state.popupListeners.length).toBeGreaterThan(0) // the guard attached

    const popupState: FakePageState = { pageClosed: false, gotos: 0, scripts: [], contentCalls: 0, hookCommands: [] }
    const popup = makeFakePage({}, popupState)
    for (const listener of state.popupListeners) listener(popup) // page spawned a popup
    expect(popupState.pageClosed).toBe(true)
  })

  it('closes a local session explicitly: page, context, then browser', async () => {
    const provider = new FakeProvider()
    await provider.fetch({ url: 'https://example.com/docs' })
    const closed = (provider.lastSession as unknown as { closed: { pageClosed: boolean; context: boolean; browser: boolean } }).closed
    expect(closed.pageClosed).toBe(true)
    expect(closed.context).toBe(true)
    expect(closed.browser).toBe(true)
  })

  it('wraps a dead CDP endpoint as WEB_PROVIDER_ERROR naming the endpoint', { timeout: 30_000 }, async () => {
    const provider = new MoliFetchProvider(() => ({
      backend: 'cdp',
      moliPath: '',
      cdpEndpoint: '127.0.0.1:1',
      shareBrowserContext: true,
      bypassCsp: true,
      ignoreCertificateErrors: false,
      autoScrollSentinel: true,
      denoise: true,
      challengeWaitMs: 0,
      challengeRetries: 0,
    }))
    // Real native CDP client; port 1 refuses connections immediately.
    const error = await provider.fetch({ url: 'https://example.com/x' }).then(() => { throw new Error('expected rejection') }, (e: unknown) => e)
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_PROVIDER_ERROR')
    expect((error as WebError).message).toContain('127.0.0.1:1')
  })

  it('passes a WebError from the connection layer through unwrapped (taxonomy preserved)', async () => {
    // A WebError raised below openSession (e.g. a pool-level timeout) must
    // keep its own code instead of being re-wrapped as WEB_PROVIDER_ERROR.
    const provider = new MoliFetchProvider(
      () => ({
        backend: 'cdp',
        moliPath: '',
        cdpEndpoint: '127.0.0.1:9222',
        shareBrowserContext: true,
        bypassCsp: true,
        ignoreCertificateErrors: false,
        autoScrollSentinel: true,
        denoise: true,
        challengeWaitMs: 0,
        challengeRetries: 0,
      }),
      async () => { throw new WebError('connection slot expired', 'WEB_FETCH_TIMEOUT') },
    )
    const error = await provider.fetch({ url: 'https://example.com/x' }).then(() => { throw new Error('expected rejection') }, (e: unknown) => e)
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_FETCH_TIMEOUT')
  })
})

/** The bounded Cloudflare-challenge wait, end to end over the fake page. */
describe('MoliFetchProvider cloudflare challenge wait', () => {
  /** Read the page-under-test's lifecycle counters off the last session. */
  function counters(provider: FakeProvider): { pageClosed: boolean; gotos: number } {
    return (provider.lastSession as unknown as { closed: { pageClosed: boolean; gotos: number } }).closed
  }

  function bodyOf(result: { body: { kind: string; content: string } }): string {
    return result.body.content
  }

  it('A1 baseline (challengeWaitMs 0): the interstitial comes back as content — the 0.2.4 behavior', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 0 }, { challenge: true, neverClears: true })
    const result = await provider.fetch({ url: 'https://example.com/guarded' })
    expect(result.statusCode).toBe(403)
    expect(bodyOf(result)).toMatch(/just a moment/i)
    expect(bodyOf(result)).not.toContain('World')
    expect(counters(provider).gotos).toBe(1)
  })

  it('A2 feature on: waits past the clear, reads the reloaded document, and reports the tracked response status', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 3_000 }, {
      challenge: true,
      clearAfterProbes: 3,
      // The natural verification reloads the same URL — the tracker must
      // hand the provider THIS response, not the 403 it started from.
      emitOnClear: { status: 200 },
    })
    const result = await provider.fetch({ url: 'https://example.com/guarded' })
    expect(result.statusCode).toBe(200)
    expect(result.body.kind).toBe('text')
    expect(bodyOf(result)).toMatch(/^# (Fake page|Hello)\b/m)
    expect(bodyOf(result)).toContain('World')
    expect(counters(provider).gotos).toBe(1) // same page the whole time
  })

  it('A3 never clears: fails as WEB_FETCH_CHALLENGE within the bounded window, no slot leak', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 60, challengeRetries: 0 }, { challenge: true, neverClears: true })
    const started = Date.now()
    const error = await provider.fetch({ url: 'https://example.com/hard' }).then(() => { throw new Error('expected rejection') }, (e: unknown) => e)
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe(WEB_FETCH_CHALLENGE_CODE)
    expect((error as WebError).message).toContain('Cloudflare')
    // Bounded: one wait window, far short of the fetch deadline.
    expect(Date.now() - started).toBeLessThan(5_000)
    // The session still closed — the concurrency slot is not held hostage.
    expect(counters(provider).pageClosed).toBe(true)
  })

  it('A4 first window runs out, one same-page retry lands on the cleared document', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 80, challengeRetries: 1 }, {
      gotoScript: [{ challenge: true }, { status: 200 }],
    })
    const result = await provider.fetch({ url: 'https://example.com/guarded' })
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toContain('World')
    // The retry re-navigated the SAME page (only one page ever existed).
    expect(counters(provider).gotos).toBe(2)
  })

  it('A5 a hard block fails immediately with WEB_FETCH_CHALLENGE instead of burning the wait', async () => {
    // Real hard blocks ship 403 from the Cloudflare edge (no cf-mitigated —
    // that header marks challenges, not blocks), which is what opens the
    // suspicion gate for the content-level blocked-page classification.
    const provider = new FakeProvider({ challengeWaitMs: 10_000 }, {
      status: 403,
      html: '<!doctype html><html><head><title>Attention Required! | Cloudflare</title></head><body><h1 class="cf-headline">Sorry, you have been blocked</h1></body></html>',
    })
    const started = Date.now()
    const error = await provider.fetch({ url: 'https://example.com/blocked' }).then(() => { throw new Error('expected rejection') }, (e: unknown) => e)
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe(WEB_FETCH_CHALLENGE_CODE)
    expect((error as WebError).message).toContain('hard-blocked')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('A6 an outer abort during the wait maps to WEB_ABORTED and closes the page', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 10_000 }, { challenge: true, neverClears: true })
    const controller = new AbortController()
    const pending = provider.fetch({ url: 'https://example.com/guarded' }, controller.signal)
      .then(() => { throw new Error('expected rejection') }, (error: unknown) => error)
    await new Promise(resolve => { setImmediate(resolve) }) // reaches the wait loop
    controller.abort()
    const error = await pending
    expect(error).toBeInstanceOf(WebError)
    expect((error as WebError).code).toBe('WEB_ABORTED')
    expect(counters(provider).pageClosed).toBe(true)
  })

  it('A7 SPA clear (no navigation, no new response): the DOM probe sees the swap, the settle runs, and the result reads 200', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 3_000 }, { challenge: true, clearAfterProbes: 3 })
    const result = await provider.fetch({ url: 'https://example.com/spa-guarded' })
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toContain('World')
    expect(counters(provider).gotos).toBe(1)
    // The clear happened in place, so the goto response is still the 403 — the
    // settle gate must read past it (regression: it used to skip the settle
    // exactly here, and an SPA interstitial would extract its skeleton shell).
    expect(probeSession(provider).evaluatedScripts.some(script => script.includes(SETTLE_SCRIPT_MARKER))).toBe(true)
  })

  it('A8 no evaluate on the page: the probe falls back to content polling and still clears', async () => {
    const provider = new FakeProvider({ challengeWaitMs: 3_000 }, { challenge: true, clearAfterProbes: 3, noEvaluate: true })
    const result = await provider.fetch({ url: 'https://example.com/guarded' })
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toContain('World')
  })

  it('A9 no false kill: a plain-200 article that merely looks challenge-ish is returned untouched', async () => {
    // The suspicion gate: content markers only run on challenge-compatible
    // responses (403/429/503 or a Cloudflare edge), so an ordinary 200
    // article — even one whose TITLE reads "Just a moment" — never enters
    // the challenge path, waits nothing, and fails nothing.
    const provider = new FakeProvider({ challengeWaitMs: 5_000 }, {
      status: 200,
      html: `<!doctype html><html><head><title>Just a moment</title></head><body>
<main><article><h1>Not a challenge</h1><p>An essay about waiting screens; enough words for the article scorer to lock onto the main region here.</p><p>A second paragraph.</p></article></main>
</body></html>`,
    })
    const result = await provider.fetch({ url: 'https://example.com/blog-about-waiting' })
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toContain('Not a challenge')
    expect(counters(provider).gotos).toBe(1)
  })

  it('A10 chained rounds: a clear that lands on another interstitial consumes a retry and still lands the article', async () => {
    // Round 1 "clears" into a second interstitial (JS test → Turnstile
    // interstitial chains); the settled-DOM recheck catches it, the
    // same-page retry (with its earned cookies) then gets the document.
    const provider = new FakeProvider({ challengeWaitMs: 3_000, challengeRetries: 1 }, {
      clearAfterProbes: 2,
      gotoScript: [
        { challenge: true, html: CHALLENGE_HTML }, // after the probe clears, the DOM still shows a challenge
        { status: 200 },
      ],
    })
    const result = await provider.fetch({ url: 'https://example.com/chained' })
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toContain('World')
    expect(counters(provider).gotos).toBe(2)
  })

  it('A11 a plain-200 Cloudflare-edge page is classified in-page: no wait, one document read', async () => {
    // `cf-ray` + `server: cloudflare` open the suspicion gate on a 200, so the
    // verdict must come from the in-page probe: only the verdict string
    // crosses CDP, and the document itself is serialized exactly once — for
    // the extraction, not for the classification (regression: this used to
    // ship the whole document for the Node-side classifier).
    const provider = new FakeProvider({ challengeWaitMs: 5_000 }, {
      status: 200,
      headers: { 'cf-ray': '8f2aabc123-lax', server: 'cloudflare' },
      html: ARTICLE_HTML,
    })
    const result = await provider.fetch({ url: 'https://example.com/protected-but-fine' })
    expect(result.statusCode).toBe(200)
    expect(bodyOf(result)).toContain('World')
    const session = probeSession(provider)
    expect(session.evaluatedScripts).toContain(CHALLENGE_DOM_VERDICT_PROBE)
    expect(session.contentCalls()).toBe(1)
    expect(counters(provider).gotos).toBe(1)
  })

  it('A12 a challenge retry that lands on a non-200 page does not run the SPA settle', async () => {
    // Round 1 fails to clear and retries; the retry lands on an error page (404).
    // The settle gate must not run on this 404 (regression: challengeEntryResponse
    // leaking from the first round used to make the settle believe this was an in-place clear).
    const provider = new FakeProvider({ challengeWaitMs: 300, challengeRetries: 1 }, {
      neverClears: true,
      gotoScript: [
        { challenge: true },
        { status: 404, html: '<!doctype html><html><head><title>Not Found</title></head><body><h1>404 Not Found</h1></body></html>' },
      ],
    })
    const result = await provider.fetch({ url: 'https://example.com/retry-to-404' })
    expect(result.statusCode).toBe(404)
    expect(counters(provider).gotos).toBe(2)
    expect(probeSession(provider).evaluatedScripts.some(script => script.includes(SETTLE_SCRIPT_MARKER))).toBe(false)
  })
})

/** The budget-aware SPA settle: its 15s reserve for the later stages is real. */
describe('MoliFetchProvider SPA settle budget', () => {
  it('settles a plain 200 page when the budget can afford it', async () => {
    // Control: the default 90s budget leaves the settle its full window.
    const provider = new FakeProvider()
    const result = await provider.fetch({ url: 'https://example.com/spacious' })
    expect(result.statusCode).toBe(200)
    expect(probeSession(provider).evaluatedScripts.some(script => script.includes(SETTLE_SCRIPT_MARKER))).toBe(true)
  })

  it('skips the settle when the remaining budget cannot cover its reserve', async () => {
    // 12s of budget: paying a 10s settle would leave nothing for the sentinel
    // rounds, the content read, and the denoise pipeline (regression: a 10s
    // floor used to run the settle regardless of the reserve).
    const provider = new FakeProvider({ challengeWaitMs: 0, timeoutMs: 12_000 })
    const result = await provider.fetch({ url: 'https://example.com/tight-budget' })
    expect(result.statusCode).toBe(200)
    expect(probeSession(provider).evaluatedScripts.some(script => script.includes(SETTLE_SCRIPT_MARKER))).toBe(false)
  })
})

describe('MoliFetchProvider scroll & layout-free probe optimizations', () => {
  it('never calls Page.captureScreenshot or layout-forcing innerText during settle/scroll/sparse checks', async () => {
    const scripts: string[] = []
    const sendCalls: string[] = []
    let scrollCalls = 0
    let batchWaitCalls = 0

    class ScriptedScrollProvider extends MoliFetchProvider {
      constructor() {
        super(() => ({
          backend: 'local', moliPath: '', cdpEndpoint: '', shareBrowserContext: true,
          bypassCsp: true, ignoreCertificateErrors: false, autoScrollSentinel: true, denoise: true,
          challengeWaitMs: 0, challengeRetries: 0,
        }))
      }

      protected async openSession(): Promise<MoliBrowserSession> {
        const page: CdpPage = {
          goto: async () => fakeResponse({ html: ARTICLE_HTML }),
          waitForLoadState: async () => {},
          url: () => 'https://example.com/catalog',
          content: async () => ARTICLE_HTML,
          close: async () => {},
          send: async (method) => { sendCalls.push(method); return {} },
          evaluate: async (script: string) => {
            scripts.push(script)
            if (script.includes('hasExplicitSentinel')) return false // run scroll loop
            if (script.includes('scrollIntoView')) {
              scrollCalls++
              return { cardsCount: 0, hasSentinel: false, scrolled: true, htmlLength: 1000 }
            }
            if (script.includes('growthDetected')) {
              batchWaitCalls++
              return false // no growth -> should stop immediately without burning a 2nd wait
            }
            return false
          },
        }
        const context: CdpContext = { newPage: async () => page, close: async () => {} }
        const browser: CdpBrowser = { newContext: async () => context, close: async () => {} }
        return { browser, context, page }
      }
    }

    const result = await new ScriptedScrollProvider().fetch({ url: 'https://example.com/catalog' })
    expect(result.statusCode).toBe(200)
    // No obsolete Page.captureScreenshot(1x1) on Round 1 or later rounds.
    expect(sendCalls).not.toContain('Page.captureScreenshot')
    // Respects waitForSentinelBatch returning false: 1 scroll + 1 wait, not 3 scrolls + 2 waits.
    expect(scrollCalls).toBe(1)
    expect(batchWaitCalls).toBe(1)
    // Layout-free textContent/nodeValue probes instead of innerText.
    for (const script of scripts) {
      expect(script).not.toContain('.innerText')
    }
    // settleDynamicSpa throttles MutationObserver callbacks.
    const settleScript = scripts.find(s => s.includes(SETTLE_SCRIPT_MARKER))
    expect(settleScript).toBeDefined()
    expect(settleScript).toContain('scheduleCheck')
  })

  it('skipScroll skips Wikipedia, Tailwind grid pages, and classic prose while keeping card catalogs and feeds', async () => {
    // Capture the exact skipScroll script emitted by MoliFetchProvider.
    let skipScrollScript = ''
    class ProbeCaptureProvider extends FakeProvider {
      protected override async openSession(): Promise<MoliBrowserSession> {
        const session = await super.openSession()
        const origEval = session.page.evaluate!
        session.page.evaluate = async (script: string) => {
          if (script.includes('hasExplicitSentinel')) skipScrollScript = script
          return origEval(script)
        }
        return session
      }
    }
    await new ProbeCaptureProvider().fetch({ url: 'https://example.com/probe' })
    expect(skipScrollScript).toBeTruthy()

    const evalSkip = (html: string): boolean => {
      const { document } = parseHTML(html)
      return Boolean(new Function('document', `return (${skipScrollScript})`)(document))
    }

    // 1. Wikipedia-like page (#mw-content-text, Tailwind/nav grids, stray .loading class) -> SKIP
    const wikiParagraphs = Array.from({ length: 5 }, (_, i) =>
      `<p>Wikipedia section ${i}: ${'detailed encyclopedia prose explaining history and mechanics. '.repeat(4)}</p>`).join('')
    const wikiHtml = `<!doctype html><html><body>
      <header><div class="grid"><div>A</div><div>B</div><div>C</div><div>D</div><div>E</div><div>F</div></div></header>
      <div class="loading-indicator"></div>
      <div id="mw-content-text"><div class="grid"><div>Box1</div><div>Box2</div></div>${wikiParagraphs}</div>
      <footer><div class="grid"><div>F1</div><div>F2</div><div>F3</div><div>F4</div><div>F5</div><div>F6</div></div></footer>
    </body></html>`
    expect(evalSkip(wikiHtml)).toBe(true)

    // 2. Tailwind static blog with 4-column feature grid + prose -> SKIP
    const tailwindBlog = `<!doctype html><html><body>
      <main><article><h1>Tailwind Guide</h1>
        <div class="grid grid-cols-4"><div>1</div><div>2</div><div>3</div><div>4</div></div>
        <p>${'Long technical explanation of utility-first styling and static rendering. '.repeat(6)}</p>
        <p>${'Second paragraph providing more context on build-time CSS generation. '.repeat(6)}</p>
        <p>${'Third paragraph finishing the documentation guide cleanly. '.repeat(6)}</p>
      </article></main>
    </body></html>`
    expect(evalSkip(tailwindBlog)).toBe(true)

    // 3. Bailian-like large card catalog (15 cards) -> DO NOT SKIP
    const cards15 = Array.from({ length: 15 }, (_, i) => `<div class="card"><h3>Model ${i}</h3></div>`).join('')
    expect(evalSkip(`<!doctype html><html><body><main><div class="grid">${cards15}</div></main></body></html>`)).toBe(false)

    // 4. Page with explicit load-more sentinel -> DO NOT SKIP
    expect(evalSkip(`<!doctype html><html><body><main>${wikiParagraphs}<div class="load-more-sentinel"></div></main></body></html>`)).toBe(false)

    // 5. Page with ARIA feed -> DO NOT SKIP
    expect(evalSkip(`<!doctype html><html><body><div role="feed">${wikiParagraphs}</div></body></html>`)).toBe(false)
  })

  it('survives a slow sentinel round (>800ms) where Round 1 times out and Round 2 has 0px scroll delta', async () => {
    // Simulates Bailian when an API batch takes >800ms:
    // - Round 1: scrolled=true, cardsCount=30, hasSentinel=true -> waitForSentinelBatch times out (false)
    // - Round 2: scrolled=false (already at bottom), cardsCount=30, hasSentinel=true -> MUST NOT break or double-count!
    //   waitForSentinelBatch observes the delayed batch arriving -> returns true
    // - Round 3: scrolled=true, cardsCount=60, hasSentinel=false (sentinel unmounted) -> converges cleanly!
    const scrollSequence = [
      { cardsCount: 30, hasSentinel: true, scrolled: true, htmlLength: 0 },
      { cardsCount: 30, hasSentinel: true, scrolled: false, htmlLength: 0 },
      { cardsCount: 60, hasSentinel: false, scrolled: true, htmlLength: 0 },
    ]
    const waitSequence = [false, true]
    let scrollIdx = 0
    let waitIdx = 0

    class SlowSentinelProvider extends MoliFetchProvider {
      constructor() {
        super(() => ({
          backend: 'local', moliPath: '', cdpEndpoint: '', shareBrowserContext: true,
          bypassCsp: true, ignoreCertificateErrors: false, autoScrollSentinel: true, denoise: true,
          challengeWaitMs: 0, challengeRetries: 0,
        }))
      }

      protected async openSession(): Promise<MoliBrowserSession> {
        const page: CdpPage = {
          goto: async () => fakeResponse({ html: ARTICLE_HTML }),
          waitForLoadState: async () => {},
          url: () => 'https://example.com/bailian',
          content: async () => ARTICLE_HTML,
          close: async () => {},
          evaluate: async (script: string) => {
            if (script.includes('hasExplicitSentinel')) return false
            if (script.includes('scrollIntoView')) {
              return scrollSequence[scrollIdx++] ?? { cardsCount: 60, hasSentinel: false, scrolled: false, htmlLength: 0 }
            }
            if (script.includes('growthDetected')) {
              return waitSequence[waitIdx++] ?? false
            }
            return false
          },
        }
        const context: CdpContext = { newPage: async () => page, close: async () => {} }
        const browser: CdpBrowser = { newContext: async () => context, close: async () => {} }
        return { browser, context, page }
      }
    }

    const result = await new SlowSentinelProvider().fetch({ url: 'https://example.com/bailian' })
    expect(result.statusCode).toBe(200)
    // All 3 scroll rounds ran (Round 2 did NOT prematurely abort on scrolled=false or double-counted unchangedRounds),
    // and Round 3 exited immediately after detecting sentinel unmount without a 3rd wait.
    expect(scrollIdx).toBe(3)
    expect(waitIdx).toBe(2)
  })
})
