'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { Segmenter, Downsampler } = require('../src/lib/segmenter');
const { encodeWav } = require('../src/lib/wav');
const { cleanTranscript, isNoise, isQuestion, similarity, isEcho } = require('../src/lib/text');
const { createSSEParser } = require('../src/lib/sse');
const { buildMessages, buildSummaryMessages } = require('../src/lib/prompt');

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

// 按小块喂进去，记下每个片段返回时"此刻"的位置（采样数）
function feedTimed(seg, signal, chunk = 1365) {
  const out = [];
  for (let i = 0; i < signal.length; i += chunk) {
    const end = Math.min(signal.length, i + chunk);
    for (const s of seg.push(signal.subarray(i, end))) out.push({ s, now: end });
  }
  const tail = seg.flush();
  if (tail) out.push({ s: tail, now: signal.length });
  return out;
}

// 用 lagMs 反推出的起点，应该正好能在原始信号里找到这段采样
function assertLagExact(signal, { s, now }) {
  const start = Math.round(now - (s.lagMs * SR) / 1000 - s.samples.length);
  let best = Infinity;
  for (let d = -16; d <= 16; d++) {
    // lagMs 取整到 1 毫秒，允许 ±16 个采样
    if (start + d < 0) continue;
    let diff = 0;
    for (let i = 0; i < s.samples.length; i += 97) diff += Math.abs(signal[start + d + i] - s.samples[i]);
    best = Math.min(best, diff);
  }
  assert.equal(best, 0, `起点对不上，lagMs=${s.lagMs}`);
}

test('Segmenter lagMs：正常断句时等于被裁掉的尾部静音', () => {
  const signal = join(silence(1.5), speech(1.2), silence(1.2), speech(2), silence(1.2));
  const segs = feedTimed(new Segmenter({ sampleRate: SR }), signal);
  assert.equal(segs.length, 2);
  for (const x of segs) {
    assert.ok(x.s.lagMs >= 450 && x.s.lagMs <= 650, `lagMs ${x.s.lagMs}`);
    assertLagExact(signal, x);
  }
});

test('Segmenter lagMs：强制切段、flush、一次喂一大块时也准确', () => {
  const long = join(silence(1), speech(6), silence(0.2), speech(6.5), silence(1));
  const forced = feedTimed(new Segmenter({ sampleRate: SR, maxSegmentMs: 6500 }), long);
  assert.ok(forced.length >= 2);
  assert.ok(forced[0].s.lagMs > 0 && forced[0].s.lagMs <= 1600, `lagMs ${forced[0].s.lagMs}`);
  for (const x of forced) assertLagExact(long, x);

  const cutOff = join(silence(1), speech(1.5)); // 说到一半停止监听
  const [tail] = feedTimed(new Segmenter({ sampleRate: SR }), cutOff);
  assert.ok(tail.s.lagMs < 30, `lagMs ${tail.s.lagMs}`);
  assertLagExact(cutOff, tail);

  const whole = join(silence(1), speech(1.5), silence(3));
  const [one] = feedTimed(new Segmenter({ sampleRate: SR }), whole, whole.length);
  assert.ok(one.s.lagMs > 2500, `lagMs ${one.s.lagMs}`);
  assertLagExact(whole, one);
});

test('Segmenter setMaxSilence：限制在 300~2000，并且影响断句', () => {
  const seg = new Segmenter({ sampleRate: SR, maxSilenceMs: 900 });
  assert.equal(seg.maxSilenceMs, 900);
  seg.setMaxSilence(100);
  assert.equal(seg.maxSilenceMs, 300);
  seg.setMaxSilence(9999);
  assert.equal(seg.maxSilenceMs, 2000);
  seg.setMaxSilence(NaN);
  assert.equal(seg.maxSilenceMs, 2000);

  const signal = join(silence(1.5), speech(1.2), silence(1), speech(1.2), silence(3));
  for (const [ms, count] of [[300, 2], [700, 2], [1500, 1], [2000, 1]]) {
    const s = new Segmenter({ sampleRate: SR });
    s.setMaxSilence(ms);
    const segs = feedTimed(s, signal);
    assert.equal(segs.length, count, `${ms}ms`);
    for (const x of segs) {
      assertLagExact(signal, x);
      // 不管停顿设多长，尾部都只留约 200ms 静音
      const speechMs = count === 1 ? 3400 : 1200;
      assert.ok(x.s.durationMs <= speechMs + 300 + 260, `${ms}ms → ${x.s.durationMs}`);
      assert.ok(x.s.durationMs >= speechMs, `${ms}ms → ${x.s.durationMs}`);
    }
  }
});

