# VisAgent

本机多软件 AI 助手。把电脑上的每个软件注册成一个独立的 Agent，每个 Agent 拥有自己的**对话**、**任务队列**和**记忆**；AI 通过系统级 GUI 操作（截图、点击、输入、快捷键、剪贴板）代替用户完成任务。

架构参考了 [fshell](https://github.com/fefeding/ai-cmd) 的本机桌面控制与按服务器隔离的记忆设计，并复用 `@cicctencent/agent-core` 作为 Agent 循环与工具调度内核；VisAgent 仍是独立项目，不依赖 fshell 运行时包。

## 功能

- **多应用、强隔离**：软件 A 的对话、任务、流程记忆、事实记忆与软件 B 完全隔离，数据落在 `~/.visagent/agents/<hash>/`。
- **GUI 工具集**：**按应用窗口最小范围截图**（自动包含重叠的子界面/对话框，而非整屏）、点击、输入、按键、滚动、剪贴板读写、全选复制、聚焦应用、等待。可在 Agent 上配置「窗口标题关键词」精确匹配主窗口与子界面；截图图片坐标由工具自动换算到桌面坐标，仅在需要任务栏/系统对话框时用 `fullScreen=true`。
- **AI 自主执行**：基于 `@cicctencent/agent-core` 的 AgentEngine / ToolRegistry / ContextManager，OpenAI 兼容模型，默认最多 40 轮迭代；GUI 工具串行执行，避免竞态。
- **任务面板**：AI 可以用 `task_create` / `task_update` 创建和更新任务，用户也能手动干预。
- **记忆面板**：AI 摸索出可复用路径时自动用 `memory_remember_workflow` 保存，下次直接复用；用户可手动添加/删除流程和事实。
- **桌面预览**：实时预览当前 Agent 的应用窗口（同 AI 截图范围）；默认只读，点击画面进入手动控制（键鼠注入），Esc 退出。

### 应用指向与启动（AppSession）

每个 Agent 通过一个稳定的 **AppIdentity**（macOS bundle id / 应用名 / 可执行路径）指向一个应用，而不是靠窗口标题关键词去猜：

- **选择目标应用**：新建/编辑 Agent 时，在「目标应用」里从已运行应用列表选择，自动填入 bundle id / 名称 / 路径；也可手工填写。旧配置（focus.target / launchPath）会自动推导为身份，无需迁移。
- **自动启动**：填写了启动路径的 Agent，在每次工具调用前会自动检查会话；应用未运行就自动拉起并指向新实例，不需要 AI 显式调用 `desktop_launch_app`，也不需要手动绑定。
- **停止 / 重启**：只停止由本 Agent 启动的实例（不会误杀用户自己打开的应用）；重启后自动指向新实例。用户自己打开、被 Agent 指向的应用只能「解除指向」。

### 窗口截图范围如何确定

截图范围由当前 AppSession 的**进程 PID 归属**决定：macOS 用 CoreGraphics（Windows 用 EnumWindows，Linux 用 wmctrl）取出该进程所有可见窗口，取最小包围盒，包含主窗口与对话框/弹出层，且不会把重叠的其它应用框进来。没有可见窗口（如纯命令行程序）时回退到全屏。AI 可用 `desktop_screenshot(fullScreen=true)` 主动看整屏。

- **本地 API + WebSocket**：所有能力通过 REST API 暴露，事件通过 WS 推送，方便接入其它客户端。

## AI 编辑器接入（VSCode 插件 + 临时 MCP）

`packages/vscode` 提供 VSCode 兼容宿主扩展（VSCode / CodeBuddy / Cursor / Trae / Windsurf / Kiro / Qoder / Cline / Continue）。命令 `VisAgent: Add App Agent to AI Chat` 会：

1. 列出本地 VisAgent 中已启用的应用 Agent，让你选一个；
2. 后端只把这一个 Agent 绑定为当前 MCP 通道（工具不接受 `agentId`）；
3. 把 `[channel] / [mcp] / [bridge] / [tools] / [valid]` 上下文预填到编辑器 AI 对话框，不自动发送；
4. 外部 AI 用 `agent_tasks_read` 读取该应用的任务执行步骤，用 GUI 工具逐步执行，并用 `agent_task_update` 更新状态；需要中断时用 `agent_stop` 停止当前 AI 操作（不会退出目标应用）。

`[mcp]` 是随对话引用携带的临时 stdio 入口，`[bridge]` 是一次性命令；**扩展不会写入或修改任何 MCP 配置文件**。解除绑定（`VisAgent: Detach App Agent from AI Chat`）或后端重启后引用即失效，需要重新添加到对话。

构建扩展：

```bash
pnpm --dir packages/vscode compile
pnpm --dir packages/vscode test
```

## 给其它 Agent 通过 MCP 调用

VisAgent 的 MCP server 是通用 stdio 入口，不依赖 VSCode 扩展。先启动服务并创建/配置好应用 Agent，然后生成一份临时引用：

```bash
node bin/visagent.js mcp-config --agent "微信"   # 也可用 Agent id
```

输出包含：

```text
[channel] agent=... name=...
[mcp] {"type":"stdio","command":"...","args":[...],"env":{...}}
[bridge] ... --call agent_run_task '{"task":"..."}'
[tools] agent_info agent_tasks_read agent_run_task agent_task_update agent_stop agent_detach desktop_screenshot ...
[valid] ...
```

把 `[mcp]` 交给其它 AI Agent 作为临时 stdio MCP 入口，或使用 `[bridge]` 做一次性调用。VisAgent **不会写入或修改任何 MCP 配置文件**；服务重启或端口变化后重新运行 `mcp-config`。

其它 Agent 可以直接调用：

- `agent_run_task`：把完整任务交给该应用 Agent 的 VisAgent AI 循环执行，并返回最终报告；需要中断时调用 `agent_stop`。
- `agent_tasks_read` / `agent_task_update`：读取任务执行步骤并更新状态。
- `desktop_screenshot` / `desktop_click` / `desktop_type` / `desktop_key` / `desktop_paste` 等：由外部 Agent 自己逐步操作 GUI。
- `agent_detach`：用完解除绑定，引用立即失效。

## 快速开始

需要 Node.js `>=22.17.0`（`@cicctencent/agent-core` 要求）。

```bash
cd /Users/jiamao/project/ycnull/VisAgent
pnpm install
pnpm dev
```

开发模式同时启动后端（端口 8787）和前端（端口 5173），浏览器打开 http://127.0.0.1:5173。

生产模式：

```bash
pnpm build
pnpm start
```

然后打开 http://127.0.0.1:8787。也可以用 CLI：

```bash
node bin/visagent.js start   # 后台启动
node bin/visagent.js stop
node bin/visagent.js restart
```

## 桌面客户端（Electron）

VisAgent 可以编译成 macOS / Windows / Linux 桌面客户端。客户端在主进程内直接启动后端服务（随机 loopback 端口），BrowserWindow 加载同源地址，REST / WebSocket / 截图预览全部原生可用。

开发调试客户端（会同时启动 Vite + 后端 + Electron）：

```bash
pnpm install
pnpm electron:dev
```

编译安装包（输出在 `release/`）：

```bash
pnpm electron:build          # 当前平台
pnpm electron:build:mac      # macOS dmg + zip (x64/arm64)
pnpm electron:build:win      # Windows nsis x64
pnpm electron:build:linux    # Linux AppImage x64
pnpm electron:build -- --platform=all
```

构建脚本会先跑 `pnpm build`，再用 `@electron/rebuild` 将 `@nut-tree-fork/nut-js` 原生模块按 Electron ABI 重编，最后调用 electron-builder。本地构建默认使用 npmmirror 镜像；CI 自动切回官方源。

**权限注意**：客户端首次运行需要给 VisAgent 授予「屏幕录制」和「辅助功能」权限（macOS 在「系统设置 → 隐私与安全性」）。手动控制桌面时客户端会自动最小化自身窗口，避免抓屏递归镜像；按 `Esc` 退出控制并恢复窗口。ad-hoc 签名的 macOS 包首次打开如被 Gatekeeper 拦截，可执行 `xattr -cr /Applications/VisAgent.app`。

## 配置

打开 Web UI 的「设置」页，填写 OpenAI 兼容的 Base URL、API Key、模型名。配置保存在 `~/.visagent/config.json`。

环境变量：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `VISAGENT_PORT` | 后端端口 | `8787` |
| `VISAGENT_HOST` | 监听地址 | `127.0.0.1` |
| `VISAGENT_DATA_DIR` | 数据目录 | `~/.visagent` |

### macOS 权限

首次使用必须给运行服务的终端 / Node 授予「屏幕录制」和「辅助功能」权限。VisAgent **只查询权限状态，不主动弹授权窗口**；可在「桌面预览 → 检查权限」打开对应系统设置面板。不要用 `sudo` 运行，root 进程下屏幕录制无法稳定工作。

## 数据目录

```
~/.visagent/
├── config.json                 # AI 与桌面配置
├── agents.json                 # 应用 Agent 注册信息
├── server.pid                  # CLI 后台启动的 PID
├── mcp-session.json            # 仅含 MCP 回环地址；绑定时写入、解除时删除
└── agents/<sha256 前 20 位>/
    ├── conversation.json       # 该应用独立对话
    ├── tasks.json              # 该应用独立任务队列
    └── memory.json             # 该应用独立记忆（流程 + 事实）
```

## 项目结构

```
server/
├── index.ts                    # Express REST + WebSocket 入口
├── types.ts                    # 共享类型
├── tools.ts                    # GUI / 任务 / 记忆工具定义（唯一来源）
├── gui-tool-schemas.ts         # GUI 工具纯 schema（MCP 与内置 Agent 共用）
├── mcp-tools.ts                # MCP 对外工具定义
├── mcp-server.ts               # 零依赖 stdio MCP server（支持 --call）
├── services/
│   ├── agent-registry.ts       # 应用 Agent 注册
│   ├── workspace.service.ts    # 每 Agent 的对话/任务/记忆落盘
│   ├── desktop.service.ts      # nut-js 抓屏/键鼠 + 应用聚焦
│   ├── ai.service.ts           # agent-core AgentEngine 接入
│   ├── mcp-bridge.service.ts   # 单 Agent 内存绑定 + 工具转发
│   └── config.service.ts       # 配置
src/
├── App.vue                     # UI 主壳
├── api.ts                      # REST / WS 客户端
└── components/                 # 侧栏、对话、任务、记忆、桌面预览、设置
electron/
├── main.js                     # Electron 主进程：内嵌后端 + 窗口
└── preload.js                  # 最小 contextBridge API
packages/vscode/
├── src/extension.ts            # 命令注册 + 绑定 + 打开 AI 对话
├── src/chat-bridge.ts          # 多宿主对话框注入
├── src/reference.ts            # 临时 MCP 引用生成
└── dist/mcp.js                 # 随引用携带的打包 MCP server
scripts/
├── electron-dev.js             # 开发启动：Vite + 后端 + Electron
└── electron-build.js           # 打包：原生模块重编 + electron-builder
```

## 安全与隐私

- 服务默认只监听 `127.0.0.1`，不对外暴露；MCP 只接受回环 HTTP，并拒绝非回环发现地址。
- MCP 工具不接受 `agentId`，只能操作用户显式添加的那一个应用 Agent；引用携带的 MCP 入口不写入任何全局/工作区配置。
- 关闭「允许 AI 注入键鼠」后，AI 只能截图和读剪贴板，无法操作系统。
- 所有操作在本机完成；截图和对话内容只会发往你在设置中配置的 OpenAI 兼容 API。
- 在系统提示词中明确禁止删除用户文件、提交代码和执行不可逆操作，但**模型输出不可完全预测**，涉及资金/删除等场景请保持人工监督。
