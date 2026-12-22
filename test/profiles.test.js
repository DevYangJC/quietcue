'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const P = require('../src/lib/profiles');

test('资料：旧版的单份资料迁移成「默认」', () => {
  const s = P.normalizeProfiles({ context: '简历', customPrompt: '简短' });
  assert.strictEqual(s.profiles.length, 1);
  assert.deepStrictEqual(P.activeOf(s), { id: 'default', name: '默认', context: '简历', customPrompt: '简短' });
});

test('资料：坏数据修好，当前项不存在时回到第一套', () => {
  const s = P.normalizeProfiles({ profiles: [null, { id: 'a', name: 'A' }, { id: 'a', name: '重复' }, { id: 'b', name: 'A', context: 5 }], activeProfile: 'x' });
  assert.deepStrictEqual(s.profiles.map((p) => [p.id, p.name, p.context]), [['a', 'A', ''], ['b', 'A 2', '']]);
  assert.strictEqual(s.activeProfile, 'a');
});

test('资料：新建、改名、切换、删除互不影响', () => {
  let s = P.normalizeProfiles({ context: '旧' });
  s = P.addProfile(s, '客户会', 'c1');
  assert.strictEqual(s.activeProfile, 'c1');
  s = P.patchProfile(s, 'c1', { context: '新' });
  assert.strictEqual(s.profiles[0].context, '旧');
  s = P.patchProfile(s, 'c1', { name: '默认' });
  assert.strictEqual(P.activeOf(s).name, '默认 2');
  s = P.patchProfile(s, 'c1', { name: '   ' });
  assert.strictEqual(P.activeOf(s).name, '默认 2');
  s = P.removeProfile(P.activateProfile(s, 'c1'), 'c1');
  assert.strictEqual(P.activeOf(s).context, '旧');
  assert.throws(() => P.removeProfile(s, 'default'), /至少/);
  assert.throws(() => P.activateProfile(s, 'c1'), /不在/);
});
