/**
 * Challenge detection, pure-function coverage: the response-level verdicts
 * (cf-mitigated header, the 403/503 + cloudflare fallback), the content-level
 * verdicts (localized title family, structural markers, the hard-block page),
 * false-positive guards (pages that merely mention Cloudflare), and
 * DOM-double execution checks of the in-page probes — including the verdict
 * probe's fixture-by-fixture equivalence with the Node-side classifier.
 */
import { describe, expect, it } from 'vitest'
import { parseHTML } from 'linkedom'
import {
  CHALLENGE_DOM_PROBE,
  CHALLENGE_DOM_VERDICT_PROBE,
  CHALLENGE_FINISH_RESERVE_MS,
  CHALLENGE_POLL_INTERVAL_MS,
  CHALLENGE_TITLE_RE,
  classifyChallengeHtml,
  classifyChallengeResponse,
  isChallengeCompatibleResponse,
} from '../src/challenge.ts'
import type { ChallengeVerdict } from '../src/challenge.ts'

/** A typical managed-challenge interstitial (English). */
const CHALLENGE_HTML = `<!doctype html><html lang="en"><head><title>Just a moment...</title></head>
<body><div class="main-wrapper"><div class="main-content">
<h2 class="h2">Checking your browser before accessing example.com.</h2>
<div id="challenge-stage"><div id="challenge-running"><span class="spinner"></span>Verifying you are human.</div></div>
<noscript>Enable JavaScript and cookies to continue</noscript>
<div class="footer"><div class="footer-inner"><span class="ray-id">Ray ID: 8f2a1b2c3d4e5f6a</span></div></div>
</div>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1/abc" async></script>
<script>window._cf_chl_opt = { cvId: 3 };</script>
</body></html>`

/** A normal article that talks ABOUT Cloudflare but is not a challenge. */
const ARTICLE_ABOUT_CLOUDFLARE = `<!doctype html><html><head><title>How Cloudflare protects sites</title></head><body>
<main><article><h1>How Cloudflare protects sites</h1>
<p>We discuss the Turnstile widget and how cf-mitigated responses work, and even show
a snippet like <code>cf-chl-widget-abc123</code> inside prose, because a real article
may quote these strings.</p></article></main></body></html>`

/**
 * The passive JSD-iframe bootstrap Cloudflare Bot Management injects into
 * every NORMAL page of a protected zone — captured verbatim (minus noise)
 * from https://openrouter.ai/openai/gpt-6-astra-pro, a plain 200 of real
 * content. Its inline text strings the JSD telemetry URL, which embeds the
 * challenge-platform prefix; the regression (badcase: openrouter.ai) is that
 * the prefix scan misread this as an interstitial, the DOM probe then
 * correctly said "not challenged", and the chained-round recheck overrode it
 * with the same false positive until every attempt burned down.
 */
const JSD_BOOTSTRAP_PAGE = `<!doctype html><html><head><title>GPT-6 Astra Pro - API Pricing &amp; Providers | OpenRouter</title></head><body>
<main><article><h1>OpenAI: GPT-6 Astra Pro</h1><p>Real body text of a normal 200 page.</p></article></main>
<script>(function(){function c(){var b=a.contentDocument||(a.contentWindow&&a.contentWindow.document);if(b){var d=b.createElement('script');d.innerHTML="window.__CF$cv$params={r:'a36c81a84a7ad7cc',t:'MTc4ODY4NzU2Ng=='};var a=document.createElement('script');a.src='/cdn-cgi/challenge-platform/scripts/jsd/main.js';document.getElementsByTagName('head')[0].appendChild(a);";b.getElementsByTagName('head')[0].appendChild(d)}}if(document.body){var a=document.createElement('iframe');a.height=1;a.width=1;a.style.position='absolute';document.body.appendChild(a);c()}})()</script>
</body></html>`

/** The direct-injection variant some protected zones serve instead. */
const JSD_DIRECT_PAGE = `<!doctype html><html><head><title>A normal protected page</title>
<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js" defer></script>
</head><body><main><article><h1>Article</h1><p>Body.</p></article></main></body></html>`

