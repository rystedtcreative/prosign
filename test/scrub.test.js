'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScrubCheck } = require('../scripts/scrub-check');
const { createTempDir } = require('./helpers');

test('repository tree passes release scrub gate', () => {
  const res = runScrubCheck({ rootDir: path.resolve(__dirname, '..'), publicRelease: false });
  assert.deepEqual(res.failures, [], `Scrub failures:\n${res.failures.join('\n')}`);
  assert.equal(res.ok, true);
});

test('scrub gate catches .env files, private strings, and non-compliant AGENTS.md', () => {
  const tmp = createTempDir('prosign-scrub-');
  try {
    fs.writeFileSync(path.join(tmp, '.env'), 'SESSION_SECRET=abc\n');
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), 'Run npm test and open a pull request to cut a release.\n');
    const res = runScrubCheck({ rootDir: tmp, publicRelease: true });
    assert.equal(res.ok, false);
    assert.ok(res.failures.some((f) => f.includes('.env')));
    assert.ok(res.failures.some((f) => f.includes('contributor test suite')));
    assert.ok(res.failures.some((f) => f.includes('contributor or release')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
