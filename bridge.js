// OpenAI 兼容 HTTP 桥：监听 127.0.0.1:8770，提供 SSE 10 秒心跳、单字符串输出封装 tool_calls 自动打包与楼层内报错展示
import crypto from 'node:crypto';
import http from 'node:http';
import { renderWebConsoleHtml } from './web-ui.js';

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const PREFERRED_WRAPPER_NAMES = new Set([
  'submit_story_output',
  'izumi_content',
  'submit_response',
  'output_response',
  'write_response',
  'send_reply',
  'deliver_reply',
]);
const PREFERRED_ARG_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];

function sendJson(res, statusCode, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendOpenAiError(res, statusCode, message, type = 'invalid_request_error') {
  sendJson(res, statusCode, {
    error: {
      message,
      type,
      param: null,
      code: null,
    },
  });
}

function writeSseFrame(res, dataObj) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
}

function escapeJsonStringFragment(text) {
  return JSON.stringify(String(text)).slice(1, -1);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        failed = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON in request body'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    });
  });
}

function normalizePathname(rawUrl = '/') {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const collapsed = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    return collapsed || '/';
  } catch {
    return '/';
  }
}

function isModelsRoute(pathname) {
  return pathname === '/models' || pathname.endsWith('/models');
}

function isChatCompletionsRoute(pathname) {
  return pathname === '/chat/completions' || pathname.endsWith('/chat/completions');
}

/**
 * 识别酒馆预设/扩展传入的单字符串输出封装型工具（如 submit_story_output({ response })、izumi_content({ content })）。
 * 若匹配则返回 `{ toolName, argKey }`，让纯文本回复实时封装为标准 OpenAI `tool_calls` 避免空回。
 * @param {any} body
 * @returns {{ toolName: string, argKey: string } | null}
 */
export function detectOutputToolWrapper(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (tools.length === 0) return null;

  const pickSingleStringArg = (tool) => {
    const fn = tool?.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) return null;
    const props = fn.parameters?.properties;
    if (!props || typeof props !== 'object') return null;

    const entries = Object.entries(props);
    const stringKeys = entries
      .filter(([, schema]) => schema && typeof schema === 'object' && schema.type === 'string')
      .map(([k]) => k);

    if (stringKeys.length === 0) return null;

    const required = Array.isArray(fn.parameters?.required) ? fn.parameters.required : [];
    const requiredStringKeys = required.filter((k) => stringKeys.includes(k));

    if (entries.length === 1 && stringKeys.length === 1) {
      return { toolName: fn.name, argKey: stringKeys[0] };
    }
    if (requiredStringKeys.length === 1) {
      return { toolName: fn.name, argKey: requiredStringKeys[0] };
    }
    for (const pref of PREFERRED_ARG_KEYS) {
      if (stringKeys.includes(pref) && PREFERRED_WRAPPER_NAMES.has(fn.name)) {
        return { toolName: fn.name, argKey: pref };
      }
    }
    return null;
  };

  // 1. 优先尊重显式 tool_choice 指定的函数
  const forcedName =
    body?.tool_choice && typeof body.tool_choice === 'object'
      ? body.tool_choice.function?.name
      : null;
  if (typeof forcedName === 'string' && forcedName) {
    const matched = tools.find((t) => t?.function?.name === forcedName);
    if (matched) {
      return pickSingleStringArg(matched);
    }
  }

  // 2. 单工具且为单字符串输出封装函数
  if (tools.length === 1) {
    return pickSingleStringArg(tools[0]);
  }

  // 3. 多工具列表中包含已知输出封装工具
  for (const tool of tools) {
    if (PREFERRED_WRAPPER_NAMES.has(tool?.function?.name)) {
      const picked = pickSingleStringArg(tool);
      if (picked) return picked;
    }
  }

  return null;
}

function buildEmptyReplyNotice(result) {
  if (result.permissionDeniedCount > 0) {
    return `[AGY ACP 提示] 本轮模型尝试调用内置工具（已被安全策略拦截 ${result.permissionDeniedCount} 次）且未输出正文。如在酒馆开启了「函数调用（Function Calling）」，请先关闭后重试。`;
  }
  if (result.thoughtChars > 0) {
    return '[AGY ACP 提示] 本轮模型仅输出了思考过程而未输出正文，导致内容为空。可尝试重生成，或在 AGY ACP 面板中开启思考流排查。';
  }
  return '';
}

/**
 * 创建仅绑定回环地址的 OpenAI 兼容 HTTP 桥服务器。
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {import('./sessions.js').SessionPool} options.sessionPool
 * @param {() => string[]} options.getModels
 * @param {() => { inlineErrors: boolean, heartbeatMs: number }} [options.getRuntimeOptions]
 * @param {(level: string, event: string, meta?: object) => void} [options.log]
 */
