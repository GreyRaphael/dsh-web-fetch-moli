/**
 * Build config: the host half as a plain ESM bundle, and the browser half as
 * a `window.__ModuleLoader__.load({ id, factory })` registration bundle — the
 * official external client-plugin delivery format (same shape as the shipped
 * web client packages and dsh-cdp-live-view).
 *
 * The client bundle purity gate rejects Node builtins and `@deepseek-ai/*`
 * value imports: the browser half must be self-contained (React comes from
 * the module table; every component and style it needs lives here).
 */
import { readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve as resolvePath, sep } from 'node:path'
import { builtinModules } from 'node:module'
import type { UserConfig } from 'tsdown'
import { transform } from 'lightningcss'

/**
 * Baseline modules the browser shell (`@deepseek-ai/dsh-client-web` in
 * `dsh-v0.3.0-rc.1+`) provides unconditionally through its module table.
 *
 * In `dsh >= 0.3.0-rc.1`, `ui-slots`, `ui-primitives`, and `ui-dockkit` are
 * `immediately: true` dynamic plugins whose recommended specifier is
 * `<package>/client`; the browser module loader resolves `<package>/client`
 * through `stripClientSuffix` to the same baseline entry without needing a
 * `dsh.client.external` declaration in `package.json`.
 */
const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-dockkit',
  '@deepseek-ai/dsh-client-ui-dockkit/client',
]
const NODE_BUILTINS = new Set([...builtinModules, ...builtinModules.map(id => `node:${id}`)])
const CSS_PREFIX = '\0dsh-web-fetch-moli-css:'
const CSS_SUFFIX = '.mjs'
type BuildPlugin = NonNullable<UserConfig['plugins']>

const PLUGIN_ID = 'dsh-web-fetch-moli'
const PLUGIN_VERSION = JSON.parse(readFileSync('package.json', 'utf-8')).version as string

/**
 * Placeholder inside the registration footer. `renderChunk` swaps it for the
 * module's `meta` factory, so stylesheets ride the dsh client-modules protocol
 * (`window.__ModuleLoader__.load({ id, factory, meta })`) instead of a
 * hand-written `<style>` injection: the renderer installs them as
 * `<style data-plugin data-path>` and removes them when the module unloads.
 */
const STYLE_MARKER = '/*__dshWebFetchMoliStyles__*/'

/** Compiled stylesheets by virtual module id: the metadata key (package-relative path) and its CSS text. */
const compiledStyles = new Map<string, { path: string; css: string }>()

function purityGate(): BuildPlugin {
  return {
    name: 'dsh-web-fetch-moli-client-purity',
    resolveId(source: string) {
      if (NODE_BUILTINS.has(source)) throw new Error(`client bundle cannot import Node builtin ${source}`)
      // A platform seed word is externalized above, so this only sees the
      // `@deepseek-ai/*` packages the module table does not carry.
      if (source.startsWith('@deepseek-ai/')) throw new Error(`client bundle cannot value-import ${source}`)
      return null
    },
  }
}

function cssPlugin(): BuildPlugin {
  return {
    name: 'dsh-web-fetch-moli-css-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.css')) return null
      const absolute = source.startsWith('.') && importer !== undefined ? resolvePath(dirname(importer), source) : resolvePath(source)
      return CSS_PREFIX + absolute + CSS_SUFFIX
    },
    async load(id: string) {
      if (!id.startsWith(CSS_PREFIX)) return null
      const fileId = id.slice(CSS_PREFIX.length, -CSS_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const path = relative(process.cwd(), fileId).split(sep).join('/')
      if (fileId.endsWith('.module.css')) {
        const result = transform({ filename: fileId, code: source, cssModules: { pattern: '[hash]_[local]' }, minify: true })
        const classes: Record<string, string> = {}
        for (const [local, value] of Object.entries(result.exports ?? {})) classes[local] = value.name
        compiledStyles.set(id, { path, css: result.code.toString() })
        return `export default ${JSON.stringify(classes)};`
      }
      compiledStyles.set(id, { path, css: source.toString('utf8') })
      return 'export default "";'
    },
  }
}

/** Turn the footer placeholder into the module's `meta` factory listing the stylesheets this chunk bundled. */
function styleMetaPlugin(): BuildPlugin {
  return {
    name: 'dsh-web-fetch-moli-style-meta',
    renderChunk(code: string, chunk: { modules: Record<string, unknown> }) {
      const marker = code.indexOf(STYLE_MARKER)
      if (marker < 0 || code.indexOf(STYLE_MARKER, marker + STYLE_MARKER.length) !== -1) {
        throw new Error('client bundle: missing or repeated style marker in the registration footer')
      }
      const entries: string[] = []
      for (const moduleId of Object.keys(chunk.modules)) {
        const style = compiledStyles.get(moduleId)
        if (style !== undefined) {
          entries.push(`${JSON.stringify(style.path)}: { text: () => ${JSON.stringify(style.css)} }`)
        }
      }
      const meta = entries.length === 0 ? '' : `, meta: () => ({ stylesheets: { ${entries.join(', ')} } })`
      return code.slice(0, marker) + meta + code.slice(marker + STYLE_MARKER.length)
    },
  }
}

function clientBundle(fileName: string): UserConfig {
  return {
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    target: 'es2020',
    dts: false,
    sourcemap: true,
    clean: false,
    deps: {
      neverBundle: CLIENT_EXTERNALS,
      alwaysBundle: (id: string) => CLIENT_EXTERNALS.includes(id) ? undefined : true,
    },
    plugins: [purityGate(), cssPlugin(), styleMetaPlugin()],
    define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production') },
    outputOptions: {
      entryFileNames: fileName,
      codeSplitting: false,
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
      footer: `return module.exports; }${STYLE_MARKER} });`,
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  }
}

export default [
  {
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: {
      onlyBundle: false,
      alwaysBundle: ['linkedom', '@mozilla/readability', '@mdream/js'],
      neverBundle: ['mdream'],
    },
    define: { __PLUGIN_VERSION__: JSON.stringify(PLUGIN_VERSION) },
  },
  clientBundle('client.js'),
] satisfies UserConfig[]
