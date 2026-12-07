// 转写文本处理：清洗、过滤识别幻觉、判断是不是提问、回声去重。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QCText = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function cleanTranscript(text) {
    if (!text) return '';
    return String(text)
      .replace(/<\|[^|>]*\|>/g, '') // SenseVoice 之类的标签 <|zh|><|NEUTRAL|>
      .replace(/\p{Extended_Pictographic}/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // 静音/噪声时语音模型常见的"幻觉"输出，以及单独的语气词。
  const NOISE_PATTERNS = [
    /^[\s\p{P}\p{S}]*$/u,
    /^(嗯+|啊+|呃+|额+|哦+|唔+|噢+|哎+|诶+|uh+|um+|hmm+|mm+)[\s\p{P}]*$/iu,
    /^(谢谢|感谢)(大家|各位|你们)?的?(观看|收看|收听|聆听)[\s\p{P}]*$/u,
    /字幕(由|制作|提供|志愿者)/u,
    /(请)?(不吝)?(点赞|订阅|转发|打赏).*(订阅|关注|频道|栏目)/u,
    /明镜与点点|优优独播剧场|中文字幕/u,
    /^(thank you|thanks for watching|thank you for watching|you|bye)[\s\p{P}]*$/iu,
  ];

  function isNoise(text) {
    const t = cleanTranscript(text);
    if (!t) return true;
    return NOISE_PATTERNS.some((re) => re.test(t));
  }

  const ZH_QUESTION =
    /[?？]|(吗|呢|对吧|是吧)[\s。！!，,]*$|什么|为什么|为何|怎么|怎样|如何|哪(里|儿|个|些|种|一|位|家)|几(个|年|点|天|次|种|位|条|月)|多少|多久|多大|多长|是否|能不能|能否|可不可以|可否|会不会|有没有|是不是|要不要|对不对|行不行|好不好|请问|(介绍|讲|说|谈|聊|分享|解释|展开|描述)一?下|讲讲|说说|谈谈|聊聊|举个例子|你觉得|你认为|你怎么看|您觉得|您认为|您怎么看/u;
  // 含疑问字眼但不是提问的常见说法，判断前先去掉
  const ZH_NOT_QUESTION = /没(有)?什么|不怎么|哪里哪里|或多或少|多多少少|多少(有点|有些)|不管怎么|无论如何|怎么说呢/gu;
  const EN_QUESTION =
    /\?|\b(what|why|how|when|where|who|which|whose|can you|could you|would you|will you|do you|did you|have you|are you|is there|is it|tell me|explain|walk me through|describe)\b/i;

  function isQuestion(text) {
    const t = cleanTranscript(text);
    if (t.length < 2) return false;
    if (/[?？]/.test(t)) return true;
    const stripped = t.replace(ZH_NOT_QUESTION, '');
    return ZH_QUESTION.test(stripped) || EN_QUESTION.test(t);
  }

  function normalizeForCompare(text) {
    return cleanTranscript(text)
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]/gu, '');
  }

  function bigrams(s) {
    const map = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      map.set(g, (map.get(g) || 0) + 1);
    }
    return map;
  }

  // 0~1：Dice 系数和包含关系取大。用来判断"我"那一路是不是外放声音的回声。
  function similarity(a, b) {
    const x = normalizeForCompare(a);
    const y = normalizeForCompare(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    const shorter = x.length <= y.length ? x : y;
    const longer = x.length <= y.length ? y : x;
    const contain = shorter.length >= 4 && longer.includes(shorter) ? 0.95 : 0;
    if (x.length < 2 || y.length < 2) return contain;
    const bx = bigrams(x);
    const by = bigrams(y);
    let overlap = 0;
    for (const [g, n] of bx) overlap += Math.min(n, by.get(g) || 0);
    const dice = (2 * overlap) / (x.length - 1 + (y.length - 1));
    return Math.max(dice, contain);
  }

  return { cleanTranscript, isNoise, isQuestion, similarity };
});
