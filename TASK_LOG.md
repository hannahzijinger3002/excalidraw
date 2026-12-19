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


## ? 2 ? MCP ????????????2026-12-16?

### MCP ???????
- ??? `POST /api/mcp` ? Bearer `MCP_KEY` ?????????????????????? 401??????? Authorization?
- ?? `boardId` ?? Cloudflare Durable Object SQLite ????? `board_read`?? upsert ? `board_write` ? `board_layout`????? document?grid?flow?
- ??????? `/api/board`??? `Cache-Control: no-store`?ETag?If-None-Match ? 304??????? MCP ???
- ??????? `mcp_` ?????????????? deleted ???? 1 ? VS Code ???

### ????????
- ?? initialize?tools/list?write?upsert?layout?read??? Board API ? 400?405?200?ETag?304 ????/???? 401 ?????
- ???????????????VS Code ???????????????
- Kimi ????? MCP??? HTTP?3 ?????? `main` ?????????????? grid ???
- Codex ?????? `unsupported_country_region_territory`?????????????? VPN??????????????

### ?????
- Worker ?????? `displayText`??? text ??? items ???????? Worker ??????
- ?????? `displayText`??? heading/text ??? Worker ???? Excalidraw ?????????
- ?? MCP ?????????????????????? `document.fonts.ready`????????????????
- ????? 2 ??????5 ????????ESLint ????????TypeScript `tsc --noEmit` ???
- ????? Wrangler dry-run ????????Radix UI?chunk ? Browserslist ????????????

### ??????????
- Cloudflare Worker?`excalidraw-vscode`?
- ???? Version ID?`8a7eb1d1-ee98-45ef-89bb-ac179eb70caf`?
- ???????? Cloudflare API ????????? DNS?HTTPS ? Node DNS ??????????? DNS?hosts????????
- ?? `main` ???? version 2?grid??????title?goal?note ? displayText ?? LF ????????????
- ?? `long-text-test` ??? `main` ???????????????????????????????????
- ?? VS Code ? 429 ?????????????? Retry?????? OpenLabs?

### ????
- ??????? Token?MCP_KEY?Secret?????????????
- ? 2 ????????????Token ???????????
- ?????????? Agent ???hooks???????????????????????????


## 第 2 课白板聊天框本地验收里程碑

- 新增 `worker/chat.ts` 与 `worker/chat.test.ts`：实现 `/api/chat`、服务端自身 MCP 客户端、OpenAI 兼容模型工具循环、实际 toolsUsed 返回与 12 次工具调用上限。
- 新增 `ChatPanel.tsx` 与 `ChatPanel.scss`；`worker/index.ts` 仅增加聊天路由与服务端环境字段；`App.tsx` 仅挂载聊天面板。
- 浏览器只提交 user/assistant 文本；系统提示与工具消息由服务端构建；聊天密码、MCP_KEY、模型 Key 均不进入前端、Git 或日志。
- CHAT_PASSWORD 未配置时默认拒绝；错误密码 401；非法 system 角色 400；GET 405；响应一律 `Cache-Control: no-store`。
- 工具白名单固定为 board_read、board_write、board_layout；boardId 必须严格等于 URL 指定值；单次模型回复也不能突破 12 次实际上限。
- 离线结果：3 个测试文件 31 个测试全部通过；`tsc --noEmit` 通过；ESLint 零告警；生产构建成功；Wrangler dry-run 的 BOARD_STORE 与 ASSETS 绑定正常。
- 初次真实模型请求返回 401，未发生 tools/call 或白板写入；用户随后自行更新 CHAT_API_KEY；日志不记录 Key 值、来源账号或配置内容。
- 为诊断上游错误，仅增加固定事件名、MCP 方法白名单、HTTP 状态与固定内部 message 的安全日志；不记录请求头、密钥、用户消息、工具参数或上游正文。
- 首次 chat-test 真实写入只有 heading 和 3 个 box；补强结构图系统提示后，使用新的 chat-test-v2 验收，没有删除或清空旧白板。
- chat-test-v2 最终结果：version 2、flow、8 个条目，包括 1 个 heading、1 个独立 text、3 个 box 和 3 条 arrow。
- 箭头为 agent-planning → agent-tools → agent-memory → agent-planning，from/to 均引用实际存在的部件。
- 聊天面板显示 board_write 与 board_layout 成功；截图确认文字完整，无明显重叠或裁切。
- 本次未单独记录实际耗时，不宣称已验证具体约 20 秒时限。
- 当前仅完成本地验收；线上聊天 Secret、正式部署、线上浏览器验收、Git 提交和推送仍待后续批准。


