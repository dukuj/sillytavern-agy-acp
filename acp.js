// ACP JSON-RPC 2.0（NDJSON）客户端：管理 agy 子进程生命周期、握手、建会话、发轮次、工具权限拒绝与官方额度查询
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

function resolveDefaultAgyPath() {
  const candidates =
    process.platform === 'win32'
      ? [
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
          path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
        ]
      : [
          path.join(os.homedir(), '.local', 'bin', 'agy'),
          '/usr/local/bin/agy',
          '/usr/bin/agy',
        ];

  for (const candidate of candidates.filter(Boolean)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return process.platform === 'win32' ? 'agy.exe' : 'agy';
}

export const DEFAULT_AGY_PATH = resolveDefaultAgyPath();

export const FALLBACK_MODELS = [
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-neon-xhigh',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator-argon',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-opus-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
  'claude-sonnet-5-5-high',
];

/**
 * 创建仅记录事件元数据、不记录角色卡或对话正文的脱敏文件日志器（内置 5MB 自动轮转）。
 * @param {string} logFilePath
 * @param {object} [options]
 * @param {number} [options.maxBytes]
 */
export function createLogger(logFilePath, { maxBytes = 5 * 1024 * 1024 } = {}) {
  fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
  let writesSinceCheck = 50;

  const maybeRotate = () => {
    try {
      if (fs.existsSync(logFilePath)) {
        const stat = fs.statSync(logFilePath);
        if (stat.size >= maxBytes) {
          const backupPath = `${logFilePath}.old`;
          try {
            if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
          } catch {
            // ignore
          }
          fs.renameSync(logFilePath, backupPath);
        }
      }
    } catch {
      // 日志轮转异常不应中断主流程
    }
  };

  return function log(level, event, meta = undefined) {
    const entry = {
      ts: new Date().toISOString(),
      level: String(level || 'INFO').toUpperCase(),
      event: String(event || 'unknown'),
      ...(meta && typeof meta === 'object' ? meta : {}),
    };
    const line = JSON.stringify(entry) + '\n';
    try {
      if (++writesSinceCheck >= 50) {
        writesSinceCheck = 0;
        maybeRotate();
      }
      fs.appendFileSync(logFilePath, line, 'utf8');
    } catch {
      // 日志落盘异常不应中断主流程
    }
    if (entry.level === 'ERROR') {
      console.error(`[agy-acp] ${entry.event}`, meta || '');
    }
  };
}

/**
 * 启动时调用一次 `agy models` 拉取可用模型列表，失败则回退到硬编码列表。
 * @param {string} agyPath
 * @param {(level: string, event: string, meta?: object) => void} [log]
 * @returns {Promise<string[]>}
 */
export async function fetchAgyModels(agyPath = DEFAULT_AGY_PATH, log = () => {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (models, source, extra = {}) => {
      if (settled) return;
      settled = true;
      log('INFO', 'models_loaded', { source, count: models.length, ...extra });
      resolve(models);
    };

    let child;
    try {
      child = spawn(agyPath, ['models'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      log('WARN', 'models_fetch_spawn_failed', { error: err.message });
      finish([...FALLBACK_MODELS], 'fallback');
      return;
    }

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      log('WARN', 'models_fetch_timeout', { timeoutMs: 30000 });
      finish([...FALLBACK_MODELS], 'fallback');
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 30_000);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      log('WARN', 'models_fetch_error', { error: err.message });
      finish([...FALLBACK_MODELS], 'fallback');
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      if (code !== 0) {
        log('WARN', 'models_fetch_nonzero_exit', {
          code,
          stderr: stderr.trim().slice(0, 200),
        });
        finish([...FALLBACK_MODELS], 'fallback');
        return;
      }

      const seen = new Set();
      const parsed = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('Fetching ')) continue;
        // `agy models` 输出格式为 `<modelId>\t<displayName>` 或单独 `<modelId>`
        const [firstCol] = line.split('\t');
        const id = (firstCol || '').trim();
        if (/^[a-z0-9][a-z0-9._-]*$/i.test(id) && !/\s/.test(id) && !seen.has(id)) {
          seen.add(id);
          parsed.push(id);
        }
      }

      if (parsed.length === 0) {
        log('WARN', 'models_fetch_empty_output', {});
        finish([...FALLBACK_MODELS], 'fallback');
        return;
      }

      finish(parsed, 'cli');
    });
  });
}

