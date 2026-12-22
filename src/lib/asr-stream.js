'use strict';
// 实时转写（可选）：阿里云百炼 Paraformer 的 WebSocket 接口，边说边出字。只在主进程用。
// 协议：连上 → 发 run-task → 收到 task-started 后才能发声音 → 收 result-generated → 发 finish-task → 收到 task-finished。

const crypto = require('crypto');

const START_TIMEOUT_MS = 10000;
const FINISH_TIMEOUT_MS = 3000;
const MAX_QUEUE_BYTES = 16000 * 2 * 40; // 还没连上时先存着的声音：重连补传的 30 秒，加上连接期间新说的
// 说话满 VOICED，再等 WAIT 还是没有一点回应，就当连接卡死了。
// 没说满之前安静超过 GAP 就重新算，免得零星的咳嗽、敲键盘慢慢累计成"说话"
const STALL_VOICED_MS = 3000;
const STALL_WAIT_MS = 10000;
const STALL_GAP_MS = 5000;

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

// 回调：onStart() 可以开始说话了，onText({ text, final, beginMs, endMs })，onError(message, stalled)，onClose()。
// onError 最多一次，onClose 一定会来且只来一次。
// watch=false：收到第一段文字之前不判断卡死（放音乐时也会一直没有结果，免得反复重连）
function openAsrStream({ url, key, model, language, pauseMs, watch = true, WebSocketImpl = globalThis.WebSocket, onStart = () => {}, onText, onError, onClose }) {
  const taskId = crypto.randomUUID().replace(/-/g, '');
  let state = 'connecting'; // connecting → running → finishing → closed
  let queue = [];
  let queued = 0;
  let timer = null;
  let ws;
  let watching = watch;
  let voicedMs = 0; // 上次收到结果之后，又送出去多久的说话声
  let voicedAt = 0; // 最近一次有说话声
  let waitingSince = 0; // 说满之后开始等回应的时间

  const close = (error, stalled = false) => {
    if (state === 'closed') return;
    state = 'closed';
    clearTimeout(timer);
    queue = [];
    try {
      if (ws) ws.close();
    } catch (_) {
      /* 已经关了 */
    }
    if (error) onError(error, stalled);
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
      voicedMs = 0; // 心跳也算有回应
      waitingSince = 0;
      const s = msg.payload && msg.payload.output && msg.payload.output.sentence;
      if (!s || s.heartbeat || typeof s.text !== 'string') return;
      if (s.text.trim()) watching = true;
      const lastWord = Array.isArray(s.words) && s.words.length ? s.words[s.words.length - 1] : {};
      onText({ text: s.text, final: Boolean(s.sentence_end), beginMs: Number(s.begin_time) || 0, endMs: Number(s.end_time) || Number(lastWord.end_time) || 0 });
    } else if (header.event === 'task-finished') {
      state = 'finishing';
      close();
    } else if (header.event === 'task-failed') {
      close(`实时转写失败：${header.error_message || header.error_code || '未知错误'}`);
    }
  });

  return {
    // voiced：这一小段是不是有人在说话
    push(samples, voiced = false) {
      if (state !== 'connecting' && state !== 'running') return;
      const chunk = floatToPcm16(samples);
      if (state === 'running') {
        ws.send(chunk);
        if (watching && voiced) {
          if (!waitingSince && Date.now() - voicedAt > STALL_GAP_MS) voicedMs = 0;
          voicedAt = Date.now();
          voicedMs += samples.length / 16;
          if (!waitingSince && voicedMs >= STALL_VOICED_MS) waitingSince = Date.now();
        }
        if (waitingSince && Date.now() - waitingSince >= STALL_WAIT_MS) close('实时转写没有回应', true);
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
