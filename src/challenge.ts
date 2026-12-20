/**
 * Cloudflare challenge detection: the pure predicates and in-page probe the
 * provider's bounded natural-wait uses. Nothing here talks to a browser,
 * a clock, or the network — every function is a mapping over a response's
 * status/headers or an HTML string, so the whole surface is unit-testable.
 *
 * Detection is layered, strongest signal first:
 *
 * 1. Response-level — Cloudflare documents that EVERY challenge page type
 *    (JS challenge, managed challenge, Turnstile interstitial) carries
 *    `cf-mitigated: challenge`. That header is the primary verdict; a
 *    403/503 from a `server: cloudflare` HTML response is the fallback for
 *    origins that strip it.
 * 2. Content-level — the interstitial's localized `<title>` family
 *    ("Just a moment...", "请稍候…", ...) plus structural markers
 *    (`/cdn-cgi/challenge-platform/` scripts, `#challenge-*` elements,
 *    `cf-chl-widget-` Turnstile frames, `window._cf_chl_opt`). Markers are
 *    deliberately structural: a blog post that merely MENTIONS Cloudflare
 *    must not classify as a challenge. Bot Management's passive JSD
 *    telemetry (`/cdn-cgi/challenge-platform/scripts/jsd/`), which
 *    Cloudflare injects into every NORMAL page of a protected zone, is
 *    explicitly neutralized — it is not a challenge signal.
 *
 * The security stance (issue #2): this module only DETECTS and classifies.
 * Solving, spoofing, CAPTCHA answering, and cookie lifting live outside the
 * plugin entirely.
 *
 * @module dsh-web-fetch-moli/challenge
 */

/** How often the bounded wait probes the live page for challenge markers. */
export const CHALLENGE_POLL_INTERVAL_MS = 500

/**
 * Tail of the fetch budget held back from the challenge wait so a cleared
 * challenge still has time for its settle (5s networkidle cap) plus the
 * content read and the denoise pipeline.
 */
export const CHALLENGE_FINISH_RESERVE_MS = 8_000

/**
 * The interstitial's localized `<title>` cores, anchored full-match with
 * optional trailing ellipsis/punctuation. Cf. ships dozens of locales; this
 * set covers the major ones — the response header remains the primary
 * signal, so the list only needs to catch header-stripping edges.
 */
const CHALLENGE_TITLE_CORES = [
  'just a moment', // en
  'einen moment', // de
  'un instant', // fr
  'un momento', // es, it
  'um momento', // pt
  'een ogenblik geduld', // nl
  'минуточку', 'минутку', 'пожалуйста, подождите', // ru
  'хвилинку', // uk
  'chwileczkę', // pl
  'chvilku strpení', // cs
  'bir dakika', // tr
  'o clipă', // ro
  'μια στιγμή', // el
  '少し時間がかかります', // ja
  '잠시만요', '잠시 기다려주세요', // ko
  '请稍候', '請稍候', // zh-CN, zh-TW
  'เดี๋ยวก่อน', // th
  'vui lòng chờ', 'chờ một chút', // vi
  'tunggu sebentar', // id
  'لحظة من فضلك', 'الرجاء الانتظار', // ar
  'רק רגע', // he
  'ett ögonblick', // sv
  'et øjeblik', // da
  'et øyeblikk', // no
  'hetkinen', 'pikainen hetki', // fi
  'egy pillanat', // hu
  'моля, изчакайте', // bg
]

/** Escape regex metacharacters in a literal title core. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Anchored, case-insensitive match for the localized interstitial title:
 * one of the cores, then only ellipsis/dot/punctuation noise to the end.
 */
export const CHALLENGE_TITLE_RE = new RegExp(
  `^(?:${CHALLENGE_TITLE_CORES.map(escapeRegExp).join('|')})[\\s.!？?…。！]*$`,
  'i',
)

/**
 * Cloudflare Bot Management's passive JavaScript-Detections (JSD)
 * telemetry directory. Cloudflare injects this into EVERY normal page of
 * a protected zone — as a direct `<script src>` or as the URL strung
 * inside the hidden-1x1-iframe bootstrap's inline script text — with the
 * page itself a plain 200 of real content. The path therefore proves
 * nothing about a challenge and must be neutralized before the
 * challenge-platform prefix check: real interstitials load orchestrate
 * scripts (`/cdn-cgi/challenge-platform/h/[b|g]/orchestrate/...`), which
 * never live under `scripts/jsd/`.
 */
