#!/usr/bin/env bash
# AGY ACP Bridge 一键安装脚本（Linux / macOS / VPS，支持 systemd 后台守护与酒馆插件双模式）
set -euo pipefail

REPO_URL="${AGY_ACP_REPO:-https://github.com/dukuj/sillytavern-agy-acp.git}"
INSTALL_DIR="${AGY_ACP_DIR:-$HOME/sillytavern-agy-acp}"
PORT="${AGY_ACP_PORT:-8770}"

echo "========================================"
echo "  AGY ACP Bridge 一键安装器 (v1.3.0)"
echo "========================================"

# 1. 检查 Node.js >= 20
if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] 未检测到 Node.js，请先安装 Node.js >= 20（例如：curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs）"
  exit 1
fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[ERROR] 当前 Node.js 版本为 $(node -v)，需要 >= 20"
  exit 1
fi
echo "[OK] Node.js $(node -v)"

# 2. 检查或安装 agy CLI
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
if ! command -v agy >/dev/null 2>&1; then
  echo "[INFO] 未检测到 agy CLI，正在安装官方 Google Antigravity CLI..."
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
fi
AGY_BIN=$(command -v agy || echo "$HOME/.local/bin/agy")
echo "[OK] agy CLI: $AGY_BIN"

# 3. 选择安装模式
MODE="${AGY_ACP_MODE:-}"
if [ -z "$MODE" ]; then
  echo ""
  echo "请选择安装模式："
  echo "  1) 独立后台服务模式（推荐 VPS / Docker 酒馆，自动注册 systemd 开机自启 + Web 控制台）"
  echo "  2) SillyTavern 服务端插件模式（适合宿主机直接跑的酒馆，装进 plugins/agy-acp）"
  read -r -p "请输入 [1/2] (默认 1): " CHOICE || CHOICE="1"
  if [ "$CHOICE" = "2" ]; then
    MODE="plugin"
  else
    MODE="standalone"
  fi
fi

if [ "$MODE" = "plugin" ]; then
  read -r -p "请输入 SillyTavern 根目录路径 (例如 /opt/SillyTavern): " ST_DIR
  if [ ! -d "$ST_DIR" ]; then
    echo "[ERROR] 目录不存在: $ST_DIR"
    exit 1
  fi
  TARGET="$ST_DIR/plugins/agy-acp"
  if [ -d "$TARGET/.git" ]; then
    git -C "$TARGET" pull --ff-only
  else
    mkdir -p "$ST_DIR/plugins"
    git clone "$REPO_URL" "$TARGET"
  fi
  if [ -f "$ST_DIR/config.yaml" ]; then
    sed -i.bak 's/^enableServerPlugins: .*/enableServerPlugins: true/' "$ST_DIR/config.yaml" || true
  fi
  echo ""
  echo "[OK] 服务端插件已安装到: $TARGET"
  echo "请确保已运行 'agy' 完成 Google 登录，然后重启 SillyTavern 即可！"
  exit 0
fi

# 4. 独立模式：克隆或更新仓库
if [ -d "$INSTALL_DIR/.git" ]; then
  echo "[INFO] 更新已有仓库: $INSTALL_DIR"
  git -C "$INSTALL_DIR" pull --ff-only
else
  echo "[INFO] 克隆仓库到: $INSTALL_DIR"
  git clone "$REPO_URL" "$INSTALL_DIR"
fi

# 5. 注册 systemd 守护服务（Linux 且有 systemctl 时）
NODE_BIN=$(command -v node)
if [ "$(uname -s)" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
  SERVICE_FILE="/etc/systemd/system/agy-acp-bridge.service"
  RUN_USER="$(id -un)"
  SERVICE_CONTENT="[Unit]
Description=SillyTavern AGY ACP Bridge (Standalone)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${INSTALL_DIR}
Environment=PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=AGY_ACP_PORT=${PORT}
Environment=AGY_ACP_BIN=${AGY_BIN}
ExecStart=${NODE_BIN} ${INSTALL_DIR}/standalone.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
"
  echo "[INFO] 正在写入 systemd 守护服务 ($SERVICE_FILE)..."
  if [ "$(id -u)" -eq 0 ]; then
    printf "%s" "$SERVICE_CONTENT" > "$SERVICE_FILE"
    systemctl daemon-reload
    systemctl enable --now agy-acp-bridge
  else
    printf "%s" "$SERVICE_CONTENT" | sudo tee "$SERVICE_FILE" >/dev/null
    sudo systemctl daemon-reload
    sudo systemctl enable --now agy-acp-bridge
  fi
  echo "[OK] systemd 服务 agy-acp-bridge 已启动并设置开机自启！"
else
  echo "[INFO] 非 systemd 环境，可手动启动：nohup node ${INSTALL_DIR}/standalone.js > ${INSTALL_DIR}/stdout.log 2>&1 &"
fi

echo ""
echo "========================================"
echo "  安装完成！"
echo "  1. 如尚未登录，请先运行: agy"
echo "  2. Web 控制台（含一键体检/额度/日志）: http://127.0.0.1:${PORT}/"
echo "  3. 酒馆自定义 OpenAI 端点填写: http://127.0.0.1:${PORT}/v1"
echo "  4. 命令行体检: node ${INSTALL_DIR}/manage.mjs doctor"
echo "========================================"
