/**
 * Moli `WebFetchProvider`: renders pages using Moli (ultra-lightweight Rust headless browser)
 * via a managed local CDP daemon or a remote CDP endpoint.
 *
 * Provides:
 * - Ultra-lightweight footprint (~60MB RAM per daemon, compared to ~1GB for standard Chromium).
 * - Full micro-frontend and SPA support via CDP `Page.setBypassCSP` and `IntersectionObserver` sentinel triggers.
 * - Robust Cloudflare challenge wait and LinkeDOM + Readability + mdream denoise markdown pipeline.
 * - Strict URL hygiene and error taxonomy parity with DeepSeek Harness specifications.
 *
 * @module dsh-web-fetch-moli/provider
 */

import { deadline as armDeadline, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { WebError } from '@deepseek-ai/dsh-web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@deepseek-ai/dsh-web'
import { CHALLENGE_DOM_VERDICT_PROBE, CHALLENGE_FINISH_RESERVE_MS, CHALLENGE_POLL_INTERVAL_MS, classifyChallengeHtml, classifyChallengeResponse, isChallengeCompatibleResponse } from './challenge.ts'
import type { ChallengeVerdict } from './challenge.ts'
import {
  effectiveChallengeRetries,
  effectiveChallengeWaitMs,
  effectiveContextMode,
  effectiveMaxConcurrency,
  effectiveTimeoutMs,
  normalizeCdpEndpoint,
  resolveConfig,
} from './config.ts'
import type { ResolvedConfig } from './config.ts'
import { CdpConnectionPool } from './cdp-pool.ts'
import type { CdpConnect, CdpLease } from './cdp-pool.ts'
import { CARD_ITEMS_SELECTOR, EXPLICIT_SENTINEL_SELECTOR, scrollIntoViewNative, setupPageHooks } from './hooks.ts'
import { htmlToMarkdown } from './markdown.ts'
import { MoliProcessManager } from './moli-process.ts'
import { resolveCdpBackend, resolveMoliBinary } from './moli-resolve.ts'
import type { CdpBrowser, CdpContext, CdpPage, CdpResponse } from './types.ts'

/** Stable id this provider registers under in ctx.web. */
export const MOLI_FETCH_PROVIDER_ID = 'moli'

/** Error code for an un-cleared Cloudflare challenge. */
export const WEB_FETCH_CHALLENGE_CODE = 'WEB_FETCH_CHALLENGE'

/** Maximum accepted request URL length. */
const MAX_URL_LENGTH = 2048

/** Cap on the decoded markdown/HTML body this provider returns. */
const MAX_BODY_CHARS = 100_000

/**
 * Cap on rendered HTML fed into the synchronous denoise pipeline.
 *
 * This bounds bytes, not time: it exists so a page whose serialized DOM is
 * enormous cannot cost unbounded memory and parse work before the pipeline
 * even starts. It is deliberately NOT the synchronous-blocking defence —
 * measured blocking is driven by DOM shape rather than size (a 21.6KB page
 * nested 1024 deep took ~46s), which a character cap cannot see. That axis is
 * bounded inside `htmlToMarkdown` by `MAX_PIPELINE_DOM_DEPTH` /
 * `MAX_PIPELINE_DOM_NODES` (see the measurement table on
 * `MAX_PIPELINE_DOM_DEPTH` in `config.ts`), whose result arrives here as
 * `pipelineDegraded`.
 *
 * Lowering this number instead would truncate legitimate documents: a real
 * Wikipedia article serializes to ~1.05MB and denoises in ~1.1s, which is
 * well inside the fetch budget.
 */
const MAX_PIPELINE_INPUT_CHARS = 2_000_000

/** How long a fetch may sit in the concurrency queue before failing fast. */
const QUEUE_TIMEOUT_MS = 20_000

/** Post-DOM settle wait (ms) so dynamic micro-frontend modules settle. */
const SETTLE_MS = 500

/** Grace period (ms) for page/context close operations. */
const CLOSE_GRACE_MS = 1_500

/**
 * Layout-free in-page visible text length helper (with early-exit cap).
 * Walks DOM childNodes via `nodeValue` / `textContent` while skipping non-visible
 * subtrees (`<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`), avoiding
 * `innerText` style/layout flushes while preventing inline scripts/CSS from
 * counting as rendered page prose.
 */
const VISIBLE_TEXT_LEN_FN = `const visibleTextLen = (el, cap) => {
  if (!el) return 0;
  if (!el.childNodes) return (el.textContent || '').trim().length;
  let sum = 0;
  const stack = [el];
  while (stack.length > 0) {
    const n = stack.pop();
    if (n.nodeType === 3) {
      const s = (n.nodeValue || '').trim();
      if (s.length > 0) {
        sum += s.length;
        if (cap && sum > cap) return sum;
      }
      continue;
    }
    if (n.nodeType !== 1) continue;
    const t = (n.tagName || '').toUpperCase();
    if (t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT' || t === 'TEMPLATE' || t === 'SVG') continue;
    const kids = n.childNodes;
    if (kids) {
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  return sum;
};`

/** Render session for one CDP fetch. */
export interface MoliBrowserSession {
  browser: CdpBrowser
  context: CdpContext
  page: CdpPage
  lease?: CdpLease
}

/**
 * Per-fetch deadline backed by `@deepseek-ai/dsh-timeout`.
 *
 * `@deepseek-ai/dsh-timeout` owns the timer, `AbortSignal.any` fusion,
 * `TimeoutReason` tagging (`WEB_FETCH_TIMEOUT`), and `[Symbol.dispose]()`
 * cleanup via `using`; this view adds remaining-budget arithmetic for CDP
 * operations that take a numeric timeout.
 */
interface FetchDeadline {
  readonly signal: AbortSignal
  remainingMs(): number
  throwIfAborted(): void
}

function createFetchDeadline(signal: AbortSignal, timeoutMs: number): FetchDeadline {
  const expiresAt = Date.now() + timeoutMs
  return {
    signal,
    remainingMs: () => Math.max(1, expiresAt - Date.now()),
    throwIfAborted: () => { signal.throwIfAborted() },
  }
}

/**
 * Await an operation under `signal`. If `signal` aborts first, reject
 * immediately while still observing the operation so a value produced late
 * can be cleaned up without an unhandled rejection.
 */
async function raceWithSignal<T>(
  signal: AbortSignal,
  operation: Promise<T>,
  onLateValue?: (value: T) => void | Promise<void>,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    let finished = false
    const cleanup = () => { signal.removeEventListener('abort', onAbort) }
    const onAbort = () => {
      if (finished) return
      finished = true
      cleanup()
      reject(signal.reason instanceof Error ? signal.reason : new Error('moli fetch aborted'))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    // Adding a listener to an already-aborted signal does not dispatch it.
    if (signal.aborted) onAbort()

    void operation.then(
      (value) => {
        if (finished) {
          if (onLateValue !== undefined) void Promise.resolve(onLateValue(value)).catch(() => {})
          return
        }
        finished = true
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        if (finished) return
        finished = true
        cleanup()
        reject(error)
      },
    )
  })
}

