## [0.10.2]

## 主要更新

### 1. 排版剖析脚本增强
- **补充 `layout_pre_resolve_styles` 剖析输出（`31506c0`）**：
  - `benchmarks/profile_layout.mjs`：抽取共享字段解析辅助函数 `parseNumField` / `parseStrField`，新增 `parsePreResolveLine` 解析 Moli 输出的 `stage="layout_pre_resolve_styles"` 日志行。
  - 新增 `StyleSharingCache` 命中率汇总（`shared_hits` / `resolved_count` 加权命中率 `weighted_hit_rate_pct`、`visited_sum`、`skipped_sum`）、峰值轮次（`peak_resolved_pass`）、最近 6 轮明细、`layout_pass + layout_pre_resolve_styles` 合计耗时（`combined_layout_and_pre_resolve_ms`），以及 `--show-raw-stages` 下的逐轮输出。
  - 为 `box_tree`、`inline_preparation`、`numeric_layout` 汇总行补齐 `max` 最大耗时，并在 JSON 报告中输出 `combined_layout_and_pre_resolve_ms`、`pre_resolve_summary` 与 `pre_resolve_passes`。
  - 注：`benchmarks/` 仅用于本地测试与性能剖析，不包含在发布 tarball 中；`src/` 运行时逻辑与 `v0.10.1` 保持一致。

---

## 验证结果
- `node --check benchmarks/profile_layout.mjs` 通过
- `pnpm typecheck` & `pnpm build` 通过（`lib/index.js` + `lib/client.js` 与声明产物完整生成）
- `vitest` **14 个测试文件、259 项测试全部通过**
- tarball 打包校验通过：`dsh-web-fetch-moli-0.10.2.tgz`（44 entries）
- `release.yml` 版本一致性与 `CHANGELOG.md` / `.github/release-notes.md` 标题正则校验通过
