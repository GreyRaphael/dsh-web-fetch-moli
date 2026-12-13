## [0.10.0]

## 主要更新

### 1. 全面升级至 DeepSeek Harness `>= v0.3.0-rc.1`（`< 0.4.0-0`）
- **版本与核心依赖升级**：`engines.dsh` 与 `peerDependencies`（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-web`）收紧至 `>=0.3.0-rc.1 <0.4.0-0`；`engines.node` 对齐 DSH 0.3.0 要求的 `^24.22.3 || >=26.13.1`；`@deepseek-ai/cordis` 升至 `>=4.2.0 <5`，`@deepseek-ai/schemastery` 升至 `>=3.20.0 <4`，客户端运行时类型全面升级至 React 19（`react@^19.3.1`、`@types/react@~19.3.3`）。
- **适配 v0.3.0 工具注册表与 PTC Preset**：`src/index.ts` 在 `tools/execute` 监听中改用 `exec.definition` 动态同步 `web_fetch` 工具超时预算，修复 v0.3.0 PTC root 下 `ctx.tools.get('web_fetch')` 返回 `undefined` 导致超时预算停留在 30 秒的问题。
- **Client 端迁移至 `/client` 动态插件子路径**：`src/client/*` 中的 `@deepseek-ai/dsh-client-ui-primitives` 与 `@deepseek-ai/dsh-client-ui-slots` 导入及模块声明统一迁至 `/client` 子路径，`tsdown.config.ts` 与 CI tarball 校验同步外置 `/client` 后缀。

### 2. 代码清理与稳定性修复
- **统一页面内 Cloudflare 挑战探针**：`CHALLENGE_DOM_PROBE` 改为直接由 `CHALLENGE_DOM_VERDICT_PROBE` 派生，`probeStillOnChallenge` 统一调用 verdict 探针，彻底消除两套页面探针规则漂移风险。
- **消除首次下载 Moli 二进制后的多余 GitHub 请求**：`downloadLatestMoliBinary()` 成功落盘后直接写入 `.plugin-version` 标记，避免首次自动下载完成后立即重复触发远程版本检查。
- **修复 `withFsLockRetry` 指数退避截断与死代码清理**：解除 `200ms` 硬截断并按剩余预算精确休眠；清理不可达的哨兵退出分支、冗余 `withDefaults()` 包装、重复 `isExecutableFile` / `clearTimeout` 检查以及未使用的 `discard` 词条。
- **CI / Release 与文档同步**：CI 与 Release 工作流统一升级至 Node 24；更新 `cordis.patch.yml` 与中英文 README 的版本要求与配置说明。

---

## 验证结果
- `pnpm typecheck` & `pnpm build` 通过（含客户端纯净性门禁、Node 24 与 `/client` tarball 校验）
- `vitest` **14 个测试文件、243 项测试全部通过**（含 v0.3.0 `exec.definition` / PTC root 集成用例）
- `dsh-v0.3.0-rc.1` 插件兼容性实测：`0.3.0-rc.1` / `0.3.0` / `0.3.1` 正常加载，`0.2.2` / `0.4.0-alpha.1` 正确拦截