/** Async semaphore for concurrency management. */
class Semaphore {
  private active = 0
  private limit: number
  private readonly queue: Array<{ start: () => void; fail: (error: WebError) => void }> = []

  constructor(limit: number) {
    this.limit = limit
  }

  resize(limit: number): void {
    this.limit = limit
    this.drain()
  }

  acquire(signal: AbortSignal, queueTimeoutMs: number): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new WebError('web fetch aborted while waiting for a free rendering slot', 'WEB_ABORTED'))
    }
    if (this.active < this.limit) {
      this.active++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const waiter = {
        start: () => {
          cleanup()
          this.active++
          resolve()
        },
        fail: (error: WebError) => {
          const index = this.queue.indexOf(waiter)
          if (index !== -1) this.queue.splice(index, 1)
          cleanup()
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        waiter.fail(new WebError(
          `all ${String(this.limit)} rendering slots stayed busy for ${String(queueTimeoutMs)}ms; retry shortly, or raise the maxConcurrency setting`,
          'WEB_FETCH_TIMEOUT',
        ))
      }, queueTimeoutMs)
      const onAbort = () => {
        waiter.fail(new WebError('web fetch aborted while waiting for a free rendering slot', 'WEB_ABORTED'))
      }
      this.queue.push(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
      // Close the race between the initial check and listener registration.
      if (signal.aborted) onAbort()
    })
  }

  release(): void {
    // The holder always gives its slot back first; the promotion below then
    // hands that freed slot to the next waiter. Doing it in the other order
    // (start the waiter, never decrementing the holder) double-counts every
    // handoff: `active` grows by 1 per queued release until every slot is a
    // phantom and later fetches queue-timeout forever.
    this.active = Math.max(0, this.active - 1)
    this.drain()
  }

  private drain(): void {
    while (this.active < this.limit) {
      const next = this.queue.shift()
      if (next === undefined) return
      next.start()
    }
  }
}

/** Validate request URL according to DeepSeek Harness specifications. */
function validateFetchUrl(input: string): URL {
  if (input.length > MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum length of ${String(MAX_URL_LENGTH)}`, 'WEB_INVALID_URL')
  }
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new WebError(`invalid URL: ${input}`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}" (only http and https are allowed)`, 'WEB_INVALID_URL')
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new WebError('credentials in URLs are not allowed', 'WEB_BLOCKED_URL')
  }
  return url
}

type DecodableKind = 'html' | 'text'

/**
 * Classify a response's `Content-Type` into a decodable body kind.
 *
 * Thresholds and cases mirror `@deepseek-ai/dsh-web-fetch-http`'s
 * `classifyContentType`, because the two providers answer the same question and
 * a user switching backends must not see a resource become undecodable. The
 * structured-text arm is the one that drifts most easily: RSS/Atom
 * (`application/xml`, `application/atom+xml`) and JSON-LD
 * (`application/ld+json`) are ordinary `web_fetch` targets, and rejecting them
 * reports `WEB_UNSUPPORTED_CONTENT_TYPE` for a resource the platform decodes
 * fine.
 *
 * One deliberate divergence: a MISSING header is `html` here, where the
 * platform's raw-HTTP provider returns "unsupported". The platform reads bytes
 * off the wire, so an absent type is genuine evidence it cannot safely decode
 * them. This provider reads `page.content()` — the browser already parsed the
 * response into a DOM, which is serialized HTML no matter what the wire said.
 * Treating "no content-type" as undecodable would fail pages that actually
 * rendered, so the rendered-DOM contract wins here.
 * @param header - the raw `Content-Type` header, or `undefined` when absent.
 * @returns the decodable kind, or `undefined` for a type this provider refuses.
 */
function classifyContentType(header: string | undefined): DecodableKind | undefined {
  if (header === undefined) return 'html'
  const bare = header.split(';')[0]?.trim().toLowerCase() ?? ''
  if (bare === 'text/html' || bare === 'application/xhtml+xml') return 'html'
  if (bare === 'text/plain' || bare === 'text/markdown' || bare === 'application/json' || bare.startsWith('text/')) {
    return 'text'
  }
  if (bare === 'application/xml' || bare.endsWith('+json') || bare.endsWith('+xml')) return 'text'
  return undefined
}

