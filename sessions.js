// ACP 会话池：按 chatKey 折叠消息并复用会话，支持动态世界书增量注入、历史修改自愈重建、单账号串行队列与用量统计
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { AcpClient, DEFAULT_AGY_PATH } from './acp.js';

const PREFERRED_TOOL_TEXT_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 将 OpenAI 消息中的 content（字符串、富文本数组、或输出封装型 tool_calls 参数）统一提取为纯文本。
 * @param {unknown} content
 * @param {Array<any>} [toolCalls]
 * @returns {string}
 */
export function extractTextContent(content, toolCalls = undefined) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else if (content !== null && content !== undefined) {
    text = String(content);
  }

  if (text.trim()) {
    return text;
  }

  // 展开历史楼层中的单字符串输出封装型 tool_calls（如 submit_story_output / izumi_content）
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const extracted = [];
    for (const tc of toolCalls) {
      const rawArgs = tc?.function?.arguments;
      if (typeof rawArgs !== 'string' || !rawArgs.trim()) continue;
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let found = '';
          for (const key of PREFERRED_TOOL_TEXT_KEYS) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) {
              found = parsed[key];
              break;
            }
          }
          if (!found) {
            const stringVals = Object.values(parsed).filter((v) => typeof v === 'string' && v.trim());
            if (stringVals.length === 1) {
              found = stringVals[0];
            }
          }
          if (found) extracted.push(found);
        }
      } catch {
        // 非标准 JSON 忽略
      }
    }
    if (extracted.length > 0) {
      return extracted.join('\n');
    }
  }

  return text;
}

/**
 * 按规格计算会话键：sha256(messages[0].content.slice(0, 512) + '|' + messages[0].role) 前 16 位十六进制。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 * @returns {string}
 */