export function createBridgeServer({
  host = '127.0.0.1',
  port = 8770,
  allowDockerBind = false,
  sessionPool,
  getModels,
  getRuntimeOptions = () => ({ inlineErrors: true, heartbeatMs: 10_000 }),
  adminHandlers = null,
  log = () => {},
}) {
  const isLoopback = host === '127.0.0.1' || host === 'localhost';
  if (!isLoopback && !(allowDockerBind && host === '0.0.0.0')) {
    throw new Error(`Security violation: bridge server must bind strictly to 127.0.0.1 (got "${host}")`);
  }

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = normalizePathname(req.url);

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Allow': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    if (method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
      sendJson(res, 200, {
        ok: true,
        host,
        port,
        ...sessionPool.getStats(),
      });
      return;
    }

    if (method === 'GET' && isModelsRoute(pathname)) {
      const models = getModels();
      sendJson(res, 200, {
        object: 'list',
        data: models.map((id) => ({
          id,
          object: 'model',
          owned_by: 'antigravity',
        })),
      });
      return;
    }

    if (method === 'POST' && isChatCompletionsRoute(pathname)) {
      await handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log });
      return;
    }

    if (adminHandlers) {
      if (method === 'GET' && pathname === '/') {
        const html = renderWebConsoleHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html, 'utf8'),
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }
      if (method === 'GET' && pathname === '/admin/status' && typeof adminHandlers.getStatus === 'function') {
        sendJson(res, 200, await adminHandlers.getStatus());
        return;
      }
      if (method === 'GET' && pathname === '/admin/doctor' && typeof adminHandlers.getDoctor === 'function') {
        sendJson(res, 200, await adminHandlers.getDoctor());
        return;
      }
      if (method === 'GET' && pathname === '/admin/logs' && typeof adminHandlers.getLogs === 'function') {
        const parsed = new URL(req.url || '/admin/logs', 'http://127.0.0.1');
        const limit = Math.max(5, Math.min(200, Number(parsed.searchParams.get('limit') || 35)));
        sendJson(res, 200, await adminHandlers.getLogs({ limit }));
        return;
      }
      if (method === 'GET' && pathname === '/admin/quota' && typeof adminHandlers.getQuota === 'function') {
        const parsed = new URL(req.url || '/admin/quota', 'http://127.0.0.1');
        const force = parsed.searchParams.get('force') === '1' || parsed.searchParams.get('force') === 'true';
        sendJson(res, 200, await adminHandlers.getQuota({ force }));
        return;
      }
      if (method === 'POST' && pathname === '/admin/reset' && typeof adminHandlers.postReset === 'function') {
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, await adminHandlers.postReset(body));
        } catch (err) {
          sendOpenAiError(res, err.statusCode || 400, err.message);
        }
        return;
      }
      if (method === 'POST' && pathname === '/admin/config' && typeof adminHandlers.postConfig === 'function') {
        try {
          const body = await readJsonBody(req);
          sendJson(res, 200, await adminHandlers.postConfig(body));
        } catch (err) {
          sendOpenAiError(res, err.statusCode || 400, err.message);
        }
        return;
      }
    }

    sendOpenAiError(res, 404, `Unknown route: ${method} ${pathname}`, 'not_found_error');
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      log('INFO', 'bridge_listening', { host, port });
    },
    async close() {
      if (!server.listening) return;
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      log('INFO', 'bridge_closed', { host, port });
    },
  };
}

