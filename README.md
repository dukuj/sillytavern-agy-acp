# sillytavern-agy-acp (`v1.3.0`)

一个**零第三方依赖**的 SillyTavern（酒馆）双栖扩展仓库（**服务端插件 + 配套前端额度与控制台扩展**）：通过 Google Antigravity CLI（`agy`）官方内置的 **ACP（Agent Client Protocol）** stdio JSON-RPC 协议，将本机已登录的 `agy` 暴露为仅限回环地址（`127.0.0.1:8770`）访问的 OpenAI 兼容端点，并在酒馆前端直接显示官方 5 小时 / 每周剩余额度进度条与重置倒计时。

> [!WARNING]
> **免责与合规提示（使用前必读）**
> 1. 本项目仅包含纯 Node.js / 浏览器前端脚本，**不提取或读取 `.gemini` 凭据，不修改或分发 `agy` 官方程序，不直连任何未公开云端接口**。
> 2. Google Antigravity 个人订阅（`oauth-personal`）面向单人交互式开发，将其通过本地桥接接入第三方非编辑器应用仍处于服务条款（Section 6）边缘地带，存在触发风控限制 AGY 权限的风险。**请仅使用独立测试小号、切勿使用重要主力号，风险自担。**
> 3. 本插件内置安全边界：**强制绑定 `127.0.0.1`**、**单用户守卫**（检测到 `enableUserAccounts: true` 自动拒绝启动）、**单账号全局串行队列**，禁止用于公网反代、多人共享或多账号号池。

---

## 核心特性（v1.1.0）

- **官方 ACP 真流式协议栈**：拉起原版 `agy acp --process-per-session --sandbox`，走标准换行分隔 JSON-RPC 2.0，支持实时真流式 SSE 与 **10 秒空包心跳保活**（穿透反代 / Cloudflare Tunnel 防 100 秒断连）。
- **酒馆前端实时额度面板（零 Token 消耗）**：通过官方 `agy --print /usage --output-format json` 与 ACP `tier` 元数据，在酒馆聊天栏上方与「扩展」面板实时显示 **Gemini Models / Claude & GPT** 的 5 小时与每周剩余百分比进度条、重置倒计时、订阅档位、活跃会话与缓存命中率，支持一键填入本地端点、运行期调参与重置会话。
- **有状态会话复用 + 动态世界书增量注入 + 改楼层自愈重建**：
  - 正常对话复用同一 ACP `sessionId` 直接吃满底层缓存（`cachedReadTokens`）；
  - 新触发的绿灯世界书自动以增量片段注入，不破坏会话缓存；
  - 检测到用户在酒馆中修改历史楼层、删楼或切换分支时，自动平滑关闭旧会话并重建同步。
- **单字符串输出封装 `tool_calls` 实时兼容 + 楼层内报错展示**：自动识别酒馆预设中的单字符串输出封装工具（如 `submit_story_output`、`izumi_content`），真流式封装为标准 OpenAI `tool_calls` 返回；工具权限被拒或发生异常时在楼层气泡内给出清晰提示，告别静默空回。
- **原生折叠思考框（`reasoning_content`）**：开启思考流后通过标准 OpenAI `reasoning_content` 字段独立输出，直接适配 SillyTavern 原生可折叠思考块，不污染正文。
- **多模态图片 / 音频输入支持**：自动解析酒馆 Base64 `image_url` / `input_audio` 并支持自动拉取外链 HTTP(S) 图片转 Base64（上限 5MB），握手探测 `promptCapabilities.image`，并将媒体指纹计入消息哈希防止“换图不改字”误判重生成。
- **重生成（Swipe）与多步删楼无损回滚 + AI 改楼检测**：内置最多 5 轮的 `session/fork` 检查点历史栈，支持三种重生成策略（`auto` 优先 Fork 无损回滚否则重建、`hint`、`keep`），多步删楼亦可命中检查点保缓存回滚；同时检测手动编辑 AI 上一条回复并给出提示/同步。
- **前端能力徽章与日志自动轮转**：活跃会话卡片直出 `图片✓`/`Fork✓` 能力徽章，`agy-acp.log` 达到 5MB 自动轮转防膨胀。
- **单轮默认 300 秒超时 + 全工具权限拦截**：适配万字长文大卡，协议层拒绝全部内置工具权限，零第三方依赖，支持 Windows 与 Linux VPS。

