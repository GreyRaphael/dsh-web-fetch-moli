# Headless Browser Benchmark Suite (Bailian Infinite Scroll)

Zero-dependency native-CDP benchmark and layout-profiling suite for evaluating **Moli** against **Chromium Headless Shell** (and comparing Moli baseline vs. candidate builds) on Alibaba Cloud Bailian Model Market (`https://bailian.console.aliyun.com/cn-beijing/model/market`).

- **Zero external packages**: uses Node.js built-in `WebSocket` and `fetch` + Python 3 stdlib only (no Playwright, no extra npm dependencies).
- **Safe process isolation**: allocates ephemeral loopback ports, creates fresh per-run temp cache/profile directories, tracks process-group peak RSS (`/proc`), and terminates only its own child process group on exit/SIGINT/SIGTERM (never runs global `pkill`).
- **Auto-detecting end-of-list**: uses W3C `scrollIntoView({ block: 'end' })` + in-page `MutationObserver` batch settle debounce and detects catalog exhaustion via sentinel unmount / no-growth rounds instead of hardcoding card count.
- **Local opt-in only**: excluded from the published npm tarball (`package.json#files`); for the end-to-end `MoliFetchProvider` + LinkeDOM/Readability/mdream Vitest benchmark, use `pnpm benchmark` (`tests/bailian-benchmark.spec.ts`).

## Files

| File | Purpose |
| --- | --- |
| `benchmarks/bench_bailian.mjs` | Single-engine Bailian infinite-scroll benchmark (`--engine moli` or `--engine chromium`) |
| `benchmarks/run_bench_comparison.py` | Multi-run A/B comparison runner (`min` / `median` / `mean` / `max` + pairwise deltas + JSON output) |
| `benchmarks/profile_layout.mjs` | Moli layout profiler (`MOLI_CPU_PROFILE=1`, `RUST_LOG=moli_cpu_profile=info`) with per-pass & stage summaries |
| `benchmarks/cdp_common.mjs` | Shared zero-dep native CDP client, binary discovery, process-group manager, and Bailian selectors |
| `benchmarks/bench_summary_comparison.json` | Preserved historical Sep 23, 2026 3×3 comparison snapshot (protected from overwrite) |

## Binary Auto-Detection

Binaries are discovered in order (first executable match wins):

- **Moli**: `--moli-bin <path>` → `$MOLI_BIN` → `$MOLI_PATH` → `~/.cache/moli/moli` → `moli` on `$PATH`
- **Chromium**: `--chrome-bin <path>` → `$CHROME_BIN` → `$CHROMIUM_BIN` → newest `chrome-headless-shell` under `~/.cache/ms-playwright/` → `chrome-headless-shell` / `chromium` / `google-chrome` on `$PATH`

## Usage

All commands below assume the repository root as the working directory.

### 1. Single-Engine Run

```bash
# Run Moli (default: -l, without -r)
pnpm bench:moli
# or: node benchmarks/bench_bailian.mjs --engine moli

# Run Moli with full resource loading (-l -r)
pnpm bench:moli --resource

# Run a custom Moli build
pnpm bench:moli --moli-bin /path/to/target/release/moli

# Run Chromium Headless Shell
pnpm bench:chromium
# or: node benchmarks/bench_bailian.mjs --engine chromium

# Machine-readable JSON output
node benchmarks/bench_bailian.mjs --engine moli --json
```

### 2. Multi-Run Comparison & Optimization A/B

Outputs default to `benchmarks/bench_results.json` (git-ignored; `run_bench_comparison.py` refuses to overwrite `benchmarks/bench_summary_comparison.json`).

```bash
# Standard 3-run Chromium vs Moli comparison
pnpm bench:compare --runs 3
# or: python3 benchmarks/run_bench_comparison.py --runs 3

# Interleaved 3-run comparison (reduces network latency drift across targets)
pnpm bench:compare --runs 3 --interleave

# 3-way optimization benchmark: Chromium vs Moli baseline vs Moli candidate
python3 benchmarks/run_bench_comparison.py \
  --runs 3 \
  --interleave \
  --moli-baseline /path/to/moli-baseline \
  --moli-bin /path/to/moli-candidate \
  --output benchmarks/bench_results.json

# Fast Moli-only A/B loop (skips Chromium, 1 warmup + 5 measured interleaved runs)
python3 benchmarks/run_bench_comparison.py \
  --no-chromium \
  --warmup 1 \
  --runs 5 \
  --interleave \
  --moli-baseline /path/to/moli-baseline \
  --moli-bin /path/to/moli-candidate
```

### 3. Moli Layout Profiling

```bash
# Profile Moli layout passes (box_tree / inline_preparation / numeric_layout + other CPU stages)
pnpm bench:profile
# or: node benchmarks/profile_layout.mjs

# Profile a custom Moli build with -r and save structured JSON report (git-ignored)
pnpm bench:profile \
  --moli-bin /path/to/target/release/moli \
  --resource \
  --json-out benchmarks/profile_report.json
```

## Notes

- **Metrics**: `overall_wall_clock_s` measures CDP connect through final batch completion (matching the Sep 2026 harness); `total_with_startup_s` includes process startup. `peak_rss_mb` tracks the peak sum of `VmRSS` across the spawned process group (including Chromium renderer/network subprocesses) alongside `main_vmhwm_mb`.
- **Live catalog drift**: Bailian's live model count changes over time (179 cards in Sep 2026; 135 cards as of Dec 2026). Both `benchmarks/bench_bailian.mjs` and `benchmarks/profile_layout.mjs` stop automatically once the load-more sentinel unmounts or card growth stops; pass `--target-cards <N>` only if you explicitly want a fixed cutoff.
