'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { ScriptFollower } = require('../src/lib/follow');

const SCRIPT =
  '大家好，今天我来介绍一下我们的新版本。\n这个版本主要解决三个问题：第一是启动慢，第二是搜索不准，第三是导出经常失败。\n先说启动。我们把启动时间从八秒降到了两秒。\n再说搜索。新的排序会优先显示最近用过的内容。\n最后说导出。现在失败后会自动重试，不用再手动点。谢谢大家。';
const upTo = (f) => SCRIPT.slice(0, f.charIndex());

test('跟随：逐句念时位置跟着往前走', () => {
  const f = new ScriptFollower(SCRIPT);
  assert.ok(f.update('大家好今天我来介绍一下我们的新版本'));
  assert.ok(upTo(f).endsWith('新版本'));
  assert.ok(f.update('这个版本主要解决三个问题'));
  assert.ok(upTo(f).endsWith('三个问题'));
});

test('跟随：转写有错字、漏字也能对上', () => {
  const f = new ScriptFollower(SCRIPT);
  f.update('大家好今天我来介绍一下我们的新版本');
  assert.ok(f.update('这个版本主要解决散个问题第一是起动慢'));
  assert.ok(upTo(f).endsWith('启动慢'));
});

test('跟随：即兴说的话和语气词不会让位置乱跳', () => {
  const f = new ScriptFollower(SCRIPT);
  f.update('大家好今天我来介绍一下我们的新版本');
  const at = f.charIndex();
  for (const s of ['嗯', '对对对', '刚才有人问午饭吃什么我觉得都行', '哈哈外面下雨了记得带伞啊']) f.update(s);
  assert.strictEqual(f.charIndex(), at);
});

test('跟随：跳过一段能跟上，重说一句能跟回去', () => {
  const f = new ScriptFollower(SCRIPT);
  f.update('大家好今天我来介绍一下我们的新版本');
  assert.ok(f.update('我们把启动时间从八秒降到了两秒'));
  assert.ok(upTo(f).endsWith('两秒'));
  assert.ok(f.update('先说启动我们把启动时间'));
  assert.ok(upTo(f).endsWith('把启动时间'));
});

test('跟随：跳得很远时，连续几次对不上才去全文找', () => {
  const long = SCRIPT + '补充说明。'.repeat(80) + '附录里列出了所有接口的限流数值和联系人。';
  const f = new ScriptFollower(long);
  const far = '附录里列出了所有接口的限流数值';
  assert.strictEqual(f.update(far), false);
  assert.strictEqual(f.update(far), false);
  assert.strictEqual(f.update(far), true);
  assert.ok(long.slice(0, f.charIndex()).endsWith('限流数值'));
});

test('跟随：英文、手动定位、念完、空讲稿', () => {
  const en = new ScriptFollower('Hello everyone. Today we launch version two of our product.');
  assert.ok(en.update('today we lunch version two'));
  assert.strictEqual(en.done(), false);
  assert.ok(en.update('version two of our product'));
  assert.ok(en.done());
  const f = new ScriptFollower(SCRIPT);
  f.seek(SCRIPT.indexOf('再说搜索'));
  assert.ok(f.update('再说搜索新的排序'));
  assert.ok(upTo(f).endsWith('新的排序'));
  assert.strictEqual(new ScriptFollower('').update('随便说点什么'), false);
});