export class MoliFetchProvider implements WebFetchProvider {
  readonly id = MOLI_FETCH_PROVIDER_ID
  readonly title = 'Moli'
  readonly description: NonNullable<WebFetchProvider['description']> = {
    en: 'Local lightweight Rust headless browser (Moli) over CDP. Renders JavaScript SPAs, micro-frontends, and infinite-scroll pages into clean Markdown.',
    zh: '基于本地轻量 Rust 无头浏览器（Moli）与 CDP 渲染。支持 JavaScript SPA、微前端与无限滚动页面，并自动去噪转为 Markdown。',
  }

  available(): boolean {
    return true
  }

  private readonly configSource: () => ResolvedConfig
  private readonly semaphore: Semaphore
  private readonly cdpPool: CdpConnectionPool
  private readonly moliProcess = new MoliProcessManager()
  private readonly lifecycleSignal: AbortSignal | undefined

  /**
   * @param configSource - live config reader.
   * @param cdpPoolOrConnect - CDP pool (or connect function) override for tests.
   * @param lifecycleSignal - the owning plugin fiber's signal (`ctx.fiber.signal`); aborting it
   * cancels in-flight fetches and binary downloads when the plugin unloads.
   */
  constructor(
    configSource: () => ResolvedConfig,
    cdpPoolOrConnect: CdpConnectionPool | CdpConnect = defaultCdpConnect,
    lifecycleSignal?: AbortSignal,
  ) {
    this.lifecycleSignal = lifecycleSignal
    this.configSource = () => resolveConfig(configSource())
    const initial = this.configSource()
    this.semaphore = new Semaphore(effectiveMaxConcurrency(initial))
    this.cdpPool = cdpPoolOrConnect instanceof CdpConnectionPool
      ? cdpPoolOrConnect
      : new CdpConnectionPool(cdpPoolOrConnect)
  }

  /**
   * Reconcile running daemon, pooled CDP socket, and concurrency limit after a
   * live config update (`loader/volatile-update`), without restarting unrelated
   * state when only per-fetch options (e.g. `denoise`, `timeoutMs`) changed.
   */
  async handleConfigUpdate(changedFields?: ReadonlySet<string>): Promise<void> {
    const next = this.configSource()
    if (changedFields === undefined || changedFields.has('maxConcurrency') || changedFields.has('backend')) {
      this.semaphore.resize(effectiveMaxConcurrency(next))
    }

    if (next.backend === 'cdp') {
      // Switching to remote CDP: stop any idle managed local daemon immediately
      // and release a pooled socket still pointing at it or at a previous endpoint.
      const localEndpoint = this.moliProcess.currentEndpoint
      if (localEndpoint !== undefined) {
        await this.moliProcess.stop()
      }
      const pooled = this.cdpPool.currentEndpoint
      if (pooled !== undefined) {
        let targetEndpoint: string | undefined
        try { targetEndpoint = normalizeCdpEndpoint(next.cdpEndpoint) } catch { targetEndpoint = undefined }
        if (pooled === localEndpoint || targetEndpoint === undefined || pooled !== targetEndpoint) {
          await this.cdpPool.reset()
        }
      }
      return
    }

    // Local backend: drop a pooled connection left over from remote CDP mode,
    // and recycle the local daemon when `moliPath` changed.
    const localEndpoint = this.moliProcess.currentEndpoint
    const pooled = this.cdpPool.currentEndpoint
    if (pooled !== undefined && pooled !== localEndpoint) {
      await this.cdpPool.reset()
    }
    if ((changedFields === undefined || changedFields.has('moliPath')) && localEndpoint !== undefined) {
      await this.moliProcess.stop()
      if (this.cdpPool.currentEndpoint === localEndpoint) {
        await this.cdpPool.reset()
      }
    }
  }

  /**
   * Graceful cleanup of daemon processes and shared CDP connections.
   *
   * moliProcess.dispose() runs first: it flips the manager's disposed flag, so an
   * in-flight fetch that is still inside openSession cannot spawn a fresh
   * daemon AFTER cleanup completes (a daemon nobody would ever stop again —
   * the orphan leak). cdpPool.dispose() then tears down connections knowing
   * the daemon is going away.
   */
  async dispose(): Promise<void> {
    await this.moliProcess.dispose()
    await this.cdpPool.dispose()
  }

  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    if (signal?.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED')
    const config = this.configSource()
    const url = validateFetchUrl(request.url)
    const timeoutBudget = effectiveTimeoutMs(config)
    const outer = signal === undefined
      ? this.lifecycleSignal
      : this.lifecycleSignal === undefined ? signal : AbortSignal.any([signal, this.lifecycleSignal])
    using timer = armDeadline(outer, timeoutBudget, 'WEB_FETCH_TIMEOUT')
    const deadline = createFetchDeadline(timer.signal, timeoutBudget)

    let acquired = false
    try {
      // Unified single concurrency gatekeeper across all backends (cdp, local)
      this.semaphore.resize(effectiveMaxConcurrency(config))
      await this.semaphore.acquire(deadline.signal, Math.min(QUEUE_TIMEOUT_MS, deadline.remainingMs()))
      acquired = true

      // CDP mode execution (local daemon or remote endpoint)
      let session: MoliBrowserSession | undefined
      try {
        session = await raceWithSignal(
          deadline.signal,
          this.openSession(config, deadline),
          async lateSession => { await closeSession(lateSession, this.cdpPool) },
        )

        const held = session
        const onAbort = () => { void closeSession(held, this.cdpPool) }
        deadline.signal.addEventListener('abort', onAbort, { once: true })
        // Adding to an already-aborted signal is inert; close explicitly if the
        // deadline won in the tiny window after openSession returned.
        if (deadline.signal.aborted) onAbort()
        try {
          return await raceWithSignal(deadline.signal, this.retrieve(session, url, config, deadline))
        } finally {
          deadline.signal.removeEventListener('abort', onAbort)
        }
      } finally {
        await closeSession(session, this.cdpPool)
      }
    } catch (error: unknown) {
      throw translateError(error, deadline.signal)
    } finally {
      if (acquired) this.semaphore.release()
    }
  }

