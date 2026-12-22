// 语音跟随提词：把刚转写出来的几个字对到讲稿里的位置。
// 转写会有错字、漏字，也会有即兴发挥，所以用模糊匹配，并且优先相信离当前位置近的结果。
// 渲染进程（<script> 全局 QCFollow）和 Node 测试（require）共用。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QCFollow = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TAIL = 16; // 拿转写的最后多少个字去对
  const MIN_CHARS = 4; // 太短的（"嗯"、"好的"）到处都能对上，不用
  const BACK = 40; // 允许往回找多少字：重说一句时能跟回去
  const AHEAD = 120; // 往前找多少字：跳过一两句时能跟上
  const NEAR_COST = 0.4; // 错字比例不超过这个就算对上
  const FAR_COST = 0.2; // 在全文里找时要求更严，免得乱跳
  const FAR_MIN_CHARS = 10;
  const FAR_AFTER = 3; // 附近连续几次都对不上，才去全文找

  // 只留文字和数字，同时记下每个字在原文里的位置
  function normalize(text) {
    const chars = [];
    const index = [];
    let i = 0;
    for (const ch of String(text || '')) {
      if (/[\p{L}\p{N}]/u.test(ch)) {
        for (const c of ch.toLowerCase()) {
          chars.push(c);
          index.push(i + ch.length);
        }
      }
      i += ch.length;
    }
    return { chars, index };
  }

  // 在 text[from, to) 里找和 pattern 最像的一段，返回 { end, cost }；end 是这段结尾之后的位置。
  // 编辑距离，段的起点和终点都不限；得分相同时取离 near 最近的
  function bestMatch(pattern, text, from, to, near) {
    const m = pattern.length;
    let prev = new Array(m + 1);
    for (let i = 0; i <= m; i++) prev[i] = i;
    let best = { end: from, cost: m, score: Infinity };
    for (let j = from; j < to; j++) {
      const cur = new Array(m + 1);
      cur[0] = 0;
      for (let i = 1; i <= m; i++) {
        cur[i] = Math.min(prev[i - 1] + (pattern[i - 1] === text[j] ? 0 : 1), prev[i] + 1, cur[i - 1] + 1);
      }
      prev = cur;
      // 每远 100 个字相当于多错半个字：同一句话出现多次时选近的
      const score = cur[m] + Math.abs(j + 1 - near) / 200;
      if (score < best.score) best = { end: j + 1, cost: cur[m], score };
    }
    return best;
  }

  class ScriptFollower {
    constructor(script) {
      this.script = normalize(script);
      this.pos = 0; // 念到第几个字（只算文字和数字）
      this.misses = 0;
    }

    // 用户自己滚动或点到别处后，从原文的这个位置接着跟
    seek(charIndex) {
      const { index } = this.script;
      let p = 0;
      while (p < index.length && index[p] <= charIndex) p++;
      this.pos = p;
      this.misses = 0;
    }

    // 原文里已经念到的位置
    charIndex() {
      return this.pos ? this.script.index[this.pos - 1] : 0;
    }

    done() {
      return this.script.chars.length > 0 && this.pos >= this.script.chars.length;
    }

    // 传入最近的转写文字，对上了返回 true
    update(transcript) {
      const spoken = normalize(transcript).chars.slice(-TAIL);
      const text = this.script.chars;
      if (spoken.length < MIN_CHARS || !text.length) return false;
      const from = Math.max(0, this.pos - BACK);
      const to = Math.min(text.length, this.pos + AHEAD);
      const near = bestMatch(spoken, text, from, to, this.pos);
      if (near.cost <= spoken.length * NEAR_COST) return this._accept(near.end);
      this.misses++;
      if (this.misses >= FAR_AFTER && spoken.length >= FAR_MIN_CHARS) {
        const far = bestMatch(spoken, text, 0, text.length, this.pos);
        if (far.cost <= spoken.length * FAR_COST) return this._accept(far.end);
      }
      return false;
    }

    _accept(end) {
      this.pos = end;
      this.misses = 0;
      return true;
    }
  }

  return { ScriptFollower, normalize };
});
