// ACP 会话池：死保会话缓存防深度注入误杀、段落级去重世界书增量注入、同预设切卡隔离与耗额异常诊断
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { AcpClient, DEFAULT_AGY_PATH } from './acp.js';

const PREFERRED_TOOL_TEXT_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];
const MAX_DELTA_SEGMENT_CHARS = 4000;
const MAX_DELTA_TOTAL_CHARS = 6000;
const MAX_FORK_CHECKPOINTS = 5;
const MAX_REMOTE_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_REMOTE_IMAGES_PER_TURN = 4;
const REMOTE_IMAGE_TIMEOUT_MS = 10_000;
const VALID_REGENERATE_MODES = new Set(['auto', 'hint', 'keep']);
const REGENERATE_HINT_PREFIX =
  '[系统提示：用户请求重新生成上一轮回复。请忽略你紧邻的上一条回答，针对以下用户输入重新生成一版不同的回复。]';

export function normalizeRegenerateMode(mode) {
  const val = String(mode || '').trim().toLowerCase();
  return VALID_REGENERATE_MODES.has(val) ? val : 'auto';
}

/**
 * 解析 Base64 Data URI（如 `data:image/png;base64,iVBOR...`）。
 * @param {string} uri
 * @returns {{ mimeType: string, data: string } | null}
 */
export function parseDataUri(uri) {
  if (typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  const match = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.+)$/is.exec(trimmed);
  if (!match) return null;
  const mimeType = match[1].trim().toLowerCase();
  const data = match[2].replace(/\s+/g, '');
  if (!mimeType || !data) return null;
  return { mimeType, data };
}

/**
 * 从 OpenAI 消息的 `content` 数组中提取多模态媒体块，并转换为标准 ACP `ContentBlock[]`（image / audio）。
 * @param {unknown} content
 * @returns {{ blocks: Array<{type: 'image'|'audio', mimeType: string, data: string}>, remoteUrls: string[], remoteUrlCount: number }}
 */
export function extractMediaBlocks(content) {
  const blocks = [];
  const remoteUrls = [];
  if (!Array.isArray(content)) {
    return { blocks, remoteUrls, remoteUrlCount: 0 };
  }

  for (const part of content) {
    if (!part || typeof part !== 'object') continue;

    // 1. OpenAI 标准图片格式：{ type: 'image_url', image_url: { url: 'data:image/...;base64,...' } }
    if (part.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url === 'string' && url.trim()) {
        const parsed = parseDataUri(url);
        if (parsed) {
          blocks.push({
            type: 'image',
            mimeType: parsed.mimeType,
            data: parsed.data,
          });
        } else if (/^https?:\/\//i.test(url.trim())) {
          remoteUrls.push(url.trim());
        }
      }
      continue;
    }

    // 2. OpenAI 音频格式：{ type: 'input_audio', input_audio: { data: '...', format: 'wav' } }
    if (part.type === 'input_audio' && part.input_audio && typeof part.input_audio.data === 'string') {
      const fmt = String(part.input_audio.format || 'wav').trim().toLowerCase();
      const mimeType = fmt.includes('/') ? fmt : `audio/${fmt}`;
      const data = part.input_audio.data.replace(/\s+/g, '');
      if (data) {
        blocks.push({ type: 'audio', mimeType, data });
      }
      continue;
    }

    // 3. 兼容直接传入 ACP / Anthropic 风格图片块
    if (part.type === 'image') {
      if (typeof part.data === 'string' && typeof part.mimeType === 'string') {
        const data = part.data.replace(/\s+/g, '');
        if (data) {
          blocks.push({ type: 'image', mimeType: part.mimeType.trim().toLowerCase(), data });
        }
      } else if (
        part.source &&
        part.source.type === 'base64' &&
        typeof part.source.data === 'string' &&
        typeof part.source.media_type === 'string'
      ) {
        const data = part.source.data.replace(/\s+/g, '');
        if (data) {
          blocks.push({
            type: 'image',
            mimeType: part.source.media_type.trim().toLowerCase(),
            data,
          });
        }
      }
    }
  }

  return { blocks, remoteUrls, remoteUrlCount: remoteUrls.length };
}

/**
 * 拉取远程 HTTP(S) 图片并转为标准 ACP Base64 `image` 块（限制大小、超时与 MIME 类型）。
 * @param {string} url
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxBytes]
 * @returns {Promise<{type: 'image', mimeType: string, data: string} | null>}
 */
