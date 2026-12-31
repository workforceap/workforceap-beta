'use strict';
/**
 * Loopback Coursera stand-in for local proof. Answers OAuth and API GETs with
 * empty synthetic payloads so a preview page cannot reach api.coursera.com.
 */
const http = require('node:http');
const { assertLocalOnly, isLocalHostHeader } = require('./local-only-guard.cjs');

function createCourseraStub(env, port) {
  assertLocalOnly(env, { ports: { coursera: port } });
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  return http.createServer((req, res) => {
    if (!isLocalHostHeader(req.headers.host, port)) return send(res, 404, { error: 'not_found' });
    const { pathname } = new URL(req.url, `http://127.0.0.1:${port}`);
    if (pathname === '/__stub/health') return send(res, 200, { name: 'preview-coursera-stub' });
    if (pathname.includes('oauth') || pathname.includes('token')) {
      return send(res, 200, { access_token: 'preview-coursera-stub', token_type: 'Bearer', expires_in: 3600 });
    }
    return send(res, 200, { elements: [], paging: { total: 0 }, stub: true });
  });
}

module.exports = { createCourseraStub };

if (require.main === module) {
  const port = Number(process.env.PREVIEW_COURSERA_PORT || 54333);
  const server = createCourseraStub(process.env, port);
  server.listen(port, '127.0.0.1', () => console.log(`preview Coursera stub on 127.0.0.1:${port}`));
}
