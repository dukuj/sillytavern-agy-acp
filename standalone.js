// 独立宿主机运行入口：适用于 SillyTavern 运行在 Alpine Docker 容器内、agy CLI 安装在 Ubuntu/Debian 宿主机的场景
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  createLogger,
  DEFAULT_AGY_PATH,
  FALLBACK_MODELS,
  fetchAgyModels,
  fetchAgyQuota,
} from './acp.js';
import { createBridgeServer } from './bridge.js';
import { normalizeRegenerateMode, SessionPool } from './sessions.js';

const PLUGIN_VERSION = '1.2.0';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(PLUGIN_DIR, 'agy-acp.log');
const WORKSPACES_ROOT = path.join(PLUGIN_DIR, 'workspaces');
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = Number(process.env.AGY_ACP_PORT || 8770);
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

const log = createLogger(LOG_FILE);

let cachedModels = [...FALLBACK_MODELS];
const runtimeConfig = {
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
const startedAt = new Date().toISOString();

async function getQuotaSnapshot({ force = false } = {}) {
  const now = Date.now();
  const ageMs = now - quotaFetchedAtMs;

  if (quotaCache && quotaCache.ok) {
    if (!force && ageMs < QUOTA_AUTO_TTL_MS) {
      return { ...quotaCache, cached: true, ageSeconds: Math.round(ageMs / 1000) };
    }
    if (force && ageMs < QUOTA_MIN_COOLDOWN_MS) {
      return { ...quotaCache, cached: true, cooldown: true, ageSeconds: Math.round(ageMs / 1000) };
    }
  }

  if (!quotaInFlight) {
    quotaInFlight = fetchAgyQuota(AGY_PATH, log)
      .then((res) => {
        if (res.ok || !quotaCache) {
          quotaCache = res;
          if (res.ok) quotaFetchedAtMs = Date.now();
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

fetchAgyModels(AGY_PATH, log).then((models) => {
  cachedModels = models;
});

const sessionPool = new SessionPool({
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

const bridge = createBridgeServer({
  host: BRIDGE_HOST,
  port: BRIDGE_PORT,
  sessionPool,
  getModels: () => cachedModels,
  getRuntimeOptions: () => ({
    inlineErrors: runtimeConfig.inlineErrors,
    includeThoughts: runtimeConfig.includeThoughts,
    heartbeatMs: HEARTBEAT_MS,
  }),
  adminHandlers: {
    getStatus: () => ({
      plugin: 'agy-acp',
      mode: 'standalone',
      version: PLUGIN_VERSION,
      ok: true,
      running: true,
      startedAt,
      reason: 'ok',
      message: `Standalone bridge listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
      bridgeUrl: `http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1`,
      modelsCount: cachedModels.length,
      models: cachedModels,
      config: { ...runtimeConfig },
      tier: sessionPool.latestTier || null,
      pool: sessionPool.getStats(),
      quota: quotaCache
        ? {
            ...quotaCache,
            ageSeconds: quotaFetchedAtMs ? Math.round((Date.now() - quotaFetchedAtMs) / 1000) : null,
          }
        : null,
    }),
    getQuota: async ({ force }) => {
      const snapshot = await getQuotaSnapshot({ force });
      return { ...snapshot, tier: sessionPool.latestTier || null };
    },
    postReset: async (body) => {
      if (body?.clearWarnings) {
        sessionPool.clearWarnings();
        return { ok: true, clearedWarnings: true };
      }
      const chatKey = typeof body?.chatKey === 'string' ? body.chatKey.trim() : '';
      const result = await sessionPool.resetSessions(chatKey);
      return { ok: true, ...result };
    },
    postConfig: (body = {}) => {
      if (typeof body.turnTimeoutSeconds === 'number' && Number.isFinite(body.turnTimeoutSeconds)) {
        runtimeConfig.turnTimeoutSeconds = Math.max(30, Math.min(900, Math.round(body.turnTimeoutSeconds)));
      }
      if (typeof body.includeThoughts === 'boolean') runtimeConfig.includeThoughts = body.includeThoughts;
      if (typeof body.inlineErrors === 'boolean') runtimeConfig.inlineErrors = body.inlineErrors;
      if (typeof body.autoRebuildOnEdit === 'boolean') runtimeConfig.autoRebuildOnEdit = body.autoRebuildOnEdit;
      if (typeof body.injectWorldbookDelta === 'boolean') runtimeConfig.injectWorldbookDelta = body.injectWorldbookDelta;
      if (typeof body.regenerateMode === 'string') runtimeConfig.regenerateMode = normalizeRegenerateMode(body.regenerateMode);
      if (typeof body.fetchRemoteImages === 'boolean') runtimeConfig.fetchRemoteImages = body.fetchRemoteImages;
      if (typeof body.virtualWorkspace === 'boolean') runtimeConfig.virtualWorkspace = body.virtualWorkspace;

      sessionPool.updateConfig({
        turnTimeoutSeconds: runtimeConfig.turnTimeoutSeconds,
        includeThoughts: runtimeConfig.includeThoughts,
        autoRebuildOnEdit: runtimeConfig.autoRebuildOnEdit,
        injectWorldbookDelta: runtimeConfig.injectWorldbookDelta,
        regenerateMode: runtimeConfig.regenerateMode,
        fetchRemoteImages: runtimeConfig.fetchRemoteImages,
        virtualWorkspace: runtimeConfig.virtualWorkspace,
      });

      return { ok: true, config: { ...runtimeConfig } };
    },
  },
  log,
});

await bridge.start();
console.log(`[agy-acp] v${PLUGIN_VERSION} Standalone Bridge listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}/v1/chat/completions`);
getQuotaSnapshot({ force: false }).catch(() => {});

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[agy-acp] Received ${sig}, shutting down...`);
  try {
    await bridge.close();
  } finally {
    await sessionPool.closeAll();
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
