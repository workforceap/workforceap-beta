/** Offline unit tests for the local auth shim user list. */
const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { createShim } = require('./preview-auth-shim.cjs');

const env = () => ({
  DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:54329/wap_preview',
  POSTGRES_PRISMA_URL: 'postgresql://postgres:pw@127.0.0.1:54329/wap_preview',
  POSTGRES_URL_NON_POOLING: 'postgresql://postgres:pw@127.0.0.1:54329/wap_preview',
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54331',
  PREVIEW_JWT_SECRET: 'preview-local-only-secret-not-a-real-key-0123456789',
  PREVIEW_ADMIN_ID: '00000000-0000-4000-8000-0000000aa001',
  PREVIEW_ADMIN_EMAIL: 'preview-admin@example.test',
  PREVIEW_ADMIN_PASSWORD: 'Preview-Admin-1!',
  PREVIEW_STUDENT_ID: '00000000-0000-4000-8000-0000000bb001',
  PREVIEW_STUDENT_EMAIL: 'preview-student@example.test',
  PREVIEW_STUDENT_PASSWORD: 'Preview-Student-1!',
  PREVIEW_COUNSELOR_ID: '00000000-0000-4000-8000-0000000dd001',
  PREVIEW_COUNSELOR_EMAIL: 'preview-counselor@example.test',
  PREVIEW_COUNSELOR_PASSWORD: 'Preview-Counselor-1!',
});

function post(port, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'content-type': 'application/json', host: `127.0.0.1:${port}` },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('auth shim signs in a seeded counselor on loopback', async () => {
  const probe = createShim(env(), 0);
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const shim = createShim(env(), port);
  await new Promise((r) => shim.listen(port, '127.0.0.1', r));
  try {
    const res = await post(port, '/auth/v1/token?grant_type=password', {
      email: 'preview-counselor@example.test',
      password: 'Preview-Counselor-1!',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.email, 'preview-counselor@example.test');
  } finally {
    await new Promise((r) => shim.close(r));
  }
});
