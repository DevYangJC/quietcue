'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionStore, isSessionId, toMarkdown, exportName } = require('../src/lib/sessions');

const T0 = new Date(2026, 11, 22, 10, 0, 0).getTime();
const tmpStore = () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qc-sessions-')), 'sessions');
  return { dir, store: createSessionStore(dir) };
};
const sample = (over = {}) => ({
  id: '20261222-100000-i000',
  startedAt: T0,
  updatedAt: T0 + 60000,
  lines: [
    { who: 'me', ts: T0 + 5000, text: '大概六周' },
    { who: 'them', ts: T0 + 1000, text: '这个方案多久能上线？' },
  ],
  answers: [{ ts: T0 + 2000, question: '这个方案多久能上线？', text: '**4 到 6 周**' }],
  ...over,
});

test('会话：保存后能列出、读回，对话按时间排序', () => {
  const { store } = tmpStore();
  assert.deepStrictEqual(store.list(), []);
  const s = sample();
  store.save(s);
  assert.deepStrictEqual(store.get(s.id).lines.map((l) => l.who), ['them', 'me']);
  const [item] = store.list();
  assert.strictEqual(item.title, '这个方案多久能上线？');
  assert.strictEqual(item.lineCount, 2);
  assert.strictEqual(item.hasSummary, false);
});

test('会话：再次保存对话不会丢掉总结和改过的标题', () => {
  const { store } = tmpStore();
  const s = sample();
  store.save(s);
  store.update(s.id, { title: '需求沟通', summary: '聊了上线时间' });
  store.save(s);
  assert.strictEqual(store.get(s.id).title, '需求沟通');
  assert.strictEqual(store.get(s.id).summary.text, '聊了上线时间');
});

test('会话：总结期间又有新对话时，按总结到的句数算', () => {
  const { store } = tmpStore();
  const s = sample();
  store.save(s);
  store.update(s.id, { summary: '聊了上线时间', lineCount: 1 });
  assert.strictEqual(store.get(s.id).summary.lineCount, 1);
});

test('会话：编号不对时不读写，挡住路径穿越', () => {
  const { store } = tmpStore();
  for (const id of ['../../settings', '', null, '20261222-100000-abcd/../x']) {
    assert.strictEqual(isSessionId(id), false);
    assert.throws(() => store.save(sample({ id })));
    assert.throws(() => store.remove(id));
  }
});

test('会话：空的不保存，坏文件跳过，删除后读不到', () => {
  const { store, dir } = tmpStore();
  assert.strictEqual(store.save(sample({ lines: [], answers: [] })), null);
  const s = sample();
  store.save(s);
  fs.writeFileSync(path.join(dir, '20260101-000000-aaaa.json'), '{坏的');
  assert.strictEqual(store.list().length, 1);
  store.remove(s.id);
  assert.strictEqual(store.get(s.id), null);
});

test('会话：文件只有本人能读', { skip: process.platform === 'win32' }, () => {
  const { store, dir } = tmpStore();
  const s = sample();
  store.save(s);
  assert.strictEqual(fs.statSync(path.join(dir, `${s.id}.json`)).mode & 0o777, 0o600);
});

test('会话：导出 Markdown 带总结、对话和回答，文件名合法', () => {
  const md = toMarkdown({ ...sample(), title: '', summary: { text: '- 六周上线' } });
  assert.match(md, /^# 这个方案多久能上线？/);
  assert.ok(md.includes('## 总结') && md.includes('**对方**：') && md.includes('### 10:00:02'));
  assert.strictEqual(exportName({ ...sample(), title: 'A/B: 测试?' }), '2026-12-22 A B 测试.md');
});
