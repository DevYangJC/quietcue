'use strict';
// 实时转写（可选）：阿里云百炼 Paraformer 的 WebSocket 接口，边说边出字。只在主进程用。
// 协议：连上 → 发 run-task → 收到 task-started 后才能发声音 → 收 result-generated → 发 finish-task → 收到 task-finished。

const crypto = require('crypto');

const START_TIMEOUT_MS = 10000;
const FINISH_TIMEOUT_MS = 3000;
const MAX_QUEUE_BYTES = 16000 * 2 * 10; // 还没连上时最多先存 10 秒声音

function floatToPcm16(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2);
  }
  return buf;
}

function runTaskMessage(taskId, { model, language, pauseMs }) {
  const parameters = {
    format: 'pcm',
    sample_rate: 16000,
    heartbeat: true, // 长时间没人说话也不断开
    max_sentence_silence: Math.min(6000, Math.max(200, Math.round(pauseMs) || 700)),
  };
  if (language) parameters.language_hints = [language];
  return {
    header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
    payload: { task_group: 'audio', task: 'asr', function: 'recognition', model, parameters, input: {} },
  };
}

// 回调：onStart() 可以开始说话了，onText({ text, final, beginMs, endMs })，onError(message)，onClose()。
// onError 最多一次，onClose 一定会来且只来一次
function openAsrStream({ url, key, model, language, pauseMs, WebSocketImpl = globalThis.WebSocket, onStart = () => {}, onText, onError, onClose }) {
  const taskId = crypto.randomUUID().replace(/-/g, '');
  let state = 'connecting'; // connecting → running → finishing → closed
  let queue = [];
  let queued = 0;
  let timer = null;
  let ws;

  const close = (error) => {
    if (state === 'closed') return;
    state = 'closed';
    clearTimeout(timer);
    queue = [];
    try {
      if (ws) ws.close();
    } catch (_) {
      /* 已经关了 */
    }
    if (error) onError(error);
    onClose();
  };

  try {
    ws = new WebSocketImpl(url, { headers: { Authorization: `Bearer ${key}` } });
  } catch (err) {
    setImmediate(() => close(`实时转写地址不对：${err.message}`));
    return { push() {}, finish() {}, close: () => close() };
  }
  ws.binaryType = 'arraybuffer';
  timer = setTimeout(() => close('实时转写连接超时，检查一下网络、地址和 API Key'), START_TIMEOUT_MS);

  ws.addEventListener('open', () => ws.send(JSON.stringify(runTaskMessage(taskId, { model, language, pauseMs }))));
  ws.addEventListener('error', () => close('实时转写连接失败，检查一下网络、地址和 API Key'));
  ws.addEventListener('close', () => close(state === 'finishing' ? '' : '实时转写连接断开了'));
  ws.addEventListener('message', (e) => {
    if (typeof e.data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch (_) {
      return;
    }
    const header = msg.header || {};
    if (header.event === 'task-started' && state === 'connecting') {
      clearTimeout(timer);
      state = 'running';
      for (const chunk of queue) ws.send(chunk);
      queue = [];
      onStart();
    } else if (header.event === 'result-generated') {
      const s = msg.payload && msg.payload.output && msg.payload.output.sentence;
      if (!s || s.heartbeat || typeof s.text !== 'string') return;
      onText({ text: s.text, final: Boolean(s.sentence_end), beginMs: Number(s.begin_time) || 0, endMs: Number(s.end_time) || 0 });
    } else if (header.event === 'task-finished') {
      state = 'finishing';
      close();
    } else if (header.event === 'task-failed') {
      close(`实时转写失败：${header.error_message || header.error_code || '未知错误'}`);
    }
  });

  return {
    push(samples) {
      if (state !== 'connecting' && state !== 'running') return;
      const chunk = floatToPcm16(samples);
      if (state === 'running') {
        ws.send(chunk);
        return;
      }
      queue.push(chunk);
      queued += chunk.length;
      while (queued > MAX_QUEUE_BYTES) queued -= queue.shift().length;
    },
    // 告诉服务端说完了，等最后一句出来再关
    finish() {
      if (state === 'connecting') return close();
      if (state !== 'running') return;
      state = 'finishing';
      ws.send(JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } }));
      timer = setTimeout(() => close(), FINISH_TIMEOUT_MS);
    },
    close: () => close(),
  };
}

// Key 会放在请求头里，只允许加密连接；本机地址留给测试
function checkStreamUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    return '实时转写地址不对，应该以 wss:// 开头';
  }
  if (u.protocol === 'wss:' || (u.protocol === 'ws:' && u.hostname === '127.0.0.1')) return '';
  return '实时转写地址必须以 wss:// 开头';
}

module.exports = { openAsrStream, checkStreamUrl, runTaskMessage, floatToPcm16 };
