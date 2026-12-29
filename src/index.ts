/**
 * `dsh-web-fetch-moli`: registers the Moli {@link MoliFetchProvider} with `ctx.web`.
 *
 * The plugin has no settings document of its own: every configurable value is
 * a volatile field of this row's Config, so the settings domain serves the
 * `web-fetch-moli` form from the profile entry and a committed edit reaches
 * the running provider through the same references.
 *
 * @module dsh-web-fetch-moli
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-web'
import { Config, effectiveTimeoutMs, resolveConfig } from './config.ts'
import type { ResolvedConfig } from './config.ts'
import { MOLI_FETCH_PROVIDER_ID, MoliFetchProvider } from './provider.ts'
import { resolveMoliBinary } from './moli-resolve.ts'

export {
  Config,
  DEFAULT_CDP_ENDPOINT,
  DEFAULT_CHALLENGE_RETRIES,
  DEFAULT_CHALLENGE_WAIT_MS,
  DEFAULT_MAX_CONCURRENCY_CDP,
  DEFAULT_MAX_CONCURRENCY_LOCAL,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  effectiveChallengeRetries,
  effectiveChallengeWaitMs,
  effectiveContextMode,
  effectiveMaxConcurrency,
  effectiveTimeoutMs,
  normalizeCdpEndpoint,
  readLive,
  resolveConfig,
} from './config.ts'
export type {
  Config as MoliFetchConfig,
  CdpContextMode,
  LiveField,
  MoliBackend,
  ResolvedConfig,
} from './config.ts'
export { CdpConnectionPool } from './cdp-pool.ts'
export type { CdpAcquireMode, CdpConnect, CdpLease } from './cdp-pool.ts'
export { MoliProcessManager, getFreePort, checkCdpEndpointHealthy } from './moli-process.ts'
export {
  CARD_ITEMS_SELECTOR,
  scrollIntoViewNative,
  SENTINEL_SELECTOR,
  setupPageHooks,
} from './hooks.ts'
export type { NativeScrollResult } from './hooks.ts'
export {
  DEFAULT_MOLI_CHECK_INTERVAL_MS,
  downloadLatestMoliBinary,
  fetchLatestMoliReleaseTag,
  findOnPath,
  getLocalMoliVersion,
  getMoliReleaseAsset,
  getPluginPackageVersion,
  isNewerVersion,
  MOLI_RELEASES_URL,
  MOLI_REPO_SLUG,
  parseSemVer,
  resolveCdpBackend,
  resolveMoliBinary,
  syncLatestMoliBinary,
  withFsLockRetry,
} from './moli-resolve.ts'
export type { SyncMoliOptions } from './moli-resolve.ts'
export {
  CHALLENGE_DOM_PROBE,
  CHALLENGE_FINISH_RESERVE_MS,
  CHALLENGE_POLL_INTERVAL_MS,
  CHALLENGE_TITLE_RE,
  classifyChallengeHtml,
  classifyChallengeResponse,
  isChallengeCompatibleResponse,
} from './challenge.ts'
export type { ChallengeVerdict } from './challenge.ts'
export { MOLI_FETCH_PROVIDER_ID, MoliFetchProvider, WEB_FETCH_CHALLENGE_CODE } from './provider.ts'
export { htmlToMarkdown } from './markdown.ts'
export type { DenoiseMode, DenoiseResult } from './markdown.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-web-fetch-moli'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Settings namespace carrying this provider's configuration card. */
export const WEB_FETCH_MOLI_SETTINGS_NAMESPACE = 'web-fetch-moli'

/**
 * Extra headroom added to `web_fetch`'s tool budget on top of the provider's
 * own deadline.
 *
 * `timeoutMs` is declarative metadata (`ToolDefinition.timeoutMs`): the platform's
 * `timeout-policy` plugin reads it and arms its own `TOOL_TIMEOUT` deadline around
 * dispatch, while this provider arms its own deadline from the same config value.
 * If both were equal they would fire in the same tick and whichever timer ran
 * first would decide the code — `TOOL_TIMEOUT` would then replace the more
 * specific `WEB_FETCH_TIMEOUT`, and the caller would lose the reason the fetch
 * actually failed. Keeping the tool budget strictly larger guarantees the
 * provider's deadline expires first and owns the classification, while the tool
 * layer stays a backstop for a provider that never settles at all.
 */
const TOOL_BUDGET_HEADROOM_MS = 5_000

