'use strict';
/**
 * Loopback stand-in for Groq and Anthropic. Returns a short canned completion
 * so a proof run never calls a paid model.
 */
const http = require('node:http');
const { assertLocalOnly, isLocalHostHeader } = require('./local-only-guard.cjs');

function createAiStub(env, port) {
  assertLocalOnly(env, { ports: { ai: port } });
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
  return http.createServer(async (req, res) => {
    if (!isLocalHostHeader(req.headers.host, port)) return send(res, 404, { error: 'not_found' });
    const { pathname } = new URL(req.url, `http://127.0.0.1:${port}`);
    if (pathname === '/__stub/health') return send(res, 200, { name: 'preview-ai-stub' });
    if (req.method === 'GET' && (pathname === '/openai/v1/models' || pathname === '/v1/models')) {
      return send(res, 200, { data: [{ id: 'llama-3.3-70b-versatile', object: 'model' }] });
    }
    if (req.method === 'POST') {
      await readBody(req);
      if (pathname.includes('/messages')) {
        return send(res, 200, {
          id: 'msg_preview_stub',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'Local proof stub. No paid model was called.' }],
          model: 'claude-stub',
          stop_reason: 'end_turn',
        });
      }
      return send(res, 200, {
        id: 'chatcmpl_preview_stub',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Local proof stub. No paid model was called.' }, finish_reason: 'stop' }],
      });
    }
    return send(res, 404, { error: 'not_found' });
  });
}

module.exports = { createAiStub };

if (require.main === module) {
  const port = Number(process.env.PREVIEW_AI_PORT || 54334);
  const server = createAiStub(process.env, port);
  server.listen(port, '127.0.0.1', () => console.log(`preview AI stub on 127.0.0.1:${port}`));
}
