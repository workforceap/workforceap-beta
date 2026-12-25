const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSiteUrl } = require('./normalize-site-url.cjs');

const run = (value) => {
  const env = value === undefined ? {} : { NEXT_PUBLIC_SITE_URL: value };
  normalizeSiteUrl(env);
  return env;
};

describe('normalizeSiteUrl', () => {
  it('removes a trailing newline, the value production held', () => {
    assert.deepEqual(run('https://www.workforceap.org\n'), {
      NEXT_PUBLIC_SITE_URL: 'https://www.workforceap.org',
    });
  });

  it('leaves a clean value alone', () => {
    assert.deepEqual(run('https://www.workforceap.org'), {
      NEXT_PUBLIC_SITE_URL: 'https://www.workforceap.org',
    });
  });

  it('unsets a blank value so the code default applies', () => {
    assert.deepEqual(run(' \n'), {});
    assert.deepEqual(run(undefined), {});
  });
});