/**
 * Register the Moli fetch provider with `ctx.web`.
 *
 * `config` arrives with every field as a volatile reference when a Loader
 * composed this row, so the provider re-reads the section per fetch and a
 * profile edit lands without a remount. A direct mount (tests, embedding) may
 * hand in plain values instead; {@link resolveConfig} accepts both.
 * @param ctx - the plugin context that provides `ctx.web`.
 * @param config - the row's Config as the Loader resolved it.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const current = (): ResolvedConfig => resolveConfig(config)

  // Track `web.fetchProvider` from the optional `settings` service so we only
  // adjust `web_fetch`'s tool timeout budget while Moli is the active fetch
  // provider, and declare `auto: false` because this plugin ships its own
  // bundle-configuration card (`src/client/card.tsx`).
  let settingsPresent = false
  let configuredWebFetchProvider: string | undefined
  let syncingWebSettings = false

  const syncWebFetchProvider = (settings: Context['settings']): void => {
    if (syncingWebSettings) return
    syncingWebSettings = true
    try {
      const descriptor = settings.describe?.().find(entry => entry.ns === 'web')
      const value = descriptor?.value as { fetchProvider?: unknown } | undefined
      configuredWebFetchProvider = typeof value?.fetchProvider === 'string' && value.fetchProvider !== ''
        ? value.fetchProvider
        : undefined
    } catch {
      // Partial or unavailable settings mock — leave previous reading intact.
    } finally {
      syncingWebSettings = false
    }
  }

  ctx.inject(['settings'], (settingsCtx) => {
    settingsPresent = true
    settingsCtx.effect(
      () => settingsCtx.settings.configure({ auto: false }, ctx.fiber),
      'dsh-web-fetch-moli: disable auto settings page',
    )
    syncWebFetchProvider(settingsCtx.settings)
    settingsCtx.on('settings/document-updated', (ns) => {
      if (ns === 'web') syncWebFetchProvider(settingsCtx.settings)
    })
    settingsCtx.effect(() => () => {
      settingsPresent = false
      configuredWebFetchProvider = undefined
    }, 'dsh-web-fetch-moli: clear web provider tracking')
  })

  const isMoliActiveFetchProvider = (): boolean => {
    const explicit = configuredWebFetchProvider ?? (process.env.DSH_WEB_FETCH_PROVIDER || undefined)
    if (explicit !== undefined) return explicit === MOLI_FETCH_PROVIDER_ID
    const providers = ctx.web.listProviders().fetch
    if (!providers.some(entry => entry.id === MOLI_FETCH_PROVIDER_ID)) return false
    // With `settings` present and no explicit `fetchProvider`, `dsh-web` only
    // auto-selects Moli when it is the sole registered fetch provider.
    return settingsPresent ? providers.length === 1 : true
  }

  // `web_fetch` is declared by `tool-web` with a 30s default budget, but this
  // provider's deadline is configurable up to MAX_TIMEOUT_MS. A moli fetch that
  // legitimately needs 90s would otherwise be killed by the tool layer at 30s.
  //
  // The budget has to be adjusted on the resolved tool definition carried by
  // `exec.definition` (which works under both Native and PTC roots in dsh >=
  // 0.3.0-rc.1) because that is the object `timeout-policy` reads, and it is a
  // shared registry object — so every write is recorded and undone on unload
  // or when another fetch provider (e.g. `http`) becomes active.
  const originalTimeouts = new Map<ToolDefinition, number | undefined>()
  const restoreToolBudget = (tool: ToolDefinition): void => {
    if (!originalTimeouts.has(tool)) return
    const timeoutMs = originalTimeouts.get(tool)
    originalTimeouts.delete(tool)
    if (timeoutMs === undefined) delete tool.timeoutMs
    else tool.timeoutMs = timeoutMs
  }

  ctx.inject(['tools'], (toolsCtx) => {
    toolsCtx.on('tools/execute', (exec, next) => {
      if (exec.name === 'web_fetch') {
        const tool = exec.definition
        if (tool !== undefined) {
          if (!isMoliActiveFetchProvider()) {
            restoreToolBudget(tool)
          } else {
            const budget = effectiveTimeoutMs(current()) + TOOL_BUDGET_HEADROOM_MS
            const base = originalTimeouts.has(tool) ? originalTimeouts.get(tool) : tool.timeoutMs
            const desired = typeof base === 'number' ? Math.max(base, budget) : budget
            if (tool.timeoutMs !== desired) {
              if (!originalTimeouts.has(tool)) originalTimeouts.set(tool, tool.timeoutMs)
              tool.timeoutMs = desired
            }
          }
        }
      }
      return next()
    }, { prepend: true })

    toolsCtx.effect(() => () => {
      for (const tool of [...originalTimeouts.keys()]) restoreToolBudget(tool)
    }, 'dsh-web-fetch-moli: restore tool budgets')
  })

  // Cordis >= 4.3 (dsh >= 0.4.0): `fiber.signal` aborts as soon as this plugin
  // starts unloading, so in-flight fetches and binary downloads stop instead of
  // racing the teardown.
  const provider = new MoliFetchProvider(current, undefined, ctx.fiber.signal)
  // An async disposer is awaited by the unload (and its failure is logged by
  // Cordis), so the managed `moli serve` daemon and CDP connections are gone
  // before a restart / hot-reload mounts the next instance.
  ctx.effect(() => async () => {
    try {
      await provider.dispose()
    } catch (error: unknown) {
      console.warn('[dsh-web-fetch-moli] cleanup failed:', error)
    }
  }, 'dsh-web-fetch-moli: cleanup daemon and CDP')
  ctx.web.registerFetchProvider(provider)

  // Reconcile daemon/pool/semaphore state immediately on live profile edits
  // (e.g. switching local <-> cdp, changing moliPath / cdpEndpoint / maxConcurrency).
  ctx.on('loader/volatile-update', (paths) => {
    const changed = new Set(
      Array.isArray(paths)
        ? paths.map(path => path[0]).filter((key): key is string => typeof key === 'string')
        : [],
    )
    void ctx.fiber.task(async () => {
      await provider.handleConfigUpdate(changed.size > 0 ? changed : undefined)
      const next = current()
      if (next.backend !== 'cdp' && (changed.size === 0 || changed.has('backend') || changed.has('moliPath'))) {
        await resolveMoliBinary(next.moliPath, ctx.fiber.signal)
      }
    }).catch(() => {})
  })

  // Proactively warm up / download binary in background on plugin startup.
  // Read the resolved section, not the raw row: `config` may omit fields, while
  // the resolved section always carries the defaults. Run as a fiber task so
  // unloading waits for it to settle (it is aborted through `fiber.signal`).
  const initial = current()
  if (initial.backend !== 'cdp') {
    void ctx.fiber.task(() => resolveMoliBinary(initial.moliPath, ctx.fiber.signal)).catch(() => {})
  }
}
