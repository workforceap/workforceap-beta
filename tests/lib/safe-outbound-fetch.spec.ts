// @vitest-environment node
/**
 * URL refusals for `assertPublicHttpUrl` are covered separately. These tests
 * pin the `safeFetch` wrapper that job-page scraping uses: private hosts must
 * never reach `fetch`, oversized bodies must abort mid-stream, and caller
 * options must not leak into the outbound request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeFetch, UnsafeUrlError } from '@/lib/http/safeOutboundFetch';

function chunkedBody(chunks: Uint8Array[], onCancel?: () => void) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    cancel() {
      onCancel?.();
    },
  });
}

function closedBody(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe('safeFetch outbound caps', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('refuses private, metadata, and non-allowlisted URLs before fetching', async () => {
    await expect(safeFetch('http://169.254.169.254/latest/meta-data/')).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(safeFetch('http://localhost:3000/admin')).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(safeFetch('http://example.com/job', { httpsOnly: true })).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(safeFetch('https://attacker.test/?x=linkedin.com', { httpsOnly: true, allowHosts: ['linkedin.com'] }))
      .rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    'localhost.', 'LOCALHOST.', 'metadata.google.internal.', 'foo.internal.', 'localhost..', '.',
    '[::1]', '[::ffff:169.254.169.254]',
  ])('refuses %s before the first request', async (host) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('unexpected request'));
    await expect(safeFetch(`http://${host}/`)).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['example.com', 'example.com.', 'jobs.example.com.'])('checks the allowlist without rewriting %s', async (host) => {
    const url = `https://${host}/jobs?open=true`;
    const response = new Response('job');
    vi.mocked(fetch).mockResolvedValueOnce(response);
    expect(await safeFetch(url, { allowHosts: ['example.com'] })).toBe(response);
    expect(fetch).toHaveBeenCalledWith(url, expect.anything());
  });

  it.each([
    ['http://169.254.169.254/latest/meta-data', {}],
    ['//localhost/secret', {}],
    ['http://localhost./secret', {}],
    ['https://outside.test/jobs', { allowHosts: ['example.com'] }],
    ['http://jobs.example.com/list', { httpsOnly: true }],
    ['file:///job', {}],
    ['https://[', {}],
    ['https://user@jobs.example.com/list', {}],
    ['', {}],
    [null, {}],
  ] as const)('cancels and refuses redirect %s before another request', async (target, policy) => {
    const cancel = vi.fn();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(chunkedBody([], cancel), {
      status: 302, headers: target === null ? {} : { Location: target },
    }));
    await expect(safeFetch('https://jobs.example.com/start', policy)).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetch).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('resolves relative hops against the current public URL with a single timeout', async () => {
    const cancel = vi.fn();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(chunkedBody([], cancel), {
        status: 301, headers: { Location: 'https://cdn.example.com/jobs/list' },
      }))
      .mockResolvedValueOnce(new Response(chunkedBody([], cancel), { status: 303, headers: { Location: './42' } }))
      .mockResolvedValueOnce(new Response('job'));
    const result = await safeFetch('https://example.com/start', {
      timeoutMs: 5000, allowHosts: ['example.com'], httpsOnly: true, redirect: 'follow', maxBytes: 3,
      headers: { Authorization: 'fixture', Cookie: 'fixture', Accept: 'text/html' },
    });
    expect(await result.text()).toBe('job');
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledOnce();
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      'https://example.com/start', 'https://cdn.example.com/jobs/list', 'https://cdn.example.com/jobs/42',
    ]);
    for (const [, init] of calls) {
      expect(init?.redirect).toBe('manual');
      expect(init?.signal).toBe(timeout.mock.results[0].value);
    }
    const forwarded = new Headers(calls[1][1]?.headers);
    expect(forwarded.has('authorization')).toBe(false);
    expect(forwarded.has('cookie')).toBe(false);
    expect(forwarded.get('accept')).toBe('text/html');
  });

  it('preserves HEAD across five hops and stops a loop before the sixth hop', async () => {
    const redirect = () => new Response(null, { status: 308, headers: { Location: '/loop' } });
    const stub = vi.mocked(fetch).mockImplementation(async () => redirect());
    for (let i = 0; i < 5; i++) stub.mockResolvedValueOnce(redirect());
    stub.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await safeFetch('https://example.com/', { method: 'HEAD' })).status).toBe(204);
    expect(stub).toHaveBeenCalledTimes(6);
    expect(stub.mock.calls.every(([, init]) => init?.method === 'HEAD')).toBe(true);
    stub.mockClear();
    await expect(safeFetch('https://example.com/loop')).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(stub).toHaveBeenCalledTimes(6);
  });

  it('does not replay POST or convert it to a GET', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 303, headers: { Location: '/next' } }));
    await expect(safeFetch('https://example.com/job', { method: 'POST' })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('caps the final response after a redirect', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: '/next' } }))
      .mockResolvedValueOnce(new Response('large'));
    await expect(safeFetch('https://example.com/job', { maxBytes: 4 })).rejects.toThrow('Response exceeded 4 bytes');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws and cancels the body when the response exceeds maxBytes', async () => {
    let cancelled = false;
    vi.mocked(fetch).mockResolvedValue(new Response(chunkedBody(
      [new Uint8Array(6).fill(1), new Uint8Array(6).fill(2)],
      () => { cancelled = true; },
    ), { status: 200 }));
    await expect(safeFetch('https://example.com/job', { maxBytes: 10 })).rejects.toMatchObject({
      name: 'UnsafeUrlError',
      message: 'Response exceeded 10 bytes',
    });
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });

  it('returns a readable copy under the cap and strips wrapper options from fetch', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.mocked(fetch).mockResolvedValue(new Response(closedBody(new TextEncoder().encode('ok')), {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/html' },
    }));
    const response = await safeFetch('https://jobs.example.com/posting', {
      allowHosts: ['example.com'],
      httpsOnly: true,
      timeoutMs: 15_000,
      maxBytes: 32,
      headers: { Accept: 'text/html' },
    });
    expect(timeout).toHaveBeenCalledWith(15_000);
    expect(fetch).toHaveBeenCalledOnce();
    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://jobs.example.com/posting');
    expect(init.signal).toBe(timeout.mock.results[0]?.value);
    expect(init).not.toHaveProperty('maxBytes');
    expect(init).not.toHaveProperty('timeoutMs');
    expect(init).not.toHaveProperty('allowHosts');
    expect(init).not.toHaveProperty('httpsOnly');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html');
    expect(await response.text()).toBe('ok');
  });

  it('leaves an uncapped response body untouched', async () => {
    const original = new Response('full page', { status: 201 });
    vi.mocked(fetch).mockResolvedValue(original);
    const response = await safeFetch('https://example.com/job');
    expect(response).toBe(original);
    expect(await response.text()).toBe('full page');
  });
});
