## [0.11.0]

## 主要更新

### ⚠️ 破坏性变更：仅支持 DeepSeek Harness `>= 0.4.0-rc.1 < 0.5.0-0`
- `engines.dsh`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-web` 对等依赖收紧至 `>=0.4.0-rc.1 <0.5.0-0`，`@deepseek-ai/cordis` 要求 `>=4.3.0`。DSH 0.3.x 用户请继续使用 `v0.10.2`。

### 1. 生命周期（Cordis 4.3 `Fiber`）
- 卸载时**等待**守护进程与 CDP 连接真正关闭，杜绝热重载后的孤儿 `moli serve` 进程。
- Moli 二进制预热/下载纳入 `fiber.task()`，卸载即通过 `fiber.signal` 中止；在途抓取同步以 `WEB_ABORTED` 结束。

### 2. 插件管理页体验
- 新增图标与中英文名称/简介，适配 v0.4.0 双栏插件列表。
- 后端模式改为分段控件，仅显示当前后端字段；CDP 地址、超时、并发的长说明收进信息气泡。

### 3. 客户端样式
- 样式改走 client-modules 的 `meta.stylesheets` 协议，由渲染器统一安装与卸载回收。

---

## 验证结果
- `pnpm typecheck` & `pnpm build` 通过（`lib/index.js` + `lib/client.js` 与声明产物完整生成）
- `vitest` **15 个测试文件、269 项测试全部通过**
- tarball 打包校验通过（含图标、locale、`meta.stylesheets` 断言）
- 在 `@deepseek-ai/dsh-*@0.4.0-rc.1` 与 `@deepseek-ai/cordis@4.3.0` 上完成类型检查、构建与测试