## 第 2 课白板聊天框线上验收里程碑（2026-12-17）

- 白板聊天框本地验收提交为 e13dab6 Add lesson 2 whiteboard chat。
- 安全诊断提交为 d1ddb16 Add safe chat upstream diagnostics；诊断版代码部署 Version ID 为 dffae0f6-ba3c-4321-9fe3-7e32696ea2c5。
- 诊断响应只包含固定 source、kind、MCP 方法白名单和数字 HTTP 状态，不包含上游原文、密钥、请求头或堆栈。
- 线上首次诊断为 mcp/http/initialize/404；课程域名的外部 GET 和无凭据 POST 检查确认 MCP 路由与鉴权入口存在。
- 在 wrangler.jsonc 中保留 nodejs_compat 并增加 global_fetch_strictly_public，compatibility_date 保持 2026-12-11 不变。
- 自调用路由修复提交为 dfafd13 Fix chat MCP self-fetch routing；代码部署 Version ID 为 e20d116a-ce42-4a2d-8802-9a0c9a06b42e。
- 修复后 MCP 初始化 404 消失，诊断推进到 model/http/401；随后由用户本人在普通终端更新正式 CHAT_API_KEY Secret，未记录或展示其值，其他 Secret 不变。
- 更新 Key 后，chat-prod-test 的一次课程输入返回 HTTP 200，toolsUsed 中 board_write 与 board_layout 均为 ok=true，finishReason 为 stop。
- 页面截图确认标题、独立说明文本、三个部件方框和箭头均已生成，中文完整，无明显重叠或裁切。
- 只读 /api/board 核对结果为 version=2、layoutMode=flow，共 8 个条目：1 个 heading、1 个独立 text、3 个 box、3 个 arrow。
- 三条有效箭头为 agent-planning→agent-tools、agent-tools→agent-memory、agent-memory→agent-planning，分别表示下发工具调用、执行结果写入记忆和上下文反馈。
- 本次成功请求的实际耗时未记录，不据此宣称满足约 20 秒的时效目标，也不为补测耗时重复调用模型。
- VS Code 的 Attempting to reconnect 提示属于独立问题，本次未点击 Reconnect Now 或 Reload Window，不影响白板聊天验收结论。

## 第 2 课云端 VS Code 代码工具与运行加固里程碑（2026-12-18）

- 四个 MCP 代码工具（editor_setup、code_write、code_open、code_run）经聊天白名单接入线上；白板工具仍强制 boardId，代码工具不注入、不要求也不接受 boardId。
- 加固前线上运行曾返回 finished:false；事后 D1–D4 只读诊断证实 tmux main 存在、脚本已执行、终端显示缺少 argparse 必需参数 n 的错误且运行产物齐全。主要活假设 H1 为真实 OpenLabs exec 响应输出形状未被 extractOutput 提取；但既有时间戳不能证明各次轮询时退出码文件已存在，真实响应形状也未直接验证，因此 H1 未证实也未证伪。
- 提交 7797017：extractOutput 增加白名单键的字符串数组与一层嵌套对象兼容（output 优先与 stdout/stderr 去重保持不变），轮询退出码改为完整数字匹配并限制为 0–255 安全整数，超范围继续轮询不伪造退出码。
- 离线检查：定向测试 87/87；全仓 179 个测试文件、2991 passed、47 skipped、1 todo；TypeScript、ESLint、Prettier、生产构建、Token 扫描（逐 match 精确豁免 2 处虚构占位值）全部通过。
- 部署 Version ID 为 0879fdef-45fe-4efc-8640-749726ae8827。
- 本次加固后的真实恢复验收仅执行一次：/api/chat 返回 502（model/http/429，无 toolsUsed），加固效果仍未验证；本次未通过，未重试，不回滚部署。
- 诊断期间 GitHub 推送曾因 Connection was reset 失败一次，网络恢复后成功；远端已同步至 7797017，工作区干净。
- Reload Window（新终端未附加 tmux main 的显示问题）和模型上游恢复后的再次真实验收均未批准，留待后续。

