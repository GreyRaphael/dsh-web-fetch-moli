#!/usr/bin/env node
import fs from 'node:fs';
import {
  BAILIAN_STATE_EXPR,
  CdpClient,
  DEFAULT_BAILIAN_URL,
  buildScrollExpr,
  buildWaitBatchExpr,
  getBinaryVersion,
  launchEngine,
  navigateDomContentLoaded,
  resolveMoliBin,
  setupCdpPage,
  sleep,
} from './cdp_common.mjs';

function parseArgs(argv) {
  const opts = {
    moliBin: null,
    moliResource: false,
    noHttpCache: false,
    url: DEFAULT_BAILIAN_URL,
    viewport: { width: 1280, height: 800 },
    scrollBlock: 'end',
    maxRounds: 25,
    debounceMs: 150,
    roundTimeoutMs: 3500,
    staleRounds: 2,
    targetCards: 0,
    hydrateMinCards: 20,
    rustLog: 'moli_cpu_profile=info',
    jsonOut: null,
    showRawStages: false,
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
      case '--moli-bin':
        opts.moliBin = next();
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
      case '--target-cards':
        opts.targetCards = Number(next());
        break;
      case '--rust-log':
        opts.rustLog = next();
        break;
      case '--show-raw-stages':
        opts.showRawStages = true;
        break;
      case '--json-out':
        opts.jsonOut = next();
        break;
      default:
        throw new Error(`Unknown argument: ${a} (use --help)`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node benchmarks/profile_layout.mjs [options]
       pnpm bench:profile [options]

Profile Moli layout passes (MOLI_CPU_PROFILE=1, RUST_LOG=moli_cpu_profile=info)
on Bailian Model Market infinite scroll using zero-dependency native CDP.

Options:
  --moli-bin <path>            Explicit Moli binary (env: MOLI_BIN / MOLI_PATH)
  --resource, -r               Pass -r to Moli (default: off)
  --no-http-cache              Pass --no-http-cache to Moli
  --url <url>                  Target URL (default: Bailian Model Market)
  --scroll-block <end|nearest> scrollIntoView block option (default: end)
  --max-rounds <N>             Max scroll rounds (default: 25)
  --debounce-ms <N>            Batch settle debounce ms (default: 150)
  --round-timeout-ms <N>       Per-round wait timeout ms (default: 3500)
  --target-cards <N>           Optional card target (0 = auto-detect end of list)
  --rust-log <spec>            RUST_LOG filter (default: moli_cpu_profile=info)
  --show-raw-stages            Also print non-layout_pass moli_cpu_profile lines
  --json-out <file>            Write structured profile report JSON to file
  -h, --help                   Show this help`);
}

function stats(values) {
  if (values.length === 0) return { count: 0, sum: 0, min: 0, median: 0, mean: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    count: sorted.length,
    sum: Number(sum.toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    median: Number(median.toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function parseNumField(line, key) {
  const m = line.match(new RegExp(`${key}=([0-9]+)`));
  return m ? Number(m[1]) : null;
}

function parseStrField(line, key) {
  const m = line.match(new RegExp(`${key}=(?:"([^"]+)"|([^\\s]+))`));
  return m ? (m[1] ?? m[2]) : null;
}

function parseLayoutPassLine(line) {
  const totalUs = parseNumField(line, 'total_us');
  if (totalUs === null) return null;

  return {
    stage: parseStrField(line, 'stage') || 'layout_pass',
    reason: parseStrField(line, 'reason') || 'unknown',
    total_ms: totalUs / 1000,
    box_tree_ms: (parseNumField(line, 'box_tree_us') ?? 0) / 1000,
    inline_preparation_ms: (parseNumField(line, 'inline_preparation_us') ?? 0) / 1000,
    numeric_layout_ms: (parseNumField(line, 'numeric_layout_us') ?? 0) / 1000,
    box_count: parseNumField(line, 'box_count') ?? 0,
  };
}

function parsePreResolveLine(line) {
  const totalUs = parseNumField(line, 'total_us');
  if (totalUs === null) return null;
  const visited = parseNumField(line, 'visited') ?? 0;
  const resolvedCount = parseNumField(line, 'resolved_count') ?? 0;
  const sharedHits = parseNumField(line, 'shared_hits') ?? 0;
  const skippedCount = parseNumField(line, 'skipped_count') ?? 0;
  const hitRatePct = resolvedCount > 0 ? Number(((sharedHits / resolvedCount) * 100).toFixed(1)) : 0;

  return {
    document: parseNumField(line, 'document'),
    visited,
    resolved_count: resolvedCount,
    shared_hits: sharedHits,
    skipped_count: skippedCount,
    hit_rate_pct: hitRatePct,
    total_ms: Number((totalUs / 1000).toFixed(2)),
  };
}

async function runProfile(opts) {
  const bin = resolveMoliBin(opts.moliBin);
  const binVersion = getBinaryVersion(bin);
  const layoutPasses = [];
  const preResolvePasses = [];
  const otherStages = new Map();

  console.log(`Profiling Moli (${binVersion}) at ${bin}${opts.moliResource ? ' [-l -r]' : ' [-l]'}`);
  console.log(`Env: MOLI_CPU_PROFILE=1 RUST_LOG=${opts.rustLog}\n`);

  const handle = await launchEngine({
    engine: 'moli',
    bin,
    viewport: opts.viewport,
    moliResource: opts.moliResource,
    noHttpCache: opts.noHttpCache,
    extraEnv: {
      MOLI_CPU_PROFILE: '1',
      RUST_LOG: opts.rustLog,
      NO_COLOR: '1',
    },
    onStderrLine: (line) => {
      if (line.includes('stage="layout_pass"') && line.includes('total_us=')) {
        const p = parseLayoutPassLine(line);
        if (p) {
          layoutPasses.push(p);
          console.log(
            `  [Pass #${String(layoutPasses.length).padStart(2)} ${p.reason}] ` +
            `total: ${p.total_ms.toFixed(1)}ms ` +
            `(box_tree: ${p.box_tree_ms.toFixed(1)}ms, inline: ${p.inline_preparation_ms.toFixed(1)}ms, ` +
            `taffy: ${p.numeric_layout_ms.toFixed(1)}ms, boxes: ${p.box_count})`
          );
        }
        return;
      }
      if (line.includes('stage="layout_pre_resolve_styles"') && line.includes('total_us=')) {
        const pr = parsePreResolveLine(line);
        if (pr) {
          preResolvePasses.push(pr);
          if (opts.showRawStages) {
            console.log(
              `  [pre_resolve #${String(preResolvePasses.length).padStart(2)}] ` +
              `visited=${pr.visited}, resolved=${pr.resolved_count}, ` +
              `shared_hits=${pr.shared_hits} (${pr.hit_rate_pct.toFixed(1)}%), ` +
              `skipped=${pr.skipped_count}, total=${pr.total_ms.toFixed(1)}ms`
            );
          }
        }
      }
      if (line.includes('stage="')) {
        const sm = line.match(/stage="([^"]+)"/);
        const tm = line.match(/(?:total_us|elapsed_us|duration_us|primary_read_us)=([0-9]+)/);
        const stage = sm ? sm[1] : 'other';
        const ms = tm ? Number(tm[1]) / 1000 : 0;
        const cur = otherStages.get(stage) || { count: 0, total_ms: 0 };
        cur.count++;
        cur.total_ms += ms;
        otherStages.set(stage, cur);
        if (opts.showRawStages) {
          console.log(`  [stage:${stage}] ${line}`);
        }
      }
    },
  });

  const cdp = new CdpClient(handle.pageWsUrl);
  const runT0 = Date.now();

  try {
    await cdp.connect();
    await setupCdpPage(cdp, { viewport: opts.viewport, bypassCsp: true, network: false });
    await navigateDomContentLoaded(cdp, opts.url, 30000);

    let state = { cards: 0, hasSentinel: false, scrollHeight: 0 };
    for (let i = 0; i < 300; i++) {
      const st = await cdp.evaluate(BAILIAN_STATE_EXPR, { awaitPromise: false }).catch(() => null);
      if (st && st.cards >= opts.hydrateMinCards) {
        state = st;
        break;
      }
      if (st) state = st;
      await sleep(50);
    }
    console.log(`\nInitial cards: ${state.cards}, scrollHeight=${state.scrollHeight}\n`);

    let cards = state.cards;
    let everHadSentinel = state.hasSentinel;
    let unchangedRounds = 0;
    let exhaustionReason = 'max_rounds';

    for (let round = 1; round <= opts.maxRounds; round++) {
      const t0 = Date.now();
      const prev = cards;
      const passesBefore = layoutPasses.length;

      const scrollRes = await cdp.evaluate(buildScrollExpr(opts.scrollBlock), { awaitPromise: false });
      if (scrollRes?.hasSentinel) everHadSentinel = true;

      const waitRes = await cdp.evaluate(
        buildWaitBatchExpr({
          prevCount: prev,
          targetCards: opts.targetCards,
          debounceMs: opts.debounceMs,
          timeoutMs: opts.roundTimeoutMs,
        }),
        { awaitPromise: true, timeoutMs: opts.roundTimeoutMs + 10000 }
      );
      if (waitRes?.hasSentinel) everHadSentinel = true;

      cards = typeof waitRes?.count === 'number' ? waitRes.count : cards;
      const delta = cards - prev;
      const passesInRound = layoutPasses.length - passesBefore;
      console.log(`=== Round ${round}: cards=${cards} (+${delta}), layout_passes=${passesInRound}, took ${Date.now() - t0}ms ===\n`);

      if (opts.targetCards > 0 && cards >= opts.targetCards) {
        exhaustionReason = `reached_target_${opts.targetCards}`;
        break;
      }
      if (delta > 0) {
        unchangedRounds = 0;
        if (everHadSentinel && !waitRes?.hasSentinel) {
          exhaustionReason = 'sentinel_unmounted_after_batch';
          break;
        }
      } else {
        unchangedRounds++;
        if (everHadSentinel && !waitRes?.hasSentinel) {
          exhaustionReason = 'sentinel_unmounted';
          break;
        }
        if (unchangedRounds >= opts.staleRounds) {
          exhaustionReason = `no_growth_${opts.staleRounds}_rounds`;
          break;
        }
      }
    }

    const totalWallS = Number(((Date.now() - runT0) / 1000).toFixed(3));
    const mem = handle.getMemoryStats();

    const totalStats = stats(layoutPasses.map(p => p.total_ms));
    const boxTreeStats = stats(layoutPasses.map(p => p.box_tree_ms));
    const inlineStats = stats(layoutPasses.map(p => p.inline_preparation_ms));
    const numericStats = stats(layoutPasses.map(p => p.numeric_layout_ms));
    const maxBoxes = layoutPasses.reduce((m, p) => Math.max(m, p.box_count), 0);

    const byReason = {};
    for (const p of layoutPasses) {
      if (!byReason[p.reason]) byReason[p.reason] = [];
      byReason[p.reason].push(p.total_ms);
    }
    const reasonSummary = Object.fromEntries(
      Object.entries(byReason).map(([k, arr]) => [k, stats(arr)])
    );

    const preResolveTotalMs = stats(preResolvePasses.map(p => p.total_ms));
    const preResolveVisitedSum = preResolvePasses.reduce((s, p) => s + p.visited, 0);
    const preResolveResolvedSum = preResolvePasses.reduce((s, p) => s + p.resolved_count, 0);
    const preResolveSharedHitsSum = preResolvePasses.reduce((s, p) => s + p.shared_hits, 0);
    const preResolveSkippedSum = preResolvePasses.reduce((s, p) => s + p.skipped_count, 0);
    const preResolveHitRatePct = preResolveResolvedSum > 0
      ? Number(((preResolveSharedHitsSum / preResolveResolvedSum) * 100).toFixed(1))
      : 0;
    const preResolvePeak = preResolvePasses.reduce(
      (best, p) => (!best || p.resolved_count > best.resolved_count ? p : best),
      null
    );
    const combinedLayoutAndPreResolveMs = Number((totalStats.sum + preResolveTotalMs.sum).toFixed(2));
    const preResolveSummary = {
      total_ms: preResolveTotalMs,
      visited_sum: preResolveVisitedSum,
      resolved_sum: preResolveResolvedSum,
      shared_hits_sum: preResolveSharedHitsSum,
      skipped_sum: preResolveSkippedSum,
      weighted_hit_rate_pct: preResolveHitRatePct,
      peak_resolved_pass: preResolvePeak,
    };

    const otherStagesSummary = Object.fromEntries(
      [...otherStages.entries()].map(([k, v]) => [k, { count: v.count, total_ms: Number(v.total_ms.toFixed(2)) }])
    );

    console.log('================ LAYOUT PROFILE SUMMARY ================');
    console.log(`Cards: ${cards} (${exhaustionReason}) | Wall: ${totalWallS}s | Peak RSS: ${mem.peak_rss_mb} MB`);
    if (layoutPasses.length > 0) {
      console.log(`Layout passes: ${totalStats.count} | Sum: ${totalStats.sum}ms | Min/Med/Mean/Max: ${totalStats.min}/${totalStats.median}/${totalStats.mean}/${totalStats.max}ms | Max boxes: ${maxBoxes}`);
      console.log(`  box_tree sum:          ${boxTreeStats.sum}ms (mean ${boxTreeStats.mean}ms, max ${boxTreeStats.max}ms)`);
      console.log(`  inline_preparation sum: ${inlineStats.sum}ms (mean ${inlineStats.mean}ms, max ${inlineStats.max}ms)`);
      console.log(`  numeric_layout sum:    ${numericStats.sum}ms (mean ${numericStats.mean}ms, max ${numericStats.max}ms)`);
      for (const [reason, st] of Object.entries(reasonSummary)) {
        console.log(`  reason=${reason}: count=${st.count}, sum=${st.sum}ms, mean=${st.mean}ms, max=${st.max}ms`);
      }
    } else {
      console.log('No stage="layout_pass" lines emitted by this Moli binary (ensure binary includes moli_cpu_profile instrumentation).');
    }
    if (preResolvePasses.length > 0) {
      console.log(
        `layout_pre_resolve_styles: count=${preResolveTotalMs.count} | Sum: ${preResolveTotalMs.sum}ms ` +
        `| Max: ${preResolveTotalMs.max}ms | layout_pass+pre_resolve: ${combinedLayoutAndPreResolveMs}ms`
      );
      console.log(
        `  StyleSharingCache: shared_hits=${preResolveSharedHitsSum}/${preResolveResolvedSum} ` +
        `(${preResolveHitRatePct.toFixed(1)}%), skipped=${preResolveSkippedSum}`
      );
      if (preResolvePeak) {
        console.log(
          `  Peak pass: visited=${preResolvePeak.visited}, resolved=${preResolvePeak.resolved_count}, ` +
          `shared_hits=${preResolvePeak.shared_hits} (${preResolvePeak.hit_rate_pct.toFixed(1)}%), ` +
          `skipped=${preResolvePeak.skipped_count}, total=${preResolvePeak.total_ms}ms`
        );
      }
      const tail = preResolvePasses.slice(-6);
      console.log('  Tail passes:');
      for (const pr of tail) {
        console.log(
          `    visited=${pr.visited} resolved=${pr.resolved_count} skipped=${pr.skipped_count} ` +
          `shared_hits=${pr.shared_hits} (${pr.hit_rate_pct.toFixed(1)}%) total=${pr.total_ms}ms`
        );
      }
    }
    if (otherStages.size > 0) {
      console.log('Other moli_cpu_profile stages:');
      for (const [stage, info] of Object.entries(otherStagesSummary)) {
        console.log(`  ${stage}: count=${info.count}, sum=${info.total_ms}ms`);
      }
    }
    console.log('========================================================');

    const report = {
      binary: bin,
      binary_version: binVersion,
      moli_resource: opts.moliResource,
      timestamp: new Date().toISOString(),
      url: opts.url,
      cards,
      exhaustion_reason: exhaustionReason,
      wall_clock_s: totalWallS,
      peak_rss_mb: mem.peak_rss_mb,
      combined_layout_and_pre_resolve_ms: combinedLayoutAndPreResolveMs,
      layout_pass_summary: {
        total_ms: totalStats,
        box_tree_ms: boxTreeStats,
        inline_preparation_ms: inlineStats,
        numeric_layout_ms: numericStats,
        max_box_count: maxBoxes,
        by_reason: reasonSummary,
      },
      pre_resolve_summary: preResolveSummary,
      pre_resolve_passes: preResolvePasses,
      other_stages: otherStagesSummary,
      passes: layoutPasses,
    };

    if (opts.jsonOut) {
      fs.writeFileSync(opts.jsonOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(`Profile report saved to ${opts.jsonOut}`);
    }
  } finally {
    cdp.close();
    await handle.cleanup();
  }
}

const opts = parseArgs(process.argv.slice(2));
runProfile(opts).catch((err) => {
  console.error('[profile_layout] Error:', err?.stack || err?.message || err);
  process.exit(1);
});
