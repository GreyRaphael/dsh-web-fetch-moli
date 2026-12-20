#!/usr/bin/env python3
"""
Multi-run A/B benchmark comparison runner for Moli vs Chromium (and Moli
baseline vs candidate optimization runs) on Alibaba Cloud Bailian Model Market.

Uses zero-dependency native-CDP `benchmarks/bench_bailian.mjs` with isolated
process-group cleanup (never calls global `pkill`).
"""

import argparse
import datetime as dt
import json
import os
import pathlib
import signal
import statistics
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional


SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
BENCH_SCRIPT = SCRIPT_DIR / "bench_bailian.mjs"
PROTECTED_HISTORICAL_FILE = (SCRIPT_DIR / "bench_summary_comparison.json").resolve()

METRICS_TO_SUMMARIZE = [
    "overall_wall_clock_s",
    "total_with_startup_s",
    "startup_ms",
    "goto_ms",
    "react_mount_ms",
    "hydration_ms",
    "scroll_wall_clock_s",
    "scroll_rounds",
    "effective_rounds",
    "avg_round_ms",
    "avg_scroll_call_ms",
    "avg_wait_ms",
    "card_count",
    "peak_rss_mb",
    "main_vmhwm_mb",
]


def compute_stats(values: List[float]) -> Optional[Dict[str, Any]]:
    if not values:
        return None
    s = sorted(values)
    return {
        "n": len(s),
        "min": round(s[0], 3),
        "median": round(statistics.median(s), 3),
        "mean": round(statistics.mean(s), 3),
        "max": round(s[-1], 3),
    }


def summarize_target(runs: List[Dict[str, Any]]) -> Dict[str, Any]:
    summary: Dict[str, Any] = {"successful_runs": len(runs)}
    if runs:
        summary["binary"] = runs[0].get("binary")
        summary["binary_version"] = runs[0].get("binary_version")
        summary["engine"] = runs[0].get("engine")
    metrics_stats: Dict[str, Any] = {}
    for key in METRICS_TO_SUMMARIZE:
        vals = [float(r[key]) for r in runs if isinstance(r.get(key), (int, float))]
        st = compute_stats(vals)
        if st is not None:
            metrics_stats[key] = st
    summary["metrics"] = metrics_stats
    return summary


def run_single_bench(cmd: List[str], timeout_s: int = 180) -> Dict[str, Any]:
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=str(SCRIPT_DIR),
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout_s)
    except KeyboardInterrupt:
        proc.send_signal(signal.SIGINT)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        raise
    except subprocess.TimeoutExpired:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        raise RuntimeError(f"Benchmark timed out after {timeout_s}s: {' '.join(cmd)}")

    if proc.returncode != 0:
        raise RuntimeError(
            f"Benchmark exited with code {proc.returncode}\n"
            f"Command: {' '.join(cmd)}\n"
            f"Stderr:\n{stderr.strip()}\n"
            f"Stdout:\n{stdout.strip()}"
        )

    # Parse last non-empty JSON line from stdout
    lines = [ln.strip() for ln in stdout.splitlines() if ln.strip()]
    if not lines:
        raise RuntimeError(f"No JSON output from benchmark.\nStderr:\n{stderr.strip()}")
    try:
        return json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        raise RuntimeError(
            f"Failed to parse benchmark JSON: {exc}\nStdout:\n{stdout.strip()}\nStderr:\n{stderr.strip()}"
        ) from exc


def build_command(target: Dict[str, Any], args: argparse.Namespace) -> List[str]:
    cmd = ["node", str(BENCH_SCRIPT), "--engine", target["engine"], "--json"]
    if target["engine"] == "moli":
        if target.get("bin"):
            cmd.extend(["--moli-bin", target["bin"]])
        if args.moli_resource:
            cmd.append("--resource")
        if args.no_http_cache:
            cmd.append("--no-http-cache")
    elif target["engine"] == "chromium":
        if target.get("bin"):
            cmd.extend(["--chrome-bin", target["bin"]])

    if args.url:
        cmd.extend(["--url", args.url])
    if args.max_rounds is not None:
        cmd.extend(["--max-rounds", str(args.max_rounds)])
    if args.debounce_ms is not None:
        cmd.extend(["--debounce-ms", str(args.debounce_ms)])
    if args.round_timeout_ms is not None:
        cmd.extend(["--round-timeout-ms", str(args.round_timeout_ms)])
    if args.target_cards is not None:
        cmd.extend(["--target-cards", str(args.target_cards)])
    if args.scroll_block:
        cmd.extend(["--scroll-block", args.scroll_block])
    return cmd


