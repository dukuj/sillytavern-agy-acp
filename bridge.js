// OpenAI 兼容 HTTP 桥：监听 127.0.0.1:8770，提供 /v1/models 与流式/非流式 /v1/chat/completions
import crypto from 'node:crypto';
import http from 'node:http';

const MAX_BODY_BYTES = 32 * 1024 * 1024;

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
  return (
    pathname === '/v1/models' ||
    pathname === '/models' ||
    pathname === '/v1/chat/completions/models'
  );
}

function isChatCompletionsRoute(pathname) {
  return (
    pathname === '/v1/chat/completions' ||
    pathname === '/chat/completions' ||
    pathname === '/v1/chat/completions/chat/completions'
  );
}

/**
 * 创建仅绑定回环地址的 OpenAI 兼容 HTTP 桥服务器。
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {import('./sessions.js').SessionPool} options.sessionPool
 * @param {() => string[]} options.getModels
 * @param {(level: string, event: string, meta?: object) => void} [options.log]
 */
export function createBridgeServer({
  host = '127.0.0.1',
  port = 8770,
  sessionPool,
  getModels,
  log = () => {},
}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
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
      await handleChatCompletions(req, res, { sessionPool, log });
      return;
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

async function handleChatCompletions(req, res, { sessionPool, log }) {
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

  // 注意：Node HTTP 中 req.on('close') 在读完请求体后即触发，必须监听 res.on('close') 且判断 !res.writableEnded
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortController.abort();
    }
  });

  if (stream) {
    let sseStarted = false;
    const ensureSseHeaderAndRole = () => {
      if (sseStarted || res.writableEnded || res.destroyed) return;
      sseStarted = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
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
    };

    try {
      const result = await sessionPool.runChatTurn({
        messages,
        model,
        signal: abortController.signal,
        onStart: () => {
          ensureSseHeaderAndRole();
        },
        onChunk: (deltaText) => {
          if (abortController.signal.aborted) return;
          ensureSseHeaderAndRole();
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
        },
      });

      if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
        return;
      }

      ensureSseHeaderAndRole();
      writeSseFrame(res, {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: result.finishReason || 'stop',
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
      if (!sseStarted && !res.headersSent) {
        sendOpenAiError(res, 502, `AGY ACP error: ${err.message}`, 'server_error');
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
    }
    return;
  }

  // 非流式响应
  try {
    const result = await sessionPool.runChatTurn({
      messages,
      model,
      signal: abortController.signal,
    });

    if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
      return;
    }

    const promptTokens = result.usage?.inputTokens ?? 0;
    const completionTokens = result.usage?.outputTokens ?? 0;
    const totalTokens = result.usage?.totalTokens ?? promptTokens + completionTokens;

    sendJson(res, 200, {
      id: completionId,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: result.text,
          },
          finish_reason: result.finishReason || 'stop',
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
    if (!abortController.signal.aborted && !res.headersSent) {
      sendOpenAiError(res, 502, `AGY ACP error: ${err.message}`, 'server_error');
    }
  }
}
