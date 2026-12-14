# AI Builder 第 1 课任务记录

## 已完成

### 云端环境与 Worker 后端
- 本地安装 pnpm 依赖成功，原版白板本地启动成功，原版生产构建成功（ERRORLEVEL=0）。
- OpenLabs 沙箱启动成功，云端 Python 3.12.15 可用，code-server 安装并启动成功。
- 实现 Cloudflare Worker `POST /api/vscode`：检查并启动沙箱、安装并启动 code-server（端口 8080）、获取临时预览地址并返回 `url` 与 `expiresAt`。
- 配置 `.gitignore` 忽略 `.dev.vars`、`.dev.vars.*` 和 `.wrangler`，防止本地密钥进入 Git。

### 前端静态实现（阶段二）
- 在 `packages/element/src/embeddable.ts` 的 `ALLOWED_DOMAINS` 与 `ALLOW_SAME_ORIGIN` 两份名单中加入预览代理通配域名。
- 主菜单新增“VS Code”入口，带明确加载状态，防止重复点击创建多个元素或重复请求。
- 新增 `useVSCodeEmbeddable` Hook：使用 `newEmbeddableElement` 与 `updateScene` 创建可拖动、可缩放的 embeddable 元素，通过公开 `renderEmbeddable` 渲染可交互 iframe、加载状态、失败状态与重试按钮。
- 元素仅持久化稳定元数据 `customData: { app: "openlabs-vscode", port: 8080 }` 和无凭证固定占位 `link`；真实预览地址与过期时间仅保存在 React 内存 `Map` 中，并按元素去重进行中的请求。

### 本地功能与安全验收
- ESLint（`--max-warnings=0`）、`pnpm test:typecheck`、`git diff --check`、`pnpm build` 全部通过。
- 点击一次 VS Code 后约 30 秒可用，仅产生 1 条 `POST /api/vscode`（200 OK，Worker 耗时 10688ms），元素可交互，code-server 正常。
- 云端 `hello.py` 保留，内容为 `print("hello")`，终端运行 `python3 hello.py` 输出 `hello`。
- `python3 -m http.server 9000` 能持续运行，`Ctrl+C` 可停止并恢复提示符。
- 刷新一次页面后元素和 `hello.py` 保留，仅新增 1 条 `POST /api/vscode`（200 OK，耗时 6139ms），自动恢复预览。
- `.excalidraw` 导出检查：仅 1 个 VS Code 元素，`link` 仅为固定占位地址，`customData` 仅含 `app` 和 `port`，无其他代理地址、`plk_` 或 `expiresAt`。
- `localStorage` 检查：无 `plk_` 和 `expiresAt`；完整占位地址与代理域名均仅出现 1 次。
- `git check-ignore .dev.vars` 确认本地密钥文件已被 Git 忽略。

## 当前阻塞

- Vercel 手机验证限制：不再影响当前 Cloudflare Worker 部署路线。
- GitHub 账号状态：尚未完全解决，仍可能影响最终仓库推送与提交。

## 下一步

- 部署 Cloudflare Worker 并进行线上端到端验收（不在日志、导出文件或前端代码中记录任何凭证或真实预览地址）。


## Cloudflare 部署与线上验收（2026-12-13）

- Cloudflare Worker 名称：`excalidraw-vscode`。
- `wrangler deploy --dry-run` 成功：读取 555 个静态文件，Worker 上传大小 10.55 KiB，gzip 3.20 KiB。
- 正式部署成功，应用地址：https://excalidraw-vscode.hanwang-excalidraw-builder.workers.dev
- 已配置 `OPENLABS_TOKEN` Worker Secret（不记录 Token 及其任何细节）。
- `workers.dev` 线上验收通过：VS Code 约 20 秒出现；元素可拖动、缩放；首次 `POST /api/vscode` 为 1 条、HTTP 200、约 10.21 秒；`hello.py` 保留并输出 `hello`；`http.server 9000` 可运行且 `Ctrl+C` 可停止；刷新后只有 1 个 VS Code 元素，云端 VS Code 自动恢复，`hello.py` 和内容保留，终端再次输出 `hello`。
- 已绑定课程域名：https://hanwang.builder.openlabs.live （HTTPS、白板和 VS Code 菜单均已验证正常）。
- 课程域名下曾因每日额度用完返回 `OPENLABS_RATE_LIMITED`；额度重置后 Retry 成功，VS Code 约 20 秒出现，只有 1 个元素，拖动和缩放正常，`hello.py` 保留且内容正确，`python3 hello.py` 输出 `hello`，无错误代码。
- 只读 status 已确认：沙箱 `stopped`，`usedSeconds=10800`，`limitSeconds=10800`，`resetsAt=2026-12-14T00:00:00.000Z`（即北京时间 2026-12-14 08:00 重置）。这是每日 3 小时运行额度用完，不是应用代码故障。
- 最终刷新恢复验收通过：课程域名页面刷新后 VS Code 元素仍存在且只有 1 个，云端 VS Code 自动恢复，`hello.py` 保留且内容正确，`python3 hello.py` 输出 `hello`，无错误代码。
- GitHub Fork 已推送 `add-vscode-whiteboard` 分支，仓库地址：https://github.com/hannahzijinger3002/excalidraw/tree/add-vscode-whiteboard 。
- 第 1 课功能验收与 GitHub 分支推送已完成；当前只待提交并推送本段最终验收记录。