const TELEMETRY_JSD_DIR = '/cdn-cgi/challenge-platform/scripts/jsd/'

/**
 * Structural markers a challenge document carries: attribute-form element
 * identities plus the orchestrate script path. These are safe to match as bare
 * substrings because each one is a piece of markup an interstitial emits and
 * ordinary prose does not (`id="challenge-stage"` cannot appear in a sentence
 * without being escaped, and a page that merely LINKS to the orchestrate path is
 * stripped of its code blocks before this scan — see
 * {@link stripCodeSamples}).
 *
 * `scripts/jsd/` is passive telemetry and deliberately absent: it is stripped
 * from the document before the scan (see {@link TELEMETRY_JSD_DIR}).
 */
const CHALLENGE_STRUCTURAL_MARKERS = [
  '/cdn-cgi/challenge-platform/',
  'id="cf-chl-widget-',
  'id="challenge-form"',
  'id="challenge-running"',
  'id="challenge-stage"',
  'id="challenge-error-text"',
  'name="cf-challenge"',
]

/**
 * Signals that are ALSO ordinary English prose, so one of them alone must never
 * classify a document.
 *
 * `window._cf_chl_opt` and "checking your browser before accessing" both appear
 * verbatim in tutorials, incident write-ups, and scraper documentation that
 * quote the interstitial — an article explaining Cloudflare is not a challenge.
 * A real interstitial, by contrast, carries BOTH: the inline
 * `window._cf_chl_opt = {…}` assignment AND the "Checking your browser" heading.
 * So these are counted, not searched: {@link WEAK_CHALLENGE_SIGNAL_COUNT}
 * distinct hits are required, after code samples are stripped.
 */
const CHALLENGE_WEAK_SIGNALS = [
  'checking your browser before accessing',
  'window._cf_chl_opt',
]

/** How many distinct {@link CHALLENGE_WEAK_SIGNALS} a document must carry. */
const WEAK_CHALLENGE_SIGNAL_COUNT = 2

/**
 * Remove `<code>`/`<pre>` payloads from a lowercased document before the weak
 * scan.
 *
 * Documentation and tutorials quote markup and inline scripts inside code
 * blocks; the surrounding prose is the evidence that the page is ABOUT
 * Cloudflare rather than being a Cloudflare interstitial. The real interstitial
 * keeps its `window._cf_chl_opt` assignment in a live `<script>` and its
 * "checking your browser" line in a heading, so neither is removed here.
 * @param loweredHtml - the document HTML, already lowercased.
 * @returns the HTML with code sample bodies removed.
 */
