#!/usr/bin/env node
import fs from 'node:fs';
import {
  BAILIAN_STATE_EXPR,
  CdpClient,
  DEFAULT_BAILIAN_URL,
  TAIL_MODELS_EXPR,
  buildScrollExpr,
  buildWaitBatchExpr,
  getBinaryVersion,
  launchEngine,
  navigateDomContentLoaded,
  resolveChromeBin,
  resolveMoliBin,
  setupCdpPage,
  sleep,
} from './cdp_common.mjs';

function parseArgs(argv) {
  const opts = {
    engine: 'moli',
    moliBin: null,
    chromeBin: null,
    moliResource: false,
    noHttpCache: false,
    url: DEFAULT_BAILIAN_URL,
    viewport: { width: 1280, height: 800 },
    scrollBlock: 'end',
    maxRounds: 30,
    debounceMs: 150,
    roundTimeoutMs: 3500,
    staleRounds: 2,
    targetCards: 0,
    hydrateMinCards: 20,
    navTimeoutMs: 30000,
    networkLog: false,
    jsonOnly: false,
    jsonOut: null,
    quiet: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    switch (a) {
      case '--':
        break;
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
      case '--engine':
        opts.engine = next().toLowerCase();
        break;
      case '--moli-bin':
        opts.moliBin = next();
        break;
      case '--chrome-bin':
        opts.chromeBin = next();
        break;
      case '--resource':
      case '-r':
        opts.moliResource = true;
        break;
      case '--no-resource':
        opts.moliResource = false;
        break;
      case '--no-http-cache':
        opts.noHttpCache = true;
        break;
      case '--url':
        opts.url = next();
        break;
      case '--viewport': {
        const m = next().match(/^(\d+)x(\d+)$/i);
        if (!m) throw new Error('--viewport must be WxH (e.g. 1280x800)');
        opts.viewport = { width: Number(m[1]), height: Number(m[2]) };
        break;
      }
      case '--scroll-block':
        opts.scrollBlock = next();
        break;
      case '--max-rounds':
        opts.maxRounds = Number(next());
        break;
      case '--debounce-ms':
        opts.debounceMs = Number(next());
        break;
      case '--round-timeout-ms':
        opts.roundTimeoutMs = Number(next());
        break;
      case '--stale-rounds':
        opts.staleRounds = Number(next());
        break;
      case '--target-cards':
        opts.targetCards = Number(next());
        break;
      case '--hydrate-min-cards':
        opts.hydrateMinCards = Number(next());
        break;
      case '--nav-timeout-ms':
        opts.navTimeoutMs = Number(next());
        break;
      case '--network-log':
        opts.networkLog = true;
        break;
      case '--json':
        opts.jsonOnly = true;
        break;
      case '--json-out':
        opts.jsonOut = next();
        break;
      case '--quiet':
        opts.quiet = true;
        break;
      default:
        throw new Error(`Unknown argument: ${a} (use --help)`);
    }
  }

  if (opts.engine !== 'moli' && opts.engine !== 'chromium') {
    throw new Error(`--engine must be "moli" or "chromium" (got "${opts.engine}")`);
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node benchmarks/bench_bailian.mjs [options]
       pnpm bench:moli [options]
       pnpm bench:chromium [options]

Zero-dependency native-CDP infinite-scroll benchmark for Bailian Model Market.

Options:
  --engine <moli|chromium>   Target browser engine (default: moli)
  --moli-bin <path>          Explicit Moli binary (env: MOLI_BIN / MOLI_PATH)
  --chrome-bin <path>        Explicit Chrome Headless Shell binary (env: CHROME_BIN)
  --resource, -r             Pass -r to Moli (fetch images/fonts/media; default: off)
  --no-http-cache            Pass --no-http-cache to Moli (default: fresh temp cache dir)
  --url <url>                Target URL (default: Bailian Model Market)
  --viewport <WxH>           Viewport size (default: 1280x800)
  --scroll-block <end|nearest> scrollIntoView block option (default: end)
  --max-rounds <N>           Max scroll rounds (default: 30)
  --debounce-ms <N>          MutationObserver batch settle debounce ms (default: 150)
  --round-timeout-ms <N>     Per-round safety wait timeout ms (default: 3500)
  --stale-rounds <N>         Consecutive unchanged rounds to confirm exhaustion (default: 2)
  --target-cards <N>         Optional fixed card target (0 = auto-detect end of list)
  --hydrate-min-cards <N>    Initial hydration card threshold (default: 20)
  --nav-timeout-ms <N>       Navigation timeout ms (default: 30000)
  --network-log              Log matching API responses over CDP
  --json                     Emit only final JSON summary to stdout
  --json-out <file>          Write JSON summary to file
  --quiet                    Minimal human output
  -h, --help                 Show this help`);
}

async function runBenchmark(opts) {
  const log = (...args) => {
    if (!opts.jsonOnly && !opts.quiet) console.log(...args);
  };
  const warn = (...args) => {
    if (!opts.jsonOnly) console.warn(...args);
  };

  const bin = opts.engine === 'moli'
    ? resolveMoliBin(opts.moliBin)
    : resolveChromeBin(opts.chromeBin);
  const binVersion = getBinaryVersion(bin);

  log(`[1/4] Launching ${opts.engine} (${binVersion}) from ${bin}${opts.engine === 'moli' ? (opts.moliResource ? ' [-l -r]' : ' [-l]') : ''}...`);

  const handle = await launchEngine({
    engine: opts.engine,
    bin,
    viewport: opts.viewport,
    moliResource: opts.moliResource,
    noHttpCache: opts.noHttpCache,
    onStderrLine: (line) => {
      if (
        opts.engine === 'moli' &&
        (line.includes('ERROR') || line.includes('panic') ||
          line.includes('[FAST_LAYOUT]') || line.includes('[FAST_INTERSECTION]') ||
          line.includes('[OBSERVABLE_SCROLL]'))
      ) {
        warn(`[moli] ${line}`);
      }
    },
  });

  const cdp = new CdpClient(handle.pageWsUrl);
  const runT0 = Date.now();
  let apiResponses = 0;

  try {
    log(`[2/4] Connecting native CDP WebSocket on 127.0.0.1:${handle.port} (startup ${handle.startupMs}ms)...`);
    await cdp.connect();
    await setupCdpPage(cdp, {
      viewport: opts.viewport,
      bypassCsp: true,
      network: true,
    });

    cdp.on('Network.responseReceived', (params) => {
      const url = params?.response?.url || '';
      const status = params?.response?.status ?? 0;
      if (url.includes('listFoundationModels') || url.includes('api.json') || url.includes('model/market')) {
        apiResponses++;
        if (opts.networkLog) {
          log(`[NET +${Date.now() - runT0}ms] ${url.split('?')[0]} (${status})`);
        }
      }
    });

    log(`[3/4] Navigating to ${opts.url}...`);
    const navT0 = Date.now();
    await navigateDomContentLoaded(cdp, opts.url, opts.navTimeoutMs);
    const gotoMs = Date.now() - navT0;
    log(`[Phase] Page.navigate (domcontentloaded) took ${gotoMs}ms`);

    // Wait for initial React hydration (50ms polling)
    const hydrateT0 = Date.now();
    let initialState = { cards: 0, hasSentinel: false, scrollTop: -1, scrollHeight: 0, clientHeight: 0 };
    for (let i = 0; i < 300; i++) {
      const st = await cdp.evaluate(BAILIAN_STATE_EXPR, { awaitPromise: false }).catch(() => null);
      if (st && st.cards >= opts.hydrateMinCards) {
        initialState = st;
        break;
      }
      if (st) initialState = st;
      await sleep(50);
    }
    const reactMountMs = Date.now() - hydrateT0;
    const hydrationMs = Date.now() - navT0;
    log(`Initial card count: ${initialState.cards} (hydration took ${hydrationMs}ms: goto=${gotoMs}ms, reactMount=${reactMountMs}ms)`);

    if (initialState.cards === 0) {
      throw new Error('Zero cards rendered after hydration timeout (possible network/anti-bot block or selector drift)');
    }

    // Wait for main scroller layout readiness
    const scrollerT0 = Date.now();
    let scrollerHeight = initialState.scrollHeight;
    if (scrollerHeight <= 1500) {
      for (let i = 0; i < 40; i++) {
        const st = await cdp.evaluate(BAILIAN_STATE_EXPR, { awaitPromise: false }).catch(() => null);
        if (st && st.scrollHeight > 1500) {
          scrollerHeight = st.scrollHeight;
          break;
        }
        await sleep(100);
      }
    }
    const scrollerReadyMs = Date.now() - scrollerT0;
    log(`Scroller ready: scrollHeight=${scrollerHeight} (${scrollerReadyMs}ms)`);

    log(`\n[4/4] Starting infinite-scroll loop (block='${opts.scrollBlock}', debounce=${opts.debounceMs}ms, target=${opts.targetCards || 'auto-exhaust'})...`);
    let count = initialState.cards;
    let everHadSentinel = initialState.hasSentinel;
    let unchangedRounds = 0;
    let exhausted = false;
    let exhaustionReason = 'max_rounds';

    const scrollWallT0 = Date.now();
    let totalScrollElapsedMs = 0;
    const rounds = [];

    for (let round = 1; round <= opts.maxRounds; round++) {
      const roundT0 = Date.now();
      const prevCount = count;

      const tScroll0 = Date.now();
      const scrollRes = await cdp.evaluate(buildScrollExpr(opts.scrollBlock), { awaitPromise: false });
      const scrollMs = Date.now() - tScroll0;

      if (scrollRes?.hasSentinel) everHadSentinel = true;

      const tWait0 = Date.now();
      const waitRes = await cdp.evaluate(
        buildWaitBatchExpr({
          prevCount,
          targetCards: opts.targetCards,
          debounceMs: opts.debounceMs,
          timeoutMs: opts.roundTimeoutMs,
        }),
        { awaitPromise: true, timeoutMs: opts.roundTimeoutMs + 10000 }
      );
      const waitMs = Date.now() - tWait0;

      if (waitRes?.hasSentinel) everHadSentinel = true;
      const nextCount = typeof waitRes?.count === 'number' ? waitRes.count : count;
      const delta = nextCount - prevCount;
      count = nextCount;

      const elapsedMs = Date.now() - roundT0;
      totalScrollElapsedMs += elapsedMs;

      rounds.push({
        round,
        count,
        delta,
        elapsed_ms: elapsedMs,
        scroll_ms: scrollMs,
        wait_ms: waitMs,
        has_sentinel: Boolean(waitRes?.hasSentinel),
        timed_out: Boolean(waitRes?.timedOut),
        scroll_before: scrollRes?.before ?? -1,
        scroll_after: scrollRes?.after ?? -1,
      });

      log(
        `Round ${String(round).padStart(2)}: cards=${count} (+${delta}), ` +
        `sentinel=${Boolean(waitRes?.hasSentinel)}, scroll=${scrollRes?.before}->${scrollRes?.after}, ` +
        `took ${elapsedMs}ms (scroll: ${scrollMs}ms, wait: ${waitMs}ms)`
      );

      if (opts.targetCards > 0 && count >= opts.targetCards) {
        exhausted = true;
        exhaustionReason = `reached_target_${opts.targetCards}`;
        break;
      }

      if (delta > 0) {
        unchangedRounds = 0;
        // If sentinel existed before and is now gone right after this batch settled,
        // React unmounted the load-more sentinel because the catalog reached its end.
        if (everHadSentinel && !waitRes?.hasSentinel) {
          exhausted = true;
          exhaustionReason = 'sentinel_unmounted_after_batch';
          break;
        }
      } else {
        unchangedRounds++;
        if (everHadSentinel && !waitRes?.hasSentinel) {
          exhausted = true;
          exhaustionReason = 'sentinel_unmounted';
          break;
        }
        if (unchangedRounds >= opts.staleRounds) {
          exhausted = true;
          exhaustionReason = `no_growth_${opts.staleRounds}_rounds`;
          break;
        }
      }
    }

    const scrollWallClockMs = Date.now() - scrollWallT0;
    const overallWallClockMs = Date.now() - runT0;
    const totalWithStartupMs = overallWallClockMs + handle.startupMs;

    const tailModels = await cdp.evaluate(TAIL_MODELS_EXPR, { awaitPromise: false }).catch(() => []);
    const mem = handle.getMemoryStats();

    const effectiveRounds = rounds.filter(r => r.delta > 0).length;
    const totalRounds = rounds.length;
    const avgRoundMs = totalRounds > 0 ? Math.round(totalScrollElapsedMs / totalRounds) : 0;
    const avgScrollMs = totalRounds > 0
      ? Number((rounds.reduce((s, r) => s + r.scroll_ms, 0) / totalRounds).toFixed(1))
      : 0;
    const avgWaitMs = totalRounds > 0
      ? Number((rounds.reduce((s, r) => s + r.wait_ms, 0) / totalRounds).toFixed(1))
      : 0;

    const result = {
      engine: opts.engine,
      binary: bin,
      binary_version: binVersion,
      moli_resource: opts.engine === 'moli' ? opts.moliResource : null,
      timestamp: new Date().toISOString(),
      url: opts.url,
      viewport: opts.viewport,
      startup_ms: handle.startupMs,
      goto_ms: gotoMs,
      react_mount_ms: reactMountMs,
      hydration_ms: hydrationMs,
      scroller_ready_ms: scrollerReadyMs,
      initial_cards: initialState.cards,
      card_count: count,
      exhausted,
      exhaustion_reason: exhaustionReason,
      scroll_rounds: totalRounds,
      effective_rounds: effectiveRounds,
      scroll_elapsed_s: Number((totalScrollElapsedMs / 1000).toFixed(3)),
      scroll_wall_clock_s: Number((scrollWallClockMs / 1000).toFixed(3)),
      avg_round_ms: avgRoundMs,
      avg_scroll_call_ms: avgScrollMs,
      avg_wait_ms: avgWaitMs,
      overall_wall_clock_s: Number((overallWallClockMs / 1000).toFixed(3)),
      total_with_startup_s: Number((totalWithStartupMs / 1000).toFixed(3)),
      peak_rss_mb: mem.peak_rss_mb,
      main_vmhwm_mb: mem.main_vmhwm_mb,
      api_responses: apiResponses,
      moli_debug_counters: opts.engine === 'moli' ? { ...handle.debugCounters } : null,
      tail_models: Array.isArray(tailModels) ? tailModels : [],
      rounds,
    };

    if (!opts.jsonOnly) {
      console.log(`\n=== [${opts.engine.toUpperCase()} BENCHMARK RESULT] ===`);
      console.log(`Cards: ${result.initial_cards} -> ${result.card_count} (exhausted=${result.exhausted}, reason=${result.exhaustion_reason})`);
      console.log(`Hydration: ${result.hydration_ms}ms (goto=${result.goto_ms}ms, reactMount=${result.react_mount_ms}ms, scroller=${result.scroller_ready_ms}ms)`);
      console.log(`Scroll: ${result.scroll_wall_clock_s.toFixed(2)}s across ${result.scroll_rounds} rounds (${result.effective_rounds} loaded data, avg ${result.avg_round_ms}ms/round, scrollCall=${result.avg_scroll_call_ms}ms, wait=${result.avg_wait_ms}ms)`);
      console.log(`Overall wall clock: ${result.overall_wall_clock_s.toFixed(2)}s (with startup: ${result.total_with_startup_s.toFixed(2)}s)`);
      console.log(`Peak RSS: ${result.peak_rss_mb.toFixed(1)} MB (main VmHWM: ${result.main_vmhwm_mb.toFixed(1)} MB)`);
      if (result.moli_debug_counters) {
        console.log(`Moli counters: ${JSON.stringify(result.moli_debug_counters)}`);
      }
      console.log(`Tail models: ${JSON.stringify(result.tail_models)}`);
    } else {
      console.log(JSON.stringify(result));
    }

    if (opts.jsonOut) {
      fs.writeFileSync(opts.jsonOut, JSON.stringify(result, null, 2) + '\n', 'utf8');
    }

    return result;
  } finally {
    cdp.close();
    await handle.cleanup();
  }
}

const opts = parseArgs(process.argv.slice(2));
runBenchmark(opts).catch((err) => {
  console.error(`[bench_bailian] Error:`, err?.stack || err?.message || err);
  process.exit(1);
});
