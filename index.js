// SillyTavern 服务端插件入口：单用户守卫、启动/关闭本地 HTTP 桥，挂载状态、官方额度查询、重置与运行期调参路由
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getConfigValue } from '../../src/util.js';
import {
  createLogger,
  DEFAULT_AGY_PATH,
  FALLBACK_MODELS,
  fetchAgyModels,
  fetchAgyQuota,
} from './acp.js';
import { createBridgeServer } from './bridge.js';
import { normalizeRegenerateMode, SessionPool } from './sessions.js';

const PLUGIN_VERSION = '1.3.0';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(PLUGIN_DIR, 'agy-acp.log');
const WORKSPACES_ROOT = path.join(PLUGIN_DIR, 'workspaces');
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.AGY_ACP_PORT || 8770);
const UPSTREAM_URL = String(process.env.AGY_ACP_UPSTREAM || '').trim().replace(/\/+$/, '');
const AGY_PATH = process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH;
const IDLE_MINUTES = Number(process.env.AGY_ACP_IDLE_MINUTES || 30);
const DEFAULT_TURN_TIMEOUT_SECONDS = Number(process.env.AGY_ACP_TURN_TIMEOUT_SECONDS || 300);
const DEFAULT_INCLUDE_THOUGHTS = process.env.AGY_ACP_INCLUDE_THOUGHTS === '1';
const DEFAULT_INLINE_ERRORS = process.env.AGY_ACP_INLINE_ERRORS !== '0';
const DEFAULT_AUTO_REBUILD = process.env.AGY_ACP_AUTO_REBUILD === '1';
const DEFAULT_WORLDBOOK_DELTA = process.env.AGY_ACP_WORLDBOOK_DELTA !== '0';
const DEFAULT_REGENERATE_MODE = normalizeRegenerateMode(process.env.AGY_ACP_REGENERATE_MODE || 'auto');
const DEFAULT_FETCH_REMOTE_IMAGES = process.env.AGY_ACP_FETCH_REMOTE_IMAGES !== '0';
const DEFAULT_VIRTUAL_WORKSPACE = process.env.AGY_ACP_VIRTUAL_WORKSPACE !== '0';
const HEARTBEAT_MS = Math.max(5, Number(process.env.AGY_ACP_HEARTBEAT_SECONDS || 10)) * 1000;

const QUOTA_AUTO_TTL_MS = 5 * 60 * 1000;
const QUOTA_MIN_COOLDOWN_MS = 15 * 1000;

export const info = {
  id: 'agy-acp',
  name: 'AGY ACP Bridge',
  description: 'Exposes local Google Antigravity (agy acp) as a localhost-only OpenAI-compatible endpoint with official quota inspection for SillyTavern.',
};

const log = createLogger(LOG_FILE);

let sessionPool = null;
let bridge = null;
let cachedModels = [...FALLBACK_MODELS];
let runtimeConfig = {
  turnTimeoutSeconds: Math.max(30, DEFAULT_TURN_TIMEOUT_SECONDS),
  includeThoughts: DEFAULT_INCLUDE_THOUGHTS,
  inlineErrors: DEFAULT_INLINE_ERRORS,
  autoRebuildOnEdit: DEFAULT_AUTO_REBUILD,
  injectWorldbookDelta: DEFAULT_WORLDBOOK_DELTA,
  regenerateMode: DEFAULT_REGENERATE_MODE,
  fetchRemoteImages: DEFAULT_FETCH_REMOTE_IMAGES,
  virtualWorkspace: DEFAULT_VIRTUAL_WORKSPACE,
  heartbeatSeconds: Math.round(HEARTBEAT_MS / 1000),
};
let quotaCache = null;
let quotaFetchedAtMs = 0;
let quotaInFlight = null;

let pluginState = {
  ok: false,
  running: false,
  startedAt: null,
  reason: 'uninitialized',
  message: 'Plugin has not initialized yet.',
};

