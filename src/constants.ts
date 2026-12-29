/**
 * Pure configuration constants and endpoint validation shared between the Host
 * plugin (`src/config.ts`) and the browser settings card (`src/client/*`).
 *
 * Kept strictly free of Node builtins and `@deepseek-ai/*` imports so tsdown
 * inlines these values cleanly into the browser bundle without tripping its
 * purity gate, eliminating manual drift between Host schema bounds and client
 * form validation.
 *
 * @module dsh-web-fetch-moli/constants
 */

/** Default CDP endpoint when settings leaves it blank. */
export const DEFAULT_CDP_ENDPOINT = '127.0.0.1:9222'

/**
 * Default concurrency for the local Moli CDP backend: a single Rust daemon
 * process has a fraction of a full browser stack's footprint, allowing a
 * generous default concurrency.
 */
export const DEFAULT_MAX_CONCURRENCY_LOCAL = 20

/**
 * Default concurrency for the remote CDP backend: tabs inside an already running browser.
 */
export const DEFAULT_MAX_CONCURRENCY_CDP = 50

/** Floor the schema and client form accept for `maxConcurrency`. */
export const MIN_MAX_CONCURRENCY = 1

/** Ceiling the schema and client form accept for `maxConcurrency`. */
export const MAX_CONCURRENCY_CEILING = 200

/**
 * Default bounded wait (ms) for a Cloudflare challenge to clear naturally.
 */
export const DEFAULT_CHALLENGE_WAIT_MS = 5_000

/** Floor the schema and client form accept for `challengeWaitMs`. */
export const MIN_CHALLENGE_WAIT_MS = 0

/** Ceiling the schema and client form accept for `challengeWaitMs`. */
export const MAX_CHALLENGE_WAIT_MS = 60_000

/** Default same-page re-navigation attempts after a challenge wait runs out. */
export const DEFAULT_CHALLENGE_RETRIES = 0

/** Floor the schema and client form accept for `challengeRetries`. */
export const MIN_CHALLENGE_RETRIES = 0

/** Ceiling the schema and client form accept for `challengeRetries`. */
export const MAX_CHALLENGE_RETRIES = 3

/** Floor the schema and client form accept for `timeoutMs`. */
export const MIN_TIMEOUT_MS = 1_000

/**
 * Default per-fetch timeout budget (ms).
 * Provides generous headroom for complex micro-frontends and multi-round infinite scrolling (90,000ms).
 */
export const DEFAULT_TIMEOUT_MS = 90_000

/** Ceiling the schema and client form accept for `timeoutMs` (5 minutes). */
export const MAX_TIMEOUT_MS = 300_000

/**
 * Ceiling on rendered-HTML nesting fed into the synchronous Readability pass.
 *
 * The pipeline (LinkeDOM parse + Readability scoring + mdream conversion) runs
 * with no await point, so a page can monopolize the host event loop for as long
 * as its DOM is expensive. Character count cannot bound that: nesting depth is
 * an independent axis, and Readability's scoring grows sharply with it. Measured
 * on one machine with a single text leaf at the bottom of the chain:
 *
 * | depth | 16 | 64 | 128 | 192 | 256 | 384 | 512 | 1024 |
 * | ms    | 35 | 82 | 196 | 449 | 914 | 2616| 5832| 45696|
 *
 * Stage isolation on the 1024-deep document attributed all of it to Readability
 * (LinkeDOM parse 27ms, mdream 19ms, Readability 45.7s). Breadth compounds it
 * (128 deep × 5 siblings per level = 493ms vs 196ms for the bare chain), so the
 * caller should not treat depth as the only cost signal.
 *
 * 128 is chosen because real pages are nowhere near it — a 13-site sample
 * (Wikipedia, GitHub, MDN, react.dev, tailwindcss, zhihu, bilibili, …) topped
 * out at 35 levels, with every page but two under 21 — while the worst case is
 * held near 200ms. The value deliberately differs from
 * `@deepseek-ai/dsh-tool-web`'s `MAX_CONVERSION_DEPTH = 512`: that guard exists
 * to stop a runaway *conversion*, and 512 deep already costs ~5.8s here, which
 * is too long to block a shared event loop.
 *
 * Consumers clamp rather than reject: nodes past this depth collapse to their
 * own text, so the page still yields its content. Measured effect on the
 * 1024-deep document: Readability drops from 45.7s to 236ms.
 */
export const MAX_PIPELINE_DOM_DEPTH = 128

/**
 * Schema pattern for `cdpEndpoint`: blank (falls back to `127.0.0.1:9222`),
 * bare `host[:port][/path]`, or `http(s)://` / `ws(s)://` URL.
 *
 * Kept as a plain RegExp so Schemastery `.pattern()` serializes cleanly into
 * `settings` JSON descriptors while catching malformed endpoints at config time.
 */
export const CDP_ENDPOINT_PATTERN = /^\s*(?:(?:(?:https?|wss?):\/\/)?(?:\[[0-9a-f:]+\]|[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?::\d{1,5})?(?:\/\S*)?)?\s*$/i

/**
 * Validate a candidate `cdpEndpoint` value (blank or parseable http/ws/host:port).
 */
export function isValidCdpEndpoint(input: string): boolean {
  const trimmed = input.trim()
  if (trimmed === '') return true
  if (!CDP_ENDPOINT_PATTERN.test(trimmed)) return false
  const candidate = /^(?:https?|wss?):\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    new URL(candidate)
    return true
  } catch {
    return false
  }
}
