/**
 * Package metadata the dsh plugin manager reads WITHOUT evaluating plugin code
 * (`readPluginMeta` in `@deepseek-ai/dsh-app-boot`): exported `locale/<lang>.json`
 * display text, the manifest `icon`, and the `engines.dsh` compatibility range.
 * A mistake in any of them does not fail the plugin — it silently falls back to
 * the bare package name — so these are pinned here.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  icon?: string
  files?: string[]
  engines?: { dsh?: string }
  peerDependencies?: Record<string, string>
  exports?: Record<string, unknown>
  dsh?: { manifestVersion?: number }
}

const MAX_ICON_BYTES = 256 * 1024

describe('plugin manager metadata', () => {
  it('declares the manifest format version', () => {
    expect(manifest.dsh?.manifestVersion).toBe(1)
  })

  it('ships an icon the plugin manager will accept (relative SVG/PNG/JPEG/WebP, <= 256 KiB)', () => {
    expect(manifest.icon).toBeDefined()
    const icon = manifest.icon as string
    expect(icon).toMatch(/^[^/\\:][^:]*\.(svg|png|jpe?g|webp)$/i)
    const url = new URL(icon, root)
    expect(existsSync(url)).toBe(true)
    expect(statSync(url).size).toBeLessThanOrEqual(MAX_ICON_BYTES)
    expect(manifest.files).toContain(icon)
    if (icon.endsWith('.svg')) expect(readFileSync(url, 'utf8')).toContain('<svg')
  })

  it('exports locale JSON with an English fallback and non-empty title/description per language', () => {
    expect(manifest.exports?.['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.files).toContain('locale')
    for (const language of ['en', 'zh']) {
      const url = new URL(`locale/${language}.json`, root)
      expect(existsSync(url), language).toBe(true)
      const { meta } = JSON.parse(readFileSync(url, 'utf8')) as { meta?: { title?: unknown; description?: unknown } }
      expect(typeof meta?.title, `${language}.title`).toBe('string')
      expect((meta?.title as string).trim(), `${language}.title`).not.toBe('')
      expect(typeof meta?.description, `${language}.description`).toBe('string')
      expect((meta?.description as string).trim(), `${language}.description`).not.toBe('')
    }
  })

  it('targets dsh 0.4.0-rc.1 and later only, consistently across engines and dsh peers', () => {
    const range = '>=0.4.0-rc.1 <0.5.0-0'
    expect(manifest.engines?.dsh).toBe(range)
    expect(manifest.peerDependencies?.['@deepseek-ai/dsh-tools']).toBe(range)
    expect(manifest.peerDependencies?.['@deepseek-ai/dsh-web']).toBe(range)
    // Fiber.signal / Fiber.task() (lifecycle) need Cordis 4.3.
    expect(manifest.peerDependencies?.['@deepseek-ai/cordis']).toBe('>=4.3.0 <5')
  })
})
