// 独立宿主机运行入口：适用于 SillyTavern 运行在 Alpine Docker 容器内、agy CLI 安装在 Ubuntu/Debian 宿主机的场景
import fs from 'node:fs';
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

const PLUGIN_VERSION = '1.3.0';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(PLUGIN_DIR, 'agy-acp.log');
const WORKSPACES_ROOT = path.join(PLUGIN_DIR, 'workspaces');
const IN_DOCKER = process.env.AGY_ACP_IN_DOCKER === '1';
const BRIDGE_HOST = IN_DOCKER ? (process.env.AGY_ACP_HOST || '0.0.0.0') : '127.0.0.1';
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

function readRecentLogEntries(limit = 35) {
  try {
    if (!fs.existsSync(LOG_FILE)) return [];
    const raw = fs.readFileSync(LOG_FILE, 'utf8');
    const lines = raw.trim().split(/\r?\n/).filter(Boolean).slice(-limit).reverse();
    return lines.map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { ts: '', level: 'INFO', event: line };
      }
    });
  } catch {
    return [];
  }
}

async function runDoctorChecks() {
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  checks.push({
    name: 'Node.js 版本',
    ok: nodeMajor >= 20,
    level: nodeMajor >= 20 ? 'ok' : 'error',
    detail: `当前 v${process.versions.node}（要求 >= 20）`,
  });

  const agyExists = AGY_PATH.includes(path.sep) ? fs.existsSync(AGY_PATH) : true;
  checks.push({
    name: 'agy CLI 路径',
    ok: agyExists,
    level: agyExists ? 'ok' : 'error',
    detail: agyExists ? `已定位：${AGY_PATH}` : `未找到文件：${AGY_PATH}`,
  });

  const quota = await getQuotaSnapshot({ force: false });
  checks.push({
    name: 'agy 登录态与官方额度 (/usage)',
    ok: Boolean(quota?.ok),
    level: quota?.ok ? 'ok' : 'error',
    detail: quota?.ok
      ? `正常（已获取 ${(quota.groups || []).length} 个额度分组）`
      : `失败：${quota?.error || '请运行 agy 完成登录或检查资格验证'}`,
  });

  checks.push({
    name: '可用模型列表 (agy models)',
    ok: cachedModels.length > 0,
    level: cachedModels.length > 0 ? 'ok' : 'warn',
    detail: `已加载 ${cachedModels.length} 个模型`,
  });

  const stats = sessionPool.getStats();
  const activeSessions = stats.sessions || [];
  const hasFork = activeSessions.some((s) => s.supportsSessionFork === true);
  const hasImg = activeSessions.some((s) => s.supportsImagePrompt === true);
  checks.push({
    name: 'ACP 能力探测（图片 / Fork 回滚）',
    ok: true,
    level: activeSessions.length > 0 ? 'ok' : 'warn',
    detail: activeSessions.length > 0
      ? `活跃会话 ${activeSessions.length} 个 · 图片:${hasImg ? '支持' : '未声明'} · Fork:${hasFork ? '支持' : '未声明'}`
      : '尚未建立会话（在酒馆发一条消息后自动探测）',
  });

  return { ok: checks.every((c) => c.ok), checkedAt: new Date().toISOString(), checks };
}

const bridge = createBridgeServer({
  host: BRIDGE_HOST,
  port: BRIDGE_PORT,
  allowDockerBind: IN_DOCKER,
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
      mode: IN_DOCKER ? 'docker-bridge' : 'standalone',
      version: PLUGIN_VERSION,
      ok: true,
      running: true,
      startedAt,
      reason: 'ok',
      message: `Standalone bridge listening on http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
      bridgeUrl: `http://${IN_DOCKER ? 'agy-acp-bridge' : BRIDGE_HOST}:${BRIDGE_PORT}/v1`,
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
    getDoctor: () => runDoctorChecks(),
    getLogs: ({ limit }) => ({ ok: true, entries: readRecentLogEntries(limit) }),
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
