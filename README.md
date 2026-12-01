# sillytavern-agy-acp

一个**零第三方依赖**的 SillyTavern（酒馆）服务端插件：通过 Google Antigravity CLI（`agy`）官方内置的 **ACP（Agent Client Protocol）** stdio JSON-RPC 协议，将本机已登录的 `agy` 暴露为仅限回环地址（`127.0.0.1:8770`）访问的 OpenAI 兼容端点，供酒馆单用户模式下的 `Custom (OpenAI-compatible)` 源直接使用。

> [!WARNING]
> **免责与合规提示（使用前必读）**
> 1. 本项目仅包含纯 Node.js 桥接脚本，**不提取/读取 `.gemini` 凭据，不修改或分发 `agy` 官方程序，不直连任何未公开云端接口**。
> 2. Google Antigravity 个人订阅（`oauth-personal`）面向单人交互式开发，将其通过本地桥接接入第三方非编辑器应用仍处于服务条款（Section 6）边缘地带，存在触发风控限制 AGY 权限的风险。**请仅使用独立测试小号、切勿使用重要主力号，风险自担。**
> 3. 本插件内置安全边界：**强制绑定 `127.0.0.1`**、**单用户守卫**（检测到 `enableUserAccounts: true` 自动拒绝启动）、**单账号全局串行队列**，禁止用于公网反代、多人共享或多账号号池。

---

## 核心特性

- **官方 ACP 协议栈**：拉起原版 `agy acp --process-per-session --sandbox`，走标准换行分隔 JSON-RPC 2.0（NDJSON）。
- **官方提示词注入通道**：通过 `_meta.antigravity.systemPrompt.append` 注入角色卡、世界书与预设。
- **有状态会话复用**：按 `messages[0]` 前 512 字符哈希计算 `chatKey` 复用同一 ACP Session，第二轮起仅发送最新一条 `user` 消息，直接命中底层上下文缓存（`cachedReadTokens`）。
- **全工具权限拦截**：角色扮演场景不需要读写文件或执行命令，插件在协议层自动拒绝所有 `session/request_permission` 与服务端能力回调。
- **稳定性保障**：同一 `chatKey` 及单账号全局串行队列、30 分钟空闲自动回收（`session/close` + 进程树清理）、子进程异常退出自动摘除自愈、客户端断开自动 `session/cancel`、单轮超时返回 `finish_reason: "length"` 并保留会话。
- **跨平台零依赖**：仅使用 Node.js 内置模块（支持 Windows 与 Linux Ubuntu/Debian VPS），无需 `npm install`。

---

## 目录结构

```text
sillytavern-agy-acp/
├─ package.json    ESM 插件清单（零依赖）
├─ acp.js          ACP JSON-RPC 2.0 客户端与进程树清理
├─ sessions.js     会话池、messages 折叠、串行队列、空闲回收与自愈
├─ bridge.js       127.0.0.1:8770 HTTP 层（/v1/models、/v1/chat/completions、SSE）
├─ index.js        SillyTavern 插件入口（单用户守卫、生命周期与 /status 路由）
├─ LICENSE         MIT
└─ README.md       本文档
```

---

## 安装教程

### 前置条件

- Node.js `>= 20`
- SillyTavern（`config.yaml` 中开启 `enableServerPlugins: true` 且保持 `enableUserAccounts: false`）
- 本机已安装并登录官方 `agy` CLI：
  - **Windows (PowerShell)**：
    ```powershell
    irm https://antigravity.google/cli/install.ps1 | iex
    ```
  - **Linux / macOS**：
    ```bash
    curl -fsSL https://antigravity.google/cli/install.sh | bash
    ```
  安装完成后运行 `agy` 登录账号（若在无桌面 SSH 服务器上运行，复制终端输出的授权链接到浏览器完成登录），输入 `/usage` 确认额度正常后退出。

### 方式一：通过 Git 克隆到插件目录（推荐）

进入 SillyTavern 的 `plugins/` 目录执行：

```bash
cd SillyTavern/plugins
git clone https://github.com/isomerpoi/sillytavern-agy-acp.git agy-acp
```

### 方式二：下载源码压缩包手动解压

下载本仓库 ZIP 压缩包，解压到 `SillyTavern/plugins/agy-acp/`，确保目录层级为 `SillyTavern/plugins/agy-acp/index.js`（不要多套一层文件夹）。

### 启动验证

重启 SillyTavern，控制台看到如下输出即加载成功：

