// @vitest-environment node
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config';
import { tracedIncludeFiles } from '../scripts/lib/next-tracing-includes.mjs';
import { PDF_DEPLOYMENT_RESULT_PREFIX, parsePdfDeploymentResult, pdfDeploymentAssets, verifyPdfDeploymentAssets } from '../scripts/verify-pdf-deployment.mjs';

const root = process.cwd();
const includes = nextConfig.outputFileTracingIncludes ?? {};

const REQUIRED_PDF_ENTRIES = [
  'app/api/member/resume/upload/route',
  'app/api/member/resume/plain-text/route',
  'app/api/member/resume/generate/route',
  'app/api/member/resume/route',
  'app/api/member/resume-coach/session/route',
  'app/api/admin/members/[id]/upload-resume/route',
  'app/api/counselor/sessions/upload-resume/route',
  'app/api/ai/extract-resume-text/route',
  'app/api/ai/resume-rewriter/route',
  'app/api/employer/applications/[id]/resume/route',
  'app/api/(portal)/dashboard/jobs/[id]/apply/route',
];

const EXCLUDED_NON_PDF_ENTRIES = [
  'app/api/health/route',
  'app/api/cron/smoke-test/route',
  'app/api/member/enroll/route',
];

async function configuredPdfAssets(entryName = 'app/api/member/resume/upload/route') {
  const traced = await tracedIncludeFiles(includes, entryName, root);
  return pdfDeploymentAssets([...traced].map((file) => path.join(root, file)));
}

describe('PDF deployment packaging', () => {
  it('reads the tagged result when optional warnings arrive before and after it', () => {
    const result = { text: 'Synthetic PDF text' };
    const stdout = [
      'Warning: optional canvas dependency is unavailable',
      `${PDF_DEPLOYMENT_RESULT_PREFIX}${JSON.stringify(result)}`,
      'Warning: Unable to load optional font data',
      '',
    ].join('\r\n');
    expect(parsePdfDeploymentResult(stdout)).toEqual(result);
  });

  it.each([
    ['missing result', 'Warning: no tagged result\n{"text":"untagged"}\n'],
    ['duplicate results', `${PDF_DEPLOYMENT_RESULT_PREFIX}{"text":"one"}\n${PDF_DEPLOYMENT_RESULT_PREFIX}{"text":"two"}\n`],
    ['malformed JSON', `${PDF_DEPLOYMENT_RESULT_PREFIX}{invalid}\n`],
    ['null result', `${PDF_DEPLOYMENT_RESULT_PREFIX}null\n`],
    ['invalid text', `${PDF_DEPLOYMENT_RESULT_PREFIX}{"text":42}\n`],
  ])('rejects %s without accepting surrounding output as evidence', (_label, stdout) => {
    expect(() => parsePdfDeploymentResult(stdout)).toThrow();
  });

  it('scopes pdfjs-dist trace includes to PDF-handling API routes instead of /api/**', async () => {
    expect(includes['/api/**']).toBeUndefined();
    for (const entry of REQUIRED_PDF_ENTRIES) {
      const assets = await configuredPdfAssets(entry);
      expect(assets.map((a: { relative: string }) => a.relative).sort()).toEqual([
        'node_modules/pdfjs-dist/legacy/build/pdf.mjs',
        'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs',
        'node_modules/pdfjs-dist/package.json',
      ]);
    }
    for (const entry of EXCLUDED_NON_PDF_ENTRIES) {
      const assets = await configuredPdfAssets(entry);
      expect(assets).toEqual([]);
    }
  });

  it('extracts text with only the configured API PDF trace assets, outside the workspace', async () => {
    const assets = await configuredPdfAssets();
    const result = await verifyPdfDeploymentAssets(root, assets);
    expect(result.text).toBe('PDF Deployment Test Candidate SQL PostgreSQL Career Coaching');
  }, 30_000);

  it('rejects the synthetic PDF when the runtime worker asset is omitted', async () => {
    const assets = await configuredPdfAssets();
    const worker = 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs';
    expect(assets.some((asset: { relative: string }) => asset.relative === worker)).toBe(true);
    await expect(verifyPdfDeploymentAssets(root, assets.filter((asset: { relative: string }) => asset.relative !== worker)))
      .rejects.toMatchObject({ stderr: expect.stringContaining('invalid_pdf') });
  }, 30_000);
});
