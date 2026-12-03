#!/usr/bin/env node
// AGY ACP Bridge 一键运维与体检工具：node manage.mjs <doctor|status|logs|update>
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AGY_PATH, fetchAgyModels, fetchAgyQuota } from './acp.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(ROOT, 'agy-acp.log');
const PORT = Number(process.env.AGY_ACP_PORT || 8770);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const AGY_PATH = process.env.AGY_ACP_BIN || DEFAULT_AGY_PATH;
const cmd = (process.argv[2] || 'doctor').toLowerCase();

function ok(msg) {
  console.log(`  [OK]   ${msg}`);
}
function warn(msg) {
  console.log(`  [WARN] ${msg}`);
}
function fail(msg) {
  console.log(`  [FAIL] ${msg}`);
}

async function runDoctor() {
  console.log('\n=== AGY ACP Bridge 一键体检 (Doctor) ===\n');

  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  if (nodeMajor >= 20) ok(`Node.js v${process.versions.node}`);
  else fail(`Node.js v${process.versions.node} 过低，需要 >= 20`);

  const hasPathSep = AGY_PATH.includes(path.sep) || AGY_PATH.includes('/');
  if (!hasPathSep || fs.existsSync(AGY_PATH)) {
    ok(`agy CLI: ${AGY_PATH}`);
  } else {
    fail(`未找到 agy CLI: ${AGY_PATH}`);
  }

  const quota = await fetchAgyQuota(AGY_PATH);
  if (quota.ok) {
    ok(`agy 登录态与额度查询正常（${quota.groups.length} 个分组）`);
  } else {
    fail(`agy /usage 失败：${quota.error || '请运行 agy 完成登录'}`);
  }

  const models = await fetchAgyModels(AGY_PATH);
  ok(`模型列表可用：${models.length} 个`);

  try {
    const res = await fetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const data = await res.json();
      ok(`本地桥接运行中：${BASE_URL}（活跃会话 ${data.activeSessions || 0} 个，Web 控制台：${BASE_URL}/）`);
    } else {
      warn(`桥接返回 HTTP ${res.status}`);
    }
  } catch {
    warn(`桥接未运行（${BASE_URL} 无响应）。启动方式：node standalone.js`);
  }

  if (process.platform === 'linux') {
    try {
      const out = execSync('docker ps --format "{{.Names}}"', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
      if (out.includes('sillytavern')) {
        try {
          execSync(`docker exec sillytavern wget -qO- ${BASE_URL}/health`, {
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 4000,
          });
          ok('Docker 容器 sillytavern 已连通宿主机 8770 桥接');
        } catch {
          warn('检测到 sillytavern 容器，但容器内无法直连 127.0.0.1:8770（请确认容器启用 --network host 或使用 docker-compose 双容器方案）');
        }
      }
    } catch {
      // 无 docker 权限或未安装 docker，忽略
    }
  }
  console.log('');
}

async function runStatus() {
  try {
    const res = await fetch(`${BASE_URL}/admin/status`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    console.log(JSON.stringify({
      version: data.version,
      mode: data.mode,
      bridgeUrl: data.bridgeUrl,
      modelsCount: data.modelsCount,
      tier: data.tier,
      activeSessions: data.pool?.activeSessions,
      totals: data.pool?.totals,
      config: data.config,
    }, null, 2));
  } catch (err) {
    fail(`无法获取状态（${BASE_URL}/admin/status）：${err.message}`);
    process.exitCode = 1;
  }
}

function runLogs() {
  const limit = Number(process.argv[3] || 25);
  if (!fs.existsSync(LOG_FILE)) {
    console.log('暂无日志文件:', LOG_FILE);
    return;
  }
  const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/).filter(Boolean).slice(-limit);
  for (const line of lines) {
    try {
      const e = JSON.parse(line);
      const t = e.ts ? e.ts.slice(11, 19) : '';
      const rest = Object.entries(e)
        .filter(([k]) => !['ts', 'level', 'event'].includes(k))
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' ');
      console.log(`[${t}] ${e.level.padEnd(5)} ${e.event} ${rest}`);
    } catch {
      console.log(line);
    }
  }
}

function runUpdate() {
  console.log('正在拉取最新代码...');
  execSync('git pull --ff-only', { cwd: ROOT, stdio: 'inherit' });
  if (process.platform === 'linux') {
    try {
      const active = execSync('systemctl is-active agy-acp-bridge', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
      if (active === 'active') {
        console.log('检测到 systemd 服务 agy-acp-bridge，正在重启...');
        execSync('systemctl restart agy-acp-bridge', { stdio: 'inherit' });
        ok('更新并重启完成！');
        return;
      }
    } catch {
      // 非 systemd 启动
    }
  }
  console.log('代码已更新！请重启 standalone.js 或 SillyTavern 使新版本生效。');
}

switch (cmd) {
  case 'doctor':
    await runDoctor();
    break;
  case 'status':
    await runStatus();
    break;
  case 'logs':
    runLogs();
    break;
  case 'update':
    runUpdate();
    break;
  default:
    console.log('用法: node manage.mjs <doctor|status|logs|update>');
    break;
}
