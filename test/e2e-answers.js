'use strict';
// 端到端测试：回答的暂存 / 切换、转写重试、设置实时生效、会话记录归属、实时转写收尾。
// 在隐藏的 Electron 窗口里加载真实的 index.html 和 app.js，只替换 window.qc（主进程接口）和音频采集，
// 不联网、不碰麦克风，也不动真实的设置。
// 用法：node test/e2e-answers.js        有用例失败时退出码为 1
//
// 同一个文件有三种身份：Node 里启动 Electron；Electron 主进程里开窗口跑用例；窗口的 preload 里放替身。
const path = require('path');

if (process.type === 'renderer') setupPage();
else if (process.versions.electron) runCases();
else launch();

function launch() {
  const { spawn } = require('child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [__filename], { env, stdio: 'inherit' });
  child.on('error', (err) => {
    console.error('启动 Electron 失败', err);
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code === null ? 1 : code));
}

// ---------------------------------------------------------------------------
// 页面里的替身：T 是给用例用的遥控器
// ---------------------------------------------------------------------------

function setupPage() {
  const shortcuts = { ask: 'CommandOrControl+Shift+Enter' };
  const settings = {
    deepseekKey: 'test-key', asrProvider: 'deepseek', asrKey: '', captureSystem: true, captureMic: true, micDeviceId: 'default',
    vadSensitivity: 0.5, pauseMs: 700, autoAnswer: true, context: '', opacity: 0.94, fontSize: 15, contentProtection: true, saveSessions: true, rtUrl: 'wss://x', rtKey: 'k',
    prompterText: '', prompterSpeed: 30, prompterFontSize: 28, onboarded: true, platform: 'darwin', shortcuts, defaultShortcuts: shortcuts,
  };
  const T = { asks: [], cancels: [], transcribes: [], caps: {}, sendAi: null, sendAsr: null, saves: [], streams: [], streamOpts: [], pushed: [], stopped: [] };
  window.T = T;
  const $ = (id) => document.getElementById(id);

  window.qc = {
    getSettings: async () => ({ ...settings }),
    setSettings: async (patch) => ({ ...Object.assign(settings, patch) }),
    getState: async () => ({ clickThrough: false, shortcutErrors: {} }),
    transcribe: (_wav, provider) => new Promise((resolve) => T.transcribes.push({ provider, ok: (text) => resolve({ ok: true, text }), fail: (error) => resolve({ ok: false, error }) })),
    ask: async (payload) => {
      // 和主进程一样：发起新请求时中断其他进行中的，keepId 除外；已经结束的收到 cancelled 会被页面忽略
      const others = T.asks.filter((x) => x.id !== payload.keepId);
      setTimeout(() => others.forEach((x) => T.sendAi({ id: x.id, type: 'cancelled' })), 5);
      T.asks.push(payload);
    },
    cancelAsk: async (id) => {
      T.cancels.push(id);
      setTimeout(() => T.sendAi({ id, type: 'cancelled' }), 5);
    },
    permStatus: async () => ({ mic: 'granted', screen: 'granted' }),
    askMic: async () => true,
    testDeepseek: async () => ({ ok: true, message: '正常' }),
    testAsr: async () => ({ ok: true, message: '正常' }),
    onAiEvent: (cb) => (T.sendAi = cb),
    asrStreamStart: async (who, opts) => (T.streamOpts.push(opts), { ok: true, id: T.streams.push(who) }),
    asrStreamPush: (id, samples, voiced) => T.pushed.push({ id, tag: samples[0], voiced }),
    asrStreamStop: async (id) => void T.stopped.push(id),
    saveSession: async (record) => void T.saves.push(record),
    saveSessionSync: () => {},
    listSessions: async () => [],
    profile: async () => ({ ...settings }),
    checkUpdate: async () => null,
    onAsrEvent: (cb) => (T.sendAsr = cb),
    onUpdate: () => {},
    onShortcut: () => {},
    onState: () => {},
    onTestAudio: () => {},
  };

  document.addEventListener('DOMContentLoaded', () => {
    window.QCAudio = {
      openMic: async () => ({ stream: {}, fellBack: false }),
      openSystemAudio: async () => ({}),
      listMics: async () => [],
      stopTracks: () => {},
      StreamCapture: class {
        constructor(opts) {
          this.opts = opts;
          this.peakLevel = 1;
          this.speaking = false;
          this.calls = [];
          T.caps[opts.who] = this;
        }
        async start() {}
        stop() {}
        isSpeaking() {
          return this.speaking;
        }
        setSensitivity(v) {
          this.calls.push(['sensitivity', v]);
        }
        setMaxSilence(v) {
          this.calls.push(['pause', v]);
        }
      },
    };
  });

  T.wait = (ms) => new Promise((r) => setTimeout(r, ms));
  T.listen = async () => {
    $('btnListen').click();
    await T.wait(50);
  };
  // 断出一句话，返回这次转写请求，由用例决定什么时候成功 / 失败
  T.segment = (who) => {
    T.caps[who].opts.onSegment(who, { samples: new Float32Array(1600), sampleRate: 16000, durationMs: 1000, lagMs: 500 });
    return T.transcribes[T.transcribes.length - 1];
  };
  T.say = async (who, text) => {
    T.segment(who).ok(text);
    await T.wait(10);
  };
  // 麦克风连续出声 ms 毫秒
  T.speak = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      T.caps.me.opts.onLevel('me', 0.1, 0.01, true);
      await T.wait(60);
    }
  };
  T.lastAsk = () => T.asks[T.asks.length - 1];
  T.delta = (ask, text) => T.sendAi({ id: ask.id, type: 'delta', text });
  T.done = (ask) => T.sendAi({ id: ask.id, type: 'done' });
  T.type = (text) => {
    $('askInput').value = text;
    $('askInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };
  T.esc = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  T.setSlider = (name, value) => {
    const el = $('settingsForm').elements[name];
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  // 界面上看得到的东西
  T.body = async () => {
    await T.wait(60); // 流式内容攒到下一帧才画
    return $('answerBody').textContent;
  };
  T.tip = () => ($('btnNewAnswer').hidden ? '' : $('btnNewAnswer').textContent);
  T.status = () => ($('statusbar').hidden ? '' : $('statusbar').textContent);
  T.checks = [];
  T.check = (name, ok, detail) => T.checks.push({ name, ok: Boolean(ok), detail });

  // 第一条自动回答已生成完；用户正在念，对方又问了一句，新回答留在后台。返回后台那次请求
  T.holdSecond = async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    await T.wait(1200);
    const first = T.lastAsk();
    T.delta(first, '**第一条回答**');
    T.done(first);
    await T.speak(900);
    await T.say('them', '那你们多久能上线？');
    await T.speak(1200);
    return T.lastAsk();
  };
}

// ---------------------------------------------------------------------------
// 用例：函数体在页面里执行
// ---------------------------------------------------------------------------

const CASES = {
  '暂存后安静 4 秒自动切换': async () => {
    const second = await T.holdSecond();
    T.delta(second, '**第二条回答**');
    T.check('用户在说话时留在原来那条，并提示有新回答', (await T.body()).includes('第一条') && T.tip().includes('多久能上线'), T.tip());
    await T.wait(2800);
    T.check('不满 4 秒不切', (await T.body()).includes('第一条'));
    await T.wait(1600);
    T.check('满 4 秒后切到新的，提示消失', (await T.body()).includes('第二条') && !T.tip(), await T.body());
  },

  '1. 手动回答生成中，对方又提问': async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    document.getElementById('btnAsk').click();
    await T.wait(100);
    const manual = T.lastAsk();
    T.delta(manual, '**手动回答');
    await T.say('them', '那你们多久能上线？');
    await T.wait(1300);
    const auto = T.lastAsk();
    T.check('新提问照常生成，并保留手动那条', auto !== manual && auto.keepId === manual.id && !T.cancels.includes(manual.id), { asks: T.asks.length });
    T.delta(auto, '**自动回答**');
    await T.wait(4500);
    T.check('手动回答没生成完不会被切走', (await T.body()).includes('手动回答') && T.tip().includes('多久能上线'), await T.body());
    T.done(manual);
    await T.wait(4500);
    T.check('手动回答完成后切到新的', (await T.body()).includes('自动回答') && !T.tip(), await T.body());
  },

  '1. 输入框的回答生成中，对方又提问': async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    T.type('帮我想个开场白'); // 对方那句还没来得及自动回答
    await T.wait(1400);
    const [typed, auto] = T.asks;
    T.check('提问前一刻对方的问题没丢', T.asks.length === 2 && auto.keepId === typed.id, { asks: T.asks.length });
    T.delta(typed, '**开场白**');
    T.check('显示的仍是输入框那条', (await T.body()).includes('开场白'), await T.body());
    await T.say('them', '那你们多久能上线？');
    await T.wait(1300);
    T.check('生成期间的新提问也没丢，且不打断输入框那条', T.asks.length === 3 && T.lastAsk().keepId === typed.id && !T.cancels.includes(typed.id), {
      asks: T.asks.length,
      cancels: T.cancels.length,
    });
  },

  '1. 手动等转写超过 3 秒，晚到的那句': async () => {
    await T.listen();
    await T.say('them', '我们先看看背景');
    const slow = T.segment('them');
    document.getElementById('btnAsk').click();
    await T.wait(3300);
    const manual = T.lastAsk();
    T.delta(manual, '**手动回答');
    slow.ok('那你们多久能上线？');
    await T.wait(1300);
    const auto = T.lastAsk();
    T.check('晚到的提问单独生成回答', auto !== manual && auto.keepId === manual.id && auto.transcript.some((l) => l.text.includes('多久能上线')), { asks: T.asks.length });
  },

  '1. 手动等转写时，自动回答不抢在前面': async () => {
    await T.listen();
    // 手动那条每 100ms 看一次转写回来没有，自动回答的定时器可能正好落在这个空档，多试几个时间点
    const got = [];
    for (const delay of [1420, 1445, 1470, 1490]) {
      const before = T.asks.length;
      const question = T.segment('them');
      const rest = T.segment('them');
      document.getElementById('btnAsk').click();
      question.ok('你们的报价是多少？');
      await T.wait(delay);
      rest.ok('我们预算不高');
      await T.wait(1300);
      got.push({ delay, asks: T.asks.length - before, tip: T.tip() });
      T.delta(T.lastAsk(), '**手动回答**');
      T.done(T.lastAsk());
      document.getElementById('btnClear').click();
    }
    T.check('只发手动那一次请求，没有点开是"已取消"的提示', got.every((g) => g.asks === 1 && !g.tip), got);
  },

  '手动回答刚写完，对方的提问才触发自动回答': async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    document.getElementById('btnAsk').click();
    await T.wait(100);
    const manual = T.lastAsk();
    T.delta(manual, '**手动回答**');
    await T.say('them', '那你们多久能上线？');
    await T.wait(700);
    T.done(manual);
    await T.wait(700);
    T.check('先留在手动那条，不换成"正在生成"', T.asks.length === 2 && (await T.body()).includes('手动回答') && T.tip(), await T.body());
    T.delta(T.lastAsk(), '**自动回答**');
    await T.wait(4000);
    T.check('4 秒后切到新的', (await T.body()).includes('自动回答') && !T.tip(), await T.body());
  },

  '1. 手动回答还没出字就被 Esc 取消': async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    document.getElementById('btnAsk').click();
    await T.wait(100);
    await T.say('them', '那你们多久能上线？');
    await T.wait(1300);
    T.delta(T.lastAsk(), '**自动回答**');
    T.done(T.lastAsk());
    T.check('取消前不切', (await T.body()).includes('正在生成'), await T.body());
    T.esc();
    T.check('取消后切到已经写好的那条', (await T.body()).includes('自动回答') && !T.tip(), await T.body());
  },

  '2. 后台回答没有正文时不切': async () => {
    const second = await T.holdSecond();
    T.sendAi({ id: second.id, type: 'thinking' });
    await T.wait(4500);
    T.check('安静满 4 秒，但还在思考：不切', (await T.body()).includes('第一条') && T.tip(), await T.body());
    T.delta(second, '**第二条回答**');
    T.check('收到正文后切过去', (await T.body()).includes('第二条') && !T.tip(), await T.body());
  },

  '2. 后台回答报错时不切': async () => {
    const second = await T.holdSecond();
    T.sendAi({ id: second.id, type: 'error', message: '网络断开' });
    await T.wait(4500);
    T.check('留在原来那条，提示出错', (await T.body()).includes('第一条') && T.tip().includes('出错'), [await T.body(), T.tip()]);
  },

  '4. Esc 取消后台回答': async () => {
    const second = await T.holdSecond();
    T.delta(second, '**第二条说到一半');
    await T.wait(50);
    T.esc();
    await T.wait(100);
    T.check('取消了后台那条，提示收起', T.cancels.includes(second.id) && !T.tip(), T.tip());
    await T.wait(4500);
    T.check('之后不会再切过去', (await T.body()).includes('第一条'), await T.body());
  },

  '5. 快满 4 秒时用户又开口': async () => {
    const second = await T.holdSecond();
    T.delta(second, '**第二条回答**');
    await T.wait(3650);
    await T.speak(1200);
    T.check('重新开口就不切', (await T.body()).includes('第一条'), await T.body());
  },

  '6. 转写恢复后收起错误提示': async () => {
    await T.listen();
    const [a, b] = [T.segment('them'), T.segment('them')];
    a.fail('转写失败：网络断开了');
    await T.wait(30);
    T.check('失败时显示原因', T.status() === '转写失败：网络断开了', T.status());
    b.ok('我们先看看背景');
    await T.wait(30);
    T.check('后面转写成功就收起', T.status() === '', T.status());

    T.segment('them').fail('转写失败：网络断开了');
    await T.wait(30);
    T.caps.me.opts.onEnded('me');
    await T.say('them', '接着说背景');
    T.check('别的提示不受影响', T.status() === '麦克风采集中断了', T.status());
  },

  '7. 重试失败行时的自动回答': async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    await T.wait(1200);
    T.delta(T.lastAsk(), '**第一条回答**');
    T.done(T.lastAsk());
    const retry = async (text) => {
      document.querySelector('[data-retry]').click();
      T.transcribes[T.transcribes.length - 1].ok(text);
      await T.wait(1300);
    };
    T.segment('them').fail('转写失败：网络断开了');
    await T.wait(30);
    await retry('你们之前做过什么？');
    T.check('监听中、刚说的那句：重试后自动回答', T.asks.length === 2, { asks: T.asks.length });
    T.delta(T.lastAsk(), '**第二条回答**');
    T.done(T.lastAsk());

    T.segment('them').fail('转写失败：网络断开了');
    await T.wait(30);
    const now = Date.now;
    Date.now = () => now() + 120000; // 两分钟后才重试
    await retry('团队有多少人？');
    Date.now = now;
    T.check('隔了很久再重试：不自动回答', T.asks.length === 2, { asks: T.asks.length });

    T.segment('them').fail('转写失败：网络断开了');
    await T.wait(30);
    document.getElementById('btnListen').click();
    await retry('售后怎么安排？');
    T.check('停止监听后重试：只补转写，不换掉当前回答', T.asks.length === 2 && (await T.body()).includes('第二条'), { asks: T.asks.length });
  },

  '8. 改完设置马上点测试': async () => {
    await T.listen();
    T.setSlider('pauseMs', 1200);
    T.setSlider('vadSensitivity', 0.8);
    document.getElementById('btnTestDeepseek').click();
    await T.wait(600);
    const calls = JSON.stringify(T.caps.them.calls);
    T.check('当前监听立即用上新的停顿和灵敏度', calls.includes('["pause",1200]') && calls.includes('["sensitivity",0.8]'), calls);
  },

  '记录：清空时还没转写完的话、没生成完的回答': async () => {
    await T.listen();
    await T.say('them', '你们的报价是多少？');
    await T.wait(1200);
    const answer = T.lastAsk();
    T.delta(answer, '**报价');
    const late = T.segment('them');
    document.getElementById('btnClear').click();
    late.ok('最好这周给我');
    T.done(answer);
    await T.wait(50);
    const old = T.saves[T.saves.length - 1];
    T.check('都补进清空前那一场', old.lines.length === 2 && old.lines[1].text === '最好这周给我' && old.answers.length === 1, old);
    T.check('清空后界面上不再出现', !document.getElementById('transcriptBody').textContent.includes('这周'));
    await T.say('them', '下一个议题开始了');
    await T.wait(2300);
    const next = T.saves[T.saves.length - 1];
    T.check('之后的话另存一场', next.id !== old.id && next.lines.length === 1, next);
  },

  '记录：关掉保存期间说的话': async () => {
    const box = document.getElementById('settingsForm').elements.saveSessions;
    await T.listen();
    box.click();
    await T.wait(600);
    await T.say('them', '这段内容不要留下来');
    await T.wait(2300);
    T.check('关着的时候不保存', T.saves.length === 0, T.saves);
    box.click();
    await T.wait(600);
    await T.say('them', '这段内容可以留下来');
    await T.wait(2300);
    T.check('重新打开后只存之后的话', T.saves.length > 0 && !JSON.stringify(T.saves).includes('不要留'), T.saves);
  },

  '记录：关着保存时清空，再打开保存，回答和转写才回来': async () => {
    const box = document.getElementById('settingsForm').elements.saveSessions;
    box.click();
    await T.listen();
    await T.say('them', '关着时说的，不要留，可以吗？');
    await T.wait(1200);
    const answer = T.lastAsk();
    T.delta(answer, '**不要留的回答**');
    const late = T.segment('them');
    document.getElementById('btnClear').click();
    await T.wait(100);
    box.click();
    await T.wait(500);
    T.done(answer);
    late.ok('最后一句也不要留');
    await T.wait(300);
    T.check('清空掉的那场不会补存', !JSON.stringify(T.saves).includes('不要留'), T.saves);
  },

  '记录：删除的确认不带到另一条': async () => {
    const removed = [];
    const rec = (id) => ({ id, title: id, startedAt: 1, lines: [], answers: [] });
    window.qc.listSessions = async () => ['甲', '乙'].map((id) => ({ id, title: id, startedAt: 1, lineCount: 0, answerCount: 0 }));
    window.qc.getSession = async (id) => rec(id);
    window.qc.removeSession = async (id) => void removed.push(id);
    const open = async (id) => {
      document.querySelector('.tab[data-tab=history]').click();
      await T.wait(50);
      document.querySelector(`[data-session="${id}"]`).click();
      await T.wait(50);
    };
    const btn = document.getElementById('btnSessionRemove');
    await open('甲');
    btn.click();
    await open('乙');
    btn.click();
    await T.wait(50);
    T.check('在甲点了删除，到乙要重新确认', removed.length === 0 && btn.textContent.includes('确认'), removed);
    btn.click();
    await T.wait(50);
    T.check('确认后删的是乙', removed.join() === '乙', removed);
  },

  '跟随：离开提词页或隐藏窗口就停止采集': async () => {
    const $ = (id) => document.getElementById(id);
    let shortcut;
    const caps = [];
    window.QCAudio.StreamCapture = class extends window.QCAudio.StreamCapture {
      constructor(opts) {
        super(opts);
        caps.push(this);
      }
      stop() {
        this.stopped = true;
      }
      tail() {
        return new Float32Array(16000);
      }
    };
    shortcut = window.__qcShortcut;
    const start = async () => {
      document.querySelector('.tab[data-tab=prompter]').click();
      $('btnPrompterPlay').click();
      await T.wait(100);
      return caps[caps.length - 1];
    };
    document.querySelector('.tab[data-tab=prompter]').click();
    $('prompterEdit').value = '各位好，今天介绍一下新用户留存方案，先说现状。\n'.repeat(60);
    $('prompterEdit').dispatchEvent(new Event('input', { bubbles: true }));
    $('prompterFollow').click();
    await T.wait(50);
    const first = await start();
    T.check('跟随中在采集', first && !first.stopped, caps.length);
    document.querySelector('.tab[data-tab=assist]').click();
    const sent = T.transcribes.length;
    await T.wait(1800);
    T.check('切到助手页就停，不再上传，并有提示', first && first.stopped && T.transcribes.length === sent && T.status().includes('跟随'), [T.transcribes.length - sent, T.status()]);
    const second = await start();
    shortcut('windowHidden');
    T.check('隐藏窗口也停', second !== first && second.stopped, caps.length);
    shortcut('prompterPlayHidden');
    await T.wait(100);
    T.check('窗口隐藏时按快捷键不会开始采集，并留下提示', caps.length === 2 && T.status().includes('先显示窗口'), [caps.length, T.status()]);
    shortcut('prompterPlay');
    await T.wait(100);
    T.check('显示后再按就能开始，提示收起', caps.length === 3 && !caps[2].stopped && !T.status(), [caps.length, T.status()]);
    $('btnPrompterPlay').click();
    $('prompterFollow').click();
    shortcut('prompterPlayHidden');
    T.check('匀速滚动不上传声音，隐藏时照常能用', caps.length === 3 && $('btnPrompterPlay').textContent === '暂停', $('btnPrompterPlay').textContent);
  },

  '提前转写只用于对方': async () => {
    await T.listen();
    T.check('对方开着，自己的麦克风关着', T.caps.them.opts.earlyMs > 0 && !T.caps.me.opts.earlyMs, [T.caps.them.opts.earlyMs, T.caps.me.opts.earlyMs]);
  },

  '记录：说完马上重新打开保存': async () => {
    const box = document.getElementById('settingsForm').elements.saveSessions;
    await T.listen();
    box.click();
    await T.wait(600);
    await T.say('them', '这段内容不要留下来');
    await T.wait(1800); // 自动保存排在 2 秒，正好落在设置还没存完的时候
    box.click();
    await T.wait(800);
    T.check('关着时说的话不会趁机存进去', T.saves.length === 0, T.saves);
  },

  '监听中切换转写服务': async () => {
    const select = document.getElementById('settingsForm').elements.asrProvider;
    const choose = async (v) => {
      select.value = v;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await T.wait(600);
    };
    await T.listen();
    await choose('realtime');
    await T.say('them', '切换之后还能听到吗');
    T.check('声音仍交给开始监听时选的那家', T.transcribes.at(-1).provider === 'deepseek', T.transcribes.map((t) => t.provider));
    T.check('这次监听照旧转写，并提示要重新开始', document.getElementById('transcriptBody').textContent.includes('还能听到') && T.status().includes('重新开始监听'), T.status());
    document.getElementById('btnListen').click();
    await T.listen();
    T.check('重新开始后换成实时转写', T.streams.length === 2, T.streams);

    const [id] = T.streams.map((who, i) => (who === 'them' ? i + 1 : 0)).filter(Boolean);
    T.caps.them.opts.onAudio(new Float32Array(1600));
    T.sendAsr({ id, who: 'them', type: 'text', text: '最后半', final: false, beginMs: 0, endMs: 500 });
    document.getElementById('btnListen').click();
    await T.listen();
    T.sendAsr({ id, who: 'them', type: 'text', text: '最后半句话说完了', final: true, beginMs: 0, endMs: 900 });
    T.sendAsr({ id, who: 'them', type: 'closed' });
    await T.wait(30);
    T.check('停止后马上重新开始，上一次的最后一句也收得到', T.stopped.includes(id) && document.getElementById('transcriptBody').textContent.includes('最后半句话说完了') && !document.querySelector('.line.pending'));
  },

  '实时转写卡住后重连': async () => {
    const select = document.getElementById('settingsForm').elements.asrProvider;
    select.value = 'realtime';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await T.wait(500);
    await T.listen();
    const last = () => T.streams.lastIndexOf('them') + 1;
    // 送 100 毫秒声音，第一个采样当标记
    const chunk = async (tag) => {
      const a = new Float32Array(1600);
      a[0] = tag;
      T.caps.them.opts.onAudio(a);
      await T.wait(100);
    };
    const tags = (id) => T.pushed.filter((p) => p.id === id).map((p) => p.tag);
    const lines = () => [...document.querySelectorAll('.line.them .txt')].map((e) => e.textContent);
    const first = last();
    T.sendAsr({ id: first, who: 'them', type: 'started' });
    T.caps.them.speaking = true;
    await chunk(1);
    await chunk(2);
    T.sendAsr({ id: first, who: 'them', type: 'text', text: '第一句说完了', final: true, beginMs: 0, endMs: 130 });
    await chunk(3);
    T.sendAsr({ id: first, who: 'them', type: 'text', text: '第二句说', final: false, beginMs: 140, endMs: 0 });
    T.check('把有没有人在说话告诉主进程', T.pushed.every((p) => p.voiced === true), T.pushed);
    T.sendAsr({ id: first, who: 'them', type: 'error', message: '实时转写没有回应', stalled: true });
    T.sendAsr({ id: first, who: 'them', type: 'closed' });
    T.check('提示没有回应、正在重连，半句话先留着', /没有回应，正在重连/.test(T.status()) && lines().join() === '第一句说完了,第二句说', [T.status(), lines()]);
    await chunk(4);
    await T.wait(1100);
    const second = last();
    T.check('自动重连，只补传没转完的和断线期间的声音', second !== first && tags(second).join() === '3,4', tags(second));
    T.check('重连后先不判断卡死，免得放音乐时反复重连', T.streamOpts[second - 1].watch === false && T.streamOpts[first - 1].watch === true, T.streamOpts);
    T.sendAsr({ id: second, who: 'them', type: 'started' });
    T.check('一连上提示就收起，不用等人说话', !T.status(), T.status());
    T.sendAsr({ id: second, who: 'them', type: 'text', text: '第二句说完整了', final: true, beginMs: 0, endMs: 190 });
    T.check('补上的文字接在原来那半句里，不重复', lines().join() === '第一句说完了,第二句说完整了', lines());

    T.sendAsr({ id: second, who: 'them', type: 'text', text: '第三句', final: false, beginMs: 300, endMs: 0 });
    T.sendAsr({ id: second, who: 'them', type: 'closed' });
    document.getElementById('btnListen').click();
    await T.wait(1300);
    T.check('重连途中停止监听：不再重连，提示收起，半句话保留', last() === second && !T.status() && lines().at(-1) === '第三句' && !document.querySelector('.line.pending'), [T.streams, T.status(), lines()]);
  },

  '实时转写反复断线': async () => {
    const select = document.getElementById('settingsForm').elements.asrProvider;
    select.value = 'realtime';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await T.wait(500);
    await T.listen();
    const last = () => T.streams.lastIndexOf('them') + 1;
    const lines = () => [...document.querySelectorAll('.line.them .txt')].map((e) => e.textContent);
    T.caps.them.opts.onAudio(new Float32Array(1600));
    // 每条连接都只来得及出半句就断
    for (let i = 0; i <= 5; i++) {
      const id = last();
      T.sendAsr({ id, who: 'them', type: 'started' });
      T.sendAsr({ id, who: 'them', type: 'text', text: '说到一半', final: false, beginMs: 0, endMs: 0 });
      T.sendAsr({ id, who: 'them', type: 'closed' });
      if (i < 5) await T.wait(1000 * (i + 1) + 150);
    }
    const total = T.streams.length;
    await T.wait(1500);
    T.check('补传出来的半句不算恢复，重连 5 次后停下', T.streams.length === total && T.status().includes('已停止重试'), [T.streams, T.status()]);
    T.check('只留一行，内容还在', lines().join() === '说到一半' && !document.querySelector('.line.pending'), lines());
  },

  '重连后没听出内容': async () => {
    const select = document.getElementById('settingsForm').elements.asrProvider;
    select.value = 'realtime';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await T.wait(500);
    await T.listen();
    const last = () => T.streams.lastIndexOf('them') + 1;
    const first = last();
    T.caps.them.opts.onAudio(new Float32Array(1600));
    T.sendAsr({ id: first, who: 'them', type: 'text', text: '已经出来的半句', final: false, beginMs: 0, endMs: 0 });
    T.sendAsr({ id: first, who: 'them', type: 'closed' });
    await T.wait(1150);
    T.sendAsr({ id: last(), who: 'them', type: 'text', text: '', final: true, beginMs: 0, endMs: 100 });
    const el = document.querySelector('.line.them:not(.pending) .txt');
    T.check('断线前的半句不会消失', last() !== first && el && el.textContent === '已经出来的半句', document.getElementById('transcriptBody').textContent);
  },

  '跟随时实时转写没有回应': async () => {
    const $ = (id) => document.getElementById(id);
    const select = $('settingsForm').elements.asrProvider;
    select.value = 'realtime';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('.tab[data-tab=prompter]').click();
    $('prompterEdit').value = '各位好，今天介绍一下新用户留存方案。';
    $('prompterFollow').click();
    $('btnPrompterPlay').click();
    await T.wait(100);
    T.sendAsr({ id: 1, who: 'follow', type: 'error', message: '实时转写没有回应', stalled: true });
    T.sendAsr({ id: 1, who: 'follow', type: 'closed' });
    await T.wait(50);
    T.check('换条连接接着跟，不中途停下', T.streams.join() === 'follow,follow' && T.streamOpts[1].watch === false && $('btnPrompterPlay').textContent === '暂停', [T.streams, T.streamOpts]);
    T.sendAsr({ id: 2, who: 'follow', type: 'error', message: '实时转写连接断开了' });
    T.check('真的断了才停下并说明原因', $('btnPrompterPlay').textContent !== '暂停' && T.status().includes('断开'), T.status());
  },

  '对方还在说话时截图提问': async () => {
    await T.listen();
    T.segment('them');
    document.getElementById('btnShot').click();
    await T.wait(50);
    T.check('不等转写，马上截图', T.asks.length === 1 && T.lastAsk().shot === true, T.asks);
  },
};

