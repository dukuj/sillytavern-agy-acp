// ACP 会话池：按 chatKey 折叠消息并复用会话，提供单账号串行队列、空闲回收与异常自愈
import crypto from 'node:crypto';
import path from 'node:path';
import { AcpClient, DEFAULT_AGY_PATH } from './acp.js';

/**
 * 将 OpenAI 消息中的 content（字符串或富文本分片数组）统一提取为纯文本。
 * @param {unknown} content
 * @returns {string}
 */
export function extractTextContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === null || content === undefined) {
    return '';
  }
  return String(content);
}

/**
 * 按规格计算会话键：sha256(messages[0].content.slice(0, 512) + '|' + messages[0].role) 前 16 位十六进制。
 * @param {Array<{role?: string, content?: unknown}>} messages
 * @returns {string}
 */
export function computeChatKey(messages) {
  const first = messages[0] || { role: '', content: '' };
  const contentSlice = extractTextContent(first.content).slice(0, 512);
  const role = String(first.role || '');
  return crypto
    .createHash('sha256')
    .update(`${contentSlice}|${role}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * 按会话是否已存活折叠 OpenAI messages：
 * - 已有活会话：只取最后一条 user 消息，历史由 ACP session 保管
 * - 新会话/异常重建：汇总全部 system 为 systemPrompt；若最后一条 user 前已有历史对话（如开场白或崩溃后重发上下文），一并折入 systemPrompt 兜底
 * @param {Array<{role?: string, content?: unknown}>} messages
 * @param {boolean} hasLiveSession
 */
export function foldMessages(messages, hasLiveSession) {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }

  const fallbackIndex = messages.length - 1;
  const targetIndex = lastUserIndex >= 0 ? lastUserIndex : fallbackIndex;
  const userText = targetIndex >= 0 ? extractTextContent(messages[targetIndex]?.content) : '';

  if (hasLiveSession) {
    return { systemPrompt: '', userText };
  }

  const systemParts = [];
  const priorDialogueParts = [];

  for (let i = 0; i < messages.length; i++) {
    if (i === targetIndex) continue;
    const msg = messages[i];
    if (!msg) continue;
    const text = extractTextContent(msg.content);
    if (!text) continue;

    if (msg.role === 'system') {
      systemParts.push(text);
    } else if (i < targetIndex && (msg.role === 'user' || msg.role === 'assistant')) {
      const label = msg.role === 'assistant' ? 'Assistant' : 'User';
      priorDialogueParts.push(`${label}: ${text}`);
    }
  }

  let systemPrompt = systemParts.join('\n');
  if (priorDialogueParts.length > 0) {
    const historyBlock = `<prior_conversation_history>\n${priorDialogueParts.join('\n\n')}\n</prior_conversation_history>`;
    systemPrompt = systemPrompt ? `${systemPrompt}\n\n${historyBlock}` : historyBlock;
  }

  return { systemPrompt, userText };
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
    this.turnTimeoutMs = options.turnTimeoutMs ?? 180 * 1000;
    this.includeThoughts = Boolean(options.includeThoughts);
    this.useSandbox = options.useSandbox !== false;
    this.log = options.log || (() => {});

    /** @type {Map<string, {chatKey: string, client: AcpClient, createdAt: number, lastActiveAt: number, lastUserText: string | null, turnCount: number, busy: boolean}>} */
    this.sessions = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this.chatQueues = new Map();
    /** @type {Promise<unknown>} 单账号全局串行锁，防止多会话并发请求 */
    this.globalQueue = Promise.resolve();
    this.disposed = false;

    this.reapTimer = setInterval(() => {
      this.reapIdleSessions().catch((err) => {
        this.log('WARN', 'session_reap_error', { error: err.message });
      });
    }, 60_000);
    this.reapTimer.unref?.();
  }

  /**
   * 执行一轮对话（同一 chatKey 严格排队，同时受单账号全局串行保护）。
   * @param {object} params
   * @param {Array<{role?: string, content?: unknown}>} params.messages
   * @param {string} params.model
   * @param {(info: {chatKey: string, sessionId: string, reused: boolean}) => void} [params.onStart]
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
   * 返回脱敏后的会话池状态（供 `/api/plugins/agy-acp/status` 查询）。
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
      });
    }
    return {
      activeSessions: items.length,
      queuedChats: this.chatQueues.size,
      idleTimeoutMinutes: Math.round(this.idleTimeoutMs / 60_000),
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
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
      };
    }

    const startedAt = Date.now();
    let entry = this.sessions.get(chatKey);
    if (entry && !entry.client.isAlive()) {
      this.sessions.delete(chatKey);
      entry = undefined;
    }

    const reused = Boolean(entry);
    const { systemPrompt, userText } = foldMessages(messages, reused);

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
        turnCount: 0,
        busy: true,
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
        await client.newSession({ systemPrompt });
      } catch (err) {
        await client.close();
        // 部分 Linux VPS（如 root 用户或受限容器）不支持命名空间沙盒，自动降级重试一次（工具权限仍由 RPC 层全拒）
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

      this.sessions.set(chatKey, createdEntry);
      entry = createdEntry;
    } else {
      entry.busy = true;
      entry.lastActiveAt = Date.now();
    }

    const isRegenerate = reused && entry.lastUserText !== null && entry.lastUserText === userText;
    if (isRegenerate) {
      this.log('INFO', 'session_regenerate_detected', {
        chatKey,
        sessionId: entry.client.sessionId,
      });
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
        });
      }

      const turnResult = await entry.client.prompt(userText, {
        onChunk,
        timeoutMs: this.turnTimeoutMs,
        signal,
      });

      entry.turnCount += 1;
      entry.lastUserText = userText;
      entry.lastActiveAt = Date.now();

      this.log('INFO', 'session_turn_completed', {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        isRegenerate,
        model: model || entry.client.currentModel || 'default',
        userChars: userText.length,
        replyChars: turnResult.text.length,
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        durationMs: Date.now() - startedAt,
        usage: turnResult.usage,
      });

      return {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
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