test('Segmenter flush 时也会裁掉尾部静音', () => {
  const seg = new Segmenter({ sampleRate: SR });
  seg.setMaxSilence(2000);
  const signal = join(silence(1), speech(1.5), silence(1.5));
  const [x] = feedTimed(seg, signal);
  assert.ok(x.s.durationMs < 2100, `${x.s.durationMs}`);
  assert.ok(x.s.lagMs > 1200, `${x.s.lagMs}`);
  assertLagExact(signal, x);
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

// 两路声音各过一遍真正的断句，得到 isEcho 的入参。them / me：[文字, 开始秒, 时长秒, 音量]
function twoTracks(them, me) {
  const [t, m] = [them, me].map(([text, at, sec, amp]) => {
    const signal = join(silence(at), speech(sec, amp), silence(2));
    const [{ s, now }] = feedTimed(new Segmenter({ sampleRate: SR }), signal);
    return { text, ts: (now * 1000) / SR - s.lagMs - s.durationMs, durationMs: s.durationMs };
  });
  return isEcho(m, t);
}

test('isEcho：说完之后、抢答 300ms 以内的回答都保留', () => {
  // [问, 时长, 答, 时长]，时长接近真实语速
  const pairs = [
    ['可以吗', 0.45, '可以', 0.35],
    ['能做吗', 0.55, '能做', 0.45],
    ['这个月可以上线吗', 1.35, '可以上线', 0.75],
    ['那这个月可以上线吗', 1.6, '可以上线', 0.75],
  ];
  for (const [q, qSec, a, aSec] of pairs) {
    for (const early of [-0.5, 0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3]) {
      assert.equal(twoTracks([q, 2, qSec, 0.2], [a, 2 + qSec - early, aSec, 0.15]), false, `${q}→${a} 抢答 ${early * 1000}ms`);
    }
  }
  // 原样重复对方的话，抢答 200ms 以内保留；再早就和回声分不开了
  for (const early of [0, 0.1, 0.15, 0.2]) {
    assert.equal(twoTracks(['行不行', 2, 0.6, 0.2], ['行不行', 2.6 - early, 0.6, 0.15]), false, `行不行 抢答 ${early * 1000}ms`);
  }
});

test('isEcho：外放录进来的声音，延迟 0~250ms 都能认出来', () => {
  for (const delay of [0, 0.05, 0.1, 0.15, 0.2, 0.25]) {
    for (const amp of [0.03, 0.1]) {
      const at = 2 + delay;
      const label = `延迟 ${delay * 1000}ms 音量 ${amp}`;
      assert.equal(twoTracks(['行不行', 2, 0.6, 0.2], ['行不行', at, 0.6, amp]), true, label);
      assert.equal(twoTracks(['这个月可以上线吗', 2, 1.35, 0.2], ['这个月可以上线吗', at, 1.35, amp]), true, label);
      // 两路识别结果略有出入
      assert.equal(twoTracks(['那这个月可以上线吗', 2, 1.6, 0.2], ['这个月可以上线吗', at + 0.1, 1.5, amp]), true, label);
    }
  }
});

test('isEcho：同时说话但内容不同不算，极短的片段也不会算错', () => {
  assert.equal(twoTracks(['那这个月可以上线吗', 2, 1.6, 0.2], ['我们先看看预算', 2, 1.6, 0.2]), false);
  // 时长比首尾静音还短
  const them = { text: '行不行', ts: 1000, durationMs: 200 };
  assert.equal(isEcho({ text: '行不行', ts: 1050, durationMs: 200 }, them), true);
  assert.equal(isEcho({ text: '行不行', ts: 1300, durationMs: 200 }, them), false);
});

test('isEcho：缺时长时只认几乎一样、时间又近的', () => {
  const them = { text: '你们的报价是多少？', ts: 0, durationMs: 2000 };
  assert.equal(isEcho({ text: '你们的报价是多少', ts: 11999 }, them), true);
  assert.equal(isEcho({ text: '你们的报价是多少', ts: 12000 }, them), false);
  assert.equal(isEcho({ text: '可以上线', ts: 500 }, { text: '那这个月可以上线吗', ts: 0 }), false);
  assert.equal(isEcho({ text: '报价是多少', ts: 100 }, them), false); // 长度比不到 0.8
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

// 和界面里一样的参数：停顿 300ms 先交快照，700ms 断句
function runEarly(...parts) {
  const early = [];
  const segs = [];
  const seg = new Segmenter({ sampleRate: SR, maxSilenceMs: 700, earlyMs: 300, onEarly: (s) => early.push(s), onSegment: (s) => segs.push(s) });
  const audio = join(...parts);
  for (let i = 0; i < audio.length; i += 1600) segs.push(...(seg.push(audio.subarray(i, i + 1600)) || []));
  return { early, segs: segs.filter(Boolean), seg };
}

test('提前快照：说完后的片段和快照内容相同，编号对得上', () => {
  const { early, segs } = runEarly(silence(0.5), speech(1.2), silence(1.2));
  assert.equal(early.length, 1);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].earlyToken, early[0].token);
  assert.deepEqual(segs[0].samples, early[0].samples);
});

test('提前快照：停一下又接着说，旧快照作废，只认最后一份', () => {
  const { early, segs } = runEarly(silence(0.5), speech(1), silence(0.45), speech(1), silence(1.2));
  assert.equal(early.length, 2);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].earlyToken, early[1].token);
  assert.ok(segs[0].samples.length > early[0].samples.length);
});

test('Segmenter tail：说话时给最近一段，没说话时为 null', () => {
  const talking = runEarly(silence(0.5), speech(2)).seg;
  assert.ok(Math.abs(talking.tail(1000).length - SR) <= SR * 0.05);
  assert.equal(runEarly(silence(1)).seg.tail(1000), null);
});

test('buildMessages 带截图时用图文格式，问题放在文字里', () => {
  const [, user] = buildMessages({ extra: '图里是什么', image: 'data:image/jpeg;base64,AA' });
  assert.deepEqual(user.content.map((c) => c.type), ['text', 'image_url']);
  assert.match(user.content[0].text, /图里是什么/);
  assert.equal(user.content[1].image_url.url, 'data:image/jpeg;base64,AA');
});

test('buildSummaryMessages 带上双方的话', () => {
  const [system, user] = buildSummaryMessages({ lines: [{ who: 'them', ts: 1, text: '周五能上线吗' }, { who: 'me', ts: 2, text: '可以' }] });
  assert.match(system.content, /待办/);
  assert.match(user.content, /对方.*周五能上线吗[\s\S]*我.*可以/);
});