def fmt_stat(st: Optional[Dict[str, Any]], unit: str = "", decimals: int = 2) -> str:
    if not st:
        return "-"
    return f"{st['median']:.{decimals}f}{unit} (mean {st['mean']:.{decimals}f}, {st['min']:.{decimals}f}..{st['max']:.{decimals}f})"


def print_summary_tables(
    target_order: List[str],
    summaries: Dict[str, Dict[str, Any]],
) -> None:
    print("\n" + "=" * 116)
    print("  BENCHMARK COMPARISON SUMMARY (median | min / mean / max)")
    print("=" * 116)
    header = (
        f"{'Target':<18} | {'Runs':>4} | {'Overall (s)':<26} | "
        f"{'Hydrate (ms)':<18} | {'Scroll (s)':<18} | {'Cards':>6} | {'Peak RSS':>10}"
    )
    print(header)
    print("-" * 116)

    for name in target_order:
        s = summaries[name]
        m = s.get("metrics", {})
        ov = m.get("overall_wall_clock_s")
        hy = m.get("hydration_ms")
        sc = m.get("scroll_wall_clock_s")
        ca = m.get("card_count")
        rs = m.get("peak_rss_mb")

        ov_s = f"{ov['median']:.2f} ({ov['min']:.2f}/{ov['mean']:.2f}/{ov['max']:.2f})" if ov else "-"
        hy_s = f"{hy['median']:.0f} ({hy['min']:.0f}..{hy['max']:.0f})" if hy else "-"
        sc_s = f"{sc['median']:.2f} ({sc['min']:.2f}..{sc['max']:.2f})" if sc else "-"
        ca_s = f"{ca['median']:.0f}" if ca else "-"
        rs_s = f"{rs['median']:.1f} MB" if rs else "-"

        print(
            f"{name:<18} | {s['successful_runs']:>4} | {ov_s:<26} | "
            f"{hy_s:<18} | {sc_s:<18} | {ca_s:>6} | {rs_s:>10}"
        )

    print("=" * 116)

    # Detailed per-metric min/median/mean/max
    print("\nDetailed Metrics (min / median / mean / max):")
    for name in target_order:
        s = summaries[name]
        m = s.get("metrics", {})
        ver = s.get("binary_version", "unknown")
        print(f"  [{name}] ({ver})")
        for key, label, unit, dec in [
            ("overall_wall_clock_s", "Overall wall clock", "s", 2),
            ("hydration_ms", "Hydration", "ms", 0),
            ("scroll_wall_clock_s", "Scroll wall clock", "s", 2),
            ("avg_round_ms", "Avg round", "ms", 0),
            ("scroll_rounds", "Scroll rounds", "", 1),
            ("card_count", "Cards loaded", "", 0),
            ("peak_rss_mb", "Peak RSS (group)", "MB", 1),
        ]:
            if key in m:
                print(f"    {label:<20}: {fmt_stat(m[key], unit, dec)}")

    # Pairwise comparisons
    pairs = []
    if "chromium" in summaries and "moli" in summaries:
        pairs.append(("moli", "chromium"))
    if "moli_baseline" in summaries and "moli" in summaries:
        pairs.append(("moli", "moli_baseline"))
    if "chromium" in summaries and "moli_baseline" in summaries:
        pairs.append(("moli_baseline", "chromium"))

    if pairs:
        print("\nPairwise Median Deltas (candidate vs reference; negative time/RSS = faster/leaner):")
        for cand, ref in pairs:
            cm = summaries[cand].get("metrics", {})
            rm = summaries[ref].get("metrics", {})
            print(f"  {cand} vs {ref}:")
            for key, label, unit, dec in [
                ("overall_wall_clock_s", "Overall wall clock", "s", 2),
                ("hydration_ms", "Hydration", "ms", 0),
                ("scroll_wall_clock_s", "Scroll wall clock", "s", 2),
                ("peak_rss_mb", "Peak RSS", "MB", 1),
            ]:
                if key in cm and key in rm and rm[key]["median"] > 0:
                    c_med = cm[key]["median"]
                    r_med = rm[key]["median"]
                    diff = c_med - r_med
                    pct = (diff / r_med) * 100.0
                    sign = "+" if diff >= 0 else ""
                    print(f"    {label:<20}: {c_med:.{dec}f}{unit} vs {r_med:.{dec}f}{unit} ({sign}{diff:.{dec}f}{unit}, {sign}{pct:.1f}%)")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Run multi-trial Bailian benchmarks comparing Chromium, Moli, and optional Moli baseline.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    p.add_argument("--runs", type=int, default=3, help="Measured runs per target")
    p.add_argument("--warmup", type=int, default=0, help="Warmup runs per target (excluded from stats)")
    p.add_argument("--engines", type=str, default=None,
                   help="Comma-separated targets from {chromium,moli_baseline,moli} (default: auto from flags)")
    p.add_argument("--no-chromium", action="store_true",
                   help="Skip Chromium (convenient for fast Moli A/B optimization)")
    p.add_argument("--moli-bin", type=str, default=None,
                   help="Candidate Moli binary path (defaults to MOLI_BIN / ~/.cache/moli/moli / PATH)")
    p.add_argument("--moli-baseline", type=str, default=None,
                   help="Optional baseline Moli binary path for A/B optimization comparison")
    p.add_argument("--chrome-bin", type=str, default=None,
                   help="Optional Chrome Headless Shell binary path (defaults to CHROME_BIN / ~/.cache/ms-playwright)")
    p.add_argument("--moli-resource", action="store_true",
                   help="Pass --resource (-r) to Moli")
    p.add_argument("--no-http-cache", action="store_true",
                   help="Pass --no-http-cache to Moli")
    p.add_argument("--interleave", action="store_true",
                   help="Interleave targets per iteration (R1 all targets, R2 all targets, ...) to reduce network drift")
    p.add_argument("--cooldown", type=float, default=1.0, help="Pause seconds between runs")
    p.add_argument("--url", type=str, default=None, help="Override target URL")
    p.add_argument("--scroll-block", type=str, default=None, choices=["end", "nearest"],
                   help="scrollIntoView block option")
    p.add_argument("--max-rounds", type=int, default=None, help="Max scroll rounds")
    p.add_argument("--debounce-ms", type=int, default=None, help="MutationObserver settle debounce ms")
    p.add_argument("--round-timeout-ms", type=int, default=None, help="Per-round wait timeout ms")
    p.add_argument("--target-cards", type=int, default=None,
                   help="Optional fixed card target (0 = auto-detect end of list)")
    p.add_argument("--output", type=str, default=str(SCRIPT_DIR / "bench_results.json"),
                   help="Output JSON file path (never overwrites benchmarks/bench_summary_comparison.json)")
    argv = sys.argv[1:]
    if argv and argv[0] == "--":
        argv = argv[1:]
    return p.parse_args(argv)


