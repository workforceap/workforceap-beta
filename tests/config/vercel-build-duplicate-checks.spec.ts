import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadConfig(vercel: string | undefined) {
  vi.resetModules();
  if (vercel === undefined) vi.stubEnv('VERCEL', '');
  else vi.stubEnv('VERCEL', vercel);
  return (await import('@/next.config')).default;
}

describe('next build lint/type gates', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('keeps ESLint and type checking in GitHub CI and local builds', async () => {
    const config = await loadConfig(undefined);
    expect(config.eslint?.ignoreDuringBuilds).toBe(false);
    expect(config.typescript?.ignoreBuildErrors).toBe(false);
  });

  it('skips only the duplicate pass inside the Vercel build container', async () => {
    const config = await loadConfig('1');
    expect(config.eslint?.ignoreDuringBuilds).toBe(true);
    expect(config.typescript?.ignoreBuildErrors).toBe(true);
  });
});
