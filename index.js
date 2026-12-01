// SillyTavern 服务端插件入口：单用户守卫、启动/关闭本地 HTTP 桥与挂载状态查询路由
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getConfigValue } from '../../src/util.js';
import { createLogger, DEFAULT_AGY_PATH, FALLBACK_MODELS, fetchAgyModels } from './acp.js';
import { createBridgeServer } from './bridge.js';
import { SessionPool } from './sessions.js';

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(PLUGIN_DIR, 'agy-acp.log');
const WORKSPACES_ROOT = path.join(PLUGIN_DIR, 'workspaces');
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.AGY_ACP_PORT || 8770);
const AGY_PATH = process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH;
const IDLE_MINUTES = Number(process.env.AGY_ACP_IDLE_MINUTES || 30);
const TURN_TIMEOUT_SECONDS = Number(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS || 180);
const INCLUDE_THOUGHTS = process.env.AGY_ACP_INCLUDE_THOUGHTS === '1';

export const info = {
  id: 'agy-acp',
  name: 'AGY ACP Bridge',
  description: 'Exposes local Google Antigravity (agy acp) as a localhost-only OpenAI-compatible endpoint for SillyTavern.',
};

const log = createLogger(LOG_FILE);

let sessionPool = null;
let bridge = null;
let cachedModels = [...FALLBACK_MODELS];
let pluginState = {
  ok: false,
  running: false,
  startedAt: null,
  reason: 'uninitialized',
  message: 'Plugin has not initialized yet.',
};

/**
 * SillyTavern 插件初始化入口。
 * @param {import('express').Router} router 挂载于 `/api/plugins/agy-acp`
 */
export async function init(router) {
  router.get('/status', (_req, res) => {
    res.json({
      plugin: info.id,
      ...pluginState,
      bridgeUrl: `http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1/chat/completions`,
      modelsCount: cachedModels.length,
      models: cachedModels,
      pool: sessionPool ? sessionPool.getStats() : null,
    });
  });

  // 单用户守卫：严禁多用户模式下共用同一个 AGY 账号
  const enableUserAccounts = Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));
  if (enableUserAccounts) {
    const refusalMessage =
      '拒绝启动 AGY ACP Bridge：检测到 enableUserAccounts=true。多用户会共用同一个 AGY 账号，属服务条款明令禁止的额度共享。';
    log('ERROR', 'single_user_guard_blocked', {
      enableUserAccounts: true,
      reason: refusalMessage,
    });
    pluginState = {
      ok: false,
      running: false,
      startedAt: null,
      reason: 'multi_user_forbidden',
      message: refusalMessage,
    };
    return;
  }

  // 后台异步拉取一次 `agy models` 填充模型列表（未返回前或失败时由硬编码列表兜底，不阻塞 ST 启动）
  fetchAgyModels(AGY_PATH, log).then((models) => {
    cachedModels = models;
  });

  sessionPool = new SessionPool({
    agyPath: AGY_PATH,
    workspacesRoot: WORKSPACES_ROOT,
    idleTimeoutMs: Math.max(1, IDLE_MINUTES) * 60 * 1000,
    turnTimeoutMs: Math.max(10, TURN_TIMEOUT_SECONDS) * 1000,
    includeThoughts: INCLUDE_THOUGHTS,
    useSandbox: true,
    log,
  });

  bridge = createBridgeServer({
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    sessionPool,
    getModels: () => cachedModels,
    log,
  });

  try {
    await bridge.start();
    pluginState = {
      ok: true,
      running: true,
      startedAt: new Date().toISOString(),
      reason: 'ok',
      message: `Listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
    };
    console.log(`[agy-acp] Bridge listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1/chat/completions`);
  } catch (err) {
    // 端口占用或监听异常时优雅降级，绝不抛异常拖垮 SillyTavern 主进程
    log('ERROR', 'bridge_listen_failed', {
      host: BRIDGE_HOST,
      port: BRIDGE_PORT,
      code: err.code || null,
      error: err.message,
    });
    await sessionPool.closeAll();
    sessionPool = null;
    bridge = null;
    pluginState = {
      ok: false,
      running: false,
      startedAt: null,
      reason: err.code === 'EADDRINUSE' ? 'port_in_use' : 'listen_error',
      message: `Failed to listen on ${BRIDGE_HOST}:${BRIDGE_PORT}: ${err.message}`,
    };
  }
}

/**
 * SillyTavern 退出清理钩子：关闭 HTTP 监听并彻底杀死全部 agy 子进程树。
 */
export async function exit() {
  log('INFO', 'plugin_exiting', {});
  try {
    if (bridge) {
      await bridge.close();
      bridge = null;
    }
  } finally {
    if (sessionPool) {
      await sessionPool.closeAll();
      sessionPool = null;
    }
    pluginState = {
      ok: false,
      running: false,
      startedAt: null,
      reason: 'stopped',
      message: 'Plugin has stopped.',
    };
  }
}