async function handleChatCompletions(req, res, { sessionPool, getRuntimeOptions, log }) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendOpenAiError(res, err.statusCode || 400, err.message);
    return;
  }

  const messages = body?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    sendOpenAiError(res, 400, '"messages" must be a non-empty array');
    return;
  }

  const model = typeof body.model === 'string' && body.model.trim()
    ? body.model.trim()
    : 'gemini-4-neon-medium';
  const stream = Boolean(body.stream);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const toolWrapper = detectOutputToolWrapper(body);
  const toolCallId = toolWrapper ? `call_${crypto.randomBytes(10).toString('hex')}` : null;
  const runtimeOptions = getRuntimeOptions();
  const inlineErrors = runtimeOptions?.inlineErrors !== false;
  const includeThoughts = Boolean(runtimeOptions?.includeThoughts);
  const heartbeatMs = Math.max(5000, Number(runtimeOptions?.heartbeatMs || 10_000));

  if (Array.isArray(body?.tools) && body.tools.length > 0 && !toolWrapper) {
    log('WARN', 'bridge_non_wrapper_tools_ignored', {
      model,
      toolCount: body.tools.length,
    });
    sessionPool.addWarning?.(
      'background_tools_detected',
      `检测到请求携带了 ${body.tools.length} 个工具调用定义，可能是开启了「函数调用」或有后台扩展（如记忆表/总结/神谕）在自动偷跑请求，会导致额度成倍消耗！建议关闭酒馆「函数调用」及后台自动生成插件。`,
    );
  }

  // 监听 res.on('close') 且检查 !res.writableEnded，避免 Node 读完请求体即误触中止
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  if (stream) {
    let sseStarted = false;
    let toolArgsOpened = false;
    let emittedTextChars = 0;

    const ensureSseOpen = () => {
      if (sseStarted || res.writableEnded || res.destroyed) return;
      sseStarted = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      if (toolWrapper) {
        toolArgsOpened = true;
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: toolCallId,
                    type: 'function',
                    function: {
                      name: toolWrapper.toolName,
                      arguments: `{"${escapeJsonStringFragment(toolWrapper.argKey)}":"`,
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '' },
              finish_reason: null,
            },
          ],
        });
      }
    };

    const emitThoughtDelta = (deltaThought) => {
      if (!deltaThought || abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      ensureSseOpen();
      writeSseFrame(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { reasoning_content: deltaThought },
            finish_reason: null,
          },
        ],
      });
    };

    const emitTextDelta = (deltaText) => {
      if (!deltaText || abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      ensureSseOpen();
      emittedTextChars += deltaText.length;

      if (toolWrapper) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: {
                      arguments: escapeJsonStringFragment(deltaText),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: deltaText },
              finish_reason: null,
            },
          ],
        });
      }
    };

    // 立即建立 SSE 并启动 10 秒空内容心跳包，防止冷启动/长思考穿透反代或 Cloudflare Tunnel 100s 超时断连
    ensureSseOpen();
    const heartbeatTimer = setInterval(() => {
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) return;
      if (toolWrapper) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '' } }] },
              finish_reason: null,
            },
          ],
        });
      } else {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: '' },
              finish_reason: null,
            },
          ],
        });
      }
    }, heartbeatMs);

    try {
      const result = await sessionPool.runChatTurn({
        messages,
        model,
        signal: abortController.signal,
        onChunk: (deltaText) => {
          emitTextDelta(deltaText);
        },
        onThoughtChunk: includeThoughts
          ? (deltaThought) => {
              emitThoughtDelta(deltaThought);
            }
          : undefined,
      });

      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }

      if (emittedTextChars === 0 && inlineErrors) {
        const notice = buildEmptyReplyNotice(result);
        if (notice) {
          emitTextDelta(notice);
        }
      }

      if (toolWrapper && toolArgsOpened) {
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"}' } }],
              },
              finish_reason: null,
            },
          ],
        });
      }

      writeSseFrame(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: toolWrapper ? 'tool_calls' : (result.finishReason || 'stop'),
          },
        ],
      });
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      log('ERROR', 'bridge_stream_error', { model, error: err.message });
      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }
      if (inlineErrors) {
        emitTextDelta(`\n\n[AGY ACP 错误] ${err.message}`);
        if (toolWrapper && toolArgsOpened) {
          writeSseFrame(res, {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] },
                finish_reason: null,
              },
            ],
          });
        }
        writeSseFrame(res, {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: toolWrapper ? 'tool_calls' : 'stop',
            },
          ],
        });
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        writeSseFrame(res, {
          error: {
            message: `AGY ACP error: ${err.message}`,
            type: 'server_error',
          },
        });
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } finally {
      clearInterval(heartbeatTimer);
    }
    return;
  }

  // 非流式响应
  try {
    const result = await sessionPool.runChatTurn({
      messages,
      model,
      signal: abortController.signal,
      onThoughtChunk: includeThoughts ? () => {} : undefined,
    });

    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    let finalText = result.text;
    if (!finalText.trim() && inlineErrors) {
      const notice = buildEmptyReplyNotice(result);
      if (notice) finalText = notice;
    }

    const promptTokens = result.usage?.inputTokens ?? 0;
    const completionTokens = result.usage?.outputTokens ?? 0;
    const totalTokens = result.usage?.totalTokens ?? promptTokens + completionTokens;

    const message = toolWrapper
      ? {
          role: 'assistant',
          content: null,
          ...(includeThoughts && result.thoughts ? { reasoning_content: result.thoughts } : {}),
          tool_calls: [
            {
              id: toolCallId,
              type: 'function',
              function: {
                name: toolWrapper.toolName,
                arguments: JSON.stringify({ [toolWrapper.argKey]: finalText }),
              },
            },
          ],
        }
      : {
          role: 'assistant',
          content: finalText,
          ...(includeThoughts && result.thoughts ? { reasoning_content: result.thoughts } : {}),
        };

    sendJson(res, 200, {
      id: completionId,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toolWrapper ? 'tool_calls' : (result.finishReason || 'stop'),
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    });
  } catch (err) {
    log('ERROR', 'bridge_nonstream_error', { model, error: err.message });
    if (abortController.signal.aborted || res.headersSent) return;

    if (inlineErrors) {
      const errText = `[AGY ACP 错误] ${err.message}`;
      const message = toolWrapper
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: toolCallId,
                type: 'function',
                function: {
                  name: toolWrapper.toolName,
                  arguments: JSON.stringify({ [toolWrapper.argKey]: errText }),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: errText,
          };

      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: toolWrapper ? 'tool_calls' : 'stop',
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      });
      return;
    }

    sendOpenAiError(res, 502, `AGY ACP error: ${err.message}`, 'server_error');
  }
}
