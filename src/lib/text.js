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

  // ---- 是不是在向"我"提问 ----
  // 只看关键词会把"我先介绍一下…""怎么做已经定了"也当成提问，所以按分句判断两件事：
  // 1. 是不是在请对方说（谁对谁说）；2. 疑问词是不是真在发问。拿不准时算提问，漏答比多答更糟。

  const CLAUSE_SPLIT = /[，,。.！!；;、：:…\n]+/;

  // 含疑问字眼但不是提问的固定说法、让步句（不管…都）、任指（有什么问题随时…、想做什么就做什么）
  const ZH_NOT_QUESTION = new RegExp(
    [
      '不管怎么[样说讲]?|不管怎样|不管如何|无论如何|怎么说呢|怎么说.{0,2}都|谁知道',
      '(?<!有)没有?(?:什么|多少|几[个天次])|(?<!是)不是什么|不算什么|没多[久大少]|[不没]怎么样?',
      '哪里哪里|或多或少|多多少少|多少(?:有点|有些|还是|会有)|动不动|时不时',
      '(?<![做干是搞卖学管责])什么的',
      '(?:不管|无论|不论)[^，,。]*?(?:都|也|先|$|(?=[，,。]))',
      '(?:有|遇到|碰到)什么[^。]{0,8}?(?:随时|尽管|欢迎|再(?:问|说|联系|沟通|找|聊)|(?:可以|就)?直接(?:问|说|找|联系|提|跟|告诉)|就(?:问|说|找|联系|提))',
      '(什么|怎么|谁|哪|多少).{1,6}就.{0,6}\\1|怎么.{1,3}怎么',
      '你觉得.{0,6}就(?:行|好|可以)',
    ].join('|'),
    'gu'
  );

  // 主语"我"；"我们的 / 我们公司…"是定语，不算
  const ZH_SELF = '我(?!们?(?:的|这个|公司|产品|岗位|平台|部门|方案|项目|业务|行业))们?';
  const ZH_LATER = /下次|下周|明天|改天|回头|回去|晚点|稍后|后面|之后|会后|有空|找时间|抽空|内部|刚才|已经|昨天|上次/u;
  const ZH_WANT_KNOW =
    /想(?:要|再|先|多|继续|进一步|具体|详细|大概|简单|深入|能|Y)*(?:了解|知道|请教|问(?!题)|咨询|听|确认|弄清|搞清|弄明白)(?![的过完说到])|好奇|(?:请教|咨询|问)(?:一下|下|你|个)|(?:了解|确认|听)(?:一下|下|听)[^你]{0,4}你/u;
  const ZH_TELL =
    /(介绍|解释|描述|分享|展开|说明|阐述|概括|评价|讲解|回答|说|讲|谈|聊|讨论|explain|share)(?:一下(?!子)|下(?![次周个午面来去半]))|说说|讲讲|谈谈|聊聊|[说讲谈聊]一[说讲谈聊]|展开[说讲]|(?<!的)自我介绍(?![完就到里中])|(总结|补充|回顾|梳理|演示|对比|比较|分析|评估)一?下|(举(?:一个|个|几个|两个)?例)/gu;
  const ZH_LEAD =
    /^(?:那么?|好的?|嗯+|然后|所以|接下来|行|ok|首先|另外|最后|还有|再|先|来|请|麻烦|你们?|可以|能|方便|简单|详细|具体|大概|继续|接着|直接|就|也|现在|下面|试着|M|[给跟]大家|用.{1,4}(?:话|词|分钟))+/u;
  const ZH_BARE_VERB = '(?:讲|说|谈|聊|介绍|解释|描述|分享|阐述|概括|评价|总结|回顾|列举|分析)';
  const ZH_BARE_ABOUT_YOU = new RegExp(`^${ZH_BARE_VERB}(?:你(?!好)|自己|(?:[一两三几]?[个段次件项]).*(?:你|自己|经历|例子|案例|故事))|^告诉我(?!们?[的了过])`, 'u');
  const ZH_BARE_ANY = new RegExp(`^${ZH_BARE_VERB}(?![的得过了完到是服话不])`, 'u');

  // 请对方说：介绍一下 / 说说你的… / 你来讲 / 我想了解…
  function zhRequests(c, isLast) {
    const want = c.search(ZH_WANT_KNOW);
    // "如果你想了解…""我回去问一下领导"不是在问对方
    if (want >= 0 && !c.slice(0, want).includes('你') && !/回去|回头|晚点|内部|问一?下(?:我们)?(?:领导|同事|老板|财务|法务|技术|团队|他|她)/u.test(c)) return true;

    const lead = (c.match(ZH_LEAD) || [''])[0];
    const rest = c.slice(lead.length);
    if (ZH_BARE_ABOUT_YOU.test(rest)) return true;
    if (/请|你.*(?:先|来|再|继续|接着|可以|能|直接)/u.test(lead) && ZH_BARE_ANY.test(rest)) return true;
    if (/^[说讲]吧?$/u.test(rest)) return true;

    for (const m of c.matchAll(ZH_TELL)) {
      const pre = c.slice(0, m.index);
      const post = c.slice(m.index + m[0].length);
      const aboutYou = /你|自己/u.test(post);
      const subjects = [...pre.matchAll(new RegExp(`你|他|她|咱|Y|${ZH_SELF}`, 'gu'))].map((x) => x[0]);
      const subject = subjects[subjects.length - 1] || '';
      if (subject === '你') return true;
      if (/^[谈聊讨自]/u.test(m[0]) && subject !== '他' && subject !== '她') {
        // "我们聊聊…""我们从自我介绍开始"是双方的事；"我来谈谈我的看法"是自己说
        if (aboutYou) return true;
        if (subject !== '我' && !/^我/u.test(post) && !ZH_LATER.test(pre)) return true;
        continue;
      }
      if (subject) continue;
      if (/^我/u.test(post)) continue; // 先介绍一下我们公司
      if (m[2] && !aboutYou && !/请|麻烦|能|可以|方便|M/u.test(pre)) continue; // "总结一下，…"多半是自己在说
      if (m[3] && !isLast) continue; // "举个例子，我们去年…"
      return true;
    }
    return false;
  }

  const ZH_ASK_WORD =
    /为什么|为何|什么时候|何时|什么|怎么样?|怎样|如何|哪些|哪(?!怕)|谁|几[个年点天次种位条月家轮周号人套款]|多[少久大长远高快]|是否|能否|可否|([^不没\W]|[\u4e00-\u4e0c\u4e0e-\u6ca0\u6ca2-\u9fff])[不没]\1|你(?:觉得|认为)|(?:是.{1,15}|你.{2,15})还是(?![很挺要会有不想可得觉蛮能先再没老比])/gu;
  // "我们说过的那个…"里的动词是定语，"我想看看能不能…"是在问，都不算
  const ZH_SELF_VERB = new RegExp(
    `(?:${ZH_SELF}|Y).{0,8}?(?:(知道|明白|清楚|理解|记得|懂|了解|介绍|解释|演示|展示|分享|告诉|汇报|说明|补充|[说讲](?:一?下|[说讲过了明]))|(?:确认|考虑|研究|评估|核实|决定|商量|讨论|整理|想想|(?<!想.{0,2})看(?:看|一?下)|试试|(?:想|查|测|试|写|问)一?下))(?!过?的)`,
    'u'
  );

  // 疑问词出现了，但不是在发问
  function zhNotAsking(word, pre, post) {
    if (/^几/u.test(word)) {
      if (/[这那前后上下头十好近过等隔每]$/u.test(pre) || /^.{0,3}?都/u.test(post)) return true;
      if (!pre.includes('你') && /^(?:[年天周]|个(?:月|星期|礼拜|小时))(?:以|之)?前/u.test(word.slice(1) + post)) return true; // 几个月前
      if (!pre.includes('你') && (/我.*有$|(?:说|讲|提|补充|强调)$/u.test(pre) || (/有$/u.test(pre) && /^(?:问题|需求|事|想法|地方|细节|点|方面|建议|东西|要求|原因)/u.test(post)))) return true;
    }
    // 任指：谁都可以、什么也不用、有没有问题都可以…（"是不是都""为什么都"仍是提问）
    if (/^(?:什么|什么时候|何时|谁|哪)$/u.test(word) && /^.{0,4}?(?:都|也(?:可以|行|不|没|得|能|要|无所谓))/u.test(post)) return true;
    if (/^(?:怎么|多少|多久|多大)/u.test(word) && /^.{0,3}?都(?:行|可以|没|不行|无所谓)/u.test(post)) return true;
    if (/^([^是能会要可])[不没]\1$/u.test(word) && /^.{0,6}?都(?:可以|行|无所谓|一样|没关系|能|要|得|会|先)/u.test(post)) return true;
    if (/[他她]们?.{0,3}问/u.test(pre)) return true; // 转述别人的话：他问我什么时候…
    // 这就是为什么我们要…
    if (word === '为什么' && /[这那](?:就|也|可能|大概)*是$/u.test(pre) && post && !post.includes('你')) return true;

    // 疑问短语当话题：怎么做我们已经定了、什么时候上线还没定
    if (!pre.includes('你')) {
      const min = /^(?:什么|多[少久大长])$/u.test(word) ? 0 : 1;
      const topical = min === 0 || /^(?:怎么|如何|什么时候|何时|是否|[能要可行]不)/u.test(word);
      const settle = '(?:定|确定|说|讲|写|讨论|商量|清楚|知道|有数|安排|考虑|想|评估|看|研究|沟通|对齐|聊|通知|处理|解决)';
      if (topical && new RegExp(`^.{${min},10}?我们?(?:这边|内部)?(?:已经|早就|之前|刚|后面|后续|回头|下次|下周|明天|晚点|稍后|之后|再|还在|还没|会再|都已经).{0,4}${settle}`, 'u').test(post)) return true;
      if (topical && min === 1 && new RegExp(`^.{1,${word === '怎么' ? 1 : 6}}(?:已经|还没|还在).{0,3}${settle}(?:了|好了?|过了?|中)?$`, 'u').test(post)) return true;
    }

    // 自己要去说、去确认、或者已经知道的事："我说一下为什么…""我看看能不能…"
    const self = pre.match(ZH_SELF_VERB);
    if (self && !pre.slice(0, self.index).includes('你') && !/[不没](?:太|是很|有)?(?:知道|明白|清楚|理解|懂|确认)/u.test(pre)) {
      const after = pre.slice(self.index + self[0].length) + word + post;
      if (self[1] || !after.includes('你')) return true;
    }
    return false;
  }

  function zhAsks(c) {
    if (/(?:对吧|是吧|对不对|好不好|行不行|是不是|[过了]没有?)$/u.test(c)) return true;
    if (/呢$/u.test(c) && !/(?:还(?!有呢)|正|才).*呢$|着呢$/u.test(c)) return true;
    for (const m of c.matchAll(ZH_ASK_WORD)) {
      if (!zhNotAsking(m[0], c.slice(0, m.index), c.slice(m.index + m[0].length))) return true;
    }
    return false;
  }

  function zhIsQuestion(text) {
    const t = text
      .toLowerCase()
      .replace(/\s+/g, '')
      .replace(/您/g, '你')
      .replace(/啥/g, '什么')
      .replace(/咋/g, '怎么');
    if (/吗|请问|干嘛/u.test(t)) return true;
    // "给你 / 跟我们"里的你我是听的人，不是主语，换成记号免得混淆
    const mark = (s) => s.replace(/[给跟和向帮为替]你们?(?!的)/gu, 'Y').replace(/[给跟和向帮为替]我们?(?!的)/gu, 'M');
    const split = (s) => s.split(CLAUSE_SPLIT).filter(Boolean).map(mark);
    return split(t).some((c, i, all) => zhRequests(c, i === all.length - 1)) || split(t.replace(ZH_NOT_QUESTION, '')).some(zhAsks);
  }

  const EN_AUX = "(?:can|could|would|will|do|does|did|have|has|had|are|is|was|were|should|shall|may|might)(?:n't| not)?";
  const EN_SUBJECT = '(?:i|we|you|he|she|it|they|this|that|these|those|the|there|your|our|my|their|his|her|any|anyone|anything|someone)';
  const EN_NOT_SUBJECT = '(?:(?!(?:i|we|you|he|she|it|they|the|that|this|these|those)\\b)[\\w-]+ )';
  const EN_TELL_VERB = '(?:describe|explain|share|discuss|outline|summarize|elaborate|define|compare|introduce|expand on|talk about|walk (?:me|us)|talk (?:me|us)|tell (?:me|us)|give (?:me|us)|show (?:me|us))';
  const EN_QUESTION = [
    // 任意位置：助动词 + you、疑问词 + 助动词 + 主语（"what we did"没有倒装，不算）
    new RegExp(`\\b(?:can|could|would|will|do|did|have|are|were|should)(?:n't)? you\\b`),
    new RegExp(`\\b(?:what|why|how|when|where|who|which|whose) ${EN_NOT_SUBJECT}{0,3}?${EN_AUX} ${EN_SUBJECT}\\b`),
    /\b(?:want|like|love|need|curious|wonder|wondering)\b.*\b(?:to (?:know|hear|understand|learn|ask)|about (?:your|how|what|why)|if|whether|you to (?:tell|describe|explain|share|walk|talk|give|show))\b/,
    /\b(?:curious|i wonder|wondering)\b/,
    /\b(?:don't|do not|didn't) (?:understand|know|get|see) (?:what|why|how|when|where|who|which|if|whether)\b/,
    /\blet's (?:talk (?:about|through)|discuss|hear|go over)\b/,
    /(?<!\b(?:he|she|they|people|not|never|will|would|didn't|won't|to) )\btell (?:me|us) (?:about|more|what|how|why|when|where|which|your|a (?:little|bit))\b/,
  ];
  const EN_LEAD = /^(?:(?:so|and|but|ok|okay|well|now|then|alright|great|right|yeah|yes|also|um|uh|first|next|finally|hey|hi|please|just|maybe|you) )+/;
  const EN_CLAUSE_START = [
    new RegExp(`^(?:can|could|would|will|does|did|has|had|are|is|was|were|should|shall|may|might)(?:n't)? ${EN_SUBJECT}\\b`),
    /^(?:do|have)(?:n't)? (?:i|we|you|they|your|people|any|these|those)\b/,
    /^(?:what|why|how|who|which|whose) (?!(?:i|we|you|he|she|it|they|the|that|this|these|those|a|an|my|our)\b)/,
    new RegExp(`^(?:when|where) ${EN_AUX}\\b`),
    new RegExp(`^${EN_TELL_VERB}\\b`),
    /^any (?:other )?(?:questions?|thoughts|concerns|ideas|feedback|comments)\b/,
  ];

  function enIsQuestion(text) {
    const clauses = text
      .toLowerCase()
      .replace(/’/g, "'")
      .replace(/\b(what|how|who|where|when|why)'(?:s|re)\b/g, '$1 is')
      .split(CLAUSE_SPLIT)
      .map((c) => c.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return clauses.some((c, i) => {
      if (i > 0 && /^(?:which|who|whose)\b/.test(c)) return false; // 逗号后的定语从句
      const body = c.replace(EN_LEAD, '');
      return EN_QUESTION.some((re) => re.test(c)) || EN_CLAUSE_START.some((re) => re.test(body));
    });
  }

  function isQuestion(text) {
    const t = cleanTranscript(text);
    if (t.length < 2) return false;
    if (/[?？]/.test(t)) return true;
    return zhIsQuestion(t) || enIsQuestion(t);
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

  const ECHO_WINDOW_MS = 12000;
  const PAD_MS = 210; // 断句时片段首尾各带约 210ms 静音（见 Segmenter 的预录和尾部裁剪）
  const ECHO_DELAY_MS = 340; // 回声最多比原声晚这么多（外放、拾音延迟最多约 250ms，加断句误差）
  const SHORT_MS = 700; // 对方这句比这还短时，抢答和回声的时间分不开
  const BARGE_IN_MS = 500; // 对方还剩不到这么久才开口，来不及录进一句像样的回声，算抢答

  // 去掉首尾静音，得到真正有声音的区间；太短的片段（强制切段的尾巴）至少留 100ms
  function voicedRange({ ts, durationMs }) {
    const pad = Math.min(PAD_MS, Math.max(0, (durationMs - 100) / 2));
    return { start: ts + pad, end: ts + durationMs - pad };
  }

  // "我"那一路的这句是不是外放时录进来的对方声音。参数 { text, ts, durationMs }，ts 是开始时间。
  // 只比文字会误删"可以上线吗"→"可以上线"这种回答；回声和原声同时发生，回答则在对方快说完或说完之后。
  function isEcho(me, them) {
    const sim = similarity(me.text, them.text);
    const a = normalizeForCompare(me.text);
    const b = normalizeForCompare(them.text);
    if (me.durationMs > 0 && them.durationMs > 0) {
      if (sim <= 0.6) return false;
      const m = voicedRange(me);
      const t = voicedRange(them);
      const overlap = Math.min(m.end, t.end) - Math.max(m.start, t.start);
      const late = m.start - t.start;
      if (a === b && Math.abs(late) <= ECHO_DELAY_MS) return overlap > 0;
      if (t.end - t.start < SHORT_MS) return false; // "可以吗"→"可以"是回答，短句只认一字不差的
      if (late > ECHO_DELAY_MS && t.end - m.start < BARGE_IN_MS) return false;
      return overlap >= Math.min(m.end - m.start, t.end - t.start) * 0.5;
    }
    // 不知道时长时只认几乎一模一样的
    return sim > 0.8 && Math.abs(me.ts - them.ts) < ECHO_WINDOW_MS && Math.min(a.length, b.length) >= Math.max(a.length, b.length) * 0.8;
  }

  return { cleanTranscript, isNoise, isQuestion, similarity, isEcho };
});
