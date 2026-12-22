'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { SpeechTracker, shouldHold, switchDelayMs, appendAnswer } = require('../src/renderer/answer-policy');

// 每 80ms 喂一次，和采集里的音量回调间隔一致；返回结束时间
function feed(tracker, from, ms, { me, them = false }) {
  let t = from;
  for (; t < from + ms; t += 80) tracker.update({ me, them, now: t });
  return t;
}

const base = { trigger: 'auto', manualBusy: false, hasText: true, browsing: false, lastSpokeAt: -Infinity, now: 100000 };

test('用户没说话、也没翻旧的：立即切换', () => {
  assert.equal(shouldHold(base), false);
});

test('用户 4 秒内说过话，或翻到了旧的一条：先放后台', () => {
  assert.equal(shouldHold({ ...base, lastSpokeAt: base.now }), true);
  assert.equal(shouldHold({ ...base, lastSpokeAt: base.now - 3999 }), true);
  assert.equal(shouldHold({ ...base, lastSpokeAt: base.now - 4000 }), false);
  assert.equal(shouldHold({ ...base, browsing: true }), true);
});

test('当前回答没有正文时直接切换，除非是还没生成完的手动回答', () => {
  assert.equal(shouldHold({ ...base, hasText: false, browsing: true, lastSpokeAt: base.now }), false);
  assert.equal(shouldHold({ ...base, hasText: false, manualBusy: true }), true);
});

test('手动生成和输入框提问永远立即切换', () => {
  for (const trigger of ['manual', 'typed']) {
    assert.equal(shouldHold({ ...base, trigger, manualBusy: true, browsing: true, lastSpokeAt: base.now }), false);
  }
});

const held = { manualBusy: false, browsing: false, nextReady: true, lastSpokeAt: -Infinity, lastVoicedAt: -Infinity, now: 100000 };

test('后台回答：用户停下满 4 秒才切', () => {
  assert.equal(switchDelayMs(held), 0);
  assert.equal(switchDelayMs({ ...held, lastSpokeAt: held.now - 1000 }), 3000);
  assert.equal(switchDelayMs({ ...held, lastSpokeAt: held.now - 4000 }), 0);
});

test('后台回答：手动那条没生成完、用户在翻旧的、新回答还没正文时一直等', () => {
  for (const extra of [{ manualBusy: true }, { browsing: true }, { nextReady: false }]) {
    assert.equal(switchDelayMs({ ...held, ...extra }), Infinity);
  }
});

test('后台回答：满 4 秒时用户刚好又开口，稍后再判断', () => {
  assert.equal(switchDelayMs({ ...held, lastSpokeAt: held.now - 4000, lastVoicedAt: held.now - 100 }), 200);
  assert.equal(switchDelayMs({ ...held, lastSpokeAt: held.now - 4000, lastVoicedAt: held.now - 300 }), 0);
});

test('麦克风连续有声 600ms 才算在说话', () => {
  const t = new SpeechTracker();
  feed(t, 1000, 560, { me: true });
  assert.equal(t.lastSpokeAt, -Infinity);
  const end = feed(t, 1560, 400, { me: true });
  assert.equal(t.lastSpokeAt, end - 80);
});

test('字间的短空隙不打断，长停顿重新计时', () => {
  const a = new SpeechTracker();
  feed(a, 1000, 320, { me: true });
  feed(a, 1320, 160, { me: false });
  feed(a, 1480, 320, { me: true });
  assert.ok(a.lastSpokeAt > 0);

  const b = new SpeechTracker();
  feed(b, 1000, 320, { me: true });
  feed(b, 1320, 400, { me: false });
  feed(b, 1720, 320, { me: true });
  assert.equal(b.lastSpokeAt, -Infinity);
});

test('对方声道同时有声（外放回声）不算用户在说话，对方停下后重新计时', () => {
  const t = new SpeechTracker();
  feed(t, 1000, 3200, { me: true, them: true });
  assert.equal(t.lastSpokeAt, -Infinity);
  feed(t, 4200, 480, { me: true });
  assert.equal(t.lastSpokeAt, -Infinity);
  feed(t, 4680, 400, { me: true });
  assert.ok(t.lastSpokeAt >= 4800);
});

test('用户先说、对方声道后来一直有声：继续算在说话，中间换气也不断', () => {
  const t = new SpeechTracker();
  let now = feed(t, 1000, 800, { me: true });
  now = feed(t, now, 2400, { me: true, them: true });
  assert.equal(t.lastSpokeAt, now - 80);
  now = feed(t, now, 800, { me: false, them: true });
  now = feed(t, now, 1600, { me: true, them: true });
  assert.equal(t.lastSpokeAt, now - 80);
});

test('用户早就说完、对方还在说：之后麦克风再有声按回声算', () => {
  const t = new SpeechTracker();
  let now = feed(t, 1000, 1200, { me: true });
  const spoke = t.lastSpokeAt;
  now = feed(t, now - 80, 4400, { me: false, them: true });
  feed(t, now, 1600, { me: true, them: true });
  assert.equal(t.lastSpokeAt, spoke);
});

test('对方连续出声超过 30 秒后，麦克风的声音改按回声算，不会一直拖着不切', () => {
  const t = new SpeechTracker();
  let now = feed(t, 1000, 1200, { me: true });
  now = feed(t, now, 25000, { me: true, them: true });
  assert.ok(now - t.lastSpokeAt <= 80, '25 秒内仍算用户在说话');
  now = feed(t, now, 20000, { me: true, them: true });
  assert.ok(now - t.lastSpokeAt > 10000);
});

test('回声比系统声音早一点点被检测到，仍按回声算', () => {
  const t = new SpeechTracker();
  const now = feed(t, 1000, 240, { me: true });
  feed(t, now, 3200, { me: true, them: true });
  assert.equal(t.lastSpokeAt, -Infinity);
});

test('加入新回答：立即切换时指向新的，暂不切换时仍指向原来那条', () => {
  const [a, b, c] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(appendAnswer([a, b], 1, c, false), { answers: [a, b, c], answerIdx: 2 });
  assert.deepEqual(appendAnswer([a, b], 0, c, true), { answers: [a, b, c], answerIdx: 0 });
  assert.deepEqual(appendAnswer([], -1, a, false), { answers: [a], answerIdx: 0 });
});

test('超出上限时删最旧的，显示的那条不变也不会被删', () => {
  const list = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const added = { id: 4 };
  const ids = (r) => r.answers.map((x) => x.id);

  const middle = appendAnswer(list, 1, added, true, 3);
  assert.deepEqual(ids(middle), [2, 3, 4]);
  assert.equal(middle.answers[middle.answerIdx].id, 2);

  const oldest = appendAnswer(list, 0, added, true, 3);
  assert.deepEqual(ids(oldest), [1, 3, 4]);
  assert.equal(oldest.answers[oldest.answerIdx].id, 1);

  const latest = appendAnswer(list, 0, added, false, 3);
  assert.deepEqual(ids(latest), [2, 3, 4]);
  assert.equal(latest.answerIdx, 2);
});
