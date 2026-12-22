'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { isNewer, parseRelease } = require('../src/lib/update');

test('更新：版本比较按数字，认不出的不算新', () => {
  assert.ok(isNewer('v1.10.0', '1.9.9'));
  assert.ok(!isNewer('1.1.0', '1.1.0'));
  assert.ok(isNewer('1.2.0', '1.2.0-beta.1'));
  assert.ok(!isNewer('latest', '1.0.0'));
});

test('更新：草稿和预发布不提示', () => {
  assert.deepStrictEqual(parseRelease({ tag_name: 'v2.0.0' }, '1.1.0'), { version: '2.0.0' });
  assert.strictEqual(parseRelease({ tag_name: 'v2.0.0', prerelease: true }, '1.1.0'), null);
  assert.strictEqual(parseRelease(null, '1.1.0'), null);
});
