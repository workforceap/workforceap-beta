import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTemplate, getDefaultSampleData, EMAIL_TEMPLATE_VARIABLES } from './emailTemplate';

test('renderTemplate replaces variables in subject and body', () => {
  const result = renderTemplate(
    { subject: 'Hello {firstName}', body: '<p>Hi {firstName}, welcome to {programName}</p>' },
    { firstName: 'Maria', programName: 'Customer Service Specialist' }
  );
  assert.equal(result.subject, 'Hello Maria');
  assert.ok(result.html.includes('Hi Maria'));
  assert.ok(result.html.includes('Customer Service Specialist'));
});

test('renderTemplate leaves unknown variables intact', () => {
  const result = renderTemplate(
    { subject: 'Hello {firstName}', body: '<p>{unknown}</p>' },
    { firstName: 'Maria' }
  );
  assert.equal(result.subject, 'Hello Maria');
  assert.ok(result.html.includes('{unknown}'));
});

test('renderTemplate HTML-escapes variable values but keeps the template markup', () => {
  const result = renderTemplate(
    { subject: 'Hi {firstName}', body: '<p>Hi <strong>{firstName}</strong> {note}</p>' },
    { firstName: '<script>alert(1)</script>', note: '<img src=x onerror=alert(1)>' }
  );
  assert.ok(result.html.includes('<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>'));
  assert.ok(result.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!result.html.includes('<script>alert(1)</script>'));
  assert.ok(!result.html.includes('<img src=x'));
  assert.ok(result.html.includes('<p>Hi <strong>'));
});

test('renderTemplate escapes quotes so a value cannot break out of an attribute', () => {
  const result = renderTemplate(
    { subject: 'x', body: '<a href="https://www.workforceap.org/?n={firstName}">link</a>' },
    { firstName: '" onclick="alert(1)' }
  );
  assert.ok(!result.html.includes('onclick="alert(1)'));
  assert.ok(result.html.includes('?n=&quot; onclick=&quot;alert(1)"'));
});

test('renderTemplate strips CR/LF from the subject', () => {
  const result = renderTemplate(
    { subject: 'Hello {firstName}', body: '<p>{firstName}</p>' },
    { firstName: 'Maria\r\nBcc: attacker@example.com' }
  );
  assert.equal(result.subject, 'Hello Maria Bcc: attacker@example.com');
  assert.ok(!/[\r\n]/.test(result.subject));
});

test('renderTemplate treats regex metacharacters in keys literally', () => {
  const template = { subject: 'A {firstName(.*)+} B {firstName}', body: '<p>{firstName(.*)+} {a|b} {firstName}</p>' };
  const result = renderTemplate(template, { 'firstName(.*)+': 'X', 'a|b': 'Y', '[': 'Z' });
  assert.equal(result.subject, 'A X B {firstName}');
  assert.ok(result.html.includes('<p>X Y {firstName}</p>'));
});

test('renderTemplate does not reinterpret $ patterns in values', () => {
  const result = renderTemplate(
    { subject: '{amount}', body: '<p>{amount}</p>' },
    { amount: "$& $1 $` $'" }
  );
  assert.equal(result.subject, "$& $1 $` $'");
  assert.ok(result.html.includes('<p>$&amp; $1 $` $&#39;</p>'));
});

test('renderTemplate replaces every occurrence of a token', () => {
  const result = renderTemplate({ subject: '{x}{x}', body: '<p>{x}-{x}</p>' }, { x: 'a' });
  assert.equal(result.subject, 'aa');
  assert.ok(result.html.includes('<p>a-a</p>'));
});

test('getDefaultSampleData returns examples for known variables', () => {
  const sample = getDefaultSampleData(['firstName', 'programName']);
  assert.equal(sample.firstName, 'Maria');
  assert.equal(sample.programName, 'Customer Service Specialist');
});

test('getDefaultSampleData falls back to placeholder for unknown variables', () => {
  const sample = getDefaultSampleData(['customVar']);
  assert.equal(sample.customVar, '{customVar}');
});

test('EMAIL_TEMPLATE_VARIABLES has entries for core templates', () => {
  assert.ok(Object.keys(EMAIL_TEMPLATE_VARIABLES).length > 0);
  assert.ok(EMAIL_TEMPLATE_VARIABLES['welcome-member']);
  assert.ok(EMAIL_TEMPLATE_VARIABLES['application-confirmation']);
});
