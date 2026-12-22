'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { clampSetting, normalizeSettings, idsToAbort } = require('../src/lib/settings');

const DEFAULTS = { deepseekKey: '', asrKey: '', pauseMs: 700, onboarded: false, opacity: 0.94, shortcuts: { ask: 'A', listen: 'B' } };

test('pauseMs 限制在 400~1500，读取和写入都夹住', () => {
  assert.equal(clampSetting('pauseMs', 100), 400);
  assert.equal(clampSetting('pauseMs', 9000), 1500);
  assert.equal(clampSetting('pauseMs', 900), 900);
  assert.equal(clampSetting('opacity', 9000), 9000); // 其他设置不受影响
  assert.equal(normalizeSettings({ pauseMs: 50 }, DEFAULTS).pauseMs, 400);
  assert.equal(normalizeSettings({ pauseMs: 99999 }, DEFAULTS).pauseMs, 1500);
  assert.equal(normalizeSettings({ pauseMs: '坏值' }, DEFAULTS).pauseMs, 700);
  assert.equal(normalizeSettings({ pauseMs: null }, DEFAULTS).pauseMs, 700);
  assert.equal(normalizeSettings({}, DEFAULTS).pauseMs, 700);
});

test('onboarded：填过 Key 的老用户视为已完成引导', () => {
  assert.equal(normalizeSettings({}, DEFAULTS).onboarded, false);
  assert.equal(normalizeSettings({ deepseekKey: '' }, DEFAULTS).onboarded, false);
  assert.equal(normalizeSettings({ deepseekKey: 'enc:xx' }, DEFAULTS).onboarded, true);
  assert.equal(normalizeSettings({ asrKey: 'raw:xx' }, DEFAULTS).onboarded, true);
  // 已经有这个字段就按字段来：引导中途填了 Key 但还没走完
  assert.equal(normalizeSettings({ deepseekKey: 'enc:xx', onboarded: false }, DEFAULTS).onboarded, false);
  assert.equal(normalizeSettings({ onboarded: true }, DEFAULTS).onboarded, true);
});

test('normalizeSettings：文件损坏时用默认值，快捷键逐项合并', () => {
  assert.deepEqual(normalizeSettings(null, DEFAULTS), DEFAULTS);
  assert.deepEqual(normalizeSettings({ shortcuts: { ask: 'X' } }, DEFAULTS).shortcuts, { ask: 'X', listen: 'B' });
  assert.deepEqual(normalizeSettings({ shortcuts: null }, DEFAULTS).shortcuts, DEFAULTS.shortcuts);
});

test('idsToAbort：默认中断其他所有回答，keepId 指定的保留', () => {
  const active = new Map([['a', 1], ['b', 1], ['c', 1]]);
  assert.deepEqual(idsToAbort(active.keys(), 'c'), ['a', 'b']);
  assert.deepEqual(idsToAbort(active.keys(), 'c', 'a'), ['b']);
  assert.deepEqual(idsToAbort(active.keys(), 'new', '不存在'), ['a', 'b', 'c']);
  assert.deepEqual(idsToAbort(active.keys(), 'c', undefined), ['a', 'b']);
  assert.deepEqual(idsToAbort(active.keys(), 'c', 1), ['a', 'b']);
});