```text
[agy-acp] Bridge listening on http://127.0.0.1:8770/v1/chat/completions
```

---

## SillyTavern 侧配置（三步）

> 插件属于**服务端插件**，不会出现在右上角「扩展（三个积木）」列表中，请直接前往 **API 连接** 面板配置。

1. 点击顶部左数第 2 个 **「插头图标」（API 连接）**，将 **API** 设为 **`聊天补全`（Chat Completion）**，**聊天补全来源** 设为 **`自定义（兼容 OpenAI）`（Custom (OpenAI-compatible)）**。
2. 在 **自定义端点（基础 URL）** 填入：
   ```text
   http://127.0.0.1:8770/v1/chat/completions
   ```
   （填 `http://127.0.0.1:8770/v1` 同样兼容；API 密钥留空即可。）
3. 点击 **连接（Connect）** 拉取模型列表，在模型中选择如 `gemini-4-neon-medium`、`gemini-4-neon-low`、`claude-sonnet-5-5-medium` 等完整模型 ID 即可开始对话。

### 预设与扩展使用建议

- **首条提示词保持稳定**：插件依据 `messages[0]` 前 512 个字符生成 `chatKey` 以复用会话。请勿将 `{{time}}`、`{{random}}` 等每轮变动的动态宏放在预设最顶部的第一条条目里，否则每轮都会重建会话并触发冷启动延迟。
- **关闭高频后台扩展**：建议关闭「保活」、自动后台「总结」等自动发请求的扩展，保持正常人工对话节奏。

---

## 手机访问（个人独享场景）

`agy` 仅运行在你的 Windows 电脑或自购的 Linux 轻量服务器（1 核 2G Ubuntu x86_64 即可）上。手机访问时**切勿暴露 `8770` 端口**，而是通过手机浏览器访问你的 SillyTavern 网页端口（`:8000`）：

1. 在 `SillyTavern/config.yaml` 中开启 `listen: true` 并**务必开启** `basicAuthMode: true` 设置强密码。
2. **家庭局域网**：放行本机 TCP `8000` 端口（仅限私有网络，严禁放行 `8770`），手机连同一 Wi-Fi 浏览器访问 `http://<电脑局域网IP>:8000`。
3. **外出远程**：电脑/VPS 与手机安装 **Tailscale** 登录同一账号组私人加密内网，手机浏览器访问 `http://<100.x.y.z>:8000`（酒馆内的自定义端点仍填 `http://127.0.0.1:8770/v1/chat/completions`）。

---

## 环境变量配置（可选）

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `AGY_ACP_PORT` | `8770` | 本地回环监听端口（强制仅绑 `127.0.0.1`） |
| `AGY_ACP_BIN` | 自动探测 | 自定义 `agy` 可执行文件路径 |
| `AGY_ACP_IDLE_MINUTES` | `30` | 会话空闲回收分钟数 |
| `AGY_ACP_TURN_TIMEOUT_SECONDS` | `180` | 单轮生成超时秒数（万字长文场景可设为 `300`） |
| `AGY_ACP_INCLUDE_THOUGHTS` | `0` | 设为 `1` 时将思考流 `agent_thought_chunk` 拼入正文 |

---

## 常见问题排查

| 现象 | 成因 | 解决方法 |
|---|---|---|
| `403 Forbidden` | 将自定义端点错填为 `/api/plugins/agy-acp/...`，被酒馆全局 CSRF 中间件拦截 | 改为独立本地桥地址 `http://127.0.0.1:8770/v1/chat/completions`（切勿开启 `--disableCsrf`） |
| 端口占用（`EADDRINUSE`） | 残留进程或其它程序占用了 `8770` | 结束占用进程，或设置 `AGY_ACP_PORT=8771` 后重启酒馆 |
| 插件未加载 | `enableServerPlugins` 未开启，或开启了 `enableUserAccounts: true` 触发单用户守卫 | 检查 `config.yaml` 与 `plugins/agy-acp/agy-acp.log` |
| 首轮等待 7~16 秒 | 新建 `chatKey` 需拉起独立 worker 进程并加载基础上下文 | 属正常冷启动开销；确保预设首段固定以命中后续轮次会话缓存 |
| 长文回复中途被截断 | 单轮生成耗时超过默认 `180` 秒触发超时保护 | 设置环境变量 `AGY_ACP_TURN_TIMEOUT_SECONDS=300` 后重启酒馆 |