describe('classifyChallengeResponse', () => {
  it('the documented header alone marks a challenge, whatever the status', () => {
    expect(classifyChallengeResponse(403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' })).toBe('challenge')
    expect(classifyChallengeResponse(503, { 'cf-mitigated': 'challenge', 'content-type': 'text/html; charset=utf-8' })).toBe('challenge')
    // Turnstile interstitials and managed challenges arrive with either status.
    expect(classifyChallengeResponse(200, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' })).toBe('challenge')
  })

  it('matches the header case-insensitively and tolerates whitespace', () => {
    expect(classifyChallengeResponse(403, { 'cf-mitigated': 'Challenge', 'content-type': 'text/html' })).toBe('challenge')
    expect(classifyChallengeResponse(403, { 'cf-mitigated': '  CHALLENGE  ', 'content-type': 'text/html' })).toBe('challenge')
  })

  it('other cf-mitigated values are not challenges', () => {
    expect(classifyChallengeResponse(200, { 'cf-mitigated': 'high', 'content-type': 'text/html' })).toBe('none')
    expect(classifyChallengeResponse(200, { 'content-type': 'text/html' })).toBe('none')
  })

  it('falls back to 403/503 + cloudflare server + html content type', () => {
    expect(classifyChallengeResponse(403, { server: 'cloudflare', 'content-type': 'text/html' })).toBe('challenge')
    expect(classifyChallengeResponse(503, { server: 'cloudflare' })).toBe('challenge') // blank mime reads as html
    expect(classifyChallengeResponse(403, { server: 'cloudflare', 'content-type': 'application/json' })).toBe('none')
    expect(classifyChallengeResponse(403, { server: 'nginx', 'content-type': 'text/html' })).toBe('none')
    expect(classifyChallengeResponse(200, { server: 'cloudflare', 'content-type': 'text/html' })).toBe('none')
  })
})

describe('isChallengeCompatibleResponse (the suspicion gate)', () => {
  it('interstitial statuses open the gate whatever the server', () => {
    expect(isChallengeCompatibleResponse(403, { server: 'nginx' })).toBe(true)
    expect(isChallengeCompatibleResponse(429, {})).toBe(true)
    expect(isChallengeCompatibleResponse(503, {})).toBe(true)
  })

  it('a Cloudflare edge opens the gate even on a 200', () => {
    expect(isChallengeCompatibleResponse(200, { server: 'cloudflare' })).toBe(true)
    expect(isChallengeCompatibleResponse(200, { 'cf-ray': '8f2aabc123-lax' })).toBe(true)
  })

  it('a plain 200 from a non-Cloudflare origin never reaches the content checks', () => {
    expect(isChallengeCompatibleResponse(200, { server: 'nginx' })).toBe(false)
    expect(isChallengeCompatibleResponse(200, { server: 'apache', 'content-type': 'text/html' })).toBe(false)
    expect(isChallengeCompatibleResponse(301, { server: 'nginx' })).toBe(false)
    expect(isChallengeCompatibleResponse(500, { server: 'nginx' })).toBe(false)
  })
})

/**
 * Build a DOM double that the in-page probes can run against.
 *
 * linkedom provides `querySelector`/`innerHTML`; `document.scripts` is a browser
 * property linkedom does not implement, so it is defined here as the probe would
 * see it in a real page.
 */
function parseHTMLForProbe(html: string): { document: Record<string, unknown> } {
  const { document } = parseHTML(html) as unknown as { document: Record<string, unknown> & { querySelectorAll(selector: string): unknown[] } }
  Object.defineProperty(document, 'scripts', {
    value: Array.from(document.querySelectorAll('script')),
    configurable: true,
  })
  return { document }
}

describe('classifyChallengeHtml', () => {
  it('classifies the canonical interstitial through every marker family', () => {
    expect(classifyChallengeHtml(CHALLENGE_HTML)).toBe('challenge')
    // Each structural marker alone is enough (title stripped, one marker left).
    expect(classifyChallengeHtml('<html><head><title>x</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/x"></script></body></html>')).toBe('challenge')
    expect(classifyChallengeHtml('<html><body><div id="challenge-form"></div></body></html>')).toBe('challenge')
    expect(classifyChallengeHtml('<html><body><div id="challenge-running"></div></body></html>')).toBe('challenge')
    expect(classifyChallengeHtml('<html><body><iframe id="cf-chl-widget-0001" src="https://challenges.cloudflare.com"></iframe></body></html>')).toBe('challenge')
    // NOT a challenge: the option object alone is prose-level evidence. Tutorials
    // and incident write-ups quote this exact assignment, so it only counts
    // together with the "checking your browser" heading (see the weak-signal
    // tests below).
    expect(classifyChallengeHtml('<html><body><script>window._cf_chl_opt={}</script></body></html>')).toBe('none')
    expect(classifyChallengeHtml('<html><head><title>Just a moment...</title></head><body></body></html>')).toBe('challenge')
    // Likewise prose-level on its own; both weak signals together are the real
    // interstitial (see the next test).
    expect(classifyChallengeHtml('<html><body>Checking your browser before accessing example.com.</body></html>')).toBe('none')
    expect(classifyChallengeHtml('<html><body><div class="footer"><div class="footer-inner"><span class="ray-id">Ray ID: x</span></div></div></body></html>')).toBe('challenge')
  })

  it('recognizes the localized title family', () => {
    for (const title of [
      'Just a moment...', // en
      'Just a moment…', // en, single-glyph ellipsis
      '请稍候…', // zh-CN
      '請稍候…', // zh-TW
      '少し時間がかかります…', // ja
      'Einen Moment...', // de
      'Un instant...', // fr
      'Un momento...', // es / it
      'Um momento...', // pt
      'Минутку...', // ru
      '잠시만요...', // ko
      'Een ogenblik geduld...', // nl
      'Bir dakika...', // tr
    ]) {
      expect(classifyChallengeHtml(`<!doctype html><html><head><title>${title}</title></head><body></body></html>`), `title "${title}" should classify as challenge`).toBe('challenge')
    }
  })

  it('titles that merely start like the family do not match (anchored)', () => {
    expect(CHALLENGE_TITLE_RE.test('A moment of science')).toBe(false)
    expect(CHALLENGE_TITLE_RE.test('Just a moment of silence, please — reflections')).toBe(false)
    expect(classifyChallengeHtml('<!doctype html><html><head><title>A moment of science</title></head><body><p>article</p></body></html>')).toBe('none')
  })

  it('a normal article that talks about Cloudflare is not a challenge', () => {
    expect(classifyChallengeHtml(ARTICLE_ABOUT_CLOUDFLARE)).toBe('none')
  })

  it('Bot Management passive JSD telemetry is not a challenge (openrouter.ai badcase)', () => {
    // The hidden-iframe bootstrap strings the JSD URL inside inline script
    // text on every normal page of a protected zone — a plain 200 with real
    // content must classify clean, or the bounded wait can never confirm a
    // clear and the fetch dies with WEB_FETCH_CHALLENGE (last status 200).
    expect(classifyChallengeHtml(JSD_BOOTSTRAP_PAGE)).toBe('none')
    // The direct-injection variant (the script tag itself in the head).
    expect(classifyChallengeHtml(JSD_DIRECT_PAGE)).toBe('none')
    // Query-string variants of the telemetry URL stay neutralized too.
    expect(classifyChallengeHtml('<html><head><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=abc" defer></script></head><body><p>x</p></body></html>')).toBe('none')
  })

  it('stripping JSD telemetry does not over-exclude a real interstitial', () => {
    // A real challenge page may carry the JSD script AND its own orchestrate
    // scripts; the orchestrate path survives the strip and still classifies.
    expect(classifyChallengeHtml(`${CHALLENGE_HTML}<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js" defer></script>`)).toBe('challenge')
  })

  it('recognizes the hard-block page distinctly', () => {
    expect(classifyChallengeHtml('<html><head><title>Attention Required! | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1></body></html>')).toBe('blocked')
    expect(classifyChallengeHtml('<html><head><title>Attention Required! | Cloudflare</title></head><body></body></html>')).toBe('blocked')
    // The body phrase gated by a structural block-page marker also classifies.
    expect(classifyChallengeHtml('<html><head><title>Blocked</title></head><body><h1 class="cf-headline">Sorry, you have been blocked</h1></body></html>')).toBe('blocked')
    expect(classifyChallengeHtml('<html><body><div class="cf-error-details"><h1>you have been blocked</h1></div></body></html>')).toBe('blocked')
  })

  it('an article that merely contains the blocked phrase in prose is not a hard block', () => {
    expect(classifyChallengeHtml('<!doctype html><html><head><title>What to do when you have been blocked by a firewall</title></head><body><main><article><h1>When you have been blocked</h1><p>So you have been blocked by your proxy — here is how to tell.</p></article></main></body></html>')).toBe('none')
  })

  it('empty html is none', () => {
    expect(classifyChallengeHtml('')).toBe('none')
  })
})

describe('CHALLENGE_DOM_VERDICT_PROBE', () => {
  /**
   * Compile the verdict probe and run it against a document double built from
   * serialized HTML the way a real page exposes it: the title separately, the
   * rest of the document as `documentElement.innerHTML`.
   */
  function runVerdictProbe(html: string): ChallengeVerdict {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? ''
    const fn = new Function('document', `return (${CHALLENGE_DOM_VERDICT_PROBE})`)
    return fn({ title, documentElement: { innerHTML: html } }) as ChallengeVerdict
  }

  it('compiles as a standalone expression returning a verdict', () => {
    expect(() => { new Function('document', `return (${CHALLENGE_DOM_VERDICT_PROBE})`) }).not.toThrow()
    expect(runVerdictProbe('')).toBe('none')
  })

  it('returns the same verdict as classifyChallengeHtml, fixture by fixture', () => {
    // The two classifiers read the same baked-in constants; pin them to
    // identical verdicts on every family so the in-page mirror cannot drift.
    const fixtures: Array<[string, ChallengeVerdict]> = [
      [CHALLENGE_HTML, 'challenge'],
      ['<html><head><title>Just a moment...</title></head><body></body></html>', 'challenge'],
      ['<html><body><div id="challenge-running"></div></body></html>', 'challenge'],
      ['<html><body><script>window._cf_chl_opt={}</script></body></html>', 'none'],
      // Both weak signals together, in a real interstitial shape.
      ['<html><body><h1>Checking your browser before accessing example.com</h1><script>window._cf_chl_opt = {cvId:"3"}</script></body></html>', 'challenge'],
      ['<html><body><div class="footer"><div class="footer-inner"><span class="ray-id">Ray ID: x</span></div></div></body></html>', 'challenge'],
      ['<html><head><title>Attention Required! | Cloudflare</title></head><body></body></html>', 'blocked'],
      ['<html><body><div class="cf-error-details"><h1>you have been blocked</h1></div></body></html>', 'blocked'],
      [ARTICLE_ABOUT_CLOUDFLARE, 'none'],
      [JSD_BOOTSTRAP_PAGE, 'none'],
      [JSD_DIRECT_PAGE, 'none'],
      ['<!doctype html><html><head><title>When you have been blocked</title></head><body><main><article><p>So you have been blocked by your proxy — here is how to tell.</p></article></main></body></html>', 'none'],
      ['', 'none'],
    ]
    for (const [html, expected] of fixtures) {
      const label = `fixture ${JSON.stringify(html.slice(0, 60))}`
      expect(classifyChallengeHtml(html), `node classifier verdict for ${label}`).toBe(expected)
      expect(runVerdictProbe(html), `probe verdict for ${label}`).toBe(expected)
    }
  })
})

describe('CHALLENGE_DOM_PROBE', () => {
  /** Compile the probe and run it against a LinkeDOM-parsed HTML document. */
  function runProbe(html: string): boolean {
    const { document } = parseHTMLForProbe(html)
    const fn = new Function('document', `return (${CHALLENGE_DOM_PROBE})`)
    return (fn(document) as boolean)
  }

  it('compiles as a standalone expression', () => {
    expect(() => { new Function('document', `return (${CHALLENGE_DOM_PROBE})`) }).not.toThrow()
    expect(CHALLENGE_DOM_PROBE).toContain('challenge-form')
  })

  it('reports true while interstitial markers are live in the DOM', () => {
    expect(runProbe('<html><head><title>Just a moment...</title></head><body></body></html>')).toBe(true)
    expect(runProbe('<html><head><title>请稍候…</title></head><body></body></html>')).toBe(true)
    expect(runProbe('<html><body><form id="challenge-form"></form></body></html>')).toBe(true)
    expect(runProbe('<html><body><div id="cf-chl-widget-abc"></div></body></html>')).toBe(true)
    expect(runProbe('<html><body><script src="/cdn-cgi/challenge-platform/h/b/x"></script></body></html>')).toBe(true)
    expect(runProbe('<html><body><div class="footer"><div class="footer-inner"><span class="ray-id">r1</span></div></div></body></html>')).toBe(true)
  })

  it('reports false once the real document replaced the challenge (SPA clear)', () => {
    expect(runProbe('<html><head><title>Real protected article</title></head><body><p>Content</p></body></html>')).toBe(false)
    expect(runProbe('<html><head><title>Real protected article</title></head><body><script src="/static/app.js"></script></body></html>')).toBe(false)
    // JSD telemetry srcs are passive detection on normal pages, not markers.
    expect(runProbe('<html><head><title>Real protected article</title></head><body><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=abc"></script></body></html>')).toBe(false)
  })

  it('exports sane bounded-wait constants', () => {
    expect(CHALLENGE_POLL_INTERVAL_MS).toBeGreaterThan(0)
    // The reserve must cover the 5s networkidle settle plus pipeline headroom.
    expect(CHALLENGE_FINISH_RESERVE_MS).toBeGreaterThanOrEqual(5_000 + 2_000)
  })
})

describe('articles that merely mention Cloudflare (false-positive regression)', () => {
  /** A tutorial whose prose quotes the interstitial's option object. */
  const TUTORIAL_QUOTES_OPT = `<!doctype html><html><head><title>Reading Cloudflare challenge state in Puppeteer</title></head><body>
<main><article><h1>Reading Cloudflare challenge state</h1>
<p>Once the interstitial loads, the page exposes <code>window._cf_chl_opt</code> and you can read
the challenge id from it before the redirect happens.</p>
<p>Copy the value out with <code>page.evaluate(() => window._cf_chl_opt.cvId)</code> in your script.</p>
</article></main></body></html>`

  /** A write-up whose prose quotes the interstitial's visible heading. */
  const TUTORIAL_QUOTES_PHRASE = `<!doctype html><html><head><title>Debugging a scraper blocked by Cloudflare</title></head><body>
<main><article><h1>Debugging a blocked scraper</h1>
<p>Instead of the article you asked for, the response body says
&ldquo;Checking your browser before accessing example.com&rdquo; and then reloads a few times.</p>
<p>Here is how to tell that apart from a real 403 error page.</p>
</article></main></body></html>`

  /** A docs page that shows the assignment inside a fenced code block. */
  const DOCS_CODE_BLOCK = `<!doctype html><html><head><title>Challenge detection reference</title></head><body>
<main><article><h1>Challenge detection reference</h1>
<p>The interstitial declares its configuration inline before any other script runs:</p>
<pre><code>window._cf_chl_opt = { cvId: "3", cType: "managed" };</code></pre>
<p>And loads its orchestrate script from <code>/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1</code>.</p>
<p>Compare that against a normal page, which carries no such assignment outside its telemetry.</p>
</article></main></body></html>`

  it('does not classify a tutorial that names the option object', () => {
    // Before the fix this returned 'challenge': the marker list matched
    // `window._cf_chl_opt` as a bare substring, so the fetch burned its whole
    // challengeWaitMs (5000ms default) and then failed with
    // WEB_FETCH_CHALLENGE against a page that had loaded fine.
    expect(classifyChallengeHtml(TUTORIAL_QUOTES_OPT)).toBe('none')
  })

  it('does not classify a write-up that quotes the interstitial heading', () => {
    expect(classifyChallengeHtml(TUTORIAL_QUOTES_PHRASE)).toBe('none')
  })

  it('does not classify documentation that shows the assignment in a code block', () => {
    // Code samples are stripped before the weak scan: docs legitimately contain
    // an exact assignment, and only the surrounding prose reveals the page is
    // about the interstitial rather than being one.
    expect(classifyChallengeHtml(DOCS_CODE_BLOCK)).toBe('none')
  })

  it('still classifies the real interstitial, which carries both weak signals', () => {
    // The shape Cloudflare actually serves: the heading AND the live inline
    // assignment, with no code fencing around either.
    const interstitial = `<html><head><title>Just a moment...</title></head><body>
<h1>Checking your browser before accessing example.com</h1>
<script>window._cf_chl_opt = {cvId: "3", cType: "managed"};</script>
</body></html>`
    expect(classifyChallengeHtml(interstitial)).toBe('challenge')
  })

  it('does not classify a page carrying only one of the two weak signals', () => {
    // Requiring both is what makes the rule structural: either signal alone is
    // ordinary English or ordinary JavaScript.
    expect(classifyChallengeHtml('<html><body><h1>Checking your browser before accessing x.com</h1></body></html>')).toBe('none')
    expect(classifyChallengeHtml('<html><body><script>window._cf_chl_opt = {};</script></body></html>')).toBe('none')
  })

  it('still classifies on the structural markers, which do not need the weak pair', () => {
    // A real interstitial keeps its element identities; those are unambiguous,
    // so they must not be gated behind the weak-signal count.
    expect(classifyChallengeHtml('<html><body><div id="challenge-stage"></div></body></html>')).toBe('challenge')
    expect(classifyChallengeHtml('<html><body><div id="challenge-error-text">x</div></body></html>')).toBe('challenge')
  })

  it('keeps the in-page verdict probe in agreement with the Node classifier', () => {
    // The two probes disagreed on the tutorial before the fix: the boolean probe
    // returned false while the verdict probe returned 'challenge', and the
    // provider prefers the verdict probe — so the false positive won.
    for (const html of [TUTORIAL_QUOTES_OPT, TUTORIAL_QUOTES_PHRASE, DOCS_CODE_BLOCK]) {
      const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? ''
      const probe = new Function('document', `return (${CHALLENGE_DOM_VERDICT_PROBE})`)(
        { title, documentElement: { innerHTML: html } },
      )
      expect(probe, `probe must agree with the classifier for ${JSON.stringify(html.slice(0, 50))}`).toBe(classifyChallengeHtml(html))
    }
  })
})

describe('probe agreement without structural markers', () => {
  /** An interstitial carrying only the weak pair: no id, no orchestrate script. */
  const WEAK_PAIR_ONLY = `<html><head><title>Just a moment</title></head><body>
<h1>Checking your browser before accessing example.com</h1>
<script>window._cf_chl_opt = { cvId: "3" };</script>
</body></html>`

  it('the boolean probe sees a challenge the structural selectors miss', () => {
    // realPage has no `#challenge-*` element and no orchestrate script, so the
    // selector-only probe returned false while the verdict probe returned
    // 'challenge' — a genuine disagreement between two readers of the same page.
    const { document } = parseHTMLForProbe(WEAK_PAIR_ONLY)
    expect(new Function('document', `return (${CHALLENGE_DOM_PROBE})`)(document)).toBe(true)
  })

  it('all three classification entry points agree on every shape', () => {
    // classifyChallengeHtml (serialized HTML), the verdict probe (live DOM), and
    // the boolean probe (live DOM) must not disagree: provider.ts picks between
    // them by availability, so a disagreement silently changes the verdict.
    const fixtures: Array<[string, boolean]> = [
      [WEAK_PAIR_ONLY, true],
      [ARTICLE_ABOUT_CLOUDFLARE, false],
      [JSD_BOOTSTRAP_PAGE, false],
      [JSD_DIRECT_PAGE, false],
      ['<html><body><article><p>Read about <code>/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1</code> here.</p></article></body></html>', false],
      ['<html><body><div id="challenge-stage"></div></body></html>', true],
      ['<html><head><title>Just a moment...</title></head><body></body></html>', true],
      ['<html><body><p>Ordinary article prose with no markers at all.</p></body></html>', false],
    ]
    for (const [html, expected] of fixtures) {
      const label = JSON.stringify(html.slice(0, 50))
      const node = classifyChallengeHtml(html)
      expect(node === 'challenge', `node classifier for ${label}`).toBe(expected)
      const { document } = parseHTMLForProbe(html)
      const verdict = new Function('document', `return (${CHALLENGE_DOM_VERDICT_PROBE})`)(document)
      expect(verdict === 'challenge', `verdict probe for ${label}`).toBe(expected)
      expect(new Function('document', `return (${CHALLENGE_DOM_PROBE})`)(document), `boolean probe for ${label}`).toBe(expected)
    }
  })

  it('short-circuits normal Cloudflare-fronted live DOMs without reading documentElement.innerHTML', () => {
    const normalPages = [
      ARTICLE_ABOUT_CLOUDFLARE,
      JSD_BOOTSTRAP_PAGE,
      JSD_DIRECT_PAGE,
      '<!doctype html><html><head><title>Docs</title></head><body><main><article><h1>Guide</h1><p>Normal page prose.</p></article></main></body></html>',
    ]
    for (const html of normalPages) {
      const { document } = parseHTMLForProbe(html)
      let innerHtmlReads = 0
      const root = document.documentElement as Record<string, unknown>
      Object.defineProperty(root, 'innerHTML', {
        configurable: true,
        get: () => {
          innerHtmlReads++
          throw new Error('innerHTML should not be serialized on normal live DOMs')
        },
      })
      const verdict = new Function('document', `return (${CHALLENGE_DOM_VERDICT_PROBE})`)(document)
      expect(verdict).toBe('none')
      expect(innerHtmlReads).toBe(0)
    }
  })

  it('matches classifyChallengeHtml across blocked, challenge, weak-pair, and code-quoted live DOMs', () => {
    const fixtures: Array<[string, ChallengeVerdict]> = [
      [CHALLENGE_HTML, 'challenge'],
      ['<html><head><title>Attention Required! | Cloudflare</title></head><body></body></html>', 'blocked'],
      ['<html><body><div class="cf-error-details"><h1>Sorry, you have been blocked</h1></div></body></html>', 'blocked'],
      ['<html><body><h1 class="cf-headline">you have been blocked</h1></body></html>', 'blocked'],
      ['<html><body><form name="cf-challenge"></form></body></html>', 'challenge'],
      ['<html><body><iframe id="cf-chl-widget-99" src="https://challenges.cloudflare.com"></iframe></body></html>', 'challenge'],
      ['<html><body><h1>Checking your browser before accessing example.com</h1><script>window._cf_chl_opt = {cvId:"3"}</script></body></html>', 'challenge'],
      ['<html><body><pre><code><div id="challenge-stage"></div>window._cf_chl_opt = {};</code></pre><p>Tutorial</p></body></html>', 'none'],
      ['<html><body><div class="footer-inner"><span class="ray-id">Ray ID: abc</span></div></body></html>', 'challenge'],
    ]
    for (const [html, expected] of fixtures) {
      const { document } = parseHTMLForProbe(html)
      const verdict = new Function('document', `return (${CHALLENGE_DOM_VERDICT_PROBE})`)(document)
      expect(verdict).toBe(expected)
      expect(classifyChallengeHtml(html)).toBe(expected)
    }
  })
})