// ---------------------------------------------------------------------------
// 主进程：每个用例一个隐藏窗口，同时跑
// ---------------------------------------------------------------------------

function runCases() {
  const fs = require('fs');
  const os = require('os');
  const { app, BrowserWindow } = require('electron');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-e2e-answers-'));
  app.setPath('userData', userData);
  if (app.dock) app.dock.hide();
  app.on('window-all-closed', () => {});
  app.on('quit', () => fs.rmSync(userData, { recursive: true, force: true }));

  const runCase = async ([name, fn]) => {
    const errors = [];
    const win = new BrowserWindow({
      show: false,
      width: 440,
      height: 640,
      webPreferences: { preload: __filename, contextIsolation: false, sandbox: false, offscreen: true, backgroundThrottling: false },
    });
    win.webContents.on('console-message', (e) => {
      if (e.level === 'error') errors.push(e.message);
    });
    try {
      await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
      await win.webContents.executeJavaScript('T.wait(200)');
      const run = win.webContents.executeJavaScript(`(${fn.toString()})().then(() => T.checks)`, true);
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('用例超时')), 40000));
      const checks = await Promise.race([run, timeout]);
      if (errors.length) checks.push({ name: '页面没有报错', ok: false, detail: errors });
      return { name, checks };
    } catch (err) {
      return { name, checks: [{ name: '用例跑完', ok: false, detail: [String(err), ...errors] }] };
    } finally {
      win.destroy();
    }
  };

  app
    .whenReady()
    .then(() => Promise.all(Object.entries(CASES).map(runCase)))
    .then((results) => {
      for (const { name, checks } of results) {
        console.log(name);
        for (const c of checks) console.log(`  ${c.ok ? '✔' : '✘'} ${c.name}${c.ok ? '' : `\n      ${JSON.stringify(c.detail)}`}`);
      }
      const all = results.flatMap((r) => r.checks);
      const failed = all.filter((c) => !c.ok).length;
      console.log(`\n${all.length - failed}/${all.length} 通过`);
      app.exit(failed ? 1 : 0);
    })
    .catch((err) => {
      console.error(err);
      app.exit(1);
    });
}
