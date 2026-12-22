// 回答切换规则：新的自动回答来了，什么时候可以顶掉正在显示的那条。只有纯逻辑，不碰界面。
// 渲染进程（<script> 全局 QCAnswerPolicy）和 Node 测试（require）共用。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QCAnswerPolicy = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SPEAK_MIN_MS = 600; // 连续出声这么久才算用户在说话，咳嗽、敲键盘不算
  const SPEAK_GAP_MS = 300; // 字与字之间的空隙不打断"连续"
  const ECHO_LEAD_MS = 300; // 麦克风和系统声音的检测有先后误差，差这么点算同时响起
  const USER_FIRST_MAX_MS = 30000; // 对方连续出声超过这么久，就不再认定麦克风里的是用户，免得外放回声让新回答一直切不过来
  const QUIET_MS = 4000; // 用户停下这么久才算说完
  const MAX_ANSWERS = 40;

  // 判断用户是不是在说话。对方出声期间麦克风才响起来的，可能是外放的回声，不算；
  // 对方出声之前用户就在说了，那么对方声道后来一直有声（插话、背景音乐）也照算
  class SpeechTracker {
    constructor() {
      this.startedAt = null; // 用户这一阵声音从什么时候开始
      this.lastVoicedAt = -Infinity; // 最近一次有用户的声音，再短也算
      this.lastSpokeAt = -Infinity; // 最近一次确认用户在说话
      this.them = false;
      this.themSince = 0; // 对方这一阵出声从什么时候开始
      this.userFirst = false; // 对方这一阵出声之前，用户是不是已经在说了
    }

    // me / them：这一刻两个声道有没有声音
    update({ me, them, now }) {
      if (now - this.lastVoicedAt > SPEAK_GAP_MS) this.startedAt = null;
      if (them && !this.them) this.userFirst = this.startedAt !== null && now - this.startedAt > ECHO_LEAD_MS;
      if (them && !this.them) this.themSince = now;
      this.them = them;
      if (them && now - this.themSince > USER_FIRST_MAX_MS) this.userFirst = false;
      if (them && now - this.lastVoicedAt > QUIET_MS) this.userFirst = false; // 早就说完了，再响起来的按回声算
      if (them && !this.userFirst) {
        this.startedAt = null;
        return;
      }
      if (!me) return;
      if (this.startedAt === null) this.startedAt = now;
      this.lastVoicedAt = now;
      if (now - this.startedAt >= SPEAK_MIN_MS) this.lastSpokeAt = now;
    }
  }

  // 离"用户说完了"还差多少毫秒，0 表示已经说完
  function quietLeftMs(lastSpokeAt, now) {
    return Math.max(0, lastSpokeAt + QUIET_MS - now);
  }

  // 新回答来了，要不要先放在后台。manualBusy：正显示着手动 / 输入框的回答，而且还没生成完
  function shouldHold({ trigger, manualBusy, hasText, browsing, lastSpokeAt, now }) {
    if (trigger !== 'auto') return false;
    if (manualBusy) return true;
    return hasText && (browsing || quietLeftMs(lastSpokeAt, now) > 0);
  }

  // 后台的新回答多久后可以切过去：0 现在就切，正数是到时候再判断，Infinity 是等用户操作或回答有进展。
  // nextReady：新回答已经有正文，且没有出错或取消
  function switchDelayMs({ manualBusy, browsing, nextReady, lastSpokeAt, lastVoicedAt, now }) {
    if (manualBusy || browsing || !nextReady) return Infinity;
    // 刚又开口、还不够算"在说话"时也等一下，免得正好在开口那一刻换掉
    return Math.max(quietLeftMs(lastSpokeAt, now), lastVoicedAt + SPEAK_GAP_MS - now, 0);
  }

  // 加入新回答，返回新的列表和应该显示的下标。超出上限时从最旧的开始删，但不删正在显示的那条
  function appendAnswer(answers, idx, answer, hold, max = MAX_ANSWERS) {
    const list = [...answers, answer];
    const shown = (hold && answers[idx]) || answer;
    while (list.length > max) list.splice(list[0] === shown ? 1 : 0, 1);
    return { answers: list, answerIdx: list.indexOf(shown) };
  }

  return { SpeechTracker, shouldHold, switchDelayMs, appendAnswer };
});
