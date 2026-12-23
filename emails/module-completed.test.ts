/**
 * Module-completion mail interpolates the member first name and provider
 * course/module titles. Those fields must not become markup.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { moduleCompletedHtml } from './module-completed';

const base = {
  firstName: 'Ada',
  courseName: 'Technical Support Fundamentals',
  moduleName: 'Customer Service',
  completedModules: 2,
  totalModules: 6,
};

describe('moduleCompletedHtml', () => {
  it('escapes first name, course, module and next module', () => {
    const html = moduleCompletedHtml({
      firstName: '<script>alert(1)</script>',
      courseName: '<img src=x onerror=alert(1)>',
      moduleName: '<b onclick=x>M</b>',
      completedModules: 1,
      totalModules: 3,
      nextModuleName: '<svg onload=x>',
    });
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!html.includes('<svg'));
    assert.ok(!html.includes('<b onclick'));
    assert.ok(html.includes('Nice work, &lt;script&gt;alert(1)&lt;/script&gt;!'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(html.includes('&lt;svg onload=x&gt;'));
  });

  it('renders the progress line and module/course names', () => {
    const html = moduleCompletedHtml(base);
    assert.ok(html.includes('2 of 6 modules complete.'));
    assert.ok(html.includes('<strong>Customer Service</strong>'));
    assert.ok(html.includes('<strong>Technical Support Fundamentals</strong>'));
  });

  it('shows Up next when a next module is given', () => {
    const html = moduleCompletedHtml({ ...base, nextModuleName: 'Networking' });
    assert.ok(html.includes('Up next: <strong>Networking</strong>'));
  });

  it('omits Up next without a next module', () => {
    for (const nextModuleName of [undefined, null, '  ']) {
      assert.ok(!moduleCompletedHtml({ ...base, nextModuleName }).includes('Up next'));
    }
  });
});