export function computeChatKey(messages) {
  const first = messages[0] || { role: '', content: '' };
  const contentSlice = extractTextContent(first.content, first.tool_calls).slice(0, 512);
  const role = String(first.role || '');
  return crypto
    .createHash('sha256')
    .update(`${contentSlice}|${role}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * 解析消息结构，提取目标 user、所有 system 片段以及历史 user 指纹（用于检测改楼层/切分支与增量世界书）。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 */
export function analyzeMessages(messages) {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }

  // 若末尾无 user（例如极少数仅含 system/assistant/tool 的续写请求），跳过 role==='tool' 回执找到最后一条非 tool 消息
  let targetIndex = lastUserIndex;
  if (targetIndex < 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role !== 'tool') {
        targetIndex = i;
        break;
      }
    }
  }
  if (targetIndex < 0) {
    targetIndex = messages.length - 1;
  }

  const targetMsg = targetIndex >= 0 ? messages[targetIndex] : null;
  const userText = targetMsg ? extractTextContent(targetMsg.content, targetMsg.tool_calls) : '';

  const systemSegments = [];
  const priorDialogueParts = [];
  const priorUserHashes = [];

  for (let i = 0; i < messages.length; i++) {
    if (i === targetIndex) continue;
    const msg = messages[i];
    if (!msg || msg.role === 'tool') continue;
    const text = extractTextContent(msg.content, msg.tool_calls);
    if (!text) continue;

    if (msg.role === 'system') {
      systemSegments.push(text);
    } else if (i < targetIndex && (msg.role === 'user' || msg.role === 'assistant')) {
      const label = msg.role === 'assistant' ? 'Assistant' : 'User';
      priorDialogueParts.push(`${label}: ${text}`);
      if (msg.role === 'user') {
        priorUserHashes.push(sha256Short(text));
      }
    }
  }

  let systemPrompt = systemSegments.join('\n');
  if (priorDialogueParts.length > 0) {
    const historyBlock = `<prior_conversation_history>\n${priorDialogueParts.join('\n\n')}\n</prior_conversation_history>`;
    systemPrompt = systemPrompt ? `${systemPrompt}\n\n${historyBlock}` : historyBlock;
  }

  return {
    userText,
    userHash: sha256Short(userText),
    systemSegments,
    systemPrompt,
    priorUserHashes,
  };
}

/**
 * 保留向后兼容导出的折叠函数。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 * @param {boolean} hasLiveSession
 */
export function foldMessages(messages, hasLiveSession) {
  const analyzed = analyzeMessages(messages);
  if (hasLiveSession) {
    return { systemPrompt: '', userText: analyzed.userText };
  }
  return { systemPrompt: analyzed.systemPrompt, userText: analyzed.userText };
}

export class SessionPool {
  /**
   * @param {object} options
   * @param {string} [options.agyPath]
   * @param {string} options.workspacesRoot
   * @param {number} [options.idleTimeoutMs]
   * @param {number} [options.turnTimeoutMs]
   * @param {boolean} [options.includeThoughts]
   * @param {boolean} [options.useSandbox]
   * @param {(level: string, event: string, meta?: object) => void} [options.log]
   */
  constructor(options) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.workspacesRoot = options.workspacesRoot;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 300 * 1000;
    this.includeThoughts = Boolean(options.includeThoughts);
    this.useSandbox = options.useSandbox !== false;
    this.log = options.log || (() => {});

    /** @type {Map<string, any>} */
    this.sessions = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this.chatQueues = new Map();
    /** @type {Promise<unknown>} 单账号全局串行锁 */
    this.globalQueue = Promise.resolve();
    this.disposed = false;

    this.latestTier = null;
    this.totals = {
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
      byModel: {},
    };

    this.reapTimer = setInterval(() => {
      this.reapIdleSessions().catch((err) => {
        this.log('WARN', 'session_reap_error', { error: err.message });
      });
    }, 60_000);
    this.reapTimer.unref?.();
  }

  /**
   * 运行期动态调整超时与思考流设置（无需重启 SillyTavern）。
   * @param {{ turnTimeoutSeconds?: number, includeThoughts?: boolean }} patch
   */
  updateConfig(patch = {}) {
    if (typeof patch.turnTimeoutSeconds === 'number' && Number.isFinite(patch.turnTimeoutSeconds)) {
      const clamped = Math.max(30, Math.min(900, Math.round(patch.turnTimeoutSeconds)));
      this.turnTimeoutMs = clamped * 1000;
    }
    if (typeof patch.includeThoughts === 'boolean') {
      this.includeThoughts = patch.includeThoughts;
      for (const entry of this.sessions.values()) {
        entry.client.includeThoughts = patch.includeThoughts;
      }
    }
    this.log('INFO', 'session_pool_config_updated', {
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
    });
  }

  /**
   * 手动重置指定 chatKey 或全部活跃会话。
   * @param {string} [chatKey]
   */
  async resetSessions(chatKey = '') {
    return this.#runWithGlobalLock(async () => {
      const targets = [];
      if (chatKey) {
        const entry = this.sessions.get(chatKey);
        if (entry) {
          this.sessions.delete(chatKey);
          targets.push(entry);
        }
      } else {
        for (const entry of this.sessions.values()) {
          targets.push(entry);
        }
        this.sessions.clear();
      }

      await Promise.allSettled(targets.map((entry) => entry.client.close()));
      this.log('INFO', 'sessions_reset', {
        target: chatKey || 'all',
        closedCount: targets.length,
      });
      return { closedCount: targets.length };
    });
  }

  /**
   * 执行一轮对话（同一 chatKey 严格排队，同时受单账号全局串行保护）。
   * @param {object} params
   * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} params.messages
   * @param {string} params.model
   * @param {(info: {chatKey: string, sessionId: string, reused: boolean, rebuilt: boolean}) => void} [params.onStart]
   * @param {(deltaText: string) => void} [params.onChunk]
   * @param {AbortSignal} [params.signal]
   */
  runChatTurn({ messages, model, onStart, onChunk, signal }) {
    if (this.disposed) {
      return Promise.reject(new Error('SessionPool has been shut down'));
    }

    const chatKey = computeChatKey(messages);

    const task = async () => {
      if (signal?.aborted) {
        return {
          chatKey,
          text: '',
          stopReason: 'cancelled',
          finishReason: 'stop',
          usage: null,
          timedOut: false,
          aborted: true,
          permissionDeniedCount: 0,
        };
      }

      return this.#runWithGlobalLock(() =>
        this.#executeTurn(chatKey, messages, model, { onStart, onChunk, signal }),
      );
    };

    const prevChatChain = this.chatQueues.get(chatKey) || Promise.resolve();
    const nextChatChain = prevChatChain.then(task, task);
    const trackedChain = nextChatChain.finally(() => {
      if (this.chatQueues.get(chatKey) === trackedChain) {
        this.chatQueues.delete(chatKey);
      }
    });
    this.chatQueues.set(chatKey, trackedChain);

    return nextChatChain;
  }

  /**
   * 回收超过空闲时限的会话：先 `session/close` 再彻底杀掉子进程树。
   */
  async reapIdleSessions() {
    if (this.disposed) return;
    const now = Date.now();
    const expired = [];

    for (const [chatKey, entry] of this.sessions) {
      if (!entry.busy && now - entry.lastActiveAt > this.idleTimeoutMs) {
        expired.push([chatKey, entry]);
      }
    }

    for (const [chatKey, entry] of expired) {
      if (this.sessions.get(chatKey) !== entry) continue;
      this.sessions.delete(chatKey);
      this.log('INFO', 'session_idle_reaped', {
        chatKey,
        sessionId: entry.client.sessionId,
        idleMs: now - entry.lastActiveAt,
      });
      await entry.client.close();
    }
  }

  /**
   * 返回脱敏后的会话池与累计用量状态（供 `/api/plugins/agy-acp/status` 查询）。
   */
  getStats() {
    const items = [];
    for (const [chatKey, entry] of this.sessions) {
      items.push({
        chatKey,
        sessionId: entry.client.sessionId,
        pid: entry.client.child?.pid ?? null,
        model: entry.client.currentModel,
        busy: entry.busy,
        turnCount: entry.turnCount,
        createdAt: new Date(entry.createdAt).toISOString(),
        lastActiveAt: new Date(entry.lastActiveAt).toISOString(),
        contextWindow: entry.client.contextWindow,
        lastUsage: entry.lastUsage || null,
      });
    }
    return {
      activeSessions: items.length,
      queuedChats: this.chatQueues.size,
      idleTimeoutMinutes: Math.round(this.idleTimeoutMs / 60_000),
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      tier: this.latestTier,
      totals: this.totals,
      sessions: items,
    };
  }

  /**
   * 插件退出时关闭全部活跃会话并清理所有子进程。
   */
  async closeAll() {
    this.disposed = true;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }

    const entries = [...this.sessions.values()];
    this.sessions.clear();

    await Promise.allSettled(entries.map((entry) => entry.client.close()));
    this.log('INFO', 'session_pool_closed', { closedCount: entries.length });
  }

  #runWithGlobalLock(fn) {
    const next = this.globalQueue.then(fn, fn);
    this.globalQueue = next.catch(() => {});
    return next;
  }

  #recordUsage(model, usage) {
    if (!usage || typeof usage !== 'object') return;
    const input = Number(usage.inputTokens || 0);
    const output = Number(usage.outputTokens || 0);
    const cached = Number(usage.cachedReadTokens || 0);
    const thought = Number(usage.thoughtTokens || 0);
    const total = Number(usage.totalTokens || input + output);

    this.totals.turns += 1;
    this.totals.inputTokens += input;
    this.totals.outputTokens += output;
    this.totals.cachedReadTokens += cached;
    this.totals.thoughtTokens += thought;
    this.totals.totalTokens += total;

    const key = model || 'default';
    if (!this.totals.byModel[key]) {
      this.totals.byModel[key] = {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
      };
    }
    const bucket = this.totals.byModel[key];
    bucket.turns += 1;
    bucket.inputTokens += input;
    bucket.outputTokens += output;
    bucket.cachedReadTokens += cached;
    bucket.thoughtTokens += thought;
    bucket.totalTokens += total;
  }

  /**
   * 检测历史楼层是否发生编辑、删楼或分支切换（兼容测试脚本只发新 user 与 ST 重生成）。
   */
  #hasHistoryDiverged(entry, analyzed) {
    const incomingPrior = analyzed.priorUserHashes;
    const recordedSent = entry.sentUserHashes;

    // 测试脚本或极简客户端每次只传 [system, newUser]（priorUserHashes 为空）：保持复用不重建
    if (incomingPrior.length === 0) {
      return false;
    }

    // 先核对所有前置 user 楼层指纹：若前文被修改，即使末尾 user 相同也必须重建会话
    const overlap = Math.min(incomingPrior.length, recordedSent.length);
    for (let i = 0; i < overlap; i++) {
      if (incomingPrior[i] !== recordedSent[i]) {
        return true;
      }
    }

    // 前文完全一致且末尾 user 相同、前置数量一致，才是真正的「重新生成」
    if (
      analyzed.userText === entry.lastUserText &&
      incomingPrior.length === entry.priorUserCountAtLastTurn
    ) {
      return false;
    }

    // 用户在酒馆中删楼或切到更短分支
    if (incomingPrior.length < entry.priorUserCountAtLastTurn) {
      return true;
    }

    return false;
  }

  async #executeTurn(chatKey, messages, model, { onStart, onChunk, signal }) {
    if (signal?.aborted) {
      return {
        chatKey,
        text: '',
        stopReason: 'cancelled',
        finishReason: 'stop',
        usage: null,
        timedOut: false,
        aborted: true,
        permissionDeniedCount: 0,
      };
    }

    const startedAt = Date.now();
    const analyzed = analyzeMessages(messages);
    let entry = this.sessions.get(chatKey);
    let rebuilt = false;

    if (entry && !entry.client.isAlive()) {
      this.sessions.delete(chatKey);
      entry = undefined;
    }

    // 检测到酒馆历史楼层被删除/编辑/切分支时，自动平滑重建会话，保证上下文同步
    if (entry && this.#hasHistoryDiverged(entry, analyzed)) {
      this.sessions.delete(chatKey);
      this.log('INFO', 'session_rebuilding_history_modified', {
        chatKey,
        oldSessionId: entry.client.sessionId,
      });
      await entry.client.close();
      entry = undefined;
      rebuilt = true;
    }

    const reused = Boolean(entry);

    if (!entry) {
      const cwd = path.join(this.workspacesRoot, chatKey);
      const client = new AcpClient({
        agyPath: this.agyPath,
        cwd,
        chatKey,
        includeThoughts: this.includeThoughts,
        useSandbox: this.useSandbox,
        log: this.log,
      });

      const createdEntry = {
        chatKey,
        client,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastUserText: null,
        priorUserCountAtLastTurn: 0,
        sentUserHashes: [...analyzed.priorUserHashes],
        knownSystemSegments: new Set(analyzed.systemSegments.map((s) => s.trim()).filter(Boolean)),
        turnCount: 0,
        busy: true,
        lastUsage: null,
      };

      const evictSelf = () => {
        if (this.sessions.get(chatKey) === createdEntry) {
          this.sessions.delete(chatKey);
          this.log('WARN', 'session_evicted_for_self_heal', {
            chatKey,
            sessionId: client.sessionId,
          });
        }
      };

      client.on('exit', evictSelf);
      client.on('error', evictSelf);

      try {
        await client.start();
        await client.newSession({ systemPrompt: analyzed.systemPrompt });
      } catch (err) {
        await client.close();
        if (this.useSandbox && process.platform !== 'win32') {
          this.log('WARN', 'sandbox_unavailable_fallback', {
            chatKey,
            error: err.message,
          });
          this.useSandbox = false;
          return this.#executeTurn(chatKey, messages, model, { onStart, onChunk, signal });
        }
        throw err;
      }

      if (client.tier) {
        this.latestTier = client.tier;
      }

      this.sessions.set(chatKey, createdEntry);
      entry = createdEntry;
    } else {
      entry.busy = true;
      entry.lastActiveAt = Date.now();
    }

    const isRegenerate =
      reused &&
      entry.lastUserText !== null &&
      entry.lastUserText === analyzed.userText &&
      analyzed.priorUserHashes.length === entry.priorUserCountAtLastTurn;

    if (isRegenerate) {
      this.log('INFO', 'session_regenerate_detected', {
        chatKey,
        sessionId: entry.client.sessionId,
      });
    }

    // 复用会话时检测新触发的动态世界书（新增 system 片段），只增量附带一次，不破坏 KV Cache
    let promptText = analyzed.userText;
    let deltaWorldbookCount = 0;
    if (reused) {
      const freshSystemParts = [];
      for (const seg of analyzed.systemSegments) {
        const normalized = seg.trim();
        if (!normalized || entry.knownSystemSegments.has(normalized)) continue;
        entry.knownSystemSegments.add(normalized);
        freshSystemParts.push(normalized);
      }
      if (freshSystemParts.length > 0) {
        deltaWorldbookCount = freshSystemParts.length;
        promptText = `[补充设定/动态世界书]\n${freshSystemParts.join('\n\n')}\n\n${analyzed.userText}`;
        this.log('INFO', 'session_worldbook_delta_injected', {
          chatKey,
          sessionId: entry.client.sessionId,
          deltaSegments: deltaWorldbookCount,
          deltaChars: freshSystemParts.reduce((sum, s) => sum + s.length, 0),
        });
      }
    }

    try {
      if (model) {
        await entry.client.setModel(model);
      }

      if (typeof onStart === 'function') {
        onStart({
          chatKey,
          sessionId: entry.client.sessionId,
          reused,
          rebuilt,
        });
      }

      const turnResult = await entry.client.prompt(promptText, {
        onChunk,
        timeoutMs: this.turnTimeoutMs,
        includeThoughts: this.includeThoughts,
        signal,
      });

      entry.turnCount += 1;
      entry.lastUserText = analyzed.userText;
      entry.priorUserCountAtLastTurn = analyzed.priorUserHashes.length;
      if (!isRegenerate) {
        entry.sentUserHashes = [...analyzed.priorUserHashes, analyzed.userHash];
      }
      entry.lastActiveAt = Date.now();
      entry.lastUsage = turnResult.usage;

      this.#recordUsage(model || entry.client.currentModel || 'default', turnResult.usage);

      this.log('INFO', 'session_turn_completed', {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        isRegenerate,
        deltaWorldbookCount,
        model: model || entry.client.currentModel || 'default',
        userChars: analyzed.userText.length,
        replyChars: turnResult.text.length,
        permissionDeniedCount: turnResult.permissionDeniedCount || 0,
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        durationMs: Date.now() - startedAt,
        usage: turnResult.usage,
      });

      return {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        ...turnResult,
      };
    } catch (err) {
      this.log('ERROR', 'session_turn_failed', {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
      if (!entry.client.isAlive()) {
        if (this.sessions.get(chatKey) === entry) {
          this.sessions.delete(chatKey);
        }
      }
      throw err;
    } finally {
      entry.busy = false;
      entry.lastActiveAt = Date.now();
    }
  }
}
