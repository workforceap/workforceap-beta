import fs from 'node:fs';
import path from 'path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { VITEST_LIBRARY_SPECS } from './scripts/vitest-library-specs.mjs';

/**
 * Pure server/library `.ts` specs do not touch DOM globals or React components,
 * yet defaulting every file to `jsdom` spent >740s of CPU per CI shard booting
 * 600+ unused JSDOM windows. Any `.tsx` spec — or any `.ts` spec that references
 * browser/DOM APIs or imports UI components/hooks — stays on `jsdom`; pure
 * server/API/lib `.ts` specs run in the `node` project (~1ms env boot).
 */
const NEEDS_JSDOM_RE =
  /@vitest-environment\s+jsdom|from\s+['"](@\/|\.\.?\/).*(components|hooks)\/|\b(window|document|localStorage|sessionStorage|navigator|HTMLElement|HTML\w*Element|SVGElement|Element|CustomEvent|MouseEvent|KeyboardEvent|FocusEvent|MutationObserver|ResizeObserver|IntersectionObserver|matchMedia|DOMParser|XMLSerializer|FileReader|testing-library|toBeInTheDocument|toHaveTextContent|toHaveAttribute|toHaveClass|jsdom|getComputedStyle|requestAnimationFrame|cancelAnimationFrame|location|history|innerHTML|outerHTML)\b/;

function collectPureNodeTsSpecs(): string[] {
  const candidates: string[] = [...VITEST_LIBRARY_SPECS, 'app/api/apply/signup/route.test.ts'];
  function walk(dir: string) {
    const abs = path.resolve(__dirname, dir);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && rel !== 'tests/e2e') walk(rel);
      } else if (/\.(spec|test)\.ts$/.test(entry.name)) {
        candidates.push(rel);
      }
    }
  }
  walk('tests');

  return candidates.filter((relPath) => {
    const abs = path.resolve(__dirname, relPath);
    if (!fs.existsSync(abs)) return false;
    const src = fs.readFileSync(abs, 'utf8');
    return !NEEDS_JSDOM_RE.test(src);
  });
}

const PURE_NODE_TS_SPECS = collectPureNodeTsSpecs();

const ALL_VITEST_INCLUDES = [
  'tests/**/*.spec.ts',
  'tests/**/*.test.ts',
  'tests/**/*.spec.tsx',
  'tests/**/*.test.tsx',
  ...VITEST_LIBRARY_SPECS,
  'components/**/*.test.tsx',
  'app/api/apply/signup/route.test.ts',
];

const BASE_VITEST_EXCLUDES = ['**/node_modules/**', 'tests/e2e/**'];

const sharedResolve = {
  alias: {
    '@': path.resolve(__dirname),
    'server-only': path.resolve(__dirname, 'tests/empty-module.cjs'),
  },
};

export default defineConfig({
  plugins: [react()],
  resolve: sharedResolve,
  test: {
    globals: true,
    // GitHub Actions ubuntu-latest provides 4 vCPUs; Vitest's CI=true default
    // throttles to 50% (2 workers), leaving 2 cores idle.
    maxWorkers: process.env.CI ? 4 : undefined,
    // Retained on root config for tests/test-runner-coverage.test.ts ownership audit;
    // each project below overrides include/exclude so every file runs in exactly one project.
    include: ALL_VITEST_INCLUDES,
    exclude: BASE_VITEST_EXCLUDES,
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: PURE_NODE_TS_SPECS,
          exclude: BASE_VITEST_EXCLUDES,
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: ALL_VITEST_INCLUDES,
          exclude: [...BASE_VITEST_EXCLUDES, ...PURE_NODE_TS_SPECS],
          setupFiles: ['./tests/setup.ts'],
          css: { include: [/\/css\/portal(-kit)?\.css\?raw$/] },
        },
      },
    ],
  },
});