export async function fetchRemoteImageAsBlock(
  url,
  { timeoutMs = REMOTE_IMAGE_TIMEOUT_MS, maxBytes = MAX_REMOTE_IMAGE_BYTES } = {},
) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;

    const rawCt = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!rawCt.startsWith('image/')) return null;

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > maxBytes) return null;

    return {
      type: 'image',
      mimeType: rawCt,
      data: buf.toString('base64'),
    };
  } catch {
    return null;
  }
}

function computeMediaFingerprint(mediaBlocks, remoteUrls = []) {
  const parts = [];
  if (Array.isArray(mediaBlocks)) {
    for (const b of mediaBlocks) {
      parts.push(`${b.type}:${b.mimeType}:${sha256Short(b.data)}`);
    }
  }
  if (Array.isArray(remoteUrls)) {
    for (const u of remoteUrls) {
      parts.push(`url:${sha256Short(u)}`);
    }
  }
  return parts.join(',');
}

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 归一化段落文本以忽略常见动态时间戳/秒数微变，避免因 `{{time}}` 等宏把旧设定误判为新世界书。
 * @param {string} text
 */
function normalizeParagraphForFingerprint(text) {
  return String(text || '')
    .replace(/\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\b/g, '<DATE>')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<TIME>')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitIntoParagraphs(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 8);
}

function longestCommonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return i;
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
        // ignore
      }
    }
    if (extracted.length > 0) {
      return extracted.join('\n');
    }
  }

  return text;
}

/**
 * 计算会话键：兼顾首条消息前 512 字符与「首条 user 之前的角色开场白（如有）」，
 * 既保证同一对话跨百轮恒定不变，又防止同一套预设切换不同角色卡时串台。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 * @returns {string}
 */
export function computeChatKey(messages) {
  const first = messages[0] || { role: '', content: '' };
  const contentSlice = normalizeParagraphForFingerprint(
    extractTextContent(first.content, first.tool_calls).slice(0, 512),
  );
  const role = String(first.role || '');

  // 查找第一条 user 之前的开场白（Opening Greeting 在整场聊天中位置与内容恒定）
  let openingGreetingSlice = '';
  for (let i = 0; i < messages.length; i++) {
    const r = messages[i]?.role;
    if (r === 'user') break;
    if (r === 'assistant') {
      openingGreetingSlice = normalizeParagraphForFingerprint(
        extractTextContent(messages[i].content, messages[i].tool_calls).slice(0, 256),
      );
      break;
    }
  }

  const seed = openingGreetingSlice
    ? `${contentSlice}|${role}|${openingGreetingSlice}`
    : `${contentSlice}|${role}`;

  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 解析消息结构，提取目标 user、所有 system 片段、历史指纹及异常后处理诊断。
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
  const rawUserText = targetMsg ? extractTextContent(targetMsg.content, targetMsg.tool_calls) : '';
  const targetMedia = targetMsg
    ? extractMediaBlocks(targetMsg.content)
    : { blocks: [], remoteUrls: [], remoteUrlCount: 0 };
  const userMediaBlocks = targetMedia.blocks;
  const userMediaFingerprint = computeMediaFingerprint(userMediaBlocks, targetMedia.remoteUrls);

  const systemSegments = [];
  const priorDialogueParts = [];
  const priorUserHashes = [];
  let lastPriorAssistantHash = null;

  for (let i = 0; i < messages.length; i++) {
    if (i === targetIndex) continue;
    const msg = messages[i];
    if (!msg) continue;
    const text = extractTextContent(msg.content, msg.tool_calls);
    const media = extractMediaBlocks(msg.content);
    const hasMedia = media.blocks.length > 0 || media.remoteUrlCount > 0;
    if (!text && !hasMedia) continue;

    if (msg.role === 'system') {
      if (text) systemSegments.push(text);
    } else if (msg.role === 'tool') {
      const mediaPlaceholder = hasMedia
        ? `[附带 ${media.blocks.length + media.remoteUrlCount} 个媒体文件]`
        : '';
      const displayText = text && mediaPlaceholder ? `${mediaPlaceholder}\n${text}` : (text || mediaPlaceholder);
      const formattedTool = msg.name ? `[${msg.name}]\n${displayText}` : displayText;
      if (i < targetIndex) {
        priorDialogueParts.push(formattedTool);
      } else if (displayText) {
        systemSegments.push(formattedTool);
      }
    } else if (i < targetIndex && (msg.role === 'user' || msg.role === 'assistant')) {
      const label = msg.role === 'assistant' ? 'Assistant' : 'User';
      const mediaPlaceholder = hasMedia
        ? `[附带 ${media.blocks.length + media.remoteUrlCount} 个媒体文件]`
        : '';
      const displayText = text && mediaPlaceholder ? `${mediaPlaceholder}\n${text}` : (text || mediaPlaceholder);
      priorDialogueParts.push(`${label}: ${displayText}`);
      if (msg.role === 'user') {
        const mediaFp = computeMediaFingerprint(media.blocks, media.remoteUrls);
        priorUserHashes.push(
          sha256Short(`${normalizeParagraphForFingerprint(text)}|${mediaFp}`),
        );
      } else if (msg.role === 'assistant' && text) {
        lastPriorAssistantHash = sha256Short(normalizeParagraphForFingerprint(text));
      }
    }
  }

  // 检测酒馆是否开启了 `Single user message`（把数万字全部压进唯一一条 user 消息，无任何 system）
  const isSingleMergedUserMessage =
    systemSegments.length === 0 && messages.length === 1 && rawUserText.length > 4000;

  let systemPrompt = systemSegments.join('\n');
  if (priorDialogueParts.length > 0) {
    const historyBlock = `<prior_conversation_history>\n${priorDialogueParts.join('\n\n')}\n</prior_conversation_history>`;
    systemPrompt = systemPrompt ? `${systemPrompt}\n\n${historyBlock}` : historyBlock;
  }

  return {
    userText: rawUserText,
    userHash: sha256Short(`${normalizeParagraphForFingerprint(rawUserText)}|${userMediaFingerprint}`),
    userMediaBlocks,
    userRemoteMediaUrls: targetMedia.remoteUrls,
    userRemoteMediaCount: targetMedia.remoteUrlCount,
    lastPriorAssistantHash,
    systemSegments,
    priorDialogueParts,
    systemPrompt,
    priorUserHashes,
    isSingleMergedUserMessage,
  };
}