## 第 2 课云端 VS Code 运行输出证据与终端恢复里程碑（2026-12-18）

- 前节遗留的 Reload Window 已由用户本人执行；Reload 后新 VS Code 终端底部显示 `[main] 0:bash*`，新终端已成功附加 tmux main，此前“新终端未附加 tmux main”的显示问题记为已解决。
- Reload 后可见一条新的运行记录 `~/.mcp-runs/932e805a….sh`，其已执行且终端输出 55，与 fib.py 传入 n=10 的预期输出一致；说明代码工具并非未执行，运行链路可产出正确结果。
- 终端输出 55 仅为界面观察证据，不等于已在 /api/chat 响应中确认 finished:true 或 exitCode:0，两者不得混同。
- 该次聊天请求 /api/chat 最终仍为 502（model/http/429，无 toolsUsed）；端到端聊天验收仍未通过。
- 因响应仍为 429/502，无法据此判断 7797017 的 extractOutput 与退出码解析加固是否生效；H1 保持未证实也未证伪。
- Reload 后仅查看既有终端输出，未追加聊天请求或云机器调用，未修改代码或配置；后续真实验收仍需单独批准。

## 第 2 课云端 VS Code 恢复验收与 OpenLabs 限流记录里程碑（2026-12-18）

- 第二次端到端恢复验收：/api/chat 返回 HTTP 200，耗时 25.96 秒，本次模型请求与最终回复正常。
- toolsUsed 仅含 editor_setup 且 ok:false，错误为 OPENLABS_RATE_LIMITED；VS Code 预览同时显示 429；code_run 未调用，fib.py 未执行，端到端验收仍未通过。
- OPENLABS_RATE_LIMITED 仅按返回的错误码与安全消息如实记录，未进一步断言为某一种确定配额原因，也不承诺具体恢复时间。
- H1 与 7797017 的解析加固效果本次未得到验证，维持未证实也未证伪。
- 正面结果：editor_setup 失败后未继续调用后续代码工具，失败即停止的安全顺序符合设计。
- 本次验收后未点击 Retry、未追加聊天或云机器调用，未修改代码或配置；后续真实验收仍需单独批准。

## 第 2 课云端 VS Code code_run 恢复验收记录里程碑（2026-12-19）

- 真实恢复验收：/api/chat HTTP 200，耗时 59.02 秒，finishReason=stop；editor_setup ok:true，code_run ok:true。最终回复明确运行 python fib.py 10，输出 55，退出码 0。本次未再出现 OpenLabs 限流。
- /api/chat Response 未展示 code_run 的 finished 字段，因此仅记录上述直接证据，不断言已直接核验 finished:true。终端或助手文本中的 55 不单独作为 finished/exitCode 的替代证据，但本次退出码 0 已由最终 Response 明确给出。
- 本结果仅适用于当前已部署版本，为 7797017 输出解析加固提供正向真实证据；不能据此反推此前 finished:false 的原始根因。本地 e7fae6e 的 hooks、调用日志、runs_recent 和 CPU 检查尚未部署，不在本次验收范围内。

## 第 2 课 MCP 工具 hooks 部署与 tools/list 验收受阻记录里程碑（2026-12-19）

- hooks 批次已部署，Version ID 为 4bf66493-44c6-4ea3-afb3-624125b581a8；BoardStore、ToolLogStore 与 ASSETS 绑定均在部署输出中确认，部署未报告 migration 错误。对应代码提交 e7fae6e，任务日志提交 2675955；GitHub 远端仍为 5251820，两个本地提交尚未推送。
- 部署后的直接 MCP tools/list 验收尚未完成。使用 workers.dev 与自定义域分别执行一次安全只读脚本，均在 initialize 阶段收到 HTTP 403，notifications/initialized、tools/list 和工具调用均未执行。应用代码核对显示：/api/mcp 非 POST 应返回 405，入站鉴权失败应返回 401，应用入站路径没有返回 403 的分支，因此 403 来源尚不能定位。
- 自定义域无凭证 GET /api/mcp 曾返回 405，确认当时路由可达；后续无凭证 POST 诊断退出码 28、HTTP 000，未获得响应状态。上述现象不构成对边缘拦截、鉴权配置或具体网络根因的断言。未读取或打印 Secret，未自动重试。
- 真实 hooks、runs_recent、CPU 拒绝与恢复、聊天七工具白名单均尚未验收。
