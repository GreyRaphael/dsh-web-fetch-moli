## [0.12.0]

## 主要更新

### ⚠️ 破坏性变更（深度适配 DeepSeek Harness `v0.4.0-rc.1+` 与 Node 24）
- 移除 Moli `< 1.1.11` 历史兼容导出 `forceLayoutMaterialization`、`MICRO_CLIP_VIEWPORT` 与 `CdpPage.captureScreenshot`。
- 移除 `moli-resolve.ts` 的 `curl` 双路径，Release 检查、摘要校验与二进制下载统一走原生 `fetch`（DSH v0.4.0 启动时由 `@deepseek-ai/dsh-http-proxy` 自动接管代理；脱离 DSH 运行可设置 `NODE_USE_ENV_PROXY=1`）。

### 1. 深度接入 DSH v0.4.0 平台能力
- **统一超时原语**：接入 `@deepseek-ai/dsh-timeout`（`deadline` / `timeoutOf`）与 ES2024 `using`，替换手写 `Deadline`，与宿主 `TOOL_TIMEOUT` 语义严格隔离。
- **插件管理与设置契约**：`locale/en.json` 与 `locale/zh.json` 补齐 `meta.detail`（中英文详情页自动展示对应 README）；通过 `settings.configure({ auto: false }, ctx.fiber)` 显式声明自定义配置页。
- **热更新生命周期联动**：监听 `loader/volatile-update`，在线切换 `backend` / `moliPath` / `cdpEndpoint` / `maxConcurrency` 时即时回收旧守护进程、重置 CDP 连接池并调整并发信号量。
- **激活态工具预算隔离**：仅在 `web.fetchProvider` 激活 `moli` 时抬高 `web_fetch` 工具超时，切回其他后端立即恢复原基线。

### 2. 代码精简与质量优化
- **CDP 客户端去重**：合并 `goto()` 与 `waitForLoadState()` 重复生命周期等待逻辑，改用原生 `AbortSignal.timeout()` 与 `Promise.withResolvers()`。
- **Host / Client 常量单一来源**：抽离零依赖 `src/constants.ts`，同时在 Schema 与客户端表单启用 `cdpEndpoint` 合法性校验。
- **设置卡片对齐设计系统**：清理 `view === 'summary'` 死分支与手写 `.badge` 样式，改用共享 `<Tag tone="neutral">` 原语与 `0.5px` 分隔线 / `@media (hover: hover)` 规范。

---

## 验证结果
- `pnpm typecheck` & `pnpm build` 通过（`lib/index.js` ES2024 + `lib/client.js` 与声明产物完整生成）
- `vitest` **15 个测试文件、275 项测试全部通过**
- tarball 打包校验通过（含 `README.zh-CN.md`、`meta.detail`、`meta.stylesheets`、`@deepseek-ai/dsh-timeout` 断言）
- 直接基于 `deepseek-harness` `dsh-v0.4.0-rc.1` 通过 `readPluginMeta`、`readPackageDocument` 与兼容性实测