/**
 * 通过官方 CLI `agy --print /usage --output-format json` 获取当前账号实时剩余额度（零 Token 消耗，不读取任何凭据文件）。
 * @param {string} agyPath
 * @param {(level: string, event: string, meta?: object) => void} [log]
 */
export async function fetchAgyQuota(agyPath = DEFAULT_AGY_PATH, log = () => {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = spawn(agyPath, ['--print', '/usage', '--output-format', 'json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      log('WARN', 'quota_fetch_spawn_failed', { error: err.message });
      finish({ ok: false, error: err.message, fetchedAt: new Date().toISOString(), groups: [] });
      return;
    }

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      log('WARN', 'quota_fetch_timeout', { timeoutMs: 25000 });
      finish({ ok: false, error: 'Querying agy /usage timed out', fetchedAt: new Date().toISOString(), groups: [] });
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, 25_000);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      log('WARN', 'quota_fetch_error', { error: err.message });
      finish({ ok: false, error: err.message, fetchedAt: new Date().toISOString(), groups: [] });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;

      const startIdx = stdout.indexOf('{');
      const endIdx = stdout.lastIndexOf('}');
      if (code !== 0 || startIdx < 0 || endIdx <= startIdx) {
        const errMsg = stderr.trim().slice(0, 200) || `agy /usage exited with code ${code}`;
        log('WARN', 'quota_fetch_failed', { code, error: errMsg });
        finish({ ok: false, error: errMsg, fetchedAt: new Date().toISOString(), groups: [] });
        return;
      }

      try {
        const parsed = JSON.parse(stdout.slice(startIdx, endIdx + 1));
        const rawGroups = Array.isArray(parsed?.command?.data?.groups)
          ? parsed.command.data.groups
          : [];
        const groups = rawGroups.map((group) => ({
          name: String(group?.name || 'Unknown'),
          description: String(group?.description || ''),
          buckets: Array.isArray(group?.buckets)
            ? group.buckets.map((b) => {
                const frac =
                  typeof b?.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
                    ? Math.max(0, Math.min(1, b.remaining_fraction))
                    : null;
                const resetTime =
                  typeof b?.reset_time === 'string' && !b.reset_time.startsWith('1970-01-01')
                    ? b.reset_time
                    : null;
                return {
                  id: String(b?.id || ''),
                  name: String(b?.name || ''),
                  window: String(b?.window || ''),
                  description: String(b?.description || ''),
                  remainingFraction: frac,
                  remainingPercent: frac === null ? null : Math.round(frac * 1000) / 10,
                  resetTime,
                };
              })
            : [],
        }));

        log('INFO', 'quota_loaded', { groups: groups.length });
        finish({
          ok: true,
          fetchedAt: new Date().toISOString(),
          description: String(parsed?.command?.data?.description || ''),
          groups,
        });
      } catch (err) {
        log('WARN', 'quota_parse_failed', { error: err.message });
        finish({ ok: false, error: `Failed to parse quota JSON: ${err.message}`, fetchedAt: new Date().toISOString(), groups: [] });
      }
    });
  });
}

/**
 * Windows 下使用 `taskkill /PID <pid> /T /F`（Linux/macOS 使用 `pkill -P`）彻底杀死 `agy acp` 及其 worker 子进程树。
 * @param {import('node:child_process').ChildProcess | null} child
 * @returns {Promise<void>}
 */