  /** Open a CDP browser session. */
  protected async openSession(config: ResolvedConfig, deadline: FetchDeadline): Promise<MoliBrowserSession> {
    const timeout = Math.min(deadline.remainingMs(), 20_000)

    deadline.throwIfAborted()
    let endpoint: string
    if (config.backend === 'cdp') {
      endpoint = normalizeCdpEndpoint(config.cdpEndpoint)
    } else {
      // Local managed Moli serve daemon
      const moliBin = await resolveMoliBinary(config.moliPath, deadline.signal)
      deadline.throwIfAborted()
      endpoint = await this.moliProcess.ensure(moliBin)
      deadline.throwIfAborted()
    }

    try {
      deadline.throwIfAborted()
      const lease = await this.cdpPool.acquire(endpoint, timeout, effectiveContextMode(config))
      let released = false
      const release = async () => {
        if (released) return
        released = true
        await this.cdpPool.release(lease)
      }
      const onAbort = () => { void release() }
      deadline.signal.addEventListener('abort', onAbort, { once: true })
      if (deadline.signal.aborted) onAbort()
      try {
        await setupPageHooks(lease.page, {
          bypassCsp: config.bypassCsp,
          ignoreCertificateErrors: config.ignoreCertificateErrors,
        })
        if (deadline.signal.aborted) {
          await release()
          throw new Error('moli fetch deadline elapsed while opening a page')
        }
      } catch (error: unknown) {
        await release()
        throw error
      } finally {
        deadline.signal.removeEventListener('abort', onAbort)
      }
      guardPopups(lease.page)
      return {
        browser: lease.browser,
        context: lease.context,
        page: lease.page,
        lease,
      }
    } catch (error: unknown) {
      // A deadline firing mid-open (throwIfAborted, the post-hooks check) is
      // NOT an endpoint failure: rethrow it raw so translateError maps it to
      // WEB_FETCH_TIMEOUT / WEB_ABORTED instead of mislabeling the abort as
      // WEB_PROVIDER_ERROR (the taxonomy the tools layer retries on).
      if (error instanceof WebError || deadline.signal.aborted) throw error
      throw new WebError(
        `cannot connect to Moli CDP endpoint ${endpoint}; ${String(error instanceof Error ? error.message : error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    }
  }

  /**
   * Navigate, handle challenges, trigger sentinels, settle, and denoise.
   */
  private async retrieve(
    session: MoliBrowserSession,
    url: URL,
    config: ResolvedConfig,
    deadline: FetchDeadline,
  ): Promise<WebFetchResult> {
    const page = session.page
    const challengeWaitMs = effectiveChallengeWaitMs(config)
    const tracker = challengeWaitMs > 0 ? trackMainFrameResponses(page) : undefined

    let response = await page.goto(url.toString(), {
      waitUntil: 'domcontentloaded',
      timeout: deadline.remainingMs(),
    })
    tracker?.seed(response)

    let challengeEntryResponse: CdpResponse | null = null
    if (challengeWaitMs > 0) {
      let attemptsLeft = effectiveChallengeRetries(config) + 1
      for (;;) {
        const verdict = await this.verdictAfterLoad(page, tracker?.last() ?? response)
        if (verdict === 'blocked') {
          throw new WebError(
            `the site hard-blocked this fetch at its Cloudflare edge: ${page.url()}`,
            WEB_FETCH_CHALLENGE_CODE,
          )
        }
        if (verdict !== 'challenge') break
        challengeEntryResponse = tracker?.last() ?? response
        const cleared = await this.waitForChallengeClear(page, deadline, challengeWaitMs)
        if (cleared) {
          let chained = false
          try { chained = classifyChallengeHtml(await page.content()) === 'challenge' } catch { chained = false }
          if (!chained) break
        }
        if (--attemptsLeft <= 0) {
          const lastStatus = (tracker?.last() ?? response)?.status()
          throw new WebError(
            `the site kept serving a Cloudflare challenge (last status ${lastStatus === undefined ? 'unknown' : String(lastStatus)}); the browser did not clear it naturally`,
            WEB_FETCH_CHALLENGE_CODE,
          )
        }
        challengeEntryResponse = null
        response = await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: deadline.remainingMs() })
        tracker?.seed(response)
      }
    }

    const finalResponse = (challengeWaitMs > 0 ? tracker?.last() : undefined) ?? response
    const clearedWithoutNavigation = challengeEntryResponse !== null && finalResponse === challengeEntryResponse
    const statusCode = finalResponse !== null && !clearedWithoutNavigation ? finalResponse.status() : 200

    // Wait for client-rendered SPA / micro-frontend to settle out of skeleton/spinner.
    // A challenge that cleared in place (no navigation) keeps the 403 goto
    // response while the live document is the cleared page — settle it too, or
    // exactly the SPA interstitials that need the settle most would skip it.
    if (response === null || statusCode === 200) {
      await this.settleDynamicSpa(page, deadline)
    }

    // Dynamic SPA sentinel loading rounds (for infinite scroll / micro-frontend card lists)
    if (config.autoScrollSentinel !== false) {
      await this.runSentinelRounds(page, deadline)
    }

    const kind = classifyContentType(finalResponse?.headers()['content-type'])
    if (kind === undefined) {
      throw new WebError(`unsupported content type "${finalResponse?.headers()['content-type'] ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE')
    }
    const finalUrl = page.url()

    if (kind === 'text') {
      const text = finalResponse !== null ? await finalResponse.text() : await page.content()
      return capResult(finalUrl, statusCode, { kind: 'text', content: text })
    }

    // Best-effort short settle for client-rendered scripts:
    // Only wait networkidle if the live document is sparse (less than 500 chars of text),
    // avoiding the flat 500ms timeout on already settled/scrolled rich SPAs and static docs.
    if (typeof page.waitForLoadState === 'function') {
      const isSparse = typeof page.evaluate === 'function'
        ? await page.evaluate(`
            (() => {
              ${VISIBLE_TEXT_LEN_FN}
              return !document.body || visibleTextLen(document.body, 500) < 500;
            })()
          `).catch(() => true)
        : true
      if (isSparse) {
        await page.waitForLoadState('networkidle', { timeout: Math.min(SETTLE_MS, deadline.remainingMs()) }).catch(() => {})
      }
    }

    const html = await page.content()
    if (config.denoise === false) {
      return capResult(finalUrl, statusCode, { kind: 'html', content: html })
    }
    const bounded = html.length > MAX_PIPELINE_INPUT_CHARS ? html.slice(0, MAX_PIPELINE_INPUT_CHARS) : html
    const { markdown, pipelineDegraded } = htmlToMarkdown(bounded, finalUrl)

    const result = capResult(finalUrl, statusCode, { kind: 'text', content: markdown })
    // Two independent reasons the body is not the whole story, sharing one
    // signal so a caller never has to know which axis bound the result: the
    // input was clipped at MAX_PIPELINE_INPUT_CHARS, or the pipeline gave up
    // full extraction (deep/broad DOM) and returned lower-fidelity markdown.
    return bounded !== html || pipelineDegraded === true ? { ...result, truncated: true } : result
  }

  /**
   * Settle client-rendered SPAs and micro-frontends before extracting content.
   * - Static, server-rendered, or unit-test fake pages return immediately.
   * - Skeleton shells / loading spinners wait until content cards/text have mounted into the DOM.
   * - Uses in-page MutationObserver for sub-100ms event-driven response, with fallback polling.
   */
  private async settleDynamicSpa(page: CdpPage, deadline: FetchDeadline): Promise<void> {
    if (typeof page.evaluate !== 'function') return
    // Hold 15s back for the sentinel rounds, the content read, and the denoise
    // pipeline; within what remains, cap the settle itself at 25s.
    const maxWaitMs = Math.min(25_000, deadline.remainingMs() - 15_000)
    if (maxWaitMs <= 0) return

    try {
      await page.evaluate(`
        ((maxWait) => {
          return new Promise((resolve) => {
            const startedAt = Date.now();
            let lastMutationAt = startedAt;
            ${VISIBLE_TEXT_LEN_FN}

            const hasActiveSpinner = () => {
              const spinners = document.querySelectorAll(
                '.ant-spin, .anticon-spin, [class*="spin" i], [class*="skeleton" i], [class*="loading" i]'
              );
              for (let i = 0; i < spinners.length; i++) {
                const s = spinners[i];
                if (s.closest('header, nav')) continue;
                if (s.offsetWidth > 0 || s.offsetHeight > 0 || s.getClientRects().length > 0) return true;
              }
              return false;
            };

            const getMeaningfulText = (el, cap) => {
              if (!el) return 0;
              const paragraphs = el.querySelectorAll('p, li, article, h1, h2, h3, tr, td');
              if (paragraphs.length >= 2) {
                let sum = 0;
                for (let i = 0; i < paragraphs.length; i++) {
                  sum += (paragraphs[i].textContent || '').trim().length;
                  if (cap && sum > cap) return sum;
                }
                return sum;
              }
              return visibleTextLen(el, cap);
            };

            // Returns: 'ready' (rich content mounted), 'quiet' (short/static page finished), or 'wait'
            const checkState = () => {
              const body = document.body;
              if (!body) return 'wait';

              // Exclude header and navigation chrome to prevent false positives (e.g. category navbars)
              const cards = document.querySelectorAll(
                '${CARD_ITEMS_SELECTOR}'
              ).length;
              // Deliberately narrower than SENTINEL_SELECTOR: here sentinel
              // presence means "the feed framework mounted" (a settle signal),
              // so [class*="loading"] spinners — which signal the OPPOSITE —
              // and loose id-based matches must not count.
              const sentinel = Boolean(document.querySelector(
                '[class*="sentinel" i], [class*="loadmore" i], [class*="load-more" i], [class*="infinite" i]'
              ));

              // 1. Settled if infinite sentinel mounted, or real non-skeleton cards mounted
              if (sentinel) return 'ready';
              if (cards >= 5 && !hasActiveSpinner()) return 'ready';

              // 2. In SPA root containers (#root, #app), require root-internal meaningful content
              const root = document.querySelector('#root, #app, [id*="root"]');
              if (root) {
                const rootTextLen = getMeaningfulText(root, 300);
                const hasContent = cards > 0 || Boolean(root.querySelector('table, article, .markdown-body, [class*="content" i]'));
                if (rootTextLen > 300 && hasContent) return 'ready';
                if (
                  rootTextLen > 0
                  && document.readyState === 'complete'
                  && (Date.now() - lastMutationAt) >= 1200
                  && !hasActiveSpinner()
                ) {
                  return 'quiet';
                }
                return 'wait';
              }

              // 3. In main/article containers, require meaningful prose/table text
              const main = document.querySelector('main, article, [role="main"], .markdown-body, .docs-content');
              if (main) {
                const mainTextLen = getMeaningfulText(main, 180);
                if (mainTextLen > 180 || main.querySelectorAll('table, p, li').length >= 2 || main.querySelector('article')) return 'ready';
              }

              // 4. Static or document page fallback (layout-free visible text check)
              const textLen = visibleTextLen(body, 600);
              const hasArticle = Boolean(document.querySelector('article, main, tr, table'));
              if (hasArticle && textLen > 300) return 'ready';
              if (textLen > 600) return 'ready';

              // 5. Short static/document page that finished loading with no spinners and no DOM mutations:
              // check readyState and quiet window before hasActiveSpinner() to avoid layout flushes while loading.
              if (document.readyState === 'complete') {
                const quietMs = Date.now() - lastMutationAt;
                if (textLen > 0 && quietMs >= 250 && !hasActiveSpinner()) return 'quiet';
                if (textLen === 0 && !document.querySelector('script') && quietMs >= 200 && !hasActiveSpinner()) return 'quiet';
              }

              return 'wait';
            };

            const initial = checkState();
            if (initial === 'ready' || initial === 'quiet') return resolve(true);

            let debounceTimer = null;
            let throttleTimer = null;
            let observer = null;
            let fallbackPoll = null;
            let safetyTimer = null;
            let resolved = false;

            const finish = () => {
              if (resolved) return;
              resolved = true;
              if (observer) observer.disconnect();
              if (fallbackPoll) clearInterval(fallbackPoll);
              if (safetyTimer) clearTimeout(safetyTimer);
              if (debounceTimer) clearTimeout(debounceTimer);
              if (throttleTimer) clearTimeout(throttleTimer);
              resolve(true);
            };

            const check = () => {
              if (throttleTimer !== null) {
                clearTimeout(throttleTimer);
                throttleTimer = null;
              }
              if (resolved) return;
              const state = checkState();
              if (state === 'quiet') {
                finish();
                return;
              }
              if (state === 'ready') {
                if (debounceTimer) clearTimeout(debounceTimer);
                debounceTimer = setTimeout(finish, 60);
              }
            };

            const scheduleCheck = () => {
              if (resolved || throttleTimer !== null) return;
              throttleTimer = setTimeout(check, 50);
            };

            const target = document.body || document.documentElement;
            if (typeof MutationObserver !== 'undefined' && target) {
              observer = new MutationObserver(() => {
                lastMutationAt = Date.now();
                scheduleCheck();
              });
              observer.observe(target, { childList: true, subtree: true });
            }

            fallbackPoll = setInterval(check, 100);
            safetyTimer = setTimeout(finish, maxWait);
          });
        })(${maxWaitMs})
      `)
    } catch {
      // Best-effort settle
    }
  }

  /**
   * Native scroll rounds for dynamic SPA / infinite lists via W3C standard
   * `scrollIntoView` (Moli v1.1.11+ materializes layout on demand directly).
   */
  private async runSentinelRounds(page: CdpPage, deadline: FetchDeadline): Promise<void> {
    if (typeof page.evaluate !== 'function') return

    // Quick check: skip scrolling on static articles, Wikipedia/docs, Tailwind
    // layout grids, or tiny static pages that lack explicit infinite-scroll
    // sentinels, ARIA feeds, or large card catalogs.
    const skipScroll = await page.evaluate(`
      (() => {
        ${VISIBLE_TEXT_LEN_FN}
        // Narrow explicit sentinel check (excludes generic [class*="loading"] classes)
        const hasExplicitSentinel = Boolean(document.querySelector('${EXPLICIT_SENTINEL_SELECTOR}'));
        if (hasExplicitSentinel) return false;
        if (document.querySelector('[role="feed"]')) return false;
        const body = document.body;
        if (!body) return true;

        // Count content cards outside header/nav/footer chrome so small Tailwind
        // layout grids or nav/footer grids do not trigger infinite-scroll rounds.
        const rawCards = document.querySelectorAll('${CARD_ITEMS_SELECTOR}');
        let contentCards = 0;
        for (let i = 0; i < rawCards.length; i++) {
          if (!rawCards[i].closest('header, nav, footer')) contentCards++;
        }
        if (contentCards >= 12) return false;
        if (contentCards === 0 && body.getElementsByTagName('*').length < 40) return true;

        const textLen = visibleTextLen(body, 600);
        if (contentCards < 5 && textLen > 600) return true;

        const mainContainer = document.querySelector(
          'article, main, [role="main"], #mw-content-text, .markdown-body, .docs-content'
        );
        if (mainContainer) {
          const paragraphs = mainContainer.querySelectorAll('p');
          let pText = 0;
          for (let i = 0; i < paragraphs.length; i++) {
            pText += (paragraphs[i].textContent || '').trim().length;
            if (pText > 600) break;
          }
          if (paragraphs.length >= 3 && pText > 600) return true;
        }

        if (contentCards < 5) {
          const paragraphs = body.querySelectorAll('p');
          let pText = 0;
          for (let i = 0; i < paragraphs.length; i++) {
            pText += (paragraphs[i].textContent || '').trim().length;
            if (pText > 300) break;
          }
          if (paragraphs.length >= 2 && pText > 300) return true;
        }

        return false;
      })()
    `).catch(() => false)
    if (skipScroll) return

    const maxRounds = 12
    let everHadSentinel = false
    let lastCount = -1
    let lastHtmlLen = -1
    let unchangedRounds = 0

    for (let round = 1; round <= maxRounds; round++) {
      if (deadline.remainingMs() < 4_000) break

      // 1. Perform native scrollIntoView on sentinel or trailing card directly
      // (no upfront Page.captureScreenshot(1x1); preserves Moli's append-only scroll fast path).
      const res = await scrollIntoViewNative(page)

      // Stop immediately when nothing moved AND no explicit sentinel is mounted
      // (0-wait exit for static/non-scrollable pages and already-bottomed lists).
      // When an explicit sentinel IS still mounted, allow waitForSentinelBatch
      // below to finish waiting for an in-flight slow API batch (bounded by
      // unchangedRounds >= 2).
      if (!res.scrolled && !res.hasSentinel) break

      if (res.hasSentinel) {
        everHadSentinel = true
      }

      // Stop after 4 rounds for unstructured infinite streams that lack discrete cards
      // (prevents runaway scrolling on open news portals like Tencent News where "load more" never ends)
      if (round >= 4 && res.cardsCount === 0) break

      // 2. Round 1 captures the pre-scroll baseline; later rounds detect growth
      // that arrived between rounds (resetting unchangedRounds) or sentinel
      // unmount (list bottomed out). We intentionally do NOT increment
      // unchangedRounds here — each round advances unchangedRounds at most once
      // after waitForSentinelBatch finishes so a single slow API batch (>800ms)
      // cannot be double-counted.
      if (round > 1) {
        const hasContentChanged = res.cardsCount > 0
          ? res.cardsCount !== lastCount
          : res.htmlLength > lastHtmlLen

        if (hasContentChanged) {
          unchangedRounds = 0
          // Optimization: the sentinel was destroyed (one existed before, now
          // hasSentinel === false) while cards still grew — the list bottomed
          // out and fully loaded, so converge immediately instead of burning
          // idle rounds at the tail.
          if (everHadSentinel && !res.hasSentinel) {
            break
          }
        } else if (everHadSentinel && !res.hasSentinel) {
          break
        }
      }
      lastCount = res.cardsCount
      lastHtmlLen = res.htmlLength

      // 3. Adaptive event-driven wait for new batch to load and settle into DOM
      const roundBudget = (round <= 2 || res.hasSentinel) ? 800 : 500
      const maxWait = Math.min(roundBudget, Math.max(250, deadline.remainingMs() - 4000))
      const didGrow = await this.waitForSentinelBatch(page, res.cardsCount, res.htmlLength, maxWait)

      if (!didGrow) {
        unchangedRounds++
        if (
          (!res.hasSentinel && res.cardsCount === 0)
          || unchangedRounds >= 2
          || (everHadSentinel && !res.hasSentinel)
        ) {
          break
        }
      } else {
        unchangedRounds = 0
      }
    }
  }

  /**
   * Adaptive event-driven wait: listens for DOM mutations and card/content growth
   * with a short debounce (60ms) rather than a blind static sleep.
   * Returns true when DOM/card change was observed, false if the wait timed out unchanged.
   */
  private async waitForSentinelBatch(
    page: CdpPage,
    prevCards: number,
    prevHtmlLen: number,
    maxWaitMs: number,
  ): Promise<boolean> {
    if (typeof page.evaluate !== 'function' || maxWaitMs <= 50) {
      await sleep(Math.min(maxWaitMs, 250))
      return false
    }

    try {
      const grew = await page.evaluate(`
        ((prevCards, prevLen, maxWait) => {
          return new Promise((resolve) => {
            const getCards = () => document.querySelectorAll(
              '${CARD_ITEMS_SELECTOR}'
            ).length;
            const getDomSize = () => {
              const nodes = document.getElementsByTagName('*').length;
              const text = document.body ? (document.body.textContent || '').length : 0;
              return nodes * 32 + text;
            };

            let debounceTimer = null;
            let pollInterval = null;
            let safetyTimer = null;
            let observer = null;
            let settled = false;
            let growthDetected = false;
            let checkScheduled = false;

            const finish = (didGrow) => {
              if (settled) return;
              settled = true;
              if (observer) observer.disconnect();
              if (pollInterval) clearInterval(pollInterval);
              if (safetyTimer) clearTimeout(safetyTimer);
              if (debounceTimer) clearTimeout(debounceTimer);
              resolve(didGrow);
            };

            const check = () => {
              checkScheduled = false;
              if (settled) return;
              const curCards = getCards();
              const changed = prevCards >= 5
                ? curCards !== prevCards
                : (curCards > prevCards || getDomSize() > prevLen + 80);
              if (changed) {
                // Batch update detected: debounce 60ms to allow current batch render to settle
                if (!growthDetected) {
                  growthDetected = true;
                  debounceTimer = setTimeout(() => finish(true), 60);
                }
              }
            };

            const scheduleCheck = () => {
              if (settled || checkScheduled) return;
              checkScheduled = true;
              setTimeout(check, 16);
            };

            const target = document.body || document.documentElement;
            if (typeof MutationObserver !== 'undefined' && target) {
              observer = new MutationObserver(scheduleCheck);
              observer.observe(target, { childList: true, subtree: true });
            }

            pollInterval = setInterval(check, 120);
            safetyTimer = setTimeout(() => finish(growthDetected), maxWait);
          });
        })(${prevCards}, ${prevHtmlLen}, ${maxWaitMs})
      `)
      return grew === true
    } catch {
      await sleep(Math.min(maxWaitMs, 250))
      return false
    }
  }

  private async verdictAfterLoad(page: CdpPage, response: CdpResponse | null): Promise<ChallengeVerdict> {
    if (response !== null && classifyChallengeResponse(response.status(), response.headers()) === 'challenge') {
      return 'challenge'
    }
    if (response !== null && !isChallengeCompatibleResponse(response.status(), response.headers())) {
      return 'none'
    }
    if (response === null || classifyContentType(response.headers()['content-type']) === 'html') {
      // Classify the LIVE document in-page first: only the verdict string
      // crosses CDP, so a plain 200 behind a Cloudflare edge (most protected
      // zones) no longer ships the whole document just to hear `none`. Pages
      // that cannot run the probe — no evaluate, an unexpected result, a
      // throw — fall back to the content round trip.
      if (typeof page.evaluate === 'function') {
        try {
          const verdict = await page.evaluate(CHALLENGE_DOM_VERDICT_PROBE)
          if (verdict === 'none' || verdict === 'challenge' || verdict === 'blocked') return verdict
        } catch {
          // Fall through to the content-based classification
        }
      }
      try {
        return classifyChallengeHtml(await page.content())
      } catch {
        return 'none'
      }
    }
    return 'none'
  }

  private async waitForChallengeClear(page: CdpPage, deadline: FetchDeadline, challengeWaitMs: number): Promise<boolean> {
    const budget = Math.min(challengeWaitMs, deadline.remainingMs() - CHALLENGE_FINISH_RESERVE_MS)
    if (budget <= 0) return false
    const until = Date.now() + budget
    for (;;) {
      if (deadline.signal.aborted) throw new Error('challenge wait aborted')
      if (await probeStillOnChallenge(page)) {
        const remaining = until - Date.now()
        if (remaining <= 0) return false
        await sleep(Math.min(CHALLENGE_POLL_INTERVAL_MS, remaining))
        continue
      }
      await page.waitForLoadState('domcontentloaded', { timeout: Math.min(deadline.remainingMs(), 2_000) }).catch(() => {})
      return true
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

function isMainFrameDocument(response: CdpResponse, page: CdpPage): boolean {
  const request = response.request?.()
  if (request === undefined) return true
  if (typeof request.isNavigationRequest === 'function' && !request.isNavigationRequest()) return false
  const resourceType = typeof request.resourceType === 'function' ? request.resourceType() : undefined
  if (resourceType !== undefined && resourceType !== 'document') return false
  if (typeof request.frame === 'function' && typeof page.mainFrame === 'function') {
    return request.frame() === page.mainFrame()
  }
  return true
}

interface MainFrameTracker {
  last(): CdpResponse | null
  seed(response: CdpResponse | null): void
}

function trackMainFrameResponses(page: CdpPage): MainFrameTracker {
  let last: CdpResponse | null = null
  try {
    page.on?.('response', (response) => {
      if (isMainFrameDocument(response, page)) last = response
    })
  } catch {
    // Keep going without response tracking
  }
  return {
    last: () => last,
    seed: (response) => { if (response !== null) last = response },
  }
}

async function probeStillOnChallenge(page: CdpPage): Promise<boolean> {
  if (typeof page.evaluate === 'function') {
    try {
      const verdict = await page.evaluate(CHALLENGE_DOM_VERDICT_PROBE)
      if (verdict === 'none' || verdict === 'challenge' || verdict === 'blocked') {
        return verdict !== 'none'
      }
      if (typeof verdict === 'boolean') return verdict
    } catch {
      // Fall through to content check
    }
  }
  try {
    return classifyChallengeHtml(await page.content()) !== 'none'
  } catch {
    return true
  }
}

function capResult(url: string, statusCode: number, body: { kind: 'html' | 'text'; content: string }): WebFetchResult {
  const truncated = body.content.length > MAX_BODY_CHARS
  return {
    url,
    statusCode,
    body: { kind: body.kind, content: truncated ? body.content.slice(0, MAX_BODY_CHARS) : body.content },
    truncated,
  }
}

/**
 * Close a fetch's session, bounded by {@link CLOSE_GRACE_MS}.
 *
 * The budget is the point. `release()` awaits `page.close()`, which issues a
 * CDP `Target.closeTarget` and waits on a hardcoded 60s command timeout
 * (`cdp-client.ts`). A wedged daemon or a half-dead remote endpoint therefore
 * parks that await for up to a minute, and because teardown runs in the
 * `finally` of `fetch`, the caller's error would not surface until the close
 * finished — a fetch that already hit its deadline would stay pending for
 * another 60s. Every arm below is bounded for that reason, including the lease
 * arm, which is the only one production ever takes (`openSession` always
 * returns a lease).
 * @param session - the session to tear down, if one was opened.
 * @param pool - the pool owning the lease.
 */
async function closeSession(session: MoliBrowserSession | undefined, pool: CdpConnectionPool): Promise<void> {
  if (session === undefined) return
  if (session.lease !== undefined) {
    const lease = session.lease
    await closeWithGrace({ close: () => pool.release(lease) })
    return
  }
  await closeWithGrace(session.page)
  await closeWithGrace(session.context)
  await closeWithGrace(session.browser)
}

async function closeWithGrace(closeable: { close(): Promise<void> } | undefined): Promise<void> {
  if (!closeable || typeof closeable.close !== 'function') return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, CLOSE_GRACE_MS)
    void closeable.close().then(
      () => { clearTimeout(timer); resolve() },
      () => { clearTimeout(timer); resolve() },
    )
  })
}

async function defaultCdpConnect(endpoint: string, timeoutMs: number): Promise<CdpBrowser> {
  return await resolveCdpBackend().connectOverCDP(endpoint, { timeout: timeoutMs })
}


function guardPopups(page: CdpPage): void {
  try {
    page.on?.('popup', popup => { void popup.close().catch(() => {}) })
  } catch {
    // Keep going without guard
  }
}

function translateError(error: unknown, signal: AbortSignal): WebError {
  if (error instanceof WebError) return error

  if (timeoutOf(signal, 'WEB_FETCH_TIMEOUT') !== undefined) {
    return new WebError('moli fetch timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
  }
  if (signal.aborted) {
    return new WebError('moli fetch aborted', 'WEB_ABORTED', { cause: error })
  }

  const message = error instanceof Error ? error.message : String(error)
  return new WebError(message, 'WEB_PROVIDER_ERROR', { cause: error })
}
