'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { openAsrStream, checkStreamUrl, floatToPcm16 } = require('../src/lib/asr-stream');

class FakeSocket extends EventTarget {
  constructor(url, opts) {
    super();
    Object.assign(this, { url, opts, sent: [], closed: false });
    FakeSocket.last = this;
  }
  send(d) {
    this.sent.push(typeof d === 'string' ? JSON.parse(d) : d);
  }
  close() {
    this.closed = true;
  }
  fire(type, data) {
    this.dispatchEvent(Object.assign(new Event(type), data === undefined ? {} : { data: JSON.stringify(data) }));
  }
}

function open() {
  const log = { text: [], errors: [], closed: 0 };
  const stream = openAsrStream({
    url: 'wss://x/inference', key: 'k', model: 'm', language: 'zh', pauseMs: 700, WebSocketImpl: FakeSocket,
    onText: (t) => log.text.push(t), onError: (e) => log.errors.push(e), onClose: () => log.closed++,
  });
  return { stream, ws: FakeSocket.last, log };
}
const started = { header: { event: 'task-started' } };
const sentence = (s) => ({ header: { event: 'result-generated' }, payload: { output: { sentence: s } } });

test('实时转写：task-started 之前的声音先存着，之后按顺序发', () => {
  const { stream, ws, log } = open();
  assert.strictEqual(ws.opts.headers.Authorization, 'Bearer k');
  ws.fire('open');
  assert.strictEqual(ws.sent[0].header.action, 'run-task');
  assert.strictEqual(ws.sent[0].payload.parameters.max_sentence_silence, 700);
  stream.push(new Float32Array([1]));
  assert.strictEqual(ws.sent.length, 1);
  ws.fire('message', started);
  stream.push(new Float32Array([-1]));
  assert.deepStrictEqual(ws.sent.slice(1).map((b) => b.readInt16LE(0)), [32767, -32768]);
  ws.fire('message', sentence({ text: '你好', sentence_end: false, begin_time: 10 }));
  ws.fire('message', sentence({ text: '', heartbeat: true }));
  ws.fire('message', sentence({ text: '你好吗？', sentence_end: true, begin_time: 10, end_time: 900 }));
  assert.deepStrictEqual(log.text.map((t) => [t.text, t.final]), [['你好', false], ['你好吗？', true]]);
  stream.close();
});

test('实时转写：正常结束不报错，最后一句仍会收到', () => {
  const { stream, ws, log } = open();
  ws.fire('open');
  ws.fire('message', started);
  stream.finish();
  assert.strictEqual(ws.sent.at(-1).header.action, 'finish-task');
  ws.fire('message', sentence({ text: '再见', sentence_end: true }));
  ws.fire('message', { header: { event: 'task-finished' } });
  ws.fire('close');
  assert.deepStrictEqual([log.text.length, log.errors.length, log.closed, ws.closed], [1, 0, 1, true]);
});

test('实时转写：失败和断线只报一次错', () => {
  const a = open();
  a.ws.fire('open');
  a.ws.fire('message', { header: { event: 'task-failed', error_message: 'bad model' } });
  a.ws.fire('close');
  assert.deepStrictEqual(a.log.errors, ['实时转写失败：bad model']);
  assert.strictEqual(a.log.closed, 1);
  const b = open();
  b.ws.fire('open');
  b.ws.fire('message', started);
  b.ws.fire('close');
  assert.match(b.log.errors[0], /断开/);
});

test('floatToPcm16 会截住超出范围的值', () => {
  const b = floatToPcm16(new Float32Array([2, -2, 0]));
  assert.deepStrictEqual([b.readInt16LE(0), b.readInt16LE(2), b.readInt16LE(4)], [32767, -32768, 0]);
});

test('checkStreamUrl 只放行加密地址和本机测试地址', () => {
  assert.equal(checkStreamUrl('wss://a.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference'), '');
  assert.equal(checkStreamUrl('ws://127.0.0.1:9000/x'), '');
  for (const bad of ['', 'abc', 'ws://example.com/x', 'https://example.com']) assert.match(checkStreamUrl(bad), /wss/);
});