function stripCodeSamples(loweredHtml: string): string {
  return loweredHtml.replace(/<(code|pre)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
}

/**
 * Count the distinct weak signals present in a code-stripped document.
 * @param withoutCode - lowercased HTML with code samples removed.
 * @returns how many of {@link CHALLENGE_WEAK_SIGNALS} occur.
 */
function countWeakSignals(withoutCode: string): number {
  let count = 0
  for (const signal of CHALLENGE_WEAK_SIGNALS) {
    // The option object is only a challenge when it is ASSIGNED; a tutorial
    // naming `window._cf_chl_opt` as a fetch argument is not.
    const present = signal === 'window._cf_chl_opt'
      ? /window\._cf_chl_opt\s*=/.test(withoutCode)
      : withoutCode.includes(signal)
    if (present) count++
  }
  return count
}

/** Title cores of the hard-block page ("Attention Required! | Cloudflare"). */
const BLOCKED_TITLE_RE = /^attention required!/i

/**
 * The hard-block page's body phrase, gated by the structural markers below:
 * the phrase alone must not fail a normal article that happens to contain
 * it in prose.
 */
const BLOCKED_BODY_PHRASE = 'you have been blocked'

/** Structural markers of the hard-block page's classic layout. */
const BLOCKED_BODY_MARKERS = ['cf-headline', 'cf-error-details', 'cf-block-details']

/**
 * Crawlee's footer marker pair — checked as a combo so prose or a code sample
 * quoting one class alone stays clean.
 */
const CHALLENGE_FOOTER_MARKERS = ['class="ray-id"', 'class="footer-inner"']

/** The verdicts detection can return. */
export type ChallengeVerdict = 'none' | 'challenge' | 'blocked'

/** Extract and trim a document's `<title>` text, '' when absent. */
function titleOf(html: string): string {
  const match = /<title[^>]*>([^<]*)<\/title>/i.exec(html)
  return (match?.[1] ?? '').trim()
}

/** Whether a content-type mime is an HTML document (challenge pages are). */
function isHtmlMime(contentType: string): boolean {
  const mime = contentType.replace(/;.*$/s, '').trim().toLowerCase()
  return mime === '' || mime === 'text/html' || mime === 'application/xhtml+xml'
}

/**
 * Classify a navigation response from its status and headers.
 *
 * @param status - the response's HTTP status code.
 * @param headers - the response's headers (case as CDP browser serves: lowercased).
 * @returns `'challenge'` when the response is a Cloudflare challenge, else `'none'`.
 */
export function classifyChallengeResponse(status: number, headers: Record<string, string>): 'none' | 'challenge' {
  const header = (name: string): string => (headers[name] ?? '').trim().toLowerCase()
  // The documented signal: every challenge page type sets this header.
  if (header('cf-mitigated') === 'challenge') return 'challenge'
  // Fallback for origins that strip it: Cloudflare's own block statuses
  // served as HTML from a Cloudflare edge.
  if ((status === 403 || status === 503) && header('server').includes('cloudflare') && isHtmlMime(header('content-type'))) {
    return 'challenge'
  }
  return 'none'
}

/**
 * Whether a response is even a candidate for the content-level checks —
 * the suspicion gate. Cloudflare interstitials NEVER ship a plain 200 from
 * a non-Cloudflare origin: they are 403/429/503, or served from a Cloudflare
 * edge (`server: cloudflare`, `cf-ray`). Running the title/marker fallback
 * only on such responses means a normal article — whatever it quotes about
 * Cloudflare, in any language — can never be misread as a challenge. This is
 * the tiering the industry converges on: protocol signals first, content
 * markers only as a gated fallback.
 *
 * @param status - the response's HTTP status code.
 * @param headers - the response's headers (lowercased, as CDP browser serves).
 * @returns true when the content-level fallback may run.
 */
export function isChallengeCompatibleResponse(status: number, headers: Record<string, string>): boolean {
  if (status === 403 || status === 429 || status === 503) return true
  const header = (name: string): string => (headers[name] ?? '').trim().toLowerCase()
  return header('server').includes('cloudflare') || header('cf-ray') !== ''
}

/**
 * Classify a rendered document from its HTML: the localized interstitial
 * title family and the structural markers above say `challenge`; the
 * hard-block page says `blocked` (waiting cannot clear it — the caller
 * should fail immediately instead of burning its budget).
 *
 * @param html - the document HTML as `page.content()` returns it.
 * @returns the verdict for this HTML.
 */
export function classifyChallengeHtml(html: string): ChallengeVerdict {
  if (html.length === 0) return 'none'
  const title = titleOf(html)
  if (BLOCKED_TITLE_RE.test(title)) return 'blocked'
  const lowered = html.toLowerCase()
  if (lowered.includes(BLOCKED_BODY_PHRASE) && BLOCKED_BODY_MARKERS.some(marker => lowered.includes(marker))) return 'blocked'
  if (CHALLENGE_TITLE_RE.test(title)) return 'challenge'
  // Strip the passive JSD telemetry directory before the marker scan: its
  // URL embeds the `/cdn-cgi/challenge-platform/` prefix, so an unstripped
  // scan misreads every Bot-Management-protected normal page (a plain 200
  // with real content — e.g. openrouter.ai) as an interstitial, the wait
  // can then never confirm a clear, and the fetch dies with
  // WEB_FETCH_CHALLENGE despite the page having loaded fine.
  const withoutTelemetry = lowered.split(TELEMETRY_JSD_DIR).join('')
  const withoutCode = stripCodeSamples(withoutTelemetry)
  if (CHALLENGE_STRUCTURAL_MARKERS.some(marker => withoutCode.includes(marker))) return 'challenge'
  // Weak signals are counted, not searched: one alone is prose (a tutorial
  // quoting the interstitial), both together are the interstitial itself.
  if (countWeakSignals(withoutCode) >= WEAK_CHALLENGE_SIGNAL_COUNT) return 'challenge'
  // Crawlee's footer marker, as a two-class combo so prose quoting one class
  // alone stays clean.
  if (CHALLENGE_FOOTER_MARKERS.every(marker => withoutCode.includes(marker))) return 'challenge'
  return 'none'
}

/**
 * The in-page VERDICT probe: classify the LIVE document — `challenge`,
 * `blocked`, or `none` — exactly the way {@link classifyChallengeHtml}
 * classifies a serialized one, but with only the verdict string crossing CDP.
 * Without it every page behind a Cloudflare edge (a plain 200 carrying
 * `cf-ray`, i.e. most protected zones) would pay a full-document
 * serialization just to be told `none`. The checks that need the document
 * text (the hard-block phrase/markers and the marker family scans) run over
 * the DOM's own innerHTML inside the page.
 *
 * Every constant this classifier reads is baked in from the same single
 * source the Node-side function uses — title regexes, hard-block
 * phrase/markers, structural markers, the telemetry directory — and
 * `tests/challenge.spec.ts` pins the two to identical verdicts fixture by
 * fixture, so the mirror cannot drift silently.
 *
 * Callers must treat a result that is not one of the three verdict strings
 * as "probe unavailable" and fall back to the content round trip.
 */
export const CHALLENGE_DOM_VERDICT_PROBE = `(() => {
  const challengeTitle = new RegExp(${JSON.stringify(CHALLENGE_TITLE_RE.source)}, ${JSON.stringify(CHALLENGE_TITLE_RE.flags)})
  const blockedTitle = new RegExp(${JSON.stringify(BLOCKED_TITLE_RE.source)}, ${JSON.stringify(BLOCKED_TITLE_RE.flags)})
  const blockedPhrase = ${JSON.stringify(BLOCKED_BODY_PHRASE)}
  const blockedMarkers = ${JSON.stringify(BLOCKED_BODY_MARKERS)}
  const structuralMarkers = ${JSON.stringify(CHALLENGE_STRUCTURAL_MARKERS)}
  const weakSignals = ${JSON.stringify(CHALLENGE_WEAK_SIGNALS)}
  const weakSignalCount = ${JSON.stringify(WEAK_CHALLENGE_SIGNAL_COUNT)}
  const footerMarkers = ${JSON.stringify(CHALLENGE_FOOTER_MARKERS)}
  const telemetryDir = ${JSON.stringify(TELEMETRY_JSD_DIR)}
  const title = (document.title || '').trim()
  if (blockedTitle.test(title)) return 'blocked'

  // Fast live-DOM path: classify via cheap O(1)/targeted DOM queries without
  // serializing the entire documentElement.innerHTML (1-2MB on normal 200 pages
  // behind Cloudflare) or running full-document regexes. Falls back to the
  // innerHTML scan only on minimal DOM doubles (lacking querySelector /
  // getElementsByTagName) or the rare case where an executable script assigns
  // window._cf_chl_opt and needs weak-pair prose disambiguation.
  if (typeof document.querySelector === 'function' && typeof document.getElementsByTagName === 'function') {
    const isCodeEl = (el) => Boolean(el && typeof el.closest === 'function' && el.closest('code, pre'))
    const hasLiveMatch = (selector) => {
      if (typeof document.querySelectorAll === 'function') {
        const list = document.querySelectorAll(selector)
        for (let i = 0; i < list.length; i++) {
          if (!isCodeEl(list[i])) return true
        }
        return false
      }
      const el = document.querySelector(selector)
      return Boolean(el && !isCodeEl(el))
    }

    // 1. Hard-block body markers take precedence over challenge checks
    const hasBlockMarker = Boolean(document.querySelector(
      '.cf-headline, .cf-error-details, .cf-block-details, #cf-headline, #cf-error-details, #cf-block-details'
    ))
    if (hasBlockMarker) {
      const bodyText = (document.body ? (document.body.textContent || '') : '').toLowerCase()
      if (bodyText.includes(blockedPhrase)) return 'blocked'
    }

    // 2. Localized interstitial title
    if (challengeTitle.test(title)) return 'challenge'

    // 3. Structural challenge DOM element identities (outside <code>/<pre>)
    if (hasLiveMatch('#challenge-form, #challenge-running, #challenge-stage, #challenge-error-text, [name="cf-challenge" i], [id^="cf-chl-widget-" i]')) {
      return 'challenge'
    }

    // 4. Crawlee footer marker combo (both classes outside <code>/<pre>)
    if (hasLiveMatch('.ray-id') && hasLiveMatch('.footer-inner')) {
      return 'challenge'
    }

    // 5. Script tags: check non-telemetry challenge-platform URLs & window._cf_chl_opt
    const scripts = document.getElementsByTagName('script')
    let hasCfChlOpt = false
    for (let i = 0; i < scripts.length; i++) {
      const s = scripts[i]
      if (isCodeEl(s)) continue
      const src = (typeof s.getAttribute === 'function' ? (s.getAttribute('src') || '') : '').toLowerCase()
      if (src.includes('/cdn-cgi/challenge-platform/') && !src.includes(telemetryDir)) return 'challenge'
      const txt = s.textContent || ''
      if (txt.length === 0) continue
      if (txt.includes('challenge-platform') || txt.includes('CHALLENGE-PLATFORM')) {
        const loweredTxt = txt.toLowerCase()
        if (loweredTxt.split(telemetryDir).join('').includes('/cdn-cgi/challenge-platform/')) return 'challenge'
      }
      if (!hasCfChlOpt && (txt.includes('_cf_chl_opt') || txt.includes('_CF_CHL_OPT'))) {
        if (/window\\._cf_chl_opt\\s*=/i.test(txt)) hasCfChlOpt = true
      }
    }

    // 6. Non-script elements referencing /cdn-cgi/challenge-platform/ (e.g. iframe/link/form)
    if (typeof document.querySelectorAll === 'function') {
      const cfRefs = document.querySelectorAll('[src*="/cdn-cgi/challenge-platform/" i], [href*="/cdn-cgi/challenge-platform/" i], [action*="/cdn-cgi/challenge-platform/" i]')
      for (let i = 0; i < cfRefs.length; i++) {
        const el = cfRefs[i]
        if (isCodeEl(el)) continue
        const val = (
          (el.getAttribute('src') || '') + ' ' + (el.getAttribute('href') || '') + ' ' + (el.getAttribute('action') || '')
        ).toLowerCase()
        if (val.split(telemetryDir).join('').includes('/cdn-cgi/challenge-platform/')) return 'challenge'
      }
    }

    // 7. No block markers, no challenge title, no structural/footer/script markers,
    //    and no window._cf_chl_opt assignment -> guaranteed 'none' without serializing innerHTML.
    if (!hasCfChlOpt) return 'none'
  }

  const root = document.documentElement
  const html = (root ? root.innerHTML : '').toLowerCase()
  if (html.includes(blockedPhrase) && blockedMarkers.some(marker => html.includes(marker))) return 'blocked'
  if (challengeTitle.test(title)) return 'challenge'
  const withoutTelemetry = html.split(telemetryDir).join('')
  // Code samples are dropped before both the structural and weak scans so an
  // article quoting /cdn-cgi/challenge-platform/... or window._cf_chl_opt =
  // inside <code>/<pre> cannot trip either check.
  const withoutCode = withoutTelemetry.replace(/<(code|pre)\\b[^>]*>[\\s\\S]*?<\\/\\1>/gi, '')
  if (structuralMarkers.some(marker => withoutCode.includes(marker))) return 'challenge'
  let weakHits = 0
  for (const signal of weakSignals) {
    if (signal === 'window._cf_chl_opt'
      ? /window\\._cf_chl_opt\\s*=/.test(withoutCode)
      : withoutCode.includes(signal)) weakHits++
  }
  if (weakHits >= weakSignalCount) return 'challenge'
  if (footerMarkers.every(marker => withoutCode.includes(marker))) return 'challenge'
  return 'none'
})()`

/**
 * Boolean shorthand over {@link CHALLENGE_DOM_VERDICT_PROBE}: true while the
 * live document still classifies as a Cloudflare challenge or hard block.
 * Derived directly from the verdict probe so the two can never drift apart.
 */
export const CHALLENGE_DOM_PROBE = `((${CHALLENGE_DOM_VERDICT_PROBE}) !== 'none')`