def resolve_explicit_bin(flag: str, raw_path: Optional[str]) -> Optional[str]:
    if not raw_path:
        return None
    resolved = pathlib.Path(raw_path).expanduser().resolve()
    if not resolved.is_file() or not os.access(resolved, os.X_OK):
        print(
            f"ERROR: {flag} is not an executable file: {raw_path} (resolved: {resolved})",
            file=sys.stderr,
        )
        sys.exit(2)
    return str(resolved)


def main() -> int:
    args = parse_args()

    out_path = pathlib.Path(args.output).expanduser().resolve()
    if out_path == PROTECTED_HISTORICAL_FILE:
        print(
            f"ERROR: Refusing to overwrite protected historical file {PROTECTED_HISTORICAL_FILE}. "
            f"Specify a different --output path (default: benchmarks/bench_results.json).",
            file=sys.stderr,
        )
        return 2

    if args.runs < 1:
        print("ERROR: --runs must be >= 1", file=sys.stderr)
        return 2

    # Resolve explicit binary overrides against caller CWD before spawning child in SCRIPT_DIR
    args.moli_bin = resolve_explicit_bin("--moli-bin", args.moli_bin)
    args.moli_baseline = resolve_explicit_bin("--moli-baseline", args.moli_baseline)
    args.chrome_bin = resolve_explicit_bin("--chrome-bin", args.chrome_bin)

    # Build target list
    available_targets: Dict[str, Dict[str, Any]] = {
        "chromium": {"name": "chromium", "engine": "chromium", "bin": args.chrome_bin},
        "moli": {"name": "moli", "engine": "moli", "bin": args.moli_bin},
    }
    if args.moli_baseline:
        available_targets["moli_baseline"] = {
            "name": "moli_baseline",
            "engine": "moli",
            "bin": args.moli_baseline,
        }

    if args.engines:
        target_order = [t.strip() for t in args.engines.split(",") if t.strip()]
        for t in target_order:
            if t not in available_targets:
                print(
                    f"ERROR: Unknown or unconfigured target '{t}'. "
                    f"Available: {', '.join(available_targets.keys())} "
                    f"(pass --moli-baseline <path> to enable moli_baseline).",
                    file=sys.stderr,
                )
                return 2
    else:
        target_order = []
        if not args.no_chromium:
            target_order.append("chromium")
        if args.moli_baseline:
            target_order.append("moli_baseline")
        target_order.append("moli")

    print(f"Targets: {', '.join(target_order)} | Runs: {args.runs} (warmup: {args.warmup}) | Interleave: {args.interleave}")

    results: Dict[str, List[Dict[str, Any]]] = {t: [] for t in target_order}
    errors: Dict[str, List[str]] = {t: [] for t in target_order}

    # Build execution schedule: list of (target_name, is_warmup, iter_idx, total_iters)
    schedule = []
    if args.interleave:
        for w in range(1, args.warmup + 1):
            for t in target_order:
                schedule.append((t, True, w, args.warmup))
        for r in range(1, args.runs + 1):
            for t in target_order:
                schedule.append((t, False, r, args.runs))
    else:
        for t in target_order:
            for w in range(1, args.warmup + 1):
                schedule.append((t, True, w, args.warmup))
            for r in range(1, args.runs + 1):
                schedule.append((t, False, r, args.runs))

    for step_idx, (tname, is_warmup, idx, total) in enumerate(schedule):
        target = available_targets[tname]
        cmd = build_command(target, args)
        phase = f"Warmup {idx}/{total}" if is_warmup else f"Run {idx}/{total}"
        print(f"--> [{tname}] {phase}...", flush=True)
        t0 = time.monotonic()
        try:
            res = run_single_bench(cmd)
            elapsed = time.monotonic() - t0
            print(
                f"    OK ({elapsed:.2f}s proc) | overall={res['overall_wall_clock_s']:.2f}s | "
                f"hydrate={res['hydration_ms']}ms | scroll={res['scroll_wall_clock_s']:.2f}s "
                f"({res['scroll_rounds']}r, avg {res['avg_round_ms']}ms) | "
                f"cards={res['card_count']} ({res['exhaustion_reason']}) | "
                f"rss={res['peak_rss_mb']:.1f}MB",
                flush=True,
            )
            if not is_warmup:
                results[tname].append(res)
        except Exception as exc:
            print(f"    FAILED: {exc}", file=sys.stderr, flush=True)
            if not is_warmup:
                errors[tname].append(str(exc))

        if step_idx + 1 < len(schedule) and args.cooldown > 0:
            time.sleep(args.cooldown)

    summaries = {t: summarize_target(results[t]) for t in target_order}
    print_summary_tables(target_order, summaries)

    payload = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "config": {
            "runs": args.runs,
            "warmup": args.warmup,
            "interleave": args.interleave,
            "targets": target_order,
            "moli_resource": args.moli_resource,
            "no_http_cache": args.no_http_cache,
            "url": args.url,
        },
        "summary": summaries,
        "runs": results,
        "errors": {k: v for k, v in errors.items() if v},
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)
        f.write("\n")
    print(f"\nResults saved to {out_path}")

    any_ok = any(len(results[t]) > 0 for t in target_order)
    return 0 if any_ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nInterrupted.", file=sys.stderr)
        sys.exit(130)