---

## 目录结构

```text
sillytavern-agy-acp/
├─ package.json    服务端插件清单（零依赖 ESM）
├─ manifest.json   酒馆前端扩展清单（支持「安装扩展」一键安装）
├─ acp.js          ACP JSON-RPC 2.0 客户端、进程树清理与官方 /usage 额度查询
├─ sessions.js     会话池、动态世界书增量注入、改楼层检测重建、串行队列与统计
├─ bridge.js       127.0.0.1:8770 HTTP 层（SSE 心跳、tool_calls 自动打包、楼层报错）
├─ index.js        SillyTavern 服务端入口（/status、/quota、/reset、/config）
├─ ui/
│  ├─ index.js     酒馆前端额度徽章与扩展控制面板脚本
│  └─ style.css    自适应深色/自定义主题样式
├─ LICENSE         MIT
└─ README.md       本文档
```

---

## 一键安装（全平台：Windows / Linux / VPS / Docker）

### 方式 A：Linux / macOS / VPS 一键安装（自动配置 systemd 后台守护）
```bash
curl -fsSL https://raw.githubusercontent.com/dukuj/sillytavern-agy-acp/main/install.sh | bash
```

### 方式 B：Windows 一键安装（PowerShell）
```powershell
irm https://raw.githubusercontent.com/dukuj/sillytavern-agy-acp/main/install.ps1 | iex
```

### 方式 C：Docker 双容器开箱即用（官方 Alpine 酒馆 + Debian 桥接，宿主机无需装 Node/agy）
```bash
git clone https://github.com/dukuj/sillytavern-agy-acp.git
cd sillytavern-agy-acp
docker compose -f docker/docker-compose.example.yml up -d --build
docker exec -it agy-acp-bridge agy   # 首次登录授权
```
酒馆内端点直接填 `http://agy-acp-bridge:8770/v1`，本机访问 `http://127.0.0.1:8770/` 即可打开内置 Web 控制台（含实时额度、一键体检 Doctor、日志查看与热调参）。

### 命令行运维工具（`manage.mjs`）
```bash
node manage.mjs doctor   # 一键体检（Node、agy 登录态、模型、桥接与 Docker 连通性）
node manage.mjs status   # 查看活跃会话与缓存统计
node manage.mjs logs     # 格式化查看最近脱敏日志
node manage.mjs update   # 一键拉取更新并自动重启 systemd 服务
```

---

## 安装教程（手动安装服务端 + 前端面板）

### 前置条件

- Node.js `>= 20`
- SillyTavern（`config.yaml` 中开启 `enableServerPlugins: true` 且保持 `enableUserAccounts: false`）
- 本机已安装并登录官方 `agy` CLI：
  - **Windows (PowerShell)**：`irm https://antigravity.google/cli/install.ps1 | iex`
  - **Linux / macOS**：`curl -fsSL https://antigravity.google/cli/install.sh | bash`

### 第 1 步：安装服务端插件（必须）

进入 SillyTavern 的 `plugins/` 目录克隆（或下载 Release ZIP 解压到 `SillyTavern/plugins/agy-acp/`）：

```bash
cd SillyTavern/plugins
git clone https://github.com/isomerpoi/sillytavern-agy-acp.git agy-acp
```

重启 SillyTavern，看到控制台打印如下日志即成功：

```text
[agy-acp] v1.1.0 Bridge listening on http://127.0.0.1:8770/v1/chat/completions
```

### 第 2 步：安装酒馆前端「额度与控制台」扩展（推荐，一键安装！）

打开 SillyTavern 网页，点击顶部右数第 2 个 **「扩展」（三个积木图标） → 「安装扩展」**，直接粘贴本仓库链接：

```text
https://github.com/isomerpoi/sillytavern-agy-acp
```

点击安装后刷新页面，即可在：
- **聊天输入框上方**看到轻量实时额度条（`AGY [档位] | Gemini 5h XX% · 周 XX% | Claude 5h XX%`）；
- **「扩展」面板中**展开 **`AGY ACP 额度与控制台`** 查看详细进度条、重置倒计时、缓存命中率，或直接点 **「一键填入本地桥端点并连接」**。

---

## 手动配置 SillyTavern 连接