/**
 * 将酒馆的设定、历史记录与当轮输入物化为只读虚拟工作区文件，
 * 供 agy 在安全沙箱内通过只读工具（ls/cat/read_text_file）无缝查阅而不出戏。
 * @param {string} cwd
 * @param {ReturnType<typeof analyzeMessages>} analyzed
 */
export function syncVirtualWorkspace(cwd, analyzed) {
  if (!cwd || !analyzed) return;
  try {
    fs.mkdirSync(cwd, { recursive: true });

    const readmeContent = [
      '# Story & Chat Context Workspace (Read-Only)',
      '',
      'This workspace contains the current SillyTavern conversation context as read-only Markdown files:',
      '- `world_info.md`: System instructions, character cards, presets, worldbook entries, and formatting/CoT rules.',
      '- `chat_history.md`: Prior conversation turns and context history.',
      '- `latest_prompt.md`: The latest user message to respond to.',
      '',
      'Rules:',
      '1. All files are strictly read-only. Do NOT modify, create, or delete files.',
      '2. Respond directly in plain text following all formatting and reasoning instructions in `world_info.md`.',
      '',
    ].join('\n');

    fs.writeFileSync(path.join(cwd, 'README.md'), readmeContent, 'utf8');
    fs.writeFileSync(
      path.join(cwd, 'world_info.md'),
      (analyzed.systemSegments || []).join('\n\n') || '(No system instructions)',
      'utf8',
    );
    fs.writeFileSync(
      path.join(cwd, 'chat_history.md'),
      (analyzed.priorDialogueParts || []).join('\n\n') || '(No prior dialogue history)',
      'utf8',
    );
    fs.writeFileSync(
      path.join(cwd, 'latest_prompt.md'),
      analyzed.userText || '',
      'utf8',
    );
  } catch {
    // 虚拟工作区写入异常不应阻断对话
  }
}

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
   * @param {boolean} [options.autoRebuildOnEdit]
   * @param {boolean} [options.injectWorldbookDelta]
   * @param {boolean} [options.useSandbox]
   * @param {(level: string, event: string, meta?: object) => void} [options.log]
   */
  constructor(options) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.workspacesRoot = options.workspacesRoot;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 300 * 1000;
    this.includeThoughts = Boolean(options.includeThoughts);
    // 默认关闭前文微变自动销毁重建，防止酒馆深度注入（@Depth）与提示词正则误杀 6 万字缓存
    this.autoRebuildOnEdit = Boolean(options.autoRebuildOnEdit);
    this.injectWorldbookDelta = options.injectWorldbookDelta !== false;
    // 重生成（Swipe/Regenerate）处理模式：auto（优先 Fork 回滚否则重建）、hint（保缓存+提示忽略上条）、keep（原版行为）
    this.regenerateMode = normalizeRegenerateMode(options.regenerateMode);
    this.fetchRemoteImages = options.fetchRemoteImages !== false;
    this.virtualWorkspace = options.virtualWorkspace !== false;
    this.useSandbox = options.useSandbox !== false;
    this.log = options.log || (() => {});

    /** @type {Map<string, any>} */
    this.sessions = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this.chatQueues = new Map();
    /** @type {Promise<unknown>} */
    this.globalQueue = Promise.resolve();
    this.disposed = false;

    this.latestTier = null;
    /** @type {Array<{ts: string, code: string, message: string}>} */
    this.warnings = [];
    this.lastTurnMetrics = null;
    this.totals = {
      turns: 0,
      reusedTurns: 0,
      rebuiltTurns: 0,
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
   * 记录耗额诊断告警（去重保留最近 5 条，供前端面板直接提示用户优化设置）。
   * @param {string} code
   * @param {string} message
   */
  addWarning(code, message) {
    const existingIdx = this.warnings.findIndex((w) => w.code === code);
    const item = { ts: new Date().toISOString(), code, message };
    if (existingIdx >= 0) {
      this.warnings.splice(existingIdx, 1);
    }
    this.warnings.unshift(item);
    if (this.warnings.length > 5) {
      this.warnings.length = 5;
    }
  }

  clearWarnings() {
    this.warnings = [];
  }

  /**
   * 运行期动态调整配置（无需重启 SillyTavern）。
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
    if (typeof patch.autoRebuildOnEdit === 'boolean') {
      this.autoRebuildOnEdit = patch.autoRebuildOnEdit;
    }
    if (typeof patch.injectWorldbookDelta === 'boolean') {
      this.injectWorldbookDelta = patch.injectWorldbookDelta;
    }
    if (typeof patch.regenerateMode === 'string') {
      this.regenerateMode = normalizeRegenerateMode(patch.regenerateMode);
    }
    if (typeof patch.fetchRemoteImages === 'boolean') {
      this.fetchRemoteImages = patch.fetchRemoteImages;
    }
    if (typeof patch.virtualWorkspace === 'boolean') {
      this.virtualWorkspace = patch.virtualWorkspace;
      for (const entry of this.sessions.values()) {
        entry.client.virtualWorkspace = patch.virtualWorkspace;
      }
    }
    this.log('INFO', 'session_pool_config_updated', {
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      regenerateMode: this.regenerateMode,
      fetchRemoteImages: this.fetchRemoteImages,
      virtualWorkspace: this.virtualWorkspace,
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

  runChatTurn({ messages, model, onStart, onChunk, onThoughtChunk, signal }) {
    if (this.disposed) {
      return Promise.reject(new Error('SessionPool has been shut down'));
    }

    const chatKey = computeChatKey(messages);

    const task = async () => {
      if (signal?.aborted) {
        return {
          chatKey,
          text: '',
          thoughts: '',
          stopReason: 'cancelled',
          finishReason: 'stop',
          usage: null,
          timedOut: false,
          aborted: true,
          permissionDeniedCount: 0,
        };
      }

      return this.#runWithGlobalLock(() =>
        this.#executeTurn(chatKey, messages, model, { onStart, onChunk, onThoughtChunk, signal }),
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
        supportsImagePrompt: entry.client.supportsImagePrompt,
        supportsSessionFork: entry.client.supportsSessionFork,
        checkpointsCount: Array.isArray(entry.checkpoints) ? entry.checkpoints.length : 0,
        lastUsage: entry.lastUsage || null,
      });
    }
    return {
      activeSessions: items.length,
      queuedChats: this.chatQueues.size,
      idleTimeoutMinutes: Math.round(this.idleTimeoutMs / 60_000),
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      regenerateMode: this.regenerateMode,
      fetchRemoteImages: this.fetchRemoteImages,
      virtualWorkspace: this.virtualWorkspace,
      tier: this.latestTier,
      warnings: this.warnings,
      lastTurnMetrics: this.lastTurnMetrics,
      totals: this.totals,
      sessions: items,
    };
  }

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

  #recordUsage(model, usage, { reused, rebuilt }) {
    if (!usage || typeof usage !== 'object') return;
    const input = Number(usage.inputTokens || 0);
    const output = Number(usage.outputTokens || 0);
    const cached = Number(usage.cachedReadTokens || 0);
    const thought = Number(usage.thoughtTokens || 0);
    const total = Number(usage.totalTokens || input + output);

    this.totals.turns += 1;
    if (reused) this.totals.reusedTurns += 1;
    if (rebuilt) this.totals.rebuiltTurns += 1;
    this.totals.inputTokens += input;
    this.totals.outputTokens += output;
    this.totals.cachedReadTokens += cached;
    this.totals.thoughtTokens += thought;
    this.totals.totalTokens += total;

    const promptTotal = input + cached;
    this.lastTurnMetrics = {
      ts: new Date().toISOString(),
      model: model || 'default',
      reused,
      rebuilt,
      inputTokens: input,
      cachedReadTokens: cached,
      outputTokens: output,
      thoughtTokens: thought,
      cacheHitPercent: promptTotal > 0 ? Math.round((cached / promptTotal) * 1000) / 10 : 0,
    };

    if (thought >= 5000 || output >= 10000) {
      this.addWarning(
        'high_output_burn',
        `最近一轮输出了 ${output.toLocaleString()} Token（含思考 ${thought.toLocaleString()}），输出单价远高于输入缓存。若掉额度过快，建议切到 -medium 或 -low 模型档位。`,
      );
    }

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

  #hasHistoryDiverged(entry, analyzed) {
    const incomingPrior = analyzed.priorUserHashes;
    const recordedSent = entry.sentUserHashes;

    if (incomingPrior.length === 0) {
      return false;
    }

    const overlap = Math.min(incomingPrior.length, recordedSent.length);
    for (let i = 0; i < overlap; i++) {
      if (incomingPrior[i] !== recordedSent[i]) {
        return true;
      }
    }

    if (
      analyzed.userHash === entry.lastUserHash &&
      incomingPrior.length === entry.priorUserCountAtLastTurn
    ) {
      return false;
    }

    if (incomingPrior.length < entry.priorUserCountAtLastTurn) {
      return true;
    }

    return false;
  }

  /**
   * 按段落级去重提取真正新增的小体积动态世界书片段，绝不重复注入带时间戳微变的大段主预设。
   */
  #extractWorldbookDelta(entry, systemSegments) {
    const freshParagraphs = [];
    let totalChars = 0;

    for (const seg of systemSegments) {
      for (const para of splitIntoParagraphs(seg)) {
        const fp = sha256Short(normalizeParagraphForFingerprint(para));
        if (entry.knownParagraphHashes.has(fp)) continue;
        entry.knownParagraphHashes.add(fp);

        // 单段超过 4000 字通常是合并后的大预设块被动态宏改写，跳过以防污染上下文
        if (para.length > MAX_DELTA_SEGMENT_CHARS) {
          continue;
        }
        totalChars += para.length;
        freshParagraphs.push(para);
      }
    }

    if (freshParagraphs.length === 0) {
      return { text: '', count: 0 };
    }

    if (totalChars > MAX_DELTA_TOTAL_CHARS) {
      this.log('WARN', 'worldbook_delta_too_large_skipped', {
        chatKey: entry.chatKey,
        paragraphs: freshParagraphs.length,
        totalChars,
      });
      return { text: '', count: 0 };
    }

    return {
      text: freshParagraphs.join('\n\n'),
      count: freshParagraphs.length,
    };
  }

  /**
   * 尝试从 Fork 检查点栈中命中对应楼层的干净检查点并无损回滚（同时清理被丢弃的新分支）。
   * @param {any} entry
   * @param {number} targetPriorUserCount
   * @param {string[]} incomingPriorHashes
   * @param {string} reason
   * @returns {Promise<boolean>}
   */
  async #tryForkRollback(entry, targetPriorUserCount, incomingPriorHashes, reason) {
    if (!entry?.client?.supportsSessionFork || !Array.isArray(entry.checkpoints) || entry.checkpoints.length === 0) {
      return false;
    }

    // 从栈顶往下找匹配 priorUserCount 且前置 user 历史完全一致的检查点
    let matchIdx = -1;
    for (let i = entry.checkpoints.length - 1; i >= 0; i--) {
      const cp = entry.checkpoints[i];
      if (cp.priorUserCount !== targetPriorUserCount) continue;
      let prefixMatch = true;
      for (let k = 0; k < targetPriorUserCount; k++) {
        if (incomingPriorHashes[k] !== entry.sentUserHashes[k]) {
          prefixMatch = false;
          break;
        }
      }
      if (prefixMatch) {
        matchIdx = i;
        break;
      }
    }

    if (matchIdx < 0) {
      return false;
    }

    const cp = entry.checkpoints[matchIdx];
    const discardedId = entry.client.sessionId;
    const staleNewer = entry.checkpoints.slice(matchIdx + 1);

    try {
      const freshId = await entry.client.forkSession(cp.sessionId);
      entry.client.sessionId = freshId;
      entry.checkpoints = entry.checkpoints.slice(0, matchIdx + 1);
      entry.sentUserHashes = incomingPriorHashes.slice(0, targetPriorUserCount);
      await entry.client.closeSession(discardedId);
      for (const stale of staleNewer) {
        if (stale.sessionId !== cp.sessionId) {
          await entry.client.closeSession(stale.sessionId);
        }
      }
      this.log('INFO', 'session_fork_rolled_back', {
        chatKey: entry.chatKey,
        reason,
        targetPriorUserCount,
        checkpointSessionId: cp.sessionId,
        discardedSessionId: discardedId,
        newSessionId: freshId,
        remainingCheckpoints: entry.checkpoints.length,
      });
      return true;
    } catch (err) {
      this.log('WARN', 'session_fork_rollback_failed', {
        chatKey: entry.chatKey,
        reason,
        error: err.message,
      });
      entry.client.supportsSessionFork = false;
      entry.checkpoints = [];
      return false;
    }
  }

  async #executeTurn(chatKey, messages, model, { onStart, onChunk, onThoughtChunk, signal }) {
    if (signal?.aborted) {
      return {
        chatKey,
        text: '',
        thoughts: '',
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

    if (analyzed.isSingleMergedUserMessage) {
      this.addWarning(
        'single_user_postprocessing',
        '检测到酒馆将数万字设定合并成了单条 user 消息（无 system 分离），会严重破坏缓存并重复消耗额度！请到「插头图标 → 提示词后处理（Prompt Post-Processing）」改为 None 或 Merge contiguous roles。',
      );
    }

    let entry = this.sessions.get(chatKey);
    let rebuilt = false;
    let forkRolledBack = false;

    if (entry && !entry.client.isAlive()) {
      this.sessions.delete(chatKey);
      entry = undefined;
    }

    const isRegenerate = Boolean(
      entry &&
      entry.lastUserHash !== null &&
      entry.lastUserHash === analyzed.userHash &&
      analyzed.priorUserHashes.length === entry.priorUserCountAtLastTurn,
    );

    if (isRegenerate) {
      this.log('INFO', 'session_regenerate_detected', {
        chatKey,
        sessionId: entry.client.sessionId,
        regenerateMode: this.regenerateMode,
        checkpointsCount: entry.checkpoints?.length || 0,
      });

      if (this.regenerateMode === 'auto') {
        forkRolledBack = await this.#tryForkRollback(
          entry,
          analyzed.priorUserHashes.length,
          analyzed.priorUserHashes,
          'regenerate',
        );

        if (!forkRolledBack) {
          this.sessions.delete(chatKey);
          this.log('INFO', 'session_rebuilding_on_regenerate', {
            chatKey,
            oldSessionId: entry.client.sessionId,
          });
          await entry.client.close();
          entry = undefined;
          rebuilt = true;
        }
      }
    }

    // 多步删楼 / 历史回退：优先尝试从 Fork 检查点栈无损回滚（保留缓存）；若未命中再按 autoRebuildOnEdit 决定是否重建
    if (entry && !isRegenerate && this.#hasHistoryDiverged(entry, analyzed)) {
      if (this.regenerateMode === 'auto' && entry.client.supportsSessionFork) {
        forkRolledBack = await this.#tryForkRollback(
          entry,
          analyzed.priorUserHashes.length,
          analyzed.priorUserHashes,
          'history_rewind',
        );
      }

      if (!forkRolledBack && this.autoRebuildOnEdit) {
        this.sessions.delete(chatKey);
        this.log('INFO', 'session_rebuilding_history_modified', {
          chatKey,
          oldSessionId: entry.client.sessionId,
        });
        await entry.client.close();
        entry = undefined;
        rebuilt = true;
      }
    }

    // 检测用户是否手动编辑了 AI 上一条回复（或切换了旧 Swipe 后继续对话）
    if (
      entry &&
      !isRegenerate &&
      !forkRolledBack &&
      entry.lastAssistantHash &&
      analyzed.lastPriorAssistantHash &&
      analyzed.lastPriorAssistantHash !== entry.lastAssistantHash
    ) {
      this.log('INFO', 'session_assistant_reply_edited', {
        chatKey,
        sessionId: entry.client.sessionId,
        autoRebuildOnEdit: this.autoRebuildOnEdit,
      });
      if (this.autoRebuildOnEdit) {
        this.sessions.delete(chatKey);
        await entry.client.close();
        entry = undefined;
        rebuilt = true;
      } else {
        this.addWarning(
          'assistant_reply_edited',
          '检测到你修改了 AI 上一条回复（或切换了历史 Swipe），当前为保缓存未自动重建会话；若希望模型严格按修改后的剧情继续，请点扫帚重置会话或开启自动重建。',
        );
      }
    }

    const reused = Boolean(entry);

    if (!entry) {
      const cwd = path.join(this.workspacesRoot, chatKey);
      if (this.virtualWorkspace) {
        syncVirtualWorkspace(cwd, analyzed);
      }
      const client = new AcpClient({
        agyPath: this.agyPath,
        cwd,
        chatKey,
        includeThoughts: this.includeThoughts,
        useSandbox: this.useSandbox,
        virtualWorkspace: this.virtualWorkspace,
        log: this.log,
      });

      const knownParagraphHashes = new Set();
      for (const seg of analyzed.systemSegments) {
        for (const para of splitIntoParagraphs(seg)) {
          knownParagraphHashes.add(sha256Short(normalizeParagraphForFingerprint(para)));
        }
      }

      // 若首轮遇到 Single user message 超长单消息，将前部设定剥入 systemPrompt 便于后续复用缓存
      let initialSystemPrompt = analyzed.systemPrompt;
      let initialFirstTurnUser = analyzed.userText;
      if (analyzed.isSingleMergedUserMessage && analyzed.userText.length > 4000) {
        const splitPos = analyzed.userText.lastIndexOf('\n\n', analyzed.userText.length - 400);
        if (splitPos > 2000) {
          initialSystemPrompt = analyzed.userText.slice(0, splitPos);
          initialFirstTurnUser = analyzed.userText.slice(splitPos + 2);
        }
      }

      const createdEntry = {
        chatKey,
        client,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastUserText: null,
        lastUserHash: null,
        lastAssistantHash: null,
        lastRawSingleUserText: null,
        checkpoints: [],
        priorUserCountAtLastTurn: 0,
        sentUserHashes: [...analyzed.priorUserHashes],
        knownParagraphHashes,
        turnCount: 0,
        busy: true,
        lastUsage: null,
        pendingInitialUserOverride:
          initialFirstTurnUser !== analyzed.userText ? initialFirstTurnUser : null,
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
        await client.newSession({ systemPrompt: initialSystemPrompt });
      } catch (err) {
        await client.close();
        if (this.useSandbox && process.platform !== 'win32') {
          this.log('WARN', 'sandbox_unavailable_fallback', {
            chatKey,
            error: err.message,
          });
          this.useSandbox = false;
          return this.#executeTurn(chatKey, messages, model, {
            onStart,
            onChunk,
            onThoughtChunk,
            signal,
          });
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
      if (this.virtualWorkspace && entry.client?.cwd) {
        syncVirtualWorkspace(entry.client.cwd, analyzed);
      }
    }

    // 组装本轮多模态媒体块（本地 Base64 + 可选自动拉取外链 HTTP(S) 图片）
    const mediaBlocks = [...analyzed.userMediaBlocks];
    if (analyzed.userRemoteMediaUrls.length > 0) {
      if (this.fetchRemoteImages) {
        const toFetch = analyzed.userRemoteMediaUrls.slice(0, MAX_REMOTE_IMAGES_PER_TURN);
        const fetched = await Promise.all(toFetch.map((u) => fetchRemoteImageAsBlock(u)));
        let failedCount = analyzed.userRemoteMediaUrls.length - toFetch.length;
        for (const blk of fetched) {
          if (blk) {
            mediaBlocks.push(blk);
          } else {
            failedCount += 1;
          }
        }
        if (failedCount > 0) {
          this.addWarning(
            'remote_image_fetch_partial',
            `有 ${failedCount} 个外链图片下载失败或超过 5MB/非图片格式，已自动跳过。`,
          );
        }
      } else {
        this.addWarning(
          'remote_image_url_skipped',
          `检测到 ${analyzed.userRemoteMediaUrls.length} 个远程 HTTP 图片链接。已关闭自动拉取外链图片，可在扩展面板中开启。`,
        );
      }
    }

    if (mediaBlocks.length > 0 && entry.client.supportsImagePrompt === false) {
      this.addWarning(
        'image_prompt_unsupported',
        '当前本机 agy acp 版本声明不支持多模态图片输入（promptCapabilities.image=false），本轮图片附件已自动跳过。',
      );
    }

    let promptText = entry.pendingInitialUserOverride || analyzed.userText;
    entry.pendingInitialUserOverride = null;

    // 若用户在 Single user message 模式下连续对话，自动裁掉公共长前缀避免滚雪球重复发 8 万字
    if (
      reused &&
      analyzed.isSingleMergedUserMessage &&
      typeof entry.lastRawSingleUserText === 'string' &&
      entry.lastRawSingleUserText.length > 3000
    ) {
      const commonLen = longestCommonPrefixLength(entry.lastRawSingleUserText, analyzed.userText);
      if (commonLen > 3000 && commonLen < analyzed.userText.length) {
        promptText = analyzed.userText.slice(commonLen).trim() || analyzed.userText.slice(-2000);
      }
    }

    let deltaWorldbookCount = 0;
    if (reused && this.injectWorldbookDelta && analyzed.systemSegments.length > 0) {
      const delta = this.#extractWorldbookDelta(entry, analyzed.systemSegments);
      if (delta.count > 0 && delta.text) {
        deltaWorldbookCount = delta.count;
        promptText = `[补充设定/动态世界书]\n${delta.text}\n\n${promptText}`;
        this.log('INFO', 'session_worldbook_delta_injected', {
          chatKey,
          sessionId: entry.client.sessionId,
          deltaSegments: delta.count,
          deltaChars: delta.text.length,
        });
      }
    }

    if (isRegenerate && reused && this.regenerateMode === 'hint') {
      promptText = promptText
        ? `${REGENERATE_HINT_PREFIX}\n\n${promptText}`
        : REGENERATE_HINT_PREFIX;
    }

    try {
      // 若 agy acp 支持 session/fork 且为 auto 模式，在发新轮次前入栈一份干净检查点（最多保留 5 轮供 Swipe 与多步删楼回滚）
      if (
        !forkRolledBack &&
        this.regenerateMode === 'auto' &&
        entry.client.supportsSessionFork &&
        entry.client.sessionId
      ) {
        const baseSessionId = entry.client.sessionId;
        try {
          const workingId = await entry.client.forkSession(baseSessionId);
          entry.checkpoints.push({
            priorUserCount: analyzed.priorUserHashes.length,
            userHash: analyzed.userHash,
            sessionId: baseSessionId,
          });
          entry.client.sessionId = workingId;
          while (entry.checkpoints.length > MAX_FORK_CHECKPOINTS) {
            const oldest = entry.checkpoints.shift();
            if (oldest && oldest.sessionId !== baseSessionId) {
              await entry.client.closeSession(oldest.sessionId);
            }
          }
        } catch (err) {
          this.log('WARN', 'session_fork_checkpoint_disabled', {
            chatKey,
            error: err.message,
          });
          entry.client.supportsSessionFork = false;
          entry.checkpoints = [];
        }
      }

      if (model) {
        if (reused && entry.client.currentModel && entry.client.currentModel !== model) {
          this.addWarning(
            'model_switch_cache_miss',
            `会话中途从 ${entry.client.currentModel} 切换到了 ${model}，跨模型无法共享云端 KV 缓存，本轮会重新预热上下文。`,
          );
        }
        await entry.client.setModel(model);
      }

      if (typeof onStart === 'function') {
        onStart({
          chatKey,
          sessionId: entry.client.sessionId,
          reused,
          rebuilt,
          forkRolledBack,
        });
      }

      const turnResult = await entry.client.prompt(promptText, {
        mediaBlocks,
        onChunk,
        onThoughtChunk,
        timeoutMs: this.turnTimeoutMs,
        includeThoughts: this.includeThoughts,
        signal,
      });

      entry.turnCount += 1;
      entry.lastUserText = analyzed.userText;
      entry.lastUserHash = analyzed.userHash;
      entry.lastAssistantHash = turnResult.text
        ? sha256Short(normalizeParagraphForFingerprint(turnResult.text))
        : null;
      if (analyzed.isSingleMergedUserMessage) {
        entry.lastRawSingleUserText = analyzed.userText;
      }
      entry.priorUserCountAtLastTurn = analyzed.priorUserHashes.length;
      if (!isRegenerate) {
        entry.sentUserHashes = [...analyzed.priorUserHashes, analyzed.userHash];
      }
      entry.lastActiveAt = Date.now();
      entry.lastUsage = turnResult.usage;

      this.#recordUsage(model || entry.client.currentModel || 'default', turnResult.usage, {
        reused,
        rebuilt,
      });

      this.log('INFO', 'session_turn_completed', {
        chatKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        isRegenerate,
        forkRolledBack,
        deltaWorldbookCount,
        mediaCount: mediaBlocks.length,
        model: model || entry.client.currentModel || 'default',
        promptCharsSent: promptText.length,
        userChars: analyzed.userText.length,
        replyChars: turnResult.text.length,
        thoughtChars: turnResult.thoughtChars || 0,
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
        forkRolledBack,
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
