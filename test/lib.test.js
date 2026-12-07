'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { Segmenter, Downsampler } = require('../src/lib/segmenter');
const { encodeWav } = require('../src/lib/wav');
const { cleanTranscript, isNoise, isQuestion, similarity } = require('../src/lib/text');
const { createSSEParser } = require('../src/lib/sse');
const { buildMessages } = require('../src/lib/prompt');

const SR = 16000;

// 伪随机噪声，保证测试可复现
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff - 0.5;
  };
}
const rand = rng(42);

function silence(sec, amp = 0.001) {
  const out = new Float32Array(Math.round(sec * SR));
  for (let i = 0; i < out.length; i++) out[i] = rand() * 2 * amp;
  return out;
}

function speech(sec, amp = 0.2) {
  const out = new Float32Array(Math.round(sec * SR));
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t); // 类似音节的起伏
    out[i] = amp * env * (Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 360 * t)) / 1.5 + rand() * 0.002;
  }
  return out;
}

function join(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function feed(seg, signal, chunk = 1365) {
  const segs = [];
  for (let i = 0; i < signal.length; i += chunk) segs.push(...seg.push(signal.subarray(i, i + chunk)));
  const tail = seg.flush();
  if (tail) segs.push(tail);
  return segs;
}

test('Downsampler 48k → 16k 长度约为 1/3，44.1k 也能处理', () => {
  const d = new Downsampler(48000, 16000);
  const out = d.process(new Float32Array(48000).fill(0.5));
  assert.equal(out.length, 16000);
  assert.ok(Math.abs(out[100] - 0.5) < 1e-6);
  const d2 = new Downsampler(44100, 16000);
  let n = 0;
  for (let i = 0; i < 10; i++) n += d2.process(new Float32Array(4410)).length;
  assert.ok(Math.abs(n - 16000) <= 2, `got ${n}`);
});

test('Segmenter 把两句话切成两段，丢掉短促的咔哒声', () => {
  const seg = new Segmenter({ sampleRate: SR });
  const signal = join(silence(1.5), speech(1.2), silence(1.2), speech(0.06, 0.3), silence(1.2), speech(2.0), silence(1.2));
  const segs = feed(seg, signal);
  assert.equal(segs.length, 2, `expected 2 segments, got ${segs.map((s) => s.durationMs)}`);
  assert.ok(segs[0].durationMs > 1200 && segs[0].durationMs < 2000, `first ${segs[0].durationMs}`);
  assert.ok(segs[1].durationMs > 2000 && segs[1].durationMs < 2800, `second ${segs[1].durationMs}`);
});

test('Segmenter 说话没停时也会按最长时长切开', () => {
  const seg = new Segmenter({ sampleRate: SR, maxSegmentMs: 4000 });
  const segs = feed(seg, join(silence(1), speech(13), silence(1)));
  assert.ok(segs.length >= 3, `got ${segs.length}`);
  for (const s of segs) assert.ok(s.durationMs <= 4100, `segment too long: ${s.durationMs}`);
  const total = segs.reduce((n, s) => n + s.durationMs, 0);
  assert.ok(total > 12500, `lost audio: ${total}`);
});

test('Segmenter 强制切段后，续段里很短的尾词也会保留', () => {
  const seg = new Segmenter({ sampleRate: SR });
  // 11.6 秒连续说话 + 0.3 秒停顿 + 0.2 秒尾词（比如"…吗"），总长超过 12 秒会被强制切开
  const segs = feed(seg, join(silence(1.5), speech(11.6), silence(0.3), speech(0.2), silence(1.5)));
  assert.equal(segs.length, 2, `got ${segs.map((s) => s.durationMs)}`);
  assert.ok(segs[0].durationMs > 10000, `first ${segs[0].durationMs}`);
  assert.ok(segs[1].durationMs >= 150 && segs[1].durationMs < 1500, `tail ${segs[1].durationMs}`);
});

test('Segmenter 纯静音不产生任何片段', () => {
  const seg = new Segmenter({ sampleRate: SR });
  assert.equal(feed(seg, silence(8, 0.003)).length, 0);
});

test('encodeWav 输出合法的 16-bit 单声道 WAV 头', () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const buf = Buffer.from(encodeWav(samples, 16000, { normalize: false }));
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt32LE(24), 16000);
  assert.equal(buf.readUInt16LE(34), 16);
  assert.equal(buf.readUInt32LE(40), 10);
  assert.equal(buf.length, 54);
  assert.equal(buf.readInt16LE(44 + 2 * 3), 32767);
  assert.equal(buf.readInt16LE(44 + 2 * 4), -32768);
});

