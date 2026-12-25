import { describe, expect, it } from 'vitest';
import { applicationReportHtml, buildApplicationReport, telHref } from '@/lib/apply/applicationReport';
import { applicationReportFile } from '@/lib/apply/applicationReportFile';
import { newApplicationAlertHtml } from '@/emails/new-application-alert';

const base = {
  capturedAt: new Date('2026-12-18T15:24:00Z'), submittedAt: new Date('2026-12-18T15:24:00Z'),
  name: 'Trent Example', email: 'trent@example.com', phone: '5127919418',
  programInterest: 'Project Management Professional Certificate (Microsoft)',
};

describe('application report tap-to-call', () => {
  it('builds E.164 tel targets for US numbers only', () => {
    expect(telHref('(512) 791-9418')).toBe('tel:+15127919418');
    expect(telHref('+1 512 791 9418')).toBe('tel:+15127919418');
    expect(telHref('12345')).toBeNull();
    expect(telHref('Not provided')).toBeNull();
    expect(telHref(null)).toBeNull();
  });

  it('links applicant phone and email in the staff alert', () => {
    const html = applicationReportHtml(buildApplicationReport(base));
    expect(html).toContain('<a href="tel:+15127919418">(512) 791-9418</a>');
    expect(html).toContain('<a href="mailto:trent@example.com">trent@example.com</a>');
  });

  it('links guardian phone and leaves missing values unlinked', () => {
    const html = applicationReportHtml(buildApplicationReport({ ...base, phone: null, school: true, guardianPhone: '512-555-0100' }));
    expect(html).toContain('<a href="tel:+15125550100">(512) 555-0100</a>');
    expect(html).not.toContain('tel:+1Not');
    expect(html).toMatch(/<strong>Phone<\/strong><\/td><td[^>]*>Not provided<\/td>/);
  });

  it('does not change the persisted snapshot values', () => {
    const report = buildApplicationReport(base);
    expect(report.sections[0].fields.find((f) => f.label === 'Phone')?.value).toBe('(512) 791-9418');
  });

  it('does not link unsafe email text', () => {
    const html = applicationReportHtml(buildApplicationReport({ ...base, email: 'x"onmouseover=1@a.b' }));
    expect(html).not.toContain('mailto:');
  });

  it('links the phone on the legacy alert body', () => {
    const html = newApplicationAlertHtml({ applicantName: 'A', applicantEmail: 'a@b.co', applicantPhone: '(512) 791-9418', programInterest: 'P', applicationId: 'id1' });
    expect(html).toContain('<a href="tel:+15127919418">(512) 791-9418</a>');
  });

  it('keeps the printable HTML fallback valid', async () => {
    const file = await applicationReportFile(buildApplicationReport(base), 'id1');
    expect(file.content.length).toBeGreaterThan(0);
  });
});
