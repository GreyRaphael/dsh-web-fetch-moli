## [0.10.1]

## 主要更新

### 1. Moli 守护进程与 CDP 热路径性能优化
- **精简 `moli serve` 启动参数并修复并发停机竞态（`71371ed`）**：移除无条件的 `--resource`（跳过 HTML→Markdown 抓取不需要的图片、字体、音视频等可选资源，保留 `--layout`），解耦 `--http-max-concurrent` / `--http-max-host-connections` 与页面并发数 `maxConcurrency` 以沿用 Moli 原生 `256 / 32` 子资源连接池上限；修复 10s 健康检查 TTL 过期时的并发探活去重与 `stop()` 误杀新守护进程竞态。
- **消除过时截图与静态页滚动空等（`0ffc77d`）**：移除 `runSentinelRounds` 首轮过时的 `Page.captureScreenshot(1x1)`；`scrollIntoViewNative` 改为通过 `window.scrollY` 与祖先 `scrollTop` 差值检测真实滚动位移（不预读 `scrollHeight`/`clientHeight`，保护 Moli 增量滚动快路径）；引入 `EXPLICIT_SENTINEL_SELECTOR` 收紧 `skipScroll` 误判（跳过 Wikipedia、Tailwind 网格与常规静态页），尊重 `waitForSentinelBatch` 布尔返回值并妥善兼容慢速哨兵批次；为 `settleDynamicSpa` 的 `MutationObserver` 增加 50ms 节流，并将 5 处 `.innerText` 探测全部替换为无布局开销的 `VISIBLE_TEXT_LEN_FN`。
- **目录页去噪短路、Cloudflare 实时 DOM 探针与 CDP 定时器清理（`eb8fcaa`）**：
  - `src/markdown.ts`：单遍 `prepareDomTree` 统计非卡片正文长度，目录页（`cardLikeCount >= 5 && nonCardProseLen < 1000`）提前短路跳过 `cloneNode` + `Readability`（895KB / 800 卡片微基准 `329.7ms → 95.7ms`，提速 `3.45×`），同时保留长文章附带相关卡片场景的 Readability 质量。
  - `src/challenge.ts`：`CHALLENGE_DOM_VERDICT_PROBE` 增加实时 DOM 快捷路径，正常 Cloudflare 200 页面实现 **0 次** `documentElement.innerHTML` 序列化，且与 `classifyChallengeHtml` 保持 100% 判定一致。
  - `src/cdp-client.ts`：`NativeCdpPage.close()` 立即清理 `domContentWaiters`/`loadWaiters` 与在途 `goto()`/`waitForLoadState()` 的 250ms 轮询及超时定时器，移除未使用的 `Runtime.enable`。

### 2. 原生 CDP 基准套件与增量滚动对齐
- **集成百炼原生 CDP 基准与排版剖析套件（`e5df81a`）**：提供零依赖对比基准（`pnpm bench:moli` / `pnpm bench:chromium` / `pnpm bench:compare`）及排版剖析脚本（`pnpm bench:profile`）。
- **对齐基准滚动快路径（`106a804`）**：`benchmarks/cdp_common.mjs` 的 `buildScrollExpr` 移除滚动前后读取 `scrollHeight`/`clientHeight` 的逻辑，与生产 `src/hooks.ts` 保持一致。

---

## 实测性能提升（与 Moli 协同验证）
- **端到端 `MoliFetchProvider` 百炼 135 张模型卡片抓取**（冷启动守护进程 + CDP + 无限滚动 + Markdown 去噪）：搭配 Moli `1.1.11` 降至 **`10.61s`**，搭配 Moli `v1.1.12` 降至 **`10.55s–10.91s`**（较优化前原生 CDP 基线 `13.75s` 缩短约 `23%`，与 Chromium `10.08s` 持平且内存减半），完整提取 135/135 卡片与 `47,053` 字符无截断 GFM。
- **静态页抓取（零滚动空等）**：`example.com` `883ms → 775ms`（`-12.2%`），`rust-lang.org` `2,039ms → 1,491ms`（`-26.9%`）。
- **增量滚动快路径（移除预读 `scrollHeight` 后）**：百炼滚动总耗时由 `4,136–5,294ms` 降至 **`353–412ms`**（约 `12×` 提速），端到端最短 **`9.89s`**。
- **1,020 条已填充 HTTP 缓存（109 MiB）+ 隔离上下文**：搭配 Moli `v1.1.12` 热抓取由 `275ms` 降至 **`55ms`**（`5.0×` 提速）。

---

## 验证结果
- `pnpm run typecheck` & `pnpm run build` 通过（`lib/index.js` + `lib/client.js` 与声明产物完整生成）
- `vitest` **14 个测试文件、259 项测试全部通过**（覆盖进程参数与 TTL 恢复竞态、无布局滚动/探针、目录页短路、Cloudflare 0-`innerHTML` 快捷路径与 CDP 定时器清理）
- `release.yml` 版本一致性与 `CHANGELOG.md` / `.github/release-notes.md` 标题正则校验通过