test('encodeWav 会放大过小的音量（最多 8 倍）', () => {
  const quiet = Buffer.from(encodeWav(new Float32Array([0.05, -0.05])));
  assert.ok(Math.abs(quiet.readInt16LE(44) - 0.4 * 0x7fff) < 2); // 0.05 × 8
  const mid = Buffer.from(encodeWav(new Float32Array([0.2, -0.2])));
  assert.ok(Math.abs(mid.readInt16LE(44) - 0.7 * 0x7fff) < 2);
});

test('isQuestion 识别中英文提问', () => {
  for (const q of ['你们上线周期多久？', '这个能不能再便宜点', '介绍一下你自己', '你觉得这个方案怎么样', '那预算大概多少', 'How would you handle this', '是这样吗']) {
    assert.ok(isQuestion(q), q);
  }
  for (const q of ['请简单讲一下项目经历', '能分享下你们的做法', '你给我解释一下']) {
    assert.ok(isQuestion(q), q);
  }
  for (const s of ['好的，我明白了。', '我们下周再聊', 'Thanks a lot.', '这个没什么问题', '不管怎么样先上线', '多多少少有点影响', '那好吧', '怎么说呢，挺复杂的']) {
    assert.ok(!isQuestion(s), s);
  }
});

test('isNoise 过滤语气词和识别幻觉', () => {
  for (const n of ['嗯。', '啊', '谢谢观看', '字幕由 Amara.org 社区提供', '...', 'Thank you.']) assert.ok(isNoise(n), n);
  for (const s of ['嗯，我觉得可以', '谢谢你的介绍', '好的']) assert.ok(!isNoise(s), s);
});

test('cleanTranscript 去掉 SenseVoice 标签和表情', () => {
  assert.equal(cleanTranscript('<|zh|><|NEUTRAL|><|Speech|>你好 😊 世界'), '你好 世界');
});

test('similarity 能识别外放产生的回声', () => {
  assert.ok(similarity('你们这个方案上线周期大概要多久？', '你们这个方案上线周期大概要多久') > 0.9);
  assert.ok(similarity('你们这个方案上线周期大概要多久', '方案上线周期大概要多久') > 0.6);
  assert.ok(similarity('今天天气不错', '我们来谈谈预算') < 0.3);
});

test('SSE 解析器处理跨块边界、\\r\\n 和注释', () => {
  const got = [];
  const p = createSSEParser((d) => got.push(d));
  p.push(': keep-alive\r\n\r\nda');
  p.push('ta: {"a":1}\r');
  p.push('\n\r\ndata: {"b":2}\n\ndata: [DONE]');
  p.end();
  assert.deepEqual(got, ['{"a":1}', '{"b":2}', '[DONE]']);
});

test('buildMessages 带上背景资料、说话人标签和用户提问', () => {
  const msgs = buildMessages({
    transcript: [
      { who: 'them', text: '你们的报价是多少？', ts: Date.UTC(2026, 0, 1, 2, 3, 4) },
      { who: 'me', text: '我先确认一下', ts: Date.UTC(2026, 0, 1, 2, 3, 9) },
    ],
    context: '产品单价 99 元',
    customPrompt: '三句话以内',
    extra: '怎么回应比较好',
  });
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /三句话以内/);
  assert.match(msgs[1].content, /【背景资料】\n产品单价 99 元/);
  assert.match(msgs[1].content, /对方：你们的报价是多少？/);
  assert.match(msgs[1].content, /我：我先确认一下/);
  assert.match(msgs[1].content, /【用户这次想问的】\n怎么回应比较好/);
});