export async function killProcessTree(child) {
  if (!child || !child.pid) return;
  const pid = child.pid;

  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      let killer;
      try {
        killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      timer.unref?.();
      killer.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
      killer.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  } else {
    await new Promise((resolve) => {
      let killer;
      try {
        killer = spawn('pkill', ['-KILL', '-P', String(pid)], { stdio: 'ignore' });
      } catch {
        resolve();
        return;
      }
      const timer = setTimeout(() => resolve(), 2000);
      timer.unref?.();
      killer.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
      killer.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  try {
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGKILL');
    }
  } catch {
    // 已退出则忽略
  }
}

const SAFE_READONLY_CMDS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'pwd']);
const SHELL_META_RE = /[;&|`$><\r\n]/;

/**
 * 判断路径是否严格位于允许的工作区目录内（防止 `../` 越权访问）。
 * @param {string} baseDir
 * @param {string} targetPath
 */
export function isPathInsideWorkspace(baseDir, targetPath) {
  if (!baseDir || !targetPath) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, targetPath);
  return (
    resolvedTarget === resolvedBase ||
    resolvedTarget.startsWith(resolvedBase + path.sep)
  );
}

/**
 * 虚拟工作区模式下，判断 ACP 工具权限请求是否为「严格限定在当前工作区内的只读操作」。
 * 任何写入、删除、网络、管道/命令拼接或越出工作区的路径一律拒绝。
 * @param {object} params
 * @param {string} cwd
 * @returns {boolean}
 */
export function isSafeReadOnlyPermission(params, cwd) {
  if (!cwd || !params || typeof params !== 'object') return false;
  const toolCall = params.toolCall || params.tool_call || {};
  const kind = String(toolCall.kind || '').toLowerCase();
  const title = String(toolCall.title || '').trim();
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];

  // 若携带文件路径列表，所有路径必须严格在 cwd 内
  for (const loc of locations) {
    const locPath = typeof loc === 'string' ? loc : loc?.path;
    if (locPath && !isPathInsideWorkspace(cwd, locPath)) {
      return false;
    }
  }

  // 1. 明确的只读文件/搜索类工具（且非执行/写入/删除）
  if (kind === 'read' || kind === 'search') {
    return true;
  }

  // 2. 严格白名单的只读查看命令（如 `ls -la`、`cat world_info.md`）
  if (!title || SHELL_META_RE.test(title)) {
    return false;
  }
  const tokens = title.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const cmd = tokens[0].toLowerCase();
  if (!SAFE_READONLY_CMDS.has(cmd)) {
    return false;
  }

  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i];
    if (arg.startsWith('-')) continue;
    if (arg.includes('..')) return false;
    if (arg.startsWith('~')) return false;
    if ((arg.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(arg)) && !isPathInsideWorkspace(cwd, arg)) {
      return false;
    }
  }

  return true;
}

export class AcpClient extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} [options.agyPath]
   * @param {string} options.cwd
   * @param {string} [options.chatKey]
   * @param {boolean} [options.includeThoughts]
   * @param {boolean} [options.useSandbox]
   * @param {boolean} [options.virtualWorkspace]
   * @param {(level: string, event: string, meta?: object) => void} [options.log]
   */
  constructor(options) {
    super();
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.cwd = options.cwd;
    this.chatKey = options.chatKey || 'unknown';
    this.includeThoughts = Boolean(options.includeThoughts);
    this.useSandbox = options.useSandbox !== false;
    this.virtualWorkspace = Boolean(options.virtualWorkspace);
    this.log = options.log || (() => {});

    this.child = null;
    this.nextId = 1;
    this.stdoutBuffer = '';
    this.pending = new Map();
    this.activeTurn = null;

    this.sessionId = null;
    this.currentModel = null;
    this.supportsSessionClose = false;
    this.supportsSessionFork = false;
    this.supportsSystemPromptAppend = false;
    /** @type {boolean | null} */
    this.supportsImagePrompt = null;
    /** @type {boolean | null} */
    this.supportsAudioPrompt = null;
    this.availableCommands = [];
    this.availableModels = [];
    this.contextWindow = null;
    this.tier = null;
    this.closed = false;
    this.closing = false;
  }

  isAlive() {
    return Boolean(
      this.child &&
      !this.closed &&
      !this.closing &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.child.stdin &&
      !this.child.stdin.destroyed,
    );
  }

  /**
   * 启动 `agy acp` 子进程并完成 `initialize` 握手。
   */
  async start() {
    fs.mkdirSync(this.cwd, { recursive: true });

    const args = ['acp', '--process-per-session'];
    if (this.useSandbox) {
      args.push('--sandbox');
    }

    this.child = spawn(this.agyPath, args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const pid = this.child.pid;
    this.log('INFO', 'acp_spawned', { chatKey: this.chatKey, pid, args });

    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');

    this.child.stdout.on('data', (chunk) => {
      this.#onStdoutData(chunk);
    });

    this.child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) {
        this.log('WARN', 'acp_stderr', {
          chatKey: this.chatKey,
          pid,
          message: text.slice(0, 300),
        });
      }
    });

    this.child.on('error', (err) => {
      this.closed = true;
      this.log('ERROR', 'acp_process_error', {
        chatKey: this.chatKey,
        pid,
        error: err.message,
      });
      this.#rejectAllPending(new Error(`ACP process error: ${err.message}`));
      this.emit('error', err);
    });

    this.child.on('exit', (code, signal) => {
      this.closed = true;
      this.log('INFO', 'acp_process_exit', {
        chatKey: this.chatKey,
        pid,
        code,
        signal,
      });
      this.#rejectAllPending(new Error(`ACP process exited (code=${code}, signal=${signal})`));
      this.emit('exit', { code, signal });
    });

    const initResult = await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: this.virtualWorkspace,
            writeTextFile: false,
          },
        },
      },
      30_000,
    );

    this.supportsSystemPromptAppend = Boolean(
      initResult?._meta?.antigravity?.systemPrompt?.append ||
      initResult?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append,
    );
    const sessionCaps =
      initResult?.agentCapabilities?.sessionCapabilities ||
      initResult?.agentCapabilities?.session_capabilities ||
      {};
    this.supportsSessionClose = Boolean(sessionCaps.close);
    this.supportsSessionFork = Boolean(sessionCaps.fork);

    const promptCaps =
      initResult?.agentCapabilities?.promptCapabilities ||
      initResult?.agentCapabilities?.prompt_capabilities ||
      null;
    if (promptCaps && typeof promptCaps === 'object') {
      if (typeof promptCaps.image === 'boolean') {
        this.supportsImagePrompt = promptCaps.image;
      }
      if (typeof promptCaps.audio === 'boolean') {
        this.supportsAudioPrompt = promptCaps.audio;
      }
    }

    this.log('INFO', 'acp_initialized', {
      chatKey: this.chatKey,
      pid,
      agentVersion: initResult?.agentInfo?.version || 'unknown',
      supportsSystemPromptAppend: this.supportsSystemPromptAppend,
      supportsSessionClose: this.supportsSessionClose,
      supportsSessionFork: this.supportsSessionFork,
      supportsImagePrompt: this.supportsImagePrompt,
      supportsAudioPrompt: this.supportsAudioPrompt,
    });

    return initResult;
  }

  /**
   * 建立新 ACP 会话，并通过 `_meta.antigravity.systemPrompt.append` 注入系统提示词。
   * @param {object} params
   * @param {string} [params.systemPrompt]
   */
  async newSession({ systemPrompt = '' } = {}) {
    const params = {
      cwd: this.cwd,
      mcpServers: [],
    };

    if (systemPrompt) {
      params._meta = {
        antigravity: {
          systemPrompt: {
            append: systemPrompt,
          },
        },
      };
    }

    const result = await this.request('session/new', params, 60_000);
    if (!result?.sessionId) {
      throw new Error('ACP session/new did not return a sessionId');
    }

    this.sessionId = result.sessionId;
    this.availableModels = Array.isArray(result.models?.availableModels)
      ? result.models.availableModels
      : [];
    const tierObj = result?._meta?.antigravity?.tier;
    if (tierObj && typeof tierObj === 'object') {
      this.tier = {
        id: String(tierObj.id || ''),
        name: String(tierObj.name || ''),
      };
    }

    this.log('INFO', 'acp_session_created', {
      chatKey: this.chatKey,
      sessionId: this.sessionId,
      systemPromptChars: systemPrompt.length,
      supportsSystemPromptAppend: this.supportsSystemPromptAppend,
      tier: this.tier?.name || null,
    });

    return result;
  }

  /**
   * 切换当前会话模型（失败不致命，仅记日志）。
   * @param {string} modelId
   */
  async setModel(modelId) {
    if (!modelId || !this.sessionId) return;
    if (this.currentModel === modelId) return;

    try {
      await this.request(
        'session/set_model',
        {
          sessionId: this.sessionId,
          modelId,
        },
        15_000,
      );
      this.currentModel = modelId;
      this.log('INFO', 'acp_model_set', {
        chatKey: this.chatKey,
        sessionId: this.sessionId,
        modelId,
      });
    } catch (err) {
      this.log('WARN', 'acp_model_set_failed', {
        chatKey: this.chatKey,
        sessionId: this.sessionId,
        modelId,
        error: err.message,
      });
    }
  }

  /**
   * 从指定会话（默认当前会话）分叉出一个新的独立 ACP 会话（继承上下文与云端前缀缓存）。
   * @param {string} [sourceSessionId]
   * @returns {Promise<string>} 新分叉出的 sessionId
   */
  async forkSession(sourceSessionId = this.sessionId) {
    if (!sourceSessionId) {
      throw new Error('Cannot fork ACP session: no source sessionId');
    }
    const result = await this.request(
      'session/fork',
      {
        sessionId: sourceSessionId,
        cwd: this.cwd,
        mcpServers: [],
      },
      60_000,
    );
    if (!result?.sessionId) {
      throw new Error('ACP session/fork did not return a sessionId');
    }
    this.log('INFO', 'acp_session_forked', {
      chatKey: this.chatKey,
      sourceSessionId,
      newSessionId: result.sessionId,
    });
    return result.sessionId;
  }

  /**
   * 关闭指定 sessionId（不影响子进程与其他会话）。
   * @param {string} targetSessionId
   */
  async closeSession(targetSessionId) {
    if (!targetSessionId || !this.supportsSessionClose || !this.isAlive()) return;
    try {
      await this.request('session/close', { sessionId: targetSessionId }, 3000);
    } catch {
      // ignore
    }
  }

  /**
   * 发送单轮 `session/prompt`，流式收集 `session/update` 增量并处理超时与客户端中断。
   * 支持标准 ACP 多模态 `ContentBlock[]`（text / image / audio）与独立思考流回调。
   * @param {string} userText
   * @param {object} [options]
   * @param {Array<{type: string, mimeType?: string, data?: string, text?: string}>} [options.mediaBlocks]
   * @param {(deltaText: string) => void} [options.onChunk]
   * @param {(deltaThought: string) => void} [options.onThoughtChunk]
   * @param {number} [options.timeoutMs]
   * @param {boolean} [options.includeThoughts]
   * @param {AbortSignal} [options.signal]
   */
  async prompt(
    userText,
    { mediaBlocks = [], onChunk, onThoughtChunk, timeoutMs = 300_000, includeThoughts, signal } = {},
  ) {
    if (!this.sessionId) {
      throw new Error('ACP session is not initialized');
    }
    if (!this.isAlive()) {
      throw new Error('ACP client subprocess is not alive');
    }

    const emitThoughts = includeThoughts !== undefined ? Boolean(includeThoughts) : this.includeThoughts;
    let fullText = '';
    let fullThoughts = '';
    let thoughtChars = 0;
    let permissionDeniedCount = 0;
    let timedOut = false;
    let aborted = false;
    let streamingStopped = false;

    this.activeTurn = {
      onMessageChunk: (delta) => {
        if (streamingStopped || !delta) return;
        fullText += delta;
        if (typeof onChunk === 'function') {
          onChunk(delta);
        }
      },
      onThoughtChunk: (delta) => {
        if (!delta) return;
        thoughtChars += delta.length;
        fullThoughts += delta;
        if (!emitThoughts || streamingStopped) return;
        if (typeof onThoughtChunk === 'function') {
          onThoughtChunk(delta);
        } else {
          fullText += delta;
          if (typeof onChunk === 'function') {
            onChunk(delta);
          }
        }
      },
      onPermissionDenied: () => {
        permissionDeniedCount += 1;
      },
    };

    const promptBlocks = [];
    if (typeof userText === 'string' && userText.length > 0) {
      promptBlocks.push({ type: 'text', text: userText });
    }
    let droppedUnsupportedMedia = 0;
    if (Array.isArray(mediaBlocks) && mediaBlocks.length > 0) {
      for (const block of mediaBlocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'image' && this.supportsImagePrompt === false) {
          droppedUnsupportedMedia += 1;
          continue;
        }
        if (block.type === 'audio' && this.supportsAudioPrompt === false) {
          droppedUnsupportedMedia += 1;
          continue;
        }
        promptBlocks.push(block);
      }
    }
    if (droppedUnsupportedMedia > 0) {
      this.log('WARN', 'acp_media_dropped_unsupported', {
        chatKey: this.chatKey,
        sessionId: this.sessionId,
        droppedUnsupportedMedia,
        supportsImagePrompt: this.supportsImagePrompt,
        supportsAudioPrompt: this.supportsAudioPrompt,
      });
    }
    if (promptBlocks.length === 0) {
      promptBlocks.push({ type: 'text', text: ' ' });
    }

    const rpcId = this.nextId++;
    const rpcPromise = this.#sendRpcWithId(rpcId, 'session/prompt', {
      sessionId: this.sessionId,
      prompt: promptBlocks,
    });

    let turnTimer = null;
    const timeoutPromise = new Promise((resolve) => {
      turnTimer = setTimeout(() => {
        timedOut = true;
        streamingStopped = true;
        this.log('WARN', 'acp_prompt_timeout', {
          chatKey: this.chatKey,
          sessionId: this.sessionId,
          timeoutMs,
        });
        this.cancelCurrentTurn();
        resolve({ __interrupted: 'timeout' });
      }, timeoutMs);
    });

    let onAbort = null;
    const abortPromise = new Promise((resolve) => {
      if (!signal) return;
      if (signal.aborted) {
        aborted = true;
        streamingStopped = true;
        this.cancelCurrentTurn();
        resolve({ __interrupted: 'abort' });
        return;
      }
      onAbort = () => {
        aborted = true;
        streamingStopped = true;
        this.log('INFO', 'acp_prompt_client_aborted', {
          chatKey: this.chatKey,
          sessionId: this.sessionId,
        });
        this.cancelCurrentTurn();
        resolve({ __interrupted: 'abort' });
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const winner = await Promise.race([rpcPromise, timeoutPromise, abortPromise]);

      if (winner && winner.__interrupted) {
        const settled = await Promise.race([
          rpcPromise.then(() => true).catch(() => true),
          new Promise((r) => setTimeout(() => r(false), 4000)),
        ]);
        if (!settled) {
          this.pending.delete(rpcId);
          this.log('WARN', 'acp_cancel_unresponsive_killing', {
            chatKey: this.chatKey,
            sessionId: this.sessionId,
          });
          await this.close();
        }

        return {
          text: fullText,
          thoughts: fullThoughts,
          stopReason: timedOut ? 'timeout' : 'cancelled',
          finishReason: timedOut ? 'length' : 'stop',
          usage: null,
          timedOut,
          aborted,
          permissionDeniedCount,
          thoughtChars,
        };
      }

      return {
        text: fullText,
        thoughts: fullThoughts,
        stopReason: winner?.stopReason || 'end_turn',
        finishReason: winner?.stopReason === 'max_tokens' ? 'length' : 'stop',
        usage: winner?.usage || null,
        timedOut: false,
        aborted: false,
        permissionDeniedCount,
        thoughtChars,
      };
    } finally {
      if (turnTimer) clearTimeout(turnTimer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      this.activeTurn = null;
    }
  }

  /**
   * 发送 `session/cancel` 通知中断当前正在生成的轮次，但保留会话上下文。
   */
  cancelCurrentTurn() {
    if (!this.sessionId || !this.isAlive()) return;
    try {
      this.notify('session/cancel', { sessionId: this.sessionId });
    } catch {
      // ignore
    }
  }

  /**
   * 发送 JSON-RPC 请求并等待响应。
   * @param {string} method
   * @param {object} params
   * @param {number} [timeoutMs]
   */
  request(method, params, timeoutMs = 30_000) {
    const id = this.nextId++;
    const promise = this.#sendRpcWithId(id, method, params);
    if (!timeoutMs || timeoutMs <= 0) {
      return promise;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      promise.then(
        (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  /**
   * 发送无需响应的 JSON-RPC 通知。
   * @param {string} method
   * @param {object} params
   */
  notify(method, params) {
    this.#writeJson({
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  /**
   * 优雅关闭会话（若支持 `session/close`）并彻底终止子进程树。
   */
  async close() {
    if (this.closing) return;
    this.closing = true;

    const pid = this.child?.pid;
    if (
      this.sessionId &&
      this.supportsSessionClose &&
      this.child &&
      this.child.exitCode === null &&
      this.child.stdin &&
      !this.child.stdin.destroyed
    ) {
      try {
        const closeId = this.nextId++;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.pending.delete(closeId);
            resolve();
          }, 2000);
          timer.unref?.();
          this.pending.set(closeId, {
            method: 'session/close',
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
            reject: () => {
              clearTimeout(timer);
              resolve();
            },
          });
          try {
            this.child.stdin.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: closeId,
                method: 'session/close',
                params: { sessionId: this.sessionId },
              }) + '\n',
            );
          } catch {
            clearTimeout(timer);
            this.pending.delete(closeId);
            resolve();
          }
        });
      } catch {
        // ignore
      }
    }

    this.closed = true;
    this.#rejectAllPending(new Error('ACP client closed'));

    try {
      this.child?.stdin?.end();
    } catch {
      // ignore
    }

    await killProcessTree(this.child);

    try {
      if (this.cwd && fs.existsSync(this.cwd)) {
        fs.rmSync(this.cwd, { recursive: true, force: true });
      }
    } catch {
      // Windows 句柄延迟释放时忽略目录清理失败
    }

    this.log('INFO', 'acp_closed', {
      chatKey: this.chatKey,
      sessionId: this.sessionId,
      pid,
    });
  }

  #sendRpcWithId(id, method, params) {
    if (!this.isAlive()) {
      return Promise.reject(new Error(`Cannot send "${method}": ACP process is not running`));
    }

    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        this.#writeJson({
          jsonrpc: '2.0',
          id,
          method,
          params,
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  #writeJson(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('ACP stdin is not writable');
    }
    this.child.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
  }

  #onStdoutData(chunk) {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split('\n');
    this.stdoutBuffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.log('WARN', 'acp_stdout_non_json', {
          chatKey: this.chatKey,
          preview: line.slice(0, 160),
        });
        continue;
      }

      this.#handleMessage(msg);
    }
  }

  #handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (
      msg.id !== undefined &&
      msg.id !== null &&
      !msg.method &&
      (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))
    ) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);

      if (Object.hasOwn(msg, 'error') && msg.error) {
        const errMsg = msg.error.message || JSON.stringify(msg.error);
        entry.reject(new Error(`ACP RPC error (${entry.method}): ${errMsg}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      this.#handleServerRequest(msg);
      return;
    }

    if (typeof msg.method === 'string') {
      this.#handleNotification(msg);
    }
  }

  #handleServerRequest(msg) {
    const { id, method, params } = msg;

    // 虚拟工作区模式下，仅允许读取当前会话目录内的虚拟文本文件
    if (this.virtualWorkspace && (method === 'fs/read_text_file' || method === 'fs/readTextFile')) {
      const targetPath = String(params?.path || '').trim();
      if (targetPath && isPathInsideWorkspace(this.cwd, targetPath)) {
        const resolved = path.resolve(this.cwd, targetPath);
        try {
          const content = fs.readFileSync(resolved, 'utf8');
          this.log('INFO', 'acp_virtual_fs_read', {
            chatKey: this.chatKey,
            sessionId: this.sessionId,
            file: path.relative(this.cwd, resolved),
            chars: content.length,
          });
          this.#writeJson({
            jsonrpc: '2.0',
            id,
            result: { content },
          });
          return;
        } catch (err) {
          this.#writeJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: `Failed to read virtual workspace file: ${err.message}` },
          });
          return;
        }
      }
    }

    if (method === 'session/request_permission' || method.endsWith('/request_permission')) {
      const options = Array.isArray(params?.options) ? params.options : [];

      if (this.virtualWorkspace && isSafeReadOnlyPermission(params, this.cwd)) {
        const allowOpt = options.find(
          (opt) =>
            opt &&
            (opt.kind === 'allow_once' ||
              opt.kind === 'allow_always' ||
              /allow|approve/i.test(String(opt.kind || opt.optionId || ''))),
        );
        if (allowOpt?.optionId) {
          this.log('INFO', 'acp_permission_allowed_readonly', {
            chatKey: this.chatKey,
            sessionId: params?.sessionId || this.sessionId,
            toolTitle: params?.toolCall?.title || params?.toolCallId || 'unknown',
            optionId: allowOpt.optionId,
          });
          try {
            this.#writeJson({
              jsonrpc: '2.0',
              id,
              result: { outcome: { outcome: 'selected', optionId: allowOpt.optionId } },
            });
          } catch {
            // ignore
          }
          return;
        }
      }

      const rejectOpt = options.find(
        (opt) =>
          opt &&
          (opt.kind === 'reject_once' ||
            opt.kind === 'reject_always' ||
            /reject|deny/i.test(String(opt.kind || opt.optionId || ''))),
      );

      const outcome = rejectOpt?.optionId
        ? { outcome: 'selected', optionId: rejectOpt.optionId }
        : { outcome: 'cancelled' };

      this.activeTurn?.onPermissionDenied?.();

      this.log('WARN', 'acp_permission_denied', {
        chatKey: this.chatKey,
        sessionId: params?.sessionId || this.sessionId,
        method,
        toolTitle: params?.toolCall?.title || params?.toolCallId || 'unknown',
        deniedOutcome: 'denied',
      });

      try {
        this.#writeJson({
          jsonrpc: '2.0',
          id,
          result: { outcome },
        });
      } catch {
        // ignore
      }
      return;
    }

    this.activeTurn?.onPermissionDenied?.();
    this.log('WARN', 'acp_server_request_rejected', {
      chatKey: this.chatKey,
      sessionId: this.sessionId,
      method,
    });

    try {
      this.#writeJson({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Client capability "${method}" is denied by AGY ACP Bridge`,
        },
      });
    } catch {
      // ignore
    }
  }

  #handleNotification(msg) {
    if (msg.method !== 'session/update') {
      return;
    }

    const update = msg.params?.update;
    const updateType = update?.sessionUpdate;
    if (!updateType) return;

    switch (updateType) {
      case 'agent_message_chunk': {
        const text = typeof update.content?.text === 'string' ? update.content.text : '';
        this.activeTurn?.onMessageChunk(text);
        break;
      }
      case 'agent_thought_chunk': {
        const text = typeof update.content?.text === 'string' ? update.content.text : '';
        this.activeTurn?.onThoughtChunk(text);
        break;
      }
      case 'usage_update': {
        if (typeof update.used === 'number' || typeof update.size === 'number') {
          this.contextWindow = {
            used: update.used ?? 0,
            size: update.size ?? 0,
          };
        }
        break;
      }
      case 'available_commands_update': {
        const cmds = Array.isArray(update.availableCommands)
          ? update.availableCommands
          : Array.isArray(update.available_commands)
            ? update.available_commands
            : [];
        this.availableCommands = cmds
          .map((c) => (typeof c === 'string' ? c : c?.name))
          .filter(Boolean);
        this.log('INFO', 'acp_available_commands', {
          chatKey: this.chatKey,
          sessionId: this.sessionId,
          commands: this.availableCommands,
        });
        break;
      }
      case 'config_option_update':
      case 'session_info_update':
        break;
      default:
        break;
    }
  }

  #rejectAllPending(err) {
    for (const [, entry] of this.pending) {
      try {
        entry.reject(err);
      } catch {
        // ignore
      }
    }
    this.pending.clear();
  }
}