async function getQuotaSnapshot({ force = false } = {}) {
  const now = Date.now();
  const ageMs = now - quotaFetchedAtMs;

  if (quotaCache && quotaCache.ok) {
    if (!force && ageMs < QUOTA_AUTO_TTL_MS) {
      return { ...quotaCache, cached: true, ageSeconds: Math.round(ageMs / 1000) };
    }
    if (force && ageMs < QUOTA_MIN_COOLDOWN_MS) {
      return {
        ...quotaCache,
        cached: true,
        cooldown: true,
        ageSeconds: Math.round(ageMs / 1000),
      };
    }
  }

  if (!quotaInFlight) {
    quotaInFlight = fetchAgyQuota(AGY_PATH, log)
      .then((res) => {
        if (res.ok || !quotaCache) {
          quotaCache = res;
          if (res.ok) {
            quotaFetchedAtMs = Date.now();
          }
        }
        return res;
      })
      .finally(() => {
        quotaInFlight = null;
      });
  }

  const fresh = await quotaInFlight;
  return { ...fresh, cached: false, ageSeconds: 0 };
}

async function proxyToUpstream(res, method, adminPath, body = undefined) {
  try {
    const upstreamRes = await fetch(`${UPSTREAM_URL}${adminPath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await upstreamRes.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: false, error: text.slice(0, 200) };
    }
    return res.status(upstreamRes.status).json(data);
  } catch (err) {
    return res.status(502).json({
      ok: false,
      running: false,
      reason: 'upstream_unreachable',
      error: `无法连接宿主机 AGY ACP 桥 (${UPSTREAM_URL}): ${err.message}`,
    });
  }
}

/**
 * SillyTavern 插件初始化入口。
 * @param {import('express').Router} router 挂载于 `/api/plugins/agy-acp`
 */
export async function init(router) {
  // 单用户守卫：严禁多用户模式下共用同一个 AGY 账号
  const enableUserAccounts = Boolean(getConfigValue('enableUserAccounts', false, 'boolean'));

  // 代理模式：适用于 SillyTavern 在 Alpine Docker 内、standalone.js 跑在宿主机的场景
  if (UPSTREAM_URL && !enableUserAccounts) {
    const parsedUpstream = new URL(UPSTREAM_URL);
    const allowedHosts = new Set(['127.0.0.1', 'localhost', 'host.docker.internal', 'agy-acp-bridge']);
    if (!allowedHosts.has(parsedUpstream.hostname)) {
      log('ERROR', 'upstream_host_forbidden', { upstream: UPSTREAM_URL });
      pluginState = {
        ok: false,
        running: false,
        startedAt: null,
        reason: 'upstream_host_forbidden',
        message: `AGY_ACP_UPSTREAM 仅允许回环地址（127.0.0.1 / localhost / host.docker.internal）`,
      };
    } else {
      router.get('/status', (_req, res) => proxyToUpstream(res, 'GET', '/admin/status'));
      router.get('/quota', (req, res) => {
        const force = req.query?.force === '1' || req.query?.force === 'true';
        return proxyToUpstream(res, 'GET', `/admin/quota${force ? '?force=1' : ''}`);
      });
      router.post('/reset', (req, res) => proxyToUpstream(res, 'POST', '/admin/reset', req.body || {}));
      router.post('/config', (req, res) => proxyToUpstream(res, 'POST', '/admin/config', req.body || {}));
      pluginState = {
        ok: true,
        running: true,
        startedAt: new Date().toISOString(),
        reason: 'proxy',
        message: `Proxying admin API to ${UPSTREAM_URL}`,
      };
      console.log(`[agy-acp] v${PLUGIN_VERSION} Proxy mode active -> ${UPSTREAM_URL}`);
      return;
    }
  }

  router.get('/status', (_req, res) => {
    res.json({
      plugin: info.id,
      version: PLUGIN_VERSION,
      ...pluginState,
      bridgeUrl: `http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1`,
      modelsCount: cachedModels.length,
      models: cachedModels,
      config: { ...runtimeConfig },
      tier: sessionPool?.latestTier || null,
      pool: sessionPool ? sessionPool.getStats() : null,
      quota: quotaCache
        ? {
            ...quotaCache,
            ageSeconds: quotaFetchedAtMs ? Math.round((Date.now() - quotaFetchedAtMs) / 1000) : null,
          }
        : null,
    });
  });

  router.get('/quota', async (req, res) => {
    if (!pluginState.running) {
      return res.status(503).json({
        ok: false,
        error: pluginState.message || 'AGY ACP Bridge is not running',
      });
    }
    const force = req.query?.force === '1' || req.query?.force === 'true';
    const snapshot = await getQuotaSnapshot({ force });
    return res.json({
      ...snapshot,
      tier: sessionPool?.latestTier || null,
    });
  });

  router.post('/reset', async (req, res) => {
    if (!sessionPool) {
      return res.status(503).json({ ok: false, error: 'Session pool is not active' });
    }
    if (req.body?.clearWarnings) {
      sessionPool.clearWarnings();
      return res.json({ ok: true, clearedWarnings: true });
    }
    const chatKey = typeof req.body?.chatKey === 'string' ? req.body.chatKey.trim() : '';
    const result = await sessionPool.resetSessions(chatKey);
    return res.json({ ok: true, ...result });
  });

  router.post('/config', (req, res) => {
    if (!sessionPool) {
      return res.status(503).json({ ok: false, error: 'Session pool is not active' });
    }
    const body = req.body || {};
    if (typeof body.turnTimeoutSeconds === 'number' && Number.isFinite(body.turnTimeoutSeconds)) {
      runtimeConfig.turnTimeoutSeconds = Math.max(30, Math.min(900, Math.round(body.turnTimeoutSeconds)));
    }
    if (typeof body.includeThoughts === 'boolean') {
      runtimeConfig.includeThoughts = body.includeThoughts;
    }
    if (typeof body.inlineErrors === 'boolean') {
      runtimeConfig.inlineErrors = body.inlineErrors;
    }
    if (typeof body.autoRebuildOnEdit === 'boolean') {
      runtimeConfig.autoRebuildOnEdit = body.autoRebuildOnEdit;
    }
    if (typeof body.injectWorldbookDelta === 'boolean') {
      runtimeConfig.injectWorldbookDelta = body.injectWorldbookDelta;
    }
    if (typeof body.regenerateMode === 'string') {
      runtimeConfig.regenerateMode = normalizeRegenerateMode(body.regenerateMode);
    }
    if (typeof body.fetchRemoteImages === 'boolean') {
      runtimeConfig.fetchRemoteImages = body.fetchRemoteImages;
    }
    if (typeof body.virtualWorkspace === 'boolean') {
      runtimeConfig.virtualWorkspace = body.virtualWorkspace;
    }

    sessionPool.updateConfig({
      turnTimeoutSeconds: runtimeConfig.turnTimeoutSeconds,
      includeThoughts: runtimeConfig.includeThoughts,
      autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
      injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
      regenerateMode: runtimeConfig.regenerateMode,
      fetchRemoteImages: runtimeConfig.fetchRemoteImages,
      virtualWorkspace: runtimeConfig.virtualWorkspace,
    });

    return res.json({ ok: true, config: { ...runtimeConfig } });
  });

  // 单用户守卫：严禁多用户模式下共用同一个 AGY 账号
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

  fetchAgyModels(AGY_PATH, log).then((models) => {
    cachedModels = models;
  });

  sessionPool = new SessionPool({
    agyPath: AGY_PATH,
    workspacesRoot: WORKSPACES_ROOT,
    idleTimeoutMs: Math.max(1, IDLE_MINUTES) * 60 * 1000,
    turnTimeoutMs: runtimeConfig.turnTimeoutSeconds * 1000,
    includeThoughts: runtimeConfig.includeThoughts,
    autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
    injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
    regenerateMode: runtimeConfig.regenerateMode,
    fetchRemoteImages: runtimeConfig.fetchRemoteImages,
    virtualWorkspace: runtimeConfig.virtualWorkspace,
    useSandbox: true,
    log,
  });

  bridge = createBridgeServer({
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    sessionPool,
    getModels: () => cachedModels,
    getRuntimeOptions: () => ({
      inlineErrors: runtimeConfig.inlineErrors,
      includeThoughts: runtimeConfig.includeThoughts,
      heartbeatMs: HEARTBEAT_MS,
    }),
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
    console.log(`[agy-acp] v${PLUGIN_VERSION} Bridge listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1`);
    getQuotaSnapshot({ force: false }).catch(() => {});
  } catch (err) {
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