1. 点击顶部左数第 2 个 **「插头图标」（API 连接）** → **API** 选 **`聊天补全`** → **聊天补全来源** 选 **`自定义（兼容 OpenAI）`**。
2. **自定义端点（基础 URL）** 填入：`http://127.0.0.1:8770/v1/chat/completions`（API 密钥留空）。
3. 点击 **连接**，选择完整模型 ID（如 `gemini-4-neon-medium`、`gemini-4-neon-low`、`claude-sonnet-5-5-medium`）即可开始对话。

> 提示：若预设不是单字符串输出封装型工具，请在顶部第 1 个滑块图标（AI 响应配置）里关闭「函数调用（Function Calling）」；并保持预设第 1 条前 512 字符不含 `{{time}}` 等每轮变动的动态宏，以获得最佳缓存命中率。

---

## 手机访问（个人独享场景）

`agy` 仅运行在你的电脑或自购的 Linux 轻量服务器（1 核 2G Ubuntu x86_64）上。手机访问时**切勿暴露 `8770` 端口**，而是通过手机浏览器访问你的酒馆 `:8000` 网页：

1. 在 `SillyTavern/config.yaml` 开启 `listen: true` 与 `basicAuthMode: true` 并设置强密码。
2. **局域网**：放行本机 TCP `8000`（仅限专用网络），手机连同 Wi-Fi 访问 `http://<电脑IP>:8000`。
3. **外出远程**：电脑/VPS 与手机安装 **Tailscale** 登录同一账号，手机访问 `http://<100.x.y.z>:8000`（酒馆内的自定义端点仍填 `http://127.0.0.1:8770/v1/chat/completions`）。

---

## 环境变量（可选）

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `AGY_ACP_PORT` | `8770` | 本地回环监听端口（强制仅绑 `127.0.0.1`） |
| `AGY_ACP_BIN` | 自动探测 | 自定义 `agy` 可执行文件路径 |
| `AGY_ACP_IDLE_MINUTES` | `30` | 会话空闲回收分钟数 |
| `AGY_ACP_TURN_TIMEOUT_SECONDS` | `300` | 单轮生成超时秒数（也可在前端面板热修改） |
| `AGY_ACP_HEARTBEAT_SECONDS` | `10` | 流式 SSE 空包心跳间隔秒数 |
| `AGY_ACP_INCLUDE_THOUGHTS` | `0` | 设为 `1` 通过 `reasoning_content` 输出思考过程（适配酒馆原生折叠思考框，可热切换） |
| `AGY_ACP_INLINE_ERRORS` | `1` | 设为 `0` 关闭楼层内报错展示（改为返回 HTTP 502） |
| `AGY_ACP_REGENERATE_MODE` | `auto` | 重生成防废稿策略：`auto`（优先 Fork 回滚否则重建）、`hint`（保缓存+忽略废稿提示）、`keep`（原版行为） |
| `AGY_ACP_FETCH_REMOTE_IMAGES` | `1` | 设为 `0` 关闭自动下载外链 HTTP(S) 图片转 Base64（单图上限 5MB） |

---

## 常见问题排查

| 现象 | 成因 | 解决方法 |
|---|---|---|
| `403 Forbidden` | 端点错填成 `/api/plugins/agy-acp/...` 被酒馆全局 CSRF 拦截 | 改填 `http://127.0.0.1:8770/v1/chat/completions`（切勿开启 `--disableCsrf`） |
| 端口占用（`EADDRINUSE`） | 残留进程占用了 `8770` | 结束旧进程或设置 `AGY_ACP_PORT=8771` 后重启酒馆 |
| 插件未加载 | `enableServerPlugins` 未开或开启了 `enableUserAccounts: true` 触发单用户守卫 | 检查 `config.yaml` 与 `plugins/agy-acp/agy-acp.log` |
| 首轮等待 7~16 秒 | 新建 `chatKey` 需拉起独立 worker 并注入系统提示词 | 正常冷启动开销；保持预设首段固定，第 2 轮起自动复用缓存 |
| 前端面板显示「未检测到服务端插件」 | 只装了前端扩展，还没把服务端插件放进 `SillyTavern/plugins/agy-acp` 并重启酒馆 | 按「第 1 步」安装服务端插件并重启酒馆 |
