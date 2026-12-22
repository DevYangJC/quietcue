(function () {
  'use strict';

  const { encodeWav } = window.QCWav;
  const { cleanTranscript, isNoise, isQuestion, isEcho } = window.QCText;
  const { ScriptFollower } = window.QCFollow;
  const { SpeechTracker, shouldHold, switchDelayMs, appendAnswer } = window.QCAnswerPolicy;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);

  let S = {};
  const state = {
    listening: false,
    starting: false,
    listenGen: 0,
    listenSources: null,
    lastManualAt: 0,
    captures: {},
    lines: [],
    transcriptAtBottom: true,
    answers: [],
    answerIdx: -1,
    shownAnswerId: null, // 回答区里现在画的是哪一条
    browsing: false, // 用户手动翻到了旧的一条
    heldNew: false, // 有新回答在后台，还没切过去
    holdTimer: null,
    speech: new SpeechTracker(),
    autoTimer: null,
    lastAutoLineId: null,
    activeTab: 'assist',
    prompterPlaying: false,
    prompterEditing: false,
    shortcutErrors: {},
    session: null, // 当前这场的记录，见 newSession
  };
  let lineSeq = 0;
  const EARLY_MS = 300; // 对方一停顿就先转写，等确认说完时结果多半已经回来了
  const early = {}; // who → { token, result }
  const live = {}; // 实时转写：who → 通道，见 openLive

  const SHORTCUT_LABELS = {
    toggleWindow: '显示 / 隐藏窗口',
    ask: '生成回答',
    listen: '开始 / 停止监听',
    clickThrough: '鼠标穿透',
    scrollUp: '向上滚动',
    scrollDown: '向下滚动',
    prompterPlay: '提词滚动 开 / 停',
    shot: '截图提问',
  };

  // -------------------------------------------------------------------------
  // 工具
  // -------------------------------------------------------------------------

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function clock(ts) {
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function isMac() {
    return S.platform === 'darwin';
  }

  function formatAccel(accel) {
    if (!accel) return '未设置';
    const mac = isMac();
    const map = mac
      ? { CommandOrControl: '⌘', CmdOrCtrl: '⌘', Command: '⌘', Cmd: '⌘', Control: '⌃', Ctrl: '⌃', Shift: '⇧', Alt: '⌥', Option: '⌥', Enter: '↵', Return: '↵', Up: '↑', Down: '↓', Left: '←', Right: '→', Space: '␣' }
      : { CommandOrControl: 'Ctrl', CmdOrCtrl: 'Ctrl', Control: 'Ctrl', Command: 'Win', Shift: 'Shift', Alt: 'Alt', Enter: 'Enter', Return: 'Enter', Up: '↑', Down: '↓', Space: 'Space' };
    return accel
      .split('+')
      .map((k) => map[k] || k)
      .join(mac ? '' : '+');
  }

  function debounce(fn, ms) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  let statusTimer = null;
  function showStatus(msg, kind = 'error') {
    const bar = $('statusbar');
    keepPrompterScroll(() => {
      bar.textContent = msg;
      bar.className = 'statusbar' + (kind === 'info' ? ' info' : '');
      bar.hidden = false;
    });
    clearTimeout(statusTimer);
    if (kind === 'info') statusTimer = setTimeout(hideStatus, 4000);
  }

  function hideStatus() {
    keepPrompterScroll(() => {
      $('statusbar').hidden = true;
    });
  }

  // 只收起指定的那条提示，不影响后来出现的其他提示
  function hideStatusIf(msg) {
    if (msg && $('statusbar').textContent === msg) hideStatus();
  }

  // 提示条会改变提词舞台的高度：同步重排并把滚动位置放回去，正在滚动的讲稿不会跳
  function keepPrompterScroll(change) {
    const view = $('prompterView');
    const top = view.scrollTop;
    change();
    layoutPrompter();
    if (view.scrollTop !== top) view.scrollTop = top;
  }

  // -------------------------------------------------------------------------
  // 外观 / 标签页
  // -------------------------------------------------------------------------

  function applyLook() {
    document.documentElement.style.setProperty('--fs', `${S.fontSize || 15}px`);
    document.documentElement.style.setProperty('--prompter-fs', `${S.prompterFontSize || 28}px`);
    $('unprotectedBadge').hidden = !!S.contentProtection && !S.protectionForced;
    const kbd = $('kbdAsk'); // 出现第一条回答后，这段提示就不在页面里了
    if (kbd) kbd.textContent = formatAccel(S.shortcuts && S.shortcuts.ask);
    $('btnAsk').title = `生成回答（${formatAccel(S.shortcuts && S.shortcuts.ask)}）`;
    $('btnShot').title = `截下当前屏幕一起问 AI（${formatAccel(S.shortcuts && S.shortcuts.shot)}）`;
    $('btnListen').title = `开始 / 停止监听（${formatAccel(S.shortcuts && S.shortcuts.listen)}）`;
    $('btnHide').title = `隐藏窗口（${formatAccel(S.shortcuts && S.shortcuts.toggleWindow)} 再次显示）`;
    $('autoAnswer').checked = !!S.autoAnswer;
  }

  function showTab(tab) {
    if (tab !== 'prompter') leaveFollow();
    state.activeTab = tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
    if (tab === 'settings') {
      refreshPerms();
      refreshMics();
    }
    if (tab === 'prompter') layoutPrompter();
    if (tab === 'history') showHistoryList();
    if (tab === 'assist') restoreAnswerScroll(); // 不在助手页时切换过回答，滚动位置要补上
    else stopSoundCheck();
  }

  function setupTabs() {
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
    $('btnHide').addEventListener('click', () => window.qc.hide());
  }

  // -------------------------------------------------------------------------
  // 监听
  // -------------------------------------------------------------------------

  function updateListenUI() {
    const live = state.listening;
    const sources = Object.keys(state.captures);
    $('statusPill').classList.toggle('live', live);
    $('statusText').textContent = live ? '监听中' : '未监听';
    $('statusPill').title = live ? `正在监听：${sources.map((w) => (w === 'them' ? '系统声音' : '麦克风')).join('、')}` : '未监听';
    $('btnListen').classList.toggle('live', live);
    $('btnListen').classList.toggle('primary', !live);
    $('btnListenText').textContent = live ? '停止监听' : '开始监听';
  }

  function describeMediaError(err, kind) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'AbortError') {
      if (kind === 'screen') {
        return isMac() ? '没有"屏幕与系统录音"权限：请到 设置 → 声音来源 打开权限，授权后重启应用' : '系统拒绝了声音采集';
      }
      return isMac() ? '没有麦克风权限：请到 设置 → 声音来源 打开权限' : '没有麦克风权限（Windows 设置 → 隐私 → 麦克风）';
    }
    if (name === 'NotFoundError') return kind === 'mic' ? '找不到麦克风' : '找不到可用的声音源';
    if (name === 'NotReadableError') return '设备被占用或无法读取';
    return (err && err.message) || String(err);
  }

  // gen：本次监听的代次。开始过程中被停止（或重新开始）后，旧的那次拿到的设备会被立即释放。
  async function addCapture(who, stream, gen) {
    const cap = new window.QCAudio.StreamCapture({
      who,
      stream,
      sensitivity: S.vadSensitivity,
      maxSilenceMs: S.pauseMs,
      earlyMs: who === 'them' && !listeningRealtime() ? EARLY_MS : 0, // 只为了更快回答对方，自己的话不用提前传
      onEarly,
      onAudio: (samples) => pushLive(who, samples),
      onSegment,
      onLevel,
      onEnded: (w) => {
        if (state.captures[w] !== cap) return;
        cap.stop();
        delete state.captures[w];
        closeLive(w);
        showStatus(`${w === 'them' ? '系统声音' : '麦克风'}采集中断了`, 'error');
        if (!Object.keys(state.captures).length) stopListening();
        else updateListenUI();
      },
    });
    await cap.start(); // 失败时内部会释放 stream
    if (gen !== state.listenGen) {
      cap.stop();
      return false;
    }
    if (state.captures[who]) state.captures[who].stop();
    state.captures[who] = cap;
    if (listeningRealtime()) openLive(who);
    return true;
  }

  // 转写和回答还缺哪些 Key，返回 [{ name: 设置项, label }]
  function missingKeys() {
    const has = (k) => Boolean(String(S[k] || '').trim());
    const out = [];
    if (!has('deepseekKey')) out.push({ name: 'deepseekKey', label: 'DeepSeek API Key' });
    if (S.asrProvider === 'openai' && !has('asrKey')) out.push({ name: 'asrKey', label: '转写服务 API Key' });
    if (isRealtime() && !has('rtUrl')) out.push({ name: 'rtUrl', label: '实时转写接口地址' });
    if (isRealtime() && !has('rtKey')) out.push({ name: 'rtKey', label: '实时转写 API Key' });
    return out;
  }

  let keyNotice = '';
  function askForKeys(missing) {
    keyNotice = `还没填 ${missing.map((m) => m.label).join('和')}，填好后再开始监听`;
    showTab('settings');
    const input = form().elements[missing[0].name];
    input.scrollIntoView({ block: 'center' });
    input.focus({ preventScroll: true });
    showStatus(keyNotice, 'error');
  }

  // 监听中改这些不会马上生效，要重新开始监听
  function listenSettings() {
    const { captureMic, captureSystem, micDeviceId, asrProvider } = S;
    return { captureMic, captureSystem, micDeviceId, asrProvider };
  }

  const listeningRealtime = () => state.listenSources.asrProvider === 'realtime';

  async function startListening() {
    if (state.listening || state.starting) return;
    if (blockedByOnboard()) return;
    const missing = missingKeys();
    if (missing.length) return askForKeys(missing);
    closeOnboard();
    if (idleTooLong()) endSession();
    if (!S.captureSystem && !S.captureMic) {
      showStatus('设置里两种声音来源都关掉了', 'error');
      return;
    }
    const gen = ++state.listenGen;
    const stale = () => gen !== state.listenGen;
    state.starting = true;
    state.listening = true;
    state.listenSources = listenSettings();
    updateListenUI();
    const errors = [];
    const notes = [];

    if (S.captureSystem) {
      try {
        const stream = await window.QCAudio.openSystemAudio();
        if (stale()) return window.QCAudio.stopTracks(stream);
        await addCapture('them', stream, gen);
      } catch (err) {
        if (stale()) return;
        errors.push('系统声音：' + describeMediaError(err, 'screen'));
      }
    }
    if (S.captureMic) {
      try {
        if (isMac()) {
          const ok = await window.qc.askMic();
          if (stale()) return;
          if (!ok) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
        }
        const { stream, fellBack } = await window.QCAudio.openMic(S.micDeviceId);
        if (stale()) return window.QCAudio.stopTracks(stream);
        await addCapture('me', stream, gen);
        if (fellBack) notes.push('之前选的麦克风不在了，已改用系统默认麦克风');
      } catch (err) {
        if (stale()) return;
        errors.push('麦克风：' + describeMediaError(err, 'mic'));
      }
    }
    if (stale()) return;

    state.starting = false;
    if (!Object.keys(state.captures).length) state.listening = false;
    updateListenUI();
    if (errors.length) showStatus(errors.join('；'), 'error');
    else if (notes.length) showStatus(notes.join('；'), 'info');
    else hideStatus();
    refreshPerms();
    if (state.captures.them) setTimeout(() => checkSilentSystem(gen), 15000);
  }

  // 对方声道开了 15 秒一点声音都没有，多半是采错了设备或没权限
  function checkSilentSystem(gen) {
    const cap = state.captures.them;
    if (gen !== state.listenGen || !cap || cap.peakLevel > 0.002) return;
    showStatus(
      isMac()
        ? '对方声道一直没有声音。如果对方已经在说话，请检查"屏幕与系统录音"权限（授权后要重启应用）。'
        : '对方声道一直没有声音。系统声音只采集 Windows 的"默认播放设备"，请确认会议软件的扬声器和系统默认输出是同一个设备。',
      'info'
    );
  }

  function stopListening() {
    state.listenGen++;
    state.starting = false;
    for (const cap of Object.values(state.captures)) cap.stop();
    state.captures = {};
    for (const who of Object.keys(live)) closeLive(who);
    state.listening = false;
    clearTimeout(state.autoTimer);
    updateListenUI();
  }

  function toggleListening() {
    if (state.listening || state.starting) stopListening();
    else startListening();
  }

  function onLevel(who, level, thr, speaking) {
    drawMeter($(who === 'them' ? 'meterThem' : 'meterMe'), level, speaking);
    if (who === 'me') {
      const them = state.captures.them;
      state.speech.update({ me: level > thr, them: Boolean(them && them.isSpeaking()), now: Date.now() });
    }
  }

  function drawMeter(el, level, speaking) {
    el.style.width = `${Math.min(100, Math.sqrt(level / 0.2) * 100)}%`;
    el.classList.toggle('speaking', speaking);
  }

  // -------------------------------------------------------------------------
  // 转写
  // -------------------------------------------------------------------------

  function isRealtime() {
    return S.asrProvider === 'realtime';
  }

  // provider：用哪家转写。监听和跟随途中改设置，要到重新开始才换
  const callTranscribe = (wav, provider) =>
    window.qc.transcribe(wav, provider).catch((err) => ({ ok: false, error: String(err && err.message ? err.message : err) }));

  function toWav(samples, sampleRate) {
    return new Uint8Array(encodeWav(samples, sampleRate));
  }

  // 停顿刚开始：先把这句送去转写。对方接着说的话，编号对不上，这个结果就不用了
  function onEarly(who, snap) {
    early[who] = { token: snap.token, result: callTranscribe(toWav(snap.samples, snap.sampleRate), state.listenSources.asrProvider) };
  }

  function onSegment(who, seg) {
    if (listeningRealtime()) return; // 由实时转写断句
    const ahead = early[who];
    delete early[who];
    const line = {
      id: ++lineSeq,
      who,
      ts: Date.now() - (seg.lagMs || 0) - seg.durationMs, // 这句开始说的时间
      durationMs: seg.durationMs,
      text: '',
      pending: true,
      failed: false,
      question: false,
      provider: state.listenSources.asrProvider,
      wav: toWav(seg.samples, seg.sampleRate), // 转写成功后释放，失败时留着重试
    };
    addLine(line);
    transcribeLine(line, ahead && seg.earlyToken && ahead.token === seg.earlyToken ? { result: ahead.result } : {});
  }

  function addLine(line) {
    line.session = state.session;
    line.session.lines.push(line);
    state.lines.push(line);
    // 界面只留最近 400 行，移走的仍在会话记录里；失败的不能再重试了，音频一起放掉
    if (state.lines.length > 400) for (const l of state.lines.splice(0, state.lines.length - 400)) l.wav = null;
  }

  const RETRY_FRESH_MS = 60000; // 重试成功的提问，说完不到这么久才自动回答
  const MAX_FAILED_AUDIO = 20; // 失败的句子只留最近这么多条音频，免得一直断网时占满内存

  let asrError = ''; // 最近一次转写失败的提示

  // result：停顿时已经提前发出的转写请求；retrying：用户点了重试
  async function transcribeLine(line, { result = null, retrying = false } = {}) {
    line.pending = true;
    line.failed = false;
    line.createdAt = Date.now();
    renderTranscript();
    // 重试是用户改好设置后点的，用现在选的；实时转写不能补转整句，仍用原来的
    const provider = retrying && !isRealtime() ? S.asrProvider : line.provider;
    const res = await (result || callTranscribe(line.wav, provider));
    if (res && res.ok) hideStatusIf(asrError); // 转写恢复了
    if (!state.lines.includes(line)) {
      // 等待期间被清空了：界面上不再出现，但仍补进它那一场的记录
      line.wav = null;
      if (res && res.ok) settleCleared(line, res.text);
      return;
    }
    if (!res || !res.ok) {
      line.pending = false;
      line.failed = true;
      line.error = (res && res.error) || '转写失败';
      const kept = state.lines.filter((l) => l.failed && l.wav);
      for (const l of kept.slice(0, -MAX_FAILED_AUDIO)) l.wav = null;
      renderTranscript();
      asrError = line.error;
      showStatus(asrError, 'error');
      return;
    }
    line.wav = null;
    settleLine(line, res.text, retrying);
  }

  function settleCleared(line, text) {
    line.text = cleanTranscript(text);
    const { session } = line;
    const echo = line.who === 'me' && session.lines.some((l) => l.who === 'them' && isReady(l) && isEcho(line, l));
    if (isNoise(line.text) || echo) return;
    line.pending = false;
    saveSession(session);
  }

  // 一句话的文字确定了：过滤、去回声、判断是不是提问
  function settleLine(line, text, retrying = false) {
    line.text = cleanTranscript(text);
    if (isNoise(line.text) || (line.who === 'me' && isEchoOfThem(line))) return removeLine(line);
    line.pending = false;
    line.resolvedAt = Date.now();
    if (line.who === 'them') {
      line.question = isQuestion(line.text);
      dropEchoesOf(line);
    }
    renderTranscript();
    queueSaveSession();
    // 补转写旧的一句时，不要拿它换掉用户正在看的回答
    const stale = retrying && (!state.listening || Date.now() - line.ts - line.durationMs > RETRY_FRESH_MS);
    if (line.question && S.autoAnswer && !stale) scheduleAuto();
  }

  // -------------------------------------------------------------------------
  // 实时转写（边说边出字）
  // -------------------------------------------------------------------------

  const LIVE_RETRIES = 5;

  const REPLAY_MS = 30000; // 断线后最多补传这么久的声音
  const STABLE_MS = 60000; // 连着这么久才断的，重试次数从头算
  const reconnecting = new Set(); // 正在重连的声道
  let reconnectNotice = '';

  // prev：断掉的那条通道，没转完的声音和半句话接着用
  async function openLive(who, prev) {
    const ch = {
      id: null,
      startedAt: 0, // 送给这条连接的第一段声音是什么时候的
      openedAt: 0,
      line: prev ? prev.line : null,
      carried: prev ? prev.line : null, // 从断掉的连接接过来的半句话
      audio: prev ? prev.audio : [], // 还没转成完整句子的声音：{ at, ms, samples }
      retries: prev ? prev.retries + 1 : 0,
      stalled: Boolean(prev && prev.stalled), // 因为没有回应重连过，之后还没收到文字
      closed: false,
      error: '',
    };
    live[who] = ch;
    const res = await window.qc.asrStreamStart(who, { watch: !ch.stalled });
    if (live[who] !== ch) {
      if (res.ok) window.qc.asrStreamStop(res.id);
      return;
    }
    if (!res.ok) return giveUpLive(who, ch, res.error);
    ch.id = res.id;
    if (ch.audio.length) ch.startedAt = ch.audio[0].at;
    for (const a of ch.audio) window.qc.asrStreamPush(ch.id, a.samples, false);
  }

  function giveUpLive(who, ch, message) {
    delete live[who];
    reconnecting.delete(who);
    dropLiveLine(ch);
    showStatus(message, 'error');
  }

  // 后面不会再有结果了，半句话就按已经出来的文字算
  function dropLiveLine(ch) {
    if (ch.line) finishLiveLine(ch, ch.line.partial, Date.now());
  }

  function pushLive(who, samples) {
    const ch = live[who];
    if (!ch) return;
    const ms = samples.length / 16;
    const at = Date.now() - ms;
    ch.audio.push({ at, ms, samples });
    while (ch.audio[0].at < at - REPLAY_MS) ch.audio.shift();
    if (!ch.id) return; // 还没连上，连上后一起补传
    if (!ch.startedAt) ch.startedAt = at;
    const cap = state.captures[who];
    window.qc.asrStreamPush(ch.id, samples, Boolean(cap && cap.isSpeaking()));
  }

  const closing = new Map(); // 正在收尾的通道，按编号存：这时可能已经重新开始监听了

  // 停止采集后最后一句还会回来，所以先留着通道，等 closed 再收尾
  function closeLive(who) {
    const ch = live[who];
    if (!ch) return;
    delete live[who];
    reconnecting.delete(who);
    if (!reconnecting.size) hideStatusIf(reconnectNotice);
    if (!ch.id) return dropLiveLine(ch); // 还没连上，openLive 发现换了通道会自己关掉
    ch.closed = true;
    closing.set(ch.id, ch);
    window.qc.asrStreamStop(ch.id);
  }

  function onAsrEvent(ev) {
    if (ev.who === 'follow') return onFollowEvent(ev);
    const ch = closing.get(ev.id) || live[ev.who];
    if (!ch || ch.id !== ev.id) return;
    if (ev.type === 'text') onLiveText(ev.who, ch, ev);
    else if (ev.type === 'started') {
      ch.openedAt = Date.now();
      reconnecting.delete(ev.who);
      if (!reconnecting.size) hideStatusIf(reconnectNotice);
    } else if (ev.type === 'error') {
      ch.error = ev.message;
      if (ev.stalled) ch.stalled = true;
    } else if (ev.type === 'closed') onLiveClosed(ev.who, ch, ev.id);
  }

  function onLiveClosed(who, ch, id) {
    closing.delete(id);
    if (ch.closed || live[who] !== ch) return dropLiveLine(ch);
    ch.id = null;
    if (ch.openedAt && Date.now() - ch.openedAt > STABLE_MS) ch.retries = 0;
    const why = ch.error || '实时转写断开了';
    if (ch.retries >= LIVE_RETRIES) return giveUpLive(who, ch, `${why}。已停止重试，请停止后重新开始监听`);
    reconnecting.add(who);
    reconnectNotice = `${why}，正在重连，刚说的话会补上…`;
    showStatus(reconnectNotice, 'error');
    setTimeout(() => {
      if (live[who] === ch) openLive(who, ch); // 期间停止监听的话，通道已经不在了
    }, 1000 * (ch.retries + 1));
  }

  function onLiveText(who, ch, ev) {
    ch.stalled = false;
    if (!ch.line) {
      if (!ev.text.trim()) return;
      ch.line = { id: ++lineSeq, who, ts: ch.startedAt + ev.beginMs, durationMs: 0, text: '', partial: '', pending: true, failed: false, question: false, wav: null };
      addLine(ch.line);
    }
    // 接过来的半句话，新连接没听出内容时保留原来的文字
    const text = ev.text.trim() || (ch.line === ch.carried ? ch.line.partial : '');
    ch.line.partial = text;
    ch.line.createdAt = Date.now(); // 还在出字，不算"转写太久没回来"
    if (!ev.final) return renderTranscript();
    const endAt = ev.endMs ? ch.startedAt + ev.endMs : Date.now() - S.pauseMs; // 停顿这么久才会断句
    const left = ch.audio.filter((a) => a.at >= endAt); // 转完的不用再补传
    // 转完了一句才算真的恢复。只出半句不算：那可能只是补传的内容，否则会没完没了地重连、重复计费
    if (left.length < ch.audio.length) ch.retries = 0;
    ch.audio = left;
    finishLiveLine(ch, text, endAt);
  }

  function finishLiveLine(ch, text, endAt) {
    const { line } = ch;
    ch.line = null;
    line.durationMs = Math.max(0, endAt - line.ts);
    if (!state.lines.includes(line)) return settleCleared(line, text); // 中途被清空了
    settleLine(line, text);
  }

  function retryLine(id) {
    const line = state.lines.find((l) => l.id === id);
    if (!line || !line.failed || !line.wav) return;
    hideStatusIf(line.error);
    transcribeLine(line, { retrying: true });
  }

  // 有转写结果的行；识别中和失败的不参与回声判断，也不发给 AI
  function isReady(l) {
    return !l.pending && !l.failed && Boolean(l.text);
  }

  function removeLine(line) {
    state.lines = state.lines.filter((l) => l !== line);
    line.session.lines = line.session.lines.filter((l) => l !== line);
    renderTranscript();
  }

  // 外放时麦克风会把对方的声音也收进来，和系统声音那一路对比去重
  function isEchoOfThem(meLine) {
    return state.lines.some((l) => l.who === 'them' && isReady(l) && isEcho(meLine, l));
  }

  function dropEchoesOf(themLine) {
    const keep = (l) => !(l.who === 'me' && isReady(l) && isEcho(l, themLine));
    state.lines = state.lines.filter(keep);
    themLine.session.lines = themLine.session.lines.filter(keep);
  }

  function lineText(l) {
    if (l.pending) return l.partial ? esc(l.partial) : '识别中…';
    if (!l.failed) return esc(l.text);
    if (!l.wav) return '转写失败（音频已清理）';
    return `<button class="retry" data-retry="${l.id}" title="${esc(l.error)}">转写失败，点击重试</button>`;
  }

  function renderTranscript() {
    const body = $('transcriptBody');
    if (!state.lines.length) {
      body.innerHTML = '<div class="empty-hint small">实时转写会显示在这里</div>';
      return;
    }
    body.innerHTML = state.lines
      .map((l) => {
        const cls = ['line', l.who, l.pending ? 'pending' : '', l.question ? 'question' : ''].join(' ');
        return `<div class="${cls}"><span class="t">${clock(l.ts)}</span><span class="who">${l.who === 'them' ? '对方' : '我'}</span><span class="txt">${lineText(l)}</span></div>`;
      })
      .join('');
    if (state.transcriptAtBottom) body.scrollTop = body.scrollHeight;
  }

  function setupTranscript() {
    const body = $('transcriptBody');
    body.addEventListener('scroll', () => {
      if (body.clientHeight) state.transcriptAtBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    });
    // 窗口太矮或在别的标签页时转写区是隐藏的，重新出现时要补滚到底
    new ResizeObserver(() => {
      if (state.transcriptAtBottom) body.scrollTop = body.scrollHeight;
    }).observe(body);
    body.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-retry]');
      if (btn) retryLine(Number(btn.dataset.retry));
    });
    $('btnClear').addEventListener('click', () => {
      endSession();
      state.lines = [];
      state.lastAutoLineId = null;
      renderTranscript();
    });
  }

  const AUTO_DELAY_MS = 400; // 对方问完后等一下，确认没有接着说
  const AUTO_MAX_WAIT_MS = 4000; // 对方声道一直有声音（背景音乐等）时，最多等这么久就直接生成
  const PENDING_STALE_MS = 8000; // 转写超过这么久还没回来就不再等它

  function pendingThemLines() {
    const now = Date.now();
    return state.lines.filter((l) => l.who === 'them' && l.pending && now - l.createdAt < PENDING_STALE_MS);
  }

  function scheduleAuto(delay = AUTO_DELAY_MS) {
    clearTimeout(state.autoTimer);
    state.autoTimer = setTimeout(() => {
      if (!S.autoAnswer) return;
      const q = [...state.lines].reverse().find((l) => l.who === 'them' && l.question && !l.pending);
      if (!q || q.id === state.lastAutoLineId) return;
      if (q.resolvedAt <= state.lastManualAt) return; // 手动生成时已经包含了这句
      const them = state.captures.them;
      const busy = (them && them.isSpeaking()) || pendingThemLines().length > 0;
      if (busy && Date.now() - q.resolvedAt < AUTO_MAX_WAIT_MS) return scheduleAuto(500);
      // 手动那条还在等转写、请求没发出去：等它发出去再看这句是不是已经包含在里面
      if (state.answers.some((a) => isManualBusy(a) && !a.sent)) return scheduleAuto(500);
      // 手动那条和正在念的那条都还在生成，先等其中一条结束，不丢掉这个提问
      if (planAnswer('auto').kept.length > 1) return scheduleAuto(500);
      state.lastAutoLineId = q.id;
      ask({ trigger: 'auto' });
    }, delay);
  }

  function isActive(a) {
    return a && ['waiting', 'thinking', 'streaming'].includes(a.status);
  }

  async function waitForPendingThem(maxMs) {
    const until = Date.now() + maxMs;
    while (pendingThemLines().length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  // -------------------------------------------------------------------------
  // AI 回答
  // -------------------------------------------------------------------------

  // 用户手动发起（按钮、快捷键、输入框）、还没生成完的回答
  function isManualBusy(a) {
    return isActive(a) && a.trigger !== 'auto';
  }

  // 从什么时候开始算"安静"：用户最后说话的时间；手动的回答刚生成完也留同样久，免得一写完就被换掉
  function quietSince(shown) {
    const endedAt = shown && shown.trigger !== 'auto' && shown.text && shown.endedAt;
    return Math.max(state.speech.lastSpokeAt, endedAt || 0);
  }

  // 新回答要不要先放后台（hold），以及哪些进行中的回答要让它继续（kept）：
  // 自动回答不打断用户手动发起的，暂存时也不打断正在看的那条
  function planAnswer(trigger) {
    const shown = state.answers[state.answerIdx];
    const hold = shouldHold({
      trigger,
      manualBusy: isManualBusy(shown),
      hasText: Boolean(shown && shown.text),
      browsing: state.browsing,
      lastSpokeAt: quietSince(shown),
      now: Date.now(),
    });
    const kept = trigger === 'auto' ? state.answers.filter((a) => isManualBusy(a) || (hold && a === shown && isActive(a))) : [];
    return { hold, kept };
  }

  async function ask({ trigger = 'manual', extra = '', shot = false } = {}) {
    // 手动生成针对的就是对方最近的话，不用再自动回答一次；输入框问的是另一件事，对方的提问照常自动回答
    if (trigger === 'manual') {
      clearTimeout(state.autoTimer);
      state.lastManualAt = Date.now();
    }
    const hasContent = state.lines.some((l) => isReady(l) || l.pending);
    if (!hasContent && !extra && !shot) {
      showStatus('还没有对话内容：先开始监听，或在下方输入问题', 'info');
      return;
    }
    const { hold, kept } = planAnswer(trigger); // kept 最多一条，所以最多同时生成两条
    for (const a of state.answers) if (isActive(a) && !kept.includes(a)) cancelAnswer(a);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const answer = { id, text: '', status: 'waiting', ts: Date.now(), trigger, question: extra, scrollTop: 0 };
    answer.session = state.session;
    answer.session.answers.push(answer);
    Object.assign(state, appendAnswer(state.answers, state.answerIdx, answer, hold));
    if (hold) {
      state.heldNew = true;
      renderAnswerNav();
    } else {
      showAnswer(state.answers.length - 1);
    }

    // 手动生成时，对方那句可能还在转写，稍等一下（最多 3 秒）
    if (trigger === 'manual') {
      await waitForPendingThem(3000);
      state.lastManualAt = Date.now();
      if (!isActive(answer)) return; // 等待期间被取消，或又发起了新的
    }
    const transcript = state.lines
      .filter(isReady)
      .slice(-80)
      .map(({ who, ts, text }) => ({ who, ts, text }));
    if (!transcript.length && !extra && !shot) {
      answer.status = 'error';
      answer.error = '还没有转写出内容';
      refreshAnswer(answer);
      return;
    }
    if (shot && !extra) {
      answer.question = '截图';
      refreshAnswer(answer);
    } else if (!extra) {
      const lastThem = [...transcript].reverse().find((l) => l.who === 'them');
      answer.question = (lastThem && lastThem.text) || '';
      refreshAnswer(answer);
    }
    answer.sent = true;
    await window.qc.ask({ id, transcript, extra, shot, keepId: kept.length ? kept[0].id : undefined });
  }

  function cancelAnswer(a) {
    window.qc.cancelAsk(a.id);
    // 还没出字的直接标记：请求可能还没发出去，等不到主进程的取消事件
    if (a.status === 'waiting') a.status = 'cancelled';
  }

  // 切到某一条；byUser 表示用户自己翻的，翻到旧的就停在那里，直到他翻回最新
  function showAnswer(idx, byUser = false) {
    state.answerIdx = idx;
    if (idx === state.answers.length - 1) {
      state.browsing = false;
      state.heldNew = false;
      clearTimeout(state.holdTimer);
    } else if (byUser) {
      state.browsing = true;
    }
    renderAnswer();
  }

  // 后台有新回答时，看现在能不能切过去。回答有进展、或到了该再判断的时间就调用一次
  function trySwitchToNew() {
    clearTimeout(state.holdTimer);
    if (!state.heldNew) return;
    const last = state.answers.length - 1;
    const next = state.answers[last];
    const shown = state.answers[state.answerIdx];
    const delay = switchDelayMs({
      manualBusy: isManualBusy(shown),
      browsing: state.browsing,
      nextReady: Boolean(next.text) && ['streaming', 'done'].includes(next.status),
      lastSpokeAt: quietSince(shown),
      lastVoicedAt: state.speech.lastVoicedAt,
      now: Date.now(),
    });
    if (delay === 0) showAnswer(last);
    else if (delay !== Infinity) state.holdTimer = setTimeout(trySwitchToNew, delay);
  }

  // 内容变了的那条正显示着就重画，否则只更新翻页和提示
  function refreshAnswer(a) {
    if (state.answers[state.answerIdx] === a) renderAnswer();
    else renderAnswerNav();
    trySwitchToNew();
  }

  let renderQueued = false;
  function queueRenderAnswer() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderAnswer();
    });
  }

  function onAiEvent(ev) {
    const a = state.answers.find((x) => x.id === ev.id);
    if (!isActive(a)) return;
    switch (ev.type) {
      case 'delta':
        a.text += ev.text;
        a.status = 'streaming';
        break;
      case 'thinking':
        if (a.status === 'waiting') a.status = 'thinking';
        break;
      case 'done':
        a.status = 'done';
        a.truncated = Boolean(ev.truncated);
        break;
      case 'cancelled':
        a.status = a.text ? 'interrupted' : 'cancelled';
        break;
      case 'error':
        a.status = 'error';
        a.error = ev.message;
        break;
      default:
        return;
    }
    if (!isActive(a)) {
      a.endedAt = Date.now();
      if (a.session === state.session) queueSaveSession();
      else saveSession(a.session); // 生成期间已经清空或换了一场
    }
    if (state.answers[state.answerIdx] === a) queueRenderAnswer();
    else renderAnswerNav();
    trySwitchToNew();
  }

  function inlineMd(s) {
    return esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  // plain：普通文章（会后总结），第一句不突出显示
  function renderMarkdownLite(text, plain = false) {
    let html = '';
    let inList = false;
    let first = !plain;
    for (const raw of String(text).split('\n')) {
      const line = raw.trim();
      if (!line) {
        if (inList) {
          html += '</ul>';
          inList = false;
        }
        continue;
      }
      const li = line.match(/^(?:[-*•]|\d+[.、)])\s+(.*)$/);
      if (li) {
        if (!inList) {
          html += '<ul>';
          inList = true;
        }
        html += `<li>${inlineMd(li[1])}</li>`;
        first = false;
        continue;
      }
      if (inList) {
        html += '</ul>';
        inList = false;
      }
      const h = line.match(/^#{1,6}\s+(.*)$/);
      const content = h ? `<b>${inlineMd(h[1])}</b>` : inlineMd(line);
      const cls = first ? 'core' : /^(可以反问|反问)[:：]/.test(line) ? 'ask-back' : '';
      html += `<p${cls ? ` class="${cls}"` : ''}>${content}</p>`;
      first = false;
    }
    if (inList) html += '</ul>';
    return html;
  }

  function renderAnswerNav() {
    const n = state.answers.length;
    $('answerIndex').textContent = n ? `${state.answerIdx + 1}/${n}` : '';
    $('btnPrev').disabled = state.answerIdx <= 0;
    $('btnNext').disabled = state.answerIdx >= n - 1;
    $('btnCopy').disabled = !(n && state.answers[state.answerIdx].text);
    renderNewAnswerTip();
  }

  // 新回答在后台时的提示，点击切过去
  function renderNewAnswerTip() {
    const btn = $('btnNewAnswer');
    const a = state.answers[state.answers.length - 1];
    btn.hidden = !state.heldNew || !a || a.status === 'cancelled';
    if (btn.hidden) return;
    const q = a.question ? `：${a.question.slice(0, 16)}${a.question.length > 16 ? '…' : ''}` : '';
    btn.textContent = `${a.status === 'error' ? '新回答出错了' : '有新回答'}${q}`;
  }

  function updateMoreTip() {
    const body = $('answerBody');
    $('btnMore').hidden = !state.shownAnswerId || body.scrollHeight - body.scrollTop - body.clientHeight < 12;
  }

  function restoreAnswerScroll() {
    const a = state.answers[state.answerIdx];
    if (a) $('answerBody').scrollTop = a.scrollTop || 0;
    updateMoreTip();
  }

  function renderAnswer() {
    const body = $('answerBody');
    const a = state.answers[state.answerIdx];
    renderAnswerNav();
    if (!a) {
      $('answerMeta').textContent = '';
      return;
    }
    let html;
    if (a.status === 'waiting') html = '<p class="thinking">正在生成…</p>';
    else if (a.status === 'thinking' && !a.text) html = '<p class="thinking">思考中…</p>';
    else if (a.status === 'cancelled') html = '<p class="thinking">已取消</p>';
    else html = renderMarkdownLite(a.text);
    if (a.status === 'streaming') {
      html = html.replace(/(<\/(?:p|li)>)(<\/ul>)?$/, '<span class="cursor"></span>$1$2');
    }
    if (a.status === 'interrupted') html += '<p class="thinking">（已中断）</p>';
    if (a.status === 'done' && a.truncated) html += '<p class="thinking">（回答太长被截断了）</p>';
    if (a.status === 'error') html += `<p class="error">出错了：${esc(a.error)}</p>`;
    body.innerHTML = html;
    const label = { auto: '自动', manual: '手动', typed: '提问', shot: '截图' }[a.trigger] || '';
    const q = a.question ? `「${a.question.slice(0, 26)}${a.question.length > 26 ? '…' : ''}」` : '';
    $('answerMeta').textContent = `${label} · ${clock(a.ts)} ${q}`;
    // 生成过程中不自动滚动，第一句一直在眼前；换了一条才定位：新的从顶部开始，看过的回到原来的位置
    if (state.shownAnswerId !== a.id) {
      state.shownAnswerId = a.id;
      restoreAnswerScroll();
    }
    updateMoreTip();
  }

  function setupAnswer() {
    const body = $('answerBody');
    body.addEventListener('scroll', () => {
      const a = state.answers[state.answerIdx];
      if (a && a.id === state.shownAnswerId && body.clientHeight) a.scrollTop = body.scrollTop;
      updateMoreTip();
    });
    new ResizeObserver(updateMoreTip).observe(body);
    $('btnMore').addEventListener('click', () => body.scrollBy({ top: body.clientHeight * 0.8, behavior: 'smooth' }));
    $('btnNewAnswer').addEventListener('click', () => showAnswer(state.answers.length - 1));
    $('btnPrev').addEventListener('click', () => {
      if (state.answerIdx > 0) showAnswer(state.answerIdx - 1, true);
    });
    $('btnNext').addEventListener('click', () => {
      if (state.answerIdx < state.answers.length - 1) showAnswer(state.answerIdx + 1, true);
    });
  }

  function setupAssist() {
    $('btnListen').addEventListener('click', toggleListening);
    $('btnAsk').addEventListener('click', () => ask({ trigger: 'manual' }));
    $('btnShot').addEventListener('click', askShot);
    $('autoAnswer').addEventListener('change', async (e) => {
      S = { ...(await window.qc.setSettings({ autoAnswer: e.target.checked })), ...pendingPatch };
      syncFormValue('autoAnswer');
    });
    setupTranscript();
    setupAnswer();
    $('btnCopy').addEventListener('click', async () => {
      const a = state.answers[state.answerIdx];
      if (!a || !a.text) return;
      try {
        await navigator.clipboard.writeText(a.text.replace(/\*\*/g, ''));
        showStatus('已复制', 'info');
      } catch (_) {
        showStatus('复制失败', 'error');
      }
    });
    $('askInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        const v = e.target.value.trim();
        if (!v) return;
        e.target.value = '';
        ask({ trigger: 'typed', extra: v });
      }
    });
    $('statusbar').addEventListener('click', hideStatus);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // 先取消正在看的这条；它已经生成完了，才取消后台那条
      const shown = state.answers[state.answerIdx];
      const a = isActive(shown) ? shown : state.answers.find(isActive);
      if (!a) return;
      cancelAnswer(a);
      if (a !== shown && a === state.answers[state.answers.length - 1]) {
        state.heldNew = false; // 后台那条不要了，提示也收起
        clearTimeout(state.holdTimer);
      }
      refreshAnswer(a);
    });
    setupDragDrop();
  }

  // 截下鼠标所在的屏幕一起问；输入框里有字就当作问题
  function askShot() {
    if (blockedByOnboard()) return;
    const input = $('askInput');
    const extra = input.value.trim();
    input.value = '';
    ask({ trigger: 'shot', extra, shot: true }); // 不等转写，马上截
  }

  // 拖文件进窗口：在设置页拖进来的算背景资料，其他页面拖进来的第一个文件当提词稿；
  // 其他拖放（非文件）一律拦下，避免页面被导航走
  function setupDragDrop() {
    let dropTimer = null;
    document.addEventListener('dragover', (e) => {
      e.preventDefault();
      const isFile = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
      if (isFile && state.activeTab === 'settings') {
        $('contextInput').classList.add('drop');
        clearTimeout(dropTimer);
        dropTimer = setTimeout(() => $('contextInput').classList.remove('drop'), 200);
      }
    });
    document.addEventListener('drop', async (e) => {
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) {
        e.preventDefault();
        $('contextInput').classList.remove('drop');
        const list = Array.from(files);
        if (state.activeTab === 'settings') {
          $('contextField').scrollIntoView({ block: 'nearest' });
          setImportResult('正在读取…');
          setProfileBusy(true);
          try {
            reportImport(await extractDropped(list));
          } catch (err) {
            setImportResult([{ text: `导入失败：${(err && err.message) || err}`, kind: 'err' }]);
          } finally {
            setProfileBusy(false);
          }
          return;
        }
        try {
          await loadPrompterFile(list[0]);
        } catch (err) {
          showStatus(`载入讲稿失败：${(err && err.message) || err}`, 'info');
        }
        return;
      }
      const t = e.target;
      const editable = t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT');
      if (!editable) e.preventDefault();
    });
  }

  // 拖到助手页 / 提词页的文件当提词稿；保留连续空行（有人用空行控制停顿）
  async function loadPrompterFile(file) {
    const res = await extractDropped([file], { keepBlankLines: true });
    if (!res.files.length) {
      showStatus(res.errors.length ? res.errors[0].error : '读不了这个文件', 'info');
      return;
    }
    const { name, text } = res.files[0];
    showTab('prompter');
    $('prompterEdit').value = text;
    S.prompterText = text;
    savePrompterText(text);
    setPrompterEditing(false);
    $('prompterView').scrollTop = 0;
    showStatus(`已载入讲稿：${name}`, 'info');
  }

  // -------------------------------------------------------------------------
  // 背景资料导入
  // -------------------------------------------------------------------------

  const CONTEXT_AI_LIMIT = 30000; // 和 lib/prompt.js 里发给 AI 的上限一致
  const CONTEXT_STORE_LIMIT = 200000; // 和主进程保存设置时的上限一致
  const IMPORT_MAX_BYTES = 30 * 1024 * 1024;
  const IMPORT_MAX_FILES = 20;
  // 和 lib/extract.js 的 SUPPORTED_EXTS 一致；其他文件不读内容，只把文件名交给主进程给出提示
  const IMPORT_EXT_RE = /\.(txt|md|markdown|text|csv|docx|pdf)$/i;

  const fmtNum = (n) => Number(n).toLocaleString('en-US');

  function renderContextCount() {
    const el = $('contextCount');
    const n = String(S.context || '').trim().length;
    const over = n > CONTEXT_AI_LIMIT;
    el.textContent = over
      ? `${fmtNum(n)} 字，超出 ${fmtNum(CONTEXT_AI_LIMIT)} 的部分 AI 看不到`
      : `${fmtNum(n)} / ${fmtNum(CONTEXT_AI_LIMIT)} 字`;
    el.classList.toggle('over', over);
  }

  // lines: 字符串，或 [{ text, kind: 'ok' | 'err' }]，每行单独着色
  function setImportResult(lines) {
    const el = $('contextImportResult');
    const list = typeof lines === 'string' ? (lines ? [{ text: lines }] : []) : lines;
    el.innerHTML = list.map((l) => `<span class="${l.kind || ''}">${esc(l.text)}</span>`).join('\n');
  }

  // 拖进来的文件在页面里读成字节，交给主进程提取文字
  async function extractDropped(files, opts) {
    const list = [];
    const errors = [];
    for (const file of files.slice(0, IMPORT_MAX_FILES)) {
      if (!IMPORT_EXT_RE.test(file.name)) {
        list.push({ name: file.name, data: new Uint8Array(0) });
        continue;
      }
      if (file.size > IMPORT_MAX_BYTES) {
        errors.push({ name: file.name, error: '文件超过 30 MB，太大了' });
        continue;
      }
      try {
        list.push({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
      } catch (_) {
        errors.push({ name: file.name, error: '读不了这个文件（文件夹不能直接拖进来）' });
      }
    }
    if (files.length > IMPORT_MAX_FILES) {
      errors.push({ name: '', error: `一次最多导入 ${IMPORT_MAX_FILES} 个文件，其余的没有导入` });
    }
    const res = list.length ? await window.qc.extractFiles(list, opts) : { files: [], errors: [] };
    return { files: res.files || [], errors: [...errors, ...(res.errors || [])] };
  }

  // 接在已有资料后面，每个文件前面标上文件名，方便 AI 区分、也方便自己删改
  function appendContext(files) {
    const box = $('contextInput');
    const before = box.value.trimEnd();
    let text = before;
    for (const f of files) text += `${text ? '\n\n' : ''}【${f.name}】\n${f.text}`;
    const cut = text.length > CONTEXT_STORE_LIMIT;
    if (cut) text = text.slice(0, CONTEXT_STORE_LIMIT);
    box.value = text;
    S.context = text;
    // 导入是一次性动作，立刻保存：不等防抖，也免得还没保存的旧内容晚一步把它盖掉
    delete pendingPatch.context;
    window.qc
      .setSettings({ context: text })
      .then((res) => {
        S = { ...res, ...pendingPatch };
        renderContextCount();
        flashSaved();
      })
      .catch((err) => setImportResult([{ text: `保存失败：${(err && err.message) || err}`, kind: 'err' }]));
    renderContextCount();
    box.scrollTop = box.scrollHeight;
    return { cut, added: text.length - before.length, beforeLen: before.trim().length, total: text.trim().length };
  }

  function reportImport(res) {
    const files = (res && res.files) || [];
    const errors = (res && res.errors) || [];
    const lines = [];
    if (files.length) {
      const r = appendContext(files);
      const names = files.length <= 3 ? files.map((f) => f.name).join('、') : `${files.length} 个文件`;
      lines.push({ text: `已导入 ${names}，共 ${fmtNum(r.added)} 字`, kind: 'ok' });
      if (r.cut) lines.push({ text: `资料超过 ${fmtNum(CONTEXT_STORE_LIMIT)} 字，后面的部分没有保存`, kind: 'err' });
      if (r.beforeLen >= CONTEXT_AI_LIMIT) {
        lines.push({ text: `原有资料已满 ${fmtNum(CONTEXT_AI_LIMIT)} 字，新导入的内容 AI 看不到，请删减前面的内容`, kind: 'err' });
      } else if (r.total > CONTEXT_AI_LIMIT) {
        lines.push({ text: `总字数超过 ${fmtNum(CONTEXT_AI_LIMIT)}，最后约 ${fmtNum(r.total - CONTEXT_AI_LIMIT)} 字 AI 看不到`, kind: 'err' });
      }
    }
    for (const err of errors) lines.push({ text: err.name ? `${err.name}：${err.error}` : err.error, kind: 'err' });
    setImportResult(lines);
  }

  async function importContextFiles() {
    const btn = $('btnImportContext');
    btn.disabled = true;
    setProfileBusy(true); // 读文件期间切换的话会导进另一套
    try {
      const res = await window.qc.pickFiles();
      if (!res || !res.canceled) reportImport(res);
    } catch (err) {
      setImportResult([{ text: `导入失败：${(err && err.message) || err}`, kind: 'err' }]);
    } finally {
      btn.disabled = false;
      setProfileBusy(false);
    }
  }

  // -------------------------------------------------------------------------
  // 提词
  // -------------------------------------------------------------------------

  let prompterPos = 0;
  let prompterLast = 0;

  // 让第一行正好落在引导高亮带上，最后一行也能滚到引导带
  function layoutPrompter() {
    const stage = $('prompterStage');
    const view = $('prompterView');
    const h = stage.clientHeight;
    if (!h) return;
    const fs = Number(S.prompterFontSize) || 28;
    // 提示条出现时舞台从底部变矮：引导带仍按没有提示条时的高度定位，讲稿就不会移动
    const guide = Math.round((h + $('statusbar').offsetHeight) * 0.33);
    stage.style.setProperty('--guide-top', `${guide}px`);
    view.style.paddingTop = `${Math.max(0, Math.round(guide - fs * 0.75))}px`;
    view.style.paddingBottom = `${h - guide}px`;
  }

  function renderPrompter() {
    const view = $('prompterView');
    const text = $('prompterEdit').value;
    follow.follower = null; // 讲稿变了，下次跟随时重新对位置
    markRead(0);
    if (text.trim()) view.textContent = text;
    else view.innerHTML = '<span class="placeholder">点"编辑"粘贴讲稿，然后点"开始滚动"。也可以用滚轮手动翻。</span>';
  }

  function setPrompterEditing(on) {
    state.prompterEditing = on;
    $('prompterEdit').hidden = !on;
    $('prompterView').hidden = on;
    document.querySelector('.guide').hidden = on;
    $('btnPrompterEdit').textContent = on ? '完成' : '编辑';
    if (on) {
      setPrompterPlaying(false);
      $('prompterEdit').focus();
    } else {
      renderPrompter();
    }
  }

  const HIDDEN_FOLLOW_NOTICE = '窗口隐藏时不会开始语音跟随，请先显示窗口再按一次';

  function setPrompterPlaying(on) {
    if (on && state.prompterEditing) setPrompterEditing(false);
    if (on && S.prompterFollow && !canFollow()) return;
    if (on) hideStatusIf(HIDDEN_FOLLOW_NOTICE);
    state.prompterPlaying = on;
    renderPlayButton();
    if (on && S.prompterFollow) startFollow();
    else stopFollow();
    if (on) {
      prompterPos = $('prompterView').scrollTop;
      prompterLast = performance.now();
      requestAnimationFrame(prompterStep);
    }
  }

  function prompterStep(t) {
    if (!state.prompterPlaying) return;
    const view = $('prompterView');
    const dt = Math.min(0.1, (t - prompterLast) / 1000);
    prompterLast = t;
    if (S.prompterFollow) {
      followStep(view, dt);
      requestAnimationFrame(prompterStep);
      return;
    }
    if (Math.abs(view.scrollTop - Math.round(prompterPos)) > 3) prompterPos = view.scrollTop; // 用户手动滚过
    const speed = (Number(S.prompterSpeed) || 30) * ((Number(S.prompterFontSize) || 28) / 28);
    prompterPos += speed * dt;
    view.scrollTop = prompterPos;
    if (view.scrollTop + view.clientHeight >= view.scrollHeight - 1) {
      setPrompterPlaying(false);
      return;
    }
    requestAnimationFrame(prompterStep);
  }

  function renderPlayButton() {
    $('btnPrompterPlay').textContent = state.prompterPlaying ? '暂停' : S.prompterFollow ? '开始跟随' : '开始滚动';
    $('prompterSpeedBox').hidden = !!S.prompterFollow;
    $('prompterFollow').checked = !!S.prompterFollow;
  }

  // -------------------------------------------------------------------------
  // 语音跟随：隔一会儿把最近几秒的麦克风声音转成文字，对到讲稿里的位置再滚过去
  // -------------------------------------------------------------------------

  const FOLLOW_EVERY_MS = 1500;
  const FOLLOW_TAIL_MS = 4000;
  const follow = { gen: 0, provider: '', follower: null, cap: null, streamId: null, timer: null, busy: false, next: null, target: null, holdUntil: 0 };

  function canFollow() {
    if (blockedByOnboard()) return false;
    const missing = missingKeys();
    if (missing.length) {
      askForKeys(missing);
      return false;
    }
    if (!$('prompterEdit').value.trim()) {
      showStatus('还没有讲稿：先点"编辑"粘贴讲稿', 'info');
      return false;
    }
    return true;
  }

  async function startFollow() {
    const gen = ++follow.gen;
    follow.provider = S.asrProvider;
    const stale = () => gen !== follow.gen;
    if (!follow.follower) follow.follower = new ScriptFollower($('prompterEdit').value);
    seekFollow();
    try {
      if (isMac() && !(await window.qc.askMic())) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
      if (stale()) return;
      const { stream } = await window.QCAudio.openMic(S.micDeviceId);
      if (stale()) return window.QCAudio.stopTracks(stream);
      const cap = new window.QCAudio.StreamCapture({
        who: 'follow',
        stream,
        sensitivity: S.vadSensitivity,
        maxSilenceMs: S.pauseMs,
        onAudio: (samples) => follow.streamId && window.qc.asrStreamPush(follow.streamId, samples, cap.isSpeaking()),
        onSegment: (_who, seg) => {
          if (!stale()) heardFollow(seg.samples.slice(-16 * FOLLOW_TAIL_MS), gen);
        },
        onEnded: () => {
          if (stale()) return;
          setPrompterPlaying(false);
          showStatus('麦克风采集中断了，已停止跟随', 'error');
        },
      });
      await cap.start();
      if (stale()) return cap.stop();
      follow.cap = cap;
      if (follow.provider === 'realtime') {
        await openFollowStream(gen);
      } else {
        follow.timer = setInterval(() => {
          const samples = cap.tail(FOLLOW_TAIL_MS);
          if (samples) heardFollow(samples, gen);
        }, FOLLOW_EVERY_MS);
      }
    } catch (err) {
      if (stale()) return;
      setPrompterPlaying(false);
      showStatus('语音跟随：' + describeMediaError(err, 'mic'), 'error');
    }
  }

  async function openFollowStream(gen, opts) {
    const res = await window.qc.asrStreamStart('follow', opts);
    if (gen !== follow.gen) {
      if (res.ok) window.qc.asrStreamStop(res.id);
      return;
    }
    if (!res.ok) throw new Error(res.error);
    follow.streamId = res.id;
  }

  // 看不到讲稿时就别再听了：跟随会一直上传麦克风的声音
  function leaveFollow() {
    if (!state.prompterPlaying || !S.prompterFollow) return;
    setPrompterPlaying(false);
    showStatus('已停止语音跟随，回到提词页可以重新开始', 'info');
  }

  function stopFollow() {
    follow.gen++;
    clearInterval(follow.timer);
    if (follow.streamId) window.qc.asrStreamStop(follow.streamId);
    if (follow.cap) follow.cap.stop();
    Object.assign(follow, { cap: null, streamId: null, timer: null, next: null, target: null });
  }

  // 一次只发一个请求，等待期间只留最新的一段
  async function heardFollow(samples, gen) {
    if (follow.provider === 'realtime') return;
    if (follow.busy) {
      follow.next = samples;
      return;
    }
    follow.busy = true;
    const res = await callTranscribe(toWav(samples, 16000), follow.provider);
    follow.busy = false;
    if (gen !== follow.gen) return;
    if (res.ok) followText(cleanTranscript(res.text));
    else showStatus(`语音跟随：${res.error}`, 'error');
    const { next } = follow;
    follow.next = null;
    if (next) heardFollow(next, gen);
  }

  function onFollowEvent(ev) {
    if (ev.id !== follow.streamId) return;
    if (ev.type === 'text') followText(ev.text);
    else if (ev.type === 'error') {
      if (!ev.stalled) return stopFollowWith(ev.message);
      // 没有回应也可能只是掌声、音乐，换条连接接着跟，不在演讲中途停下
      const { gen } = follow;
      follow.streamId = null;
      showStatus('语音跟随：实时转写没有回应，正在重连…', 'info');
      openFollowStream(gen, { watch: false }).catch((err) => gen === follow.gen && stopFollowWith(err.message));
    }
  }

  function stopFollowWith(message) {
    setPrompterPlaying(false);
    showStatus(`语音跟随：${message}`, 'error');
  }

  function followText(text) {
    if (!follow.follower) {
      // 跟随途中换了讲稿
      follow.follower = new ScriptFollower($('prompterEdit').value);
      seekFollow();
    }
    if (Date.now() < follow.holdUntil || !follow.follower.update(text)) return;
    const at = follow.follower.charIndex();
    markRead(at);
    follow.target = scrollTopOf(at);
    if (follow.follower.done()) setTimeout(() => follow.follower && follow.follower.done() && setPrompterPlaying(false), 1500);
  }

  function guideOffset() {
    return parseFloat($('prompterStage').style.getPropertyValue('--guide-top')) || 0;
  }

  // 让讲稿的第 at 个字落在引导带上，应该滚到哪里
  function scrollTopOf(at) {
    const view = $('prompterView');
    const node = view.firstChild;
    if (!at || !node || node.nodeType !== Node.TEXT_NODE) return 0;
    const range = document.createRange();
    range.setStart(node, Math.min(at, node.length) - 1);
    range.setEnd(node, Math.min(at, node.length));
    const rect = range.getBoundingClientRect();
    return Math.max(0, view.scrollTop + rect.top + rect.height / 2 - view.getBoundingClientRect().top - guideOffset());
  }

  function followStep(view, dt) {
    if (follow.target === null || Date.now() < follow.holdUntil) return;
    const left = follow.target - view.scrollTop;
    if (Math.abs(left) < 1) return;
    prompterPos = Math.abs(view.scrollTop - prompterPos) > 3 ? view.scrollTop : prompterPos;
    prompterPos += left * Math.min(1, dt * 4);
    view.scrollTop = prompterPos;
  }

  // 已经念过的字变暗
  function markRead(at) {
    if (!window.CSS || !CSS.highlights) return;
    const node = $('prompterView').firstChild;
    if (!at || !node || node.nodeType !== Node.TEXT_NODE) {
      CSS.highlights.delete('qc-read');
      return;
    }
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, Math.min(at, node.length));
    CSS.highlights.set('qc-read', new Highlight(range));
  }

  // 从引导带上的那一行接着跟：刚开始时，或用户自己滚过之后
  function seekFollow() {
    if (!follow.follower) return;
    const view = $('prompterView');
    const box = view.getBoundingClientRect();
    const pos = view.scrollTop < 4 ? null : document.caretPositionFromPoint(box.left + parseFloat(getComputedStyle(view).paddingLeft) + 1, box.top + guideOffset());
    const at = pos && pos.offsetNode === view.firstChild ? pos.offset : 0;
    follow.follower.seek(at);
    follow.target = null;
    markRead(at);
  }

  const FOLLOW_HOLD_MS = 800;
  const seekWhenSettled = debounce(() => state.prompterPlaying && S.prompterFollow && seekFollow(), FOLLOW_HOLD_MS);
  function userScrolled() {
    if (!state.prompterPlaying || !S.prompterFollow) return;
    follow.holdUntil = Date.now() + FOLLOW_HOLD_MS;
    seekWhenSettled();
  }

  const savePrompterText = debounce((text) => window.qc.setSettings({ prompterText: text }), 500);
  // 速度和字号合并成一次保存，避免 400ms 内先后改两个时丢掉前一个
  const prompterPrefs = {};
  const flushPrompterPrefs = debounce(() => {
    const patch = { ...prompterPrefs };
    for (const k of Object.keys(prompterPrefs)) delete prompterPrefs[k];
    window.qc.setSettings(patch);
  }, 400);
  function savePrompterPrefs(patch) {
    Object.assign(prompterPrefs, patch);
    flushPrompterPrefs();
  }

  function setupPrompter() {
    $('prompterEdit').value = S.prompterText || '';
    $('prompterSpeed').value = S.prompterSpeed;
    $('prompterFont').value = S.prompterFontSize;
    renderPrompter();
    renderPlayButton();
    $('prompterView').addEventListener('wheel', userScrolled, { passive: true });
    $('prompterFollow').addEventListener('change', (e) => {
      const on = e.target.checked; // 下面的重绘会改开关，先记下来
      hideStatusIf(HIDDEN_FOLLOW_NOTICE);
      setPrompterPlaying(false);
      S.prompterFollow = on;
      window.qc.setSettings({ prompterFollow: on });
      renderPlayButton();
      if (on) showStatus('跟随时会持续把麦克风的声音上传转写，按上传时长计费', 'info');
    });
    $('btnPrompterEdit').addEventListener('click', () => setPrompterEditing(!state.prompterEditing));
    $('btnPrompterPlay').addEventListener('click', () => setPrompterPlaying(!state.prompterPlaying));
    $('btnPrompterTop').addEventListener('click', () => {
      $('prompterView').scrollTop = 0;
      prompterPos = 0;
      seekFollow();
    });
    $('prompterEdit').addEventListener('input', (e) => {
      S.prompterText = e.target.value;
      savePrompterText(e.target.value);
    });
    $('prompterSpeed').addEventListener('input', (e) => {
      S.prompterSpeed = Number(e.target.value);
      savePrompterPrefs({ prompterSpeed: S.prompterSpeed });
    });
    $('prompterFont').addEventListener('input', (e) => {
      S.prompterFontSize = Number(e.target.value);
      applyLook();
      layoutPrompter();
      savePrompterPrefs({ prompterFontSize: S.prompterFontSize });
    });
    window.addEventListener('resize', layoutPrompter);
  }

  function scrollActive(dir) {
    const el = state.activeTab === 'prompter' ? $('prompterView') : $('answerBody');
    const step = state.activeTab === 'prompter' ? (Number(S.prompterFontSize) || 28) * 3 : 80;
    el.scrollBy({ top: dir * step, behavior: 'smooth' });
    if (state.activeTab === 'prompter') userScrolled();
  }

  // -------------------------------------------------------------------------
  // 设置
  // -------------------------------------------------------------------------

  const form = () => $('settingsForm');

  function syncFormValue(name) {
    const el = form().elements[name];
    if (!el) return;
    if (el.type === 'checkbox') el.checked = !!S[name];
    else el.value = S[name] == null ? '' : S[name];
  }

  function updateSettingLabels() {
    $('sensValue').textContent = Math.round((S.vadSensitivity || 0) * 100) + '%';
    $('pauseValue').textContent = `${((S.pauseMs || 700) / 1000).toFixed(2).replace(/0$/, '')} 秒`;
    $('opacityValue').textContent = Math.round((S.opacity || 1) * 100) + '%';
    $('fontValue').textContent = (S.fontSize || 15) + 'px';
    $('asrOpenaiFields').hidden = S.asrProvider !== 'openai';
    $('asrRealtimeFields').hidden = !isRealtime();
    $('secretWarning').hidden = !S.secretWarning;
    $('secretWarning').textContent = S.secretWarning || '';
    renderContextCount();
    const hint = $('protectHint');
    if (isMac()) {
      hint.className = 'hint warn';
      hint.textContent =
        'macOS 不保证一定看不到：较新的录屏方式可能拍到本窗口，结果因系统版本和会议软件而异。正式使用前请用手机入会看一眼；最稳的做法是只共享单个窗口（如 PPT、浏览器）。';
    } else {
      hint.className = 'hint';
      hint.textContent = 'Windows 10 (2004) 及以上由系统排除本窗口。正式使用前仍建议用手机入会确认一次；用手机、相机对着屏幕拍挡不住。';
    }
  }

  function fillSettingsForm() {
    for (const el of form().elements) {
      if (!el.name || !(el.name in S)) continue;
      if (el.type === 'checkbox') el.checked = !!S[el.name];
      else el.value = S[el.name] == null ? '' : S[el.name];
    }
    updateSettingLabels();
    renderShortcutInputs();
    renderProfiles();
  }

  let savedTimer = null;
  function flashSaved() {
    const tip = $('savedTip');
    tip.classList.add('show');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => tip.classList.remove('show'), 1200);
  }

  const pendingPatch = {};
  const flushPatch = debounce(savePending, 350);
  async function savePending() {
    const patch = { ...pendingPatch };
    if (!Object.keys(patch).length) return;
    for (const k of Object.keys(pendingPatch)) delete pendingPatch[k];
    const res = await window.qc.setSettings(patch);
    // 等待保存期间又改过的字段以本地为准，下一轮再保存
    S = { ...res, ...pendingPatch };
    onSettingsChanged(patch);
    flashSaved();
  }

  // -------------------------------------------------------------------------
  // 多套背景资料
  // -------------------------------------------------------------------------

  function renderProfiles() {
    const list = S.profiles || [];
    for (const id of ['profileSelect', 'profileQuick']) {
      const el = $(id);
      el.innerHTML = list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
      el.value = S.activeProfile;
    }
    $('profileQuick').hidden = list.length < 2;
    $('btnProfileRemove').disabled = list.length < 2;
    const active = list.find((p) => p.id === S.activeProfile);
    if (document.activeElement !== $('profileName')) $('profileName').value = active ? active.name : '';
  }

  // 切换前先把没保存的修改存进原来那套
  async function doProfile(action, arg) {
    resetConfirm.profile();
    try {
      await savePending();
      S = { ...(await window.qc.profile(action, arg)), ...pendingPatch };
      syncFormValue('context');
      syncFormValue('customPrompt');
      setImportResult('');
      renderContextCount();
      flashSaved();
    } catch (err) {
      showStatus(String((err && err.message) || err).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''), 'error');
    }
    renderProfiles();
  }

  function setProfileBusy(busy) {
    for (const id of ['profileSelect', 'profileQuick', 'btnProfileAdd', 'btnProfileRemove']) $(id).disabled = busy;
    if (!busy) renderProfiles();
  }

  // 第一次点变成"确认"，3 秒内再点才执行。返回取消确认的函数，换了要删的对象时调用
  const resetConfirm = { profile: () => {}, session: () => {} };
  function confirmClick(btn, fn) {
    const label = btn.textContent;
    let timer = null;
    const reset = () => {
      clearTimeout(timer);
      timer = null;
      btn.textContent = label;
    };
    btn.addEventListener('click', () => {
      if (timer) {
        reset();
        fn();
        return;
      }
      btn.textContent = '确认删除？';
      timer = setTimeout(reset, 3000);
    });
    return reset;
  }

  function setupProfiles() {
    for (const id of ['profileSelect', 'profileQuick']) $(id).addEventListener('change', (e) => doProfile('activate', e.target.value));
    $('btnProfileAdd').addEventListener('click', async () => {
      await doProfile('add', '新资料');
      $('profileName').focus();
      $('profileName').select();
    });
    $('profileName').addEventListener('change', (e) => doProfile('rename', e.target.value));
    resetConfirm.profile = confirmClick($('btnProfileRemove'), () => doProfile('remove'));
  }

  // -------------------------------------------------------------------------
  // 会话记录
  // -------------------------------------------------------------------------

  const SESSION_IDLE_MS = 30 * 60 * 1000; // 停了这么久再开始监听，算新的一场
  let saveChain = Promise.resolve(); // 保存、删除按顺序来，免得删掉的又被存回去
  let saveTimer = null;
  const droppedIds = new Set(); // 用户删掉的记录

  function newSessionId() {
    const d = new Date();
    const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
    const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `${date}-${time}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
  }

  // dropped：这一场不再保存（期间开关过"保存对话记录"）
  function newSession() {
    // 关着保存时的那场，之后重新打开保存、回答或转写才回来，也不能补存
    if (state.session && !S.saveSessions) state.session.dropped = true;
    state.session = { id: newSessionId(), lines: [], answers: [], dropped: false };
  }

  function sessionRecord(session) {
    if (!S.saveSessions || session.dropped || droppedIds.has(session.id) || params.get('demo')) return null;
    const lines = session.lines.filter(isReady);
    const answers = session.answers.filter((a) => a.text && !isActive(a));
    if (!lines.length && !answers.length) return null;
    const times = [...lines, ...answers].map((x) => x.ts);
    return {
      id: session.id,
      startedAt: times.reduce((a, b) => Math.min(a, b)),
      updatedAt: times.reduce((a, b) => Math.max(a, b)),
      lines: lines.map(({ who, ts, text }) => ({ who, ts, text })),
      answers: answers.map(({ ts, question, text }) => ({ ts, question, text })),
    };
  }

  function queueSaveSession() {
    if (!saveTimer) saveTimer = setTimeout(saveSessionNow, 2000);
  }

  function saveSessionNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    return saveSession(state.session);
  }

  function saveSession(session) {
    saveChain = saveChain
      .then(() => {
        const record = sessionRecord(session);
        return record && window.qc.saveSession(record);
      })
      .catch((err) => showStatus(`会话记录没有保存成功：${(err && err.message) || err}`, 'error'));
    return saveChain;
  }

  // 退出时不能排队等前一次保存，直接同步存
  function saveSessionOnExit() {
    const record = sessionRecord(state.session);
    if (record) window.qc.saveSessionSync(record);
  }

  function endSession() {
    saveSessionNow();
    newSession();
  }

  function idleTooLong() {
    const last = state.lines[state.lines.length - 1];
    return Boolean(last) && Date.now() - last.ts > SESSION_IDLE_MS;
  }

  const history = { id: null, busy: null };

  function dateLabel(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function showHistoryList() {
    history.id = null;
    $('historyDetail').hidden = true;
    $('historyList').hidden = false;
    await saveSessionNow();
    const list = await window.qc.listSessions();
    if (history.id) return; // 等待期间已经点开了一条
    $('historyList').innerHTML = list.length
      ? list
          .map(
            (s) =>
              `<button class="session" data-session="${esc(s.id)}"><b>${esc(s.title)}</b><span>${dateLabel(s.startedAt)} · ${s.lineCount} 句对话 · ${s.answerCount} 条回答${s.hasSummary ? ' · 已总结' : ''}</span></button>`
          )
          .join('')
      : `<div class="empty-hint"><p class="lead">还没有记录。</p><p>${S.saveSessions ? '监听或提问后，对话和回答会自动存在这台电脑上。' : '"保存对话记录"已关闭，可以在设置里打开。'}</p></div>`;
  }

  async function openSession(id) {
    if (id !== history.id) resetConfirm.session();
    history.id = id;
    renderSession(await window.qc.getSession(id));
  }

  function renderSession(s) {
    if (!s) return showHistoryList();
    if (s.id !== history.id) return;
    $('historyList').hidden = true;
    $('historyDetail').hidden = false;
    $('sessionTitle').value = s.title;
    $('sessionTitle').placeholder = dateLabel(s.startedAt);
    const busy = history.busy === s.id;
    $('btnSummarize').disabled = busy || !s.lines.length;
    $('btnSummarize').textContent = busy ? '总结中…' : s.summary ? '重新总结' : '生成总结';
    const stale = s.summary && s.lines.length > s.summary.lineCount ? '<p class="thinking">总结之后又有新的对话，可以重新总结。</p>' : '';
    $('sessionBody').innerHTML =
      (s.summary ? `<section class="summary">${renderMarkdownLite(s.summary.text, true)}${stale}</section>` : '') +
      (s.lines.length
        ? `<h3>对话</h3>${s.lines.map((l) => `<div class="line ${l.who === 'me' ? 'me' : 'them'}"><span class="t">${clock(l.ts)}</span><span class="who">${l.who === 'me' ? '我' : '对方'}</span><span class="txt">${esc(l.text)}</span></div>`).join('')}`
        : '') +
      (s.answers.length ? `<h3>AI 回答建议</h3>${s.answers.map((a) => `<div class="past"><p class="q">${clock(a.ts)} ${esc(a.question || '手动生成')}</p>${renderMarkdownLite(a.text)}</div>`).join('')}` : '');
  }

  async function summarizeSession() {
    const { id } = history;
    if (!id || history.busy) return;
    await saveSessionNow(); // 正在进行的这场，先把最新内容存下去
    history.busy = id;
    openSession(id);
    const res = await window.qc.summarizeSession(id);
    history.busy = null;
    if (!res.ok) showStatus(`总结失败：${res.error}`, 'error');
    if (history.id === id) openSession(id);
  }

  async function exportSession() {
    try {
      await saveSessionNow(); // 正在进行的这场，先把最新内容存下去
      const name = await window.qc.exportSession(history.id);
      if (name) showStatus(`已导出：${name}`, 'info');
    } catch (err) {
      showStatus(`导出失败：${(err && err.message) || err}`, 'error');
    }
  }

  async function removeSession() {
    const { id } = history;
    // 刚清空的那场可能还有一句没转写完，也不能再存回去
    droppedIds.add(id);
    if (state.session.id === id) newSession();
    saveChain = saveChain.then(() => window.qc.removeSession(id)).catch((err) => showStatus(`删除失败：${(err && err.message) || err}`, 'error'));
    await saveChain;
    showHistoryList();
  }

  function setupHistory() {
    $('historyList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-session]');
      if (btn) openSession(btn.dataset.session);
    });
    $('btnHistoryBack').addEventListener('click', showHistoryList);
    $('sessionTitle').addEventListener('change', (e) => window.qc.renameSession(history.id, e.target.value));
    $('btnSummarize').addEventListener('click', summarizeSession);
    $('btnExport').addEventListener('click', exportSession);
    resetConfirm.session = confirmClick($('btnSessionRemove'), removeSession);
    window.addEventListener('pagehide', saveSessionOnExit); // 退出前把最后几秒存下去
  }

  // -------------------------------------------------------------------------
  // 更新
  // -------------------------------------------------------------------------

  function renderUpdate(u) {
    const btn = $('btnUpdate');
    const text = {
      available: `有新版本 ${u.version}`,
      downloading: `正在下载 ${u.version}（${u.percent}%）`,
      ready: `${u.version} 已下载好`,
      error: `更新失败：${u.message}`,
    }[u.status];
    $('updateText').textContent = text || `当前版本 ${S.version || ''}`;
    btn.hidden = !['available', 'ready', 'error'].includes(u.status);
    btn.textContent = u.status === 'ready' ? '重启并更新' : u.status === 'available' && u.selfUpdate ? '下载更新' : '打开下载页';
    $('btnCheckUpdate').hidden = Boolean(text);
  }

  async function checkUpdate() {
    $('updateText').textContent = '正在检查…';
    const res = await window.qc.checkUpdate();
    if (!res.ok) $('updateText').textContent = res.error;
    else if (!res.update.status) $('updateText').textContent = `已经是最新版 ${S.version}`;
    else renderUpdate(res.update);
  }

  function setupUpdate() {
    renderUpdate({ status: '' });
    $('btnCheckUpdate').addEventListener('click', checkUpdate);
    $('btnUpdate').addEventListener('click', () => window.qc.applyUpdate());
  }

  function onSettingsChanged(patch) {
    applyLook();
    updateSettingLabels();
    if ('vadSensitivity' in patch) {
      for (const cap of Object.values(state.captures)) cap.setSensitivity(S.vadSensitivity);
    }
    if ('pauseMs' in patch) {
      for (const cap of Object.values(state.captures)) cap.setMaxSilence(S.pauseMs);
    }
    if (!missingKeys().length) hideStatusIf(keyNotice);
    // 和本次监听开始时的声音来源对比
    const src = state.listenSources;
    if (state.listening && src && Object.keys(src).some((k) => k in patch && src[k] !== S[k])) {
      showStatus('声音来源或转写服务已修改，停止后重新开始监听生效', 'info');
    }
  }

  function readField(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'range') return Number(el.value);
    return el.value;
  }

  function renderShortcutInputs(force) {
    const box = $('shortcutList');
    // 正在输入快捷键时不整体重绘，免得打断输入
    if (!force && box.contains(document.activeElement)) {
      for (const input of box.querySelectorAll('input[data-shortcut]')) {
        input.classList.toggle('bad', Boolean(state.shortcutErrors[input.dataset.shortcut]));
      }
      return;
    }
    const defs = S.defaultShortcuts || {};
    box.innerHTML = Object.keys(SHORTCUT_LABELS)
      .filter((k) => k in defs)
      .map((k) => {
        const err = state.shortcutErrors[k];
        return `<label for="sc-${k}">${SHORTCUT_LABELS[k]}</label><input id="sc-${k}" data-shortcut="${k}" value="${esc(S.shortcuts[k] || '')}" placeholder="${esc(defs[k])}" class="${err ? 'bad' : ''}" spellcheck="false" />${err ? `<span class="err">${esc(err)}</span>` : ''}`;
      })
      .join('');
  }

  async function refreshPerms() {
    if (!isMac()) return;
    $('permBox').hidden = false;
    const st = await window.qc.permStatus();
    const label = { granted: '已授权', denied: '未授权', 'not-determined': '未询问', restricted: '受限', unknown: '未知' };
    document.querySelectorAll('[data-perm-state]').forEach((el) => {
      const v = st[el.dataset.permState];
      el.textContent = label[v] || v;
      el.className = v === 'granted' ? 'ok' : v === 'denied' ? 'bad' : '';
    });
    onboard.perms = st;
    renderOnboard();
  }

  async function refreshMics() {
    const select = $('micSelect');
    const mics = await window.QCAudio.listMics();
    const current = S.micDeviceId || 'default';
    const opts = ['<option value="default">系统默认</option>'];
    for (const m of mics) {
      if (m.deviceId === 'default' || m.deviceId === 'communications') continue;
      opts.push(`<option value="${esc(m.deviceId)}">${esc(m.label || '麦克风 ' + (opts.length))}</option>`);
    }
    select.innerHTML = opts.join('');
    select.value = [...select.options].some((o) => o.value === current) ? current : 'default';
  }

  async function runTest(btnId, resultId, fn) {
    const btn = $(btnId);
    const out = $(resultId);
    btn.disabled = true;
    out.className = 'test-result';
    out.textContent = '测试中…';
    await savePending(); // 先把还没保存的修改保存掉
    const res = await fn();
    out.className = 'test-result ' + (res.ok ? 'ok' : 'err');
    out.textContent = res.message;
    btn.disabled = false;
  }

  function setupSettings() {
    const f = form();
    f.addEventListener('submit', (e) => e.preventDefault());
    const onField = (e) => {
      const el = e.target;
      if (!el.name || !(el.name in S)) return;
      const v = readField(el);
      if (el.name === 'saveSessions' && S.saveSessions !== v) {
        // 关着的时候说的话，重新打开后也不能补存进去。要赶在 S 变化之前换一场，不能等设置存完
        state.session.dropped = true;
        newSession();
      }
      S[el.name] = v;
      pendingPatch[el.name] = v;
      if (el.name === 'opacity' || el.name === 'fontSize') applyLook();
      updateSettingLabels();
      flushPatch();
    };
    f.addEventListener('input', onField);
    f.addEventListener('change', onField);

    $('shortcutList').addEventListener('change', async (e) => {
      const key = e.target.dataset.shortcut;
      if (!key) return;
      S = { ...(await window.qc.setSettings({ shortcuts: { [key]: e.target.value.trim() } })), ...pendingPatch };
      state.shortcutErrors = ((await window.qc.getState()) || {}).shortcutErrors || {};
      applyLook();
      renderShortcutInputs(true);
      flashSaved();
    });

    f.querySelectorAll('.reveal').forEach((btn) =>
      btn.addEventListener('click', () => {
        const input = f.elements[btn.dataset.for];
        input.type = input.type === 'password' ? 'text' : 'password';
        btn.textContent = input.type === 'password' ? '显示' : '隐藏';
      })
    );

    document.querySelectorAll('[data-perm]').forEach((btn) => btn.addEventListener('click', () => window.qc.openPrivacy(btn.dataset.perm)));
    $('btnImportContext').addEventListener('click', importContextFiles);
    $('btnRelaunch').addEventListener('click', () => window.qc.relaunch());
    $('btnReplayGuide').addEventListener('click', () => openOnboard(1));
    $('btnQuit').addEventListener('click', () => window.qc.quit());
    $('btnTestDeepseek').addEventListener('click', () => runTest('btnTestDeepseek', 'testDeepseekResult', () => window.qc.testDeepseek()));
    $('btnTestAsr').addEventListener('click', () => runTest('btnTestAsr', 'testAsrResult', () => window.qc.testAsr()));
  }

  // -------------------------------------------------------------------------
  // 首次使用引导
  // -------------------------------------------------------------------------

  const ONBOARD_STEPS = 4;
  const ONBOARD_STEP_KEY = 'qc.onboardStep'; // 重启后回到哪一步（macOS 授权后要重启）
  const onboard = { step: 0, perms: null, timer: null }; // step 0 表示没在显示

  // 使用须知还没确认过：带用户回引导，不开始监听、不生成
  function blockedByOnboard() {
    if (S.onboarded || params.get('demo')) return false;
    showTab('assist');
    if (!onboard.step) openOnboard(1);
    showStatus('先看完引导最后一步的使用须知，再开始使用', 'info');
    return true;
  }

  function openOnboard(step) {
    showTab('assist');
    $('panel-assist').classList.add('onboarding');
    $('onboard').hidden = false;
    $('obKey').value = S.deepseekKey || '';
    $('obAgree').checked = !!S.onboarded;
    showOnboardStep(step);
  }

  function closeOnboard() {
    if (!onboard.step) return;
    leaveOnboardStep();
    onboard.step = 0;
    localStorage.removeItem(ONBOARD_STEP_KEY);
    $('panel-assist').classList.remove('onboarding');
    $('onboard').hidden = true;
    restoreAnswerScroll();
  }

  function leaveOnboardStep() {
    stopSoundCheck();
    clearInterval(onboard.timer);
  }

  function showOnboardStep(step) {
    leaveOnboardStep();
    onboard.step = step;
    if (!S.onboarded) localStorage.setItem(ONBOARD_STEP_KEY, step);
    document.querySelectorAll('.ob-step').forEach((el) => {
      el.hidden = Number(el.dataset.step) !== step;
    });
    $('obBody').scrollTop = 0;
    if (step === 2) {
      refreshPerms();
      onboard.timer = setInterval(refreshPerms, 2000); // 用户在系统设置里改了，这里跟着更新
    }
    if (step === 4) {
      $('obAsrName').textContent = isRealtime() ? '阿里云百炼' : S.asrProvider === 'openai' ? `你选的转写服务（${S.asrBaseUrl}）` : ' DeepSeek ';
      $('obSilence').textContent = isRealtime() ? '静音也会上传' : '静音不上传';
    }
    renderOnboard();
  }

  function renderOnboard() {
    const { step, perms } = onboard;
    if (!step) return;
    $('obProgress').textContent = `${step} / ${ONBOARD_STEPS}`;
    $('btnObClose').hidden = !S.onboarded; // 第一次必须走到使用须知
    $('btnObPrev').hidden = step === 1;
    document.querySelectorAll('[data-grant]').forEach((btn) => {
      btn.hidden = Boolean(perms && perms[btn.dataset.grant] === 'granted');
    });
    const last = step === ONBOARD_STEPS;
    const done =
      step === 1 ? Boolean(S.deepseekKey) : step === 2 ? !isMac() || Boolean(perms && perms.mic === 'granted' && perms.screen === 'granted') : true;
    const next = $('btnObNext');
    next.textContent = last ? '开始使用' : done ? '下一步' : '跳过这步';
    next.classList.toggle('primary', done);
    next.disabled = last && !$('obAgree').checked;
  }

  async function finishOnboard() {
    S = { ...(await window.qc.setSettings({ onboarded: true })), ...pendingPatch };
    closeOnboard();
  }

  async function grantPerm(which) {
    if (which === 'mic') {
      const st = await window.qc.permStatus();
      if (st.mic === 'not-determined') await window.qc.askMic();
      else await window.qc.openPrivacy('mic');
    } else {
      // 真的请求一次，系统才会把本应用列进"屏幕与系统录音"；拿到的声音马上释放
      try {
        window.QCAudio.stopTracks(await window.QCAudio.openSystemAudio());
      } catch (_) {
        await window.qc.openPrivacy('screen');
      }
    }
    refreshPerms();
  }

  // 试音：只用采集模块的音量回调，断出来的句子直接丢掉，不会上传
  const soundCheck = { gen: 0, on: false, caps: [] };

  function stopSoundCheck() {
    soundCheck.gen++;
    soundCheck.on = false;
    for (const cap of soundCheck.caps) cap.stop();
    soundCheck.caps = [];
    $('btnObSound').textContent = '开始试音';
  }

  async function startSoundCheck() {
    if (state.listening || state.starting) {
      $('obSoundError').textContent = '正在监听，先停止监听再试音';
      return;
    }
    const gen = ++soundCheck.gen;
    const stale = () => gen !== soundCheck.gen;
    soundCheck.on = true;
    $('btnObSound').textContent = '停止试音';
    $('obSoundError').textContent = '';
    const errors = [];
    const sources = [
      { who: 'them', name: '系统声音', kind: 'screen', enabled: S.captureSystem, meter: 'obMeterThem', heard: 'obHeardThem', open: () => window.QCAudio.openSystemAudio() },
      {
        who: 'me',
        name: '麦克风',
        kind: 'mic',
        enabled: S.captureMic,
        meter: 'obMeterMe',
        heard: 'obHeardMe',
        open: async () => {
          if (isMac() && !(await window.qc.askMic())) throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
          return (await window.QCAudio.openMic(S.micDeviceId)).stream;
        },
      },
    ];
    for (const src of sources) {
      const heard = $(src.heard);
      heard.classList.remove('ok');
      if (!src.enabled) {
        heard.textContent = '设置里已关闭';
        continue;
      }
      heard.textContent = '等待声音…';
      try {
        const stream = await src.open();
        if (stale()) return window.QCAudio.stopTracks(stream);
        const cap = new window.QCAudio.StreamCapture({
          who: src.who,
          stream,
          sensitivity: S.vadSensitivity,
          onSegment: () => {},
          onLevel: (_who, level, _thr, speaking) => {
            drawMeter($(src.meter), level, speaking);
            if (speaking) {
              heard.textContent = '有声音';
              heard.classList.add('ok');
            }
          },
        });
        soundCheck.caps.push(cap); // 先登记再启动，启动途中离开也能释放
        await cap.start();
        if (stale()) return;
      } catch (err) {
        if (stale()) return;
        heard.textContent = '没打开';
        errors.push(`${src.name}：${describeMediaError(err, src.kind)}`);
      }
    }
    $('obSoundError').textContent = errors.join('；');
    if (errors.length && !soundCheck.caps.some((c) => c.started)) stopSoundCheck();
  }

  function setupOnboard() {
    $('obKey').addEventListener('input', (e) => {
      S.deepseekKey = e.target.value.trim();
      pendingPatch.deepseekKey = S.deepseekKey;
      syncFormValue('deepseekKey');
      flushPatch();
      renderOnboard();
    });
    $('btnObTest').addEventListener('click', () => runTest('btnObTest', 'obTestResult', () => window.qc.testDeepseek()));
    document.querySelectorAll('[data-grant]').forEach((btn) => btn.addEventListener('click', () => grantPerm(btn.dataset.grant)));
    $('btnObRelaunch').addEventListener('click', () => {
      localStorage.setItem(ONBOARD_STEP_KEY, onboard.step);
      window.qc.relaunch();
    });
    $('btnObSound').addEventListener('click', () => (soundCheck.on ? stopSoundCheck() : startSoundCheck()));
    $('obAgree').addEventListener('change', renderOnboard);
    $('btnObPrev').addEventListener('click', () => showOnboardStep(onboard.step - 1));
    $('btnObNext').addEventListener('click', () => (onboard.step < ONBOARD_STEPS ? showOnboardStep(onboard.step + 1) : finishOnboard()));
    $('btnObClose').addEventListener('click', closeOnboard);
  }

  // 启动时：没看过引导，或看到一半为了授权重启过，就接着上次那一步
  async function resumeOnboard() {
    const saved = Number(localStorage.getItem(ONBOARD_STEP_KEY));
    if (S.onboarded && !saved) return;
    let step = Math.min(ONBOARD_STEPS, Math.max(1, saved || 1));
    if (step === 2 && isMac()) {
      const st = await window.qc.permStatus();
      if (st.mic === 'granted' && st.screen === 'granted') step = 3; // 权限已经齐了，直接试音
    }
    if (S.onboarded) localStorage.removeItem(ONBOARD_STEP_KEY);
    openOnboard(step);
  }

  // -------------------------------------------------------------------------
  // 快捷键 / 主进程状态
  // -------------------------------------------------------------------------

  function onShortcut(action) {
    switch (action) {
      case 'ask':
        if (blockedByOnboard()) break;
        closeOnboard();
        if (state.activeTab !== 'assist') showTab('assist');
        ask({ trigger: 'manual' });
        break;
      case 'listen':
        toggleListening();
        break;
      case 'scrollUp':
        scrollActive(-1);
        break;
      case 'scrollDown':
        scrollActive(1);
        break;
      case 'prompterPlayHidden': // 窗口隐藏着：匀速滚动照常，跟随会上传麦克风的声音，不在看不见的时候开始
        if (S.prompterFollow) {
          showStatus(HIDDEN_FOLLOW_NOTICE, 'error');
          break;
        }
      // falls through
      case 'prompterPlay':
        if (state.activeTab !== 'prompter') showTab('prompter');
        setPrompterPlaying(!state.prompterPlaying);
        break;
      case 'shot':
        if (state.activeTab !== 'assist') showTab('assist');
        askShot();
        break;
      case 'windowHidden':
        leaveFollow();
        break;
      case 'openSettings':
        showTab('settings');
        break;
      default:
        break;
    }
  }

  function onAppState(st) {
    if (!st) return;
    $('ghostBadge').hidden = !st.clickThrough;
    state.shortcutErrors = st.shortcutErrors || {};
    if (S.shortcuts) renderShortcutInputs();
  }

  // -------------------------------------------------------------------------
  // 演示数据（截图 / 自检用：?demo=1）
  // -------------------------------------------------------------------------

  function loadDemo() {
    const now = Date.now();
    const rows = [
      ['them', '我们 App 现在日活五十万左右，但新用户次日留存只有 28%。', 58000],
      ['me', '明白，内容类产品很常见，问题大多出在首屏和新手引导。', 47000],
      ['them', '那你们这个方案上线周期大概要多久？中间需要我们这边配合什么？', 30000],
      ['me', '这个要看改动范围。', 21000],
      ['them', '如果先只改新手引导和首页推荐这两块呢？', 9000],
    ];
    state.lines = rows.map(([who, text, ago]) => ({ id: ++lineSeq, who, text, ts: now - ago, pending: false, question: who === 'them' && isQuestion(text), session: state.session }));
    state.lines.push({ id: ++lineSeq, who: 'me', text: '', ts: now - 1500, pending: true });
    state.answers.push({
      id: 'demo1',
      trigger: 'auto',
      ts: now - 25000,
      status: 'done',
      question: '那你们这个方案上线周期大概要多久？',
      text: '**一般 6~8 周上线，取决于改动范围。**\n- 先做数据分析\n- 再开发和灰度',
    });
    state.answers.push({
      id: 'demo2',
      trigger: 'auto',
      ts: now - 6000,
      status: params.get('demo') === 'stream' ? 'streaming' : 'done',
      question: '如果先只改新手引导和首页推荐这两块呢？',
      text:
        '**只改新手引导和首页推荐，一般 3~4 周能灰度上线。**\n' +
        '- 第 1 周：补埋点、分析流失环节，需要贵方开放近一个月的行为数据\n' +
        '- 第 2~3 周：开发联调，需要一位产品和一位后端同学对接\n' +
        '- 第 4 周：先灰度 10% 新用户，对比次日留存再决定是否全量\n' +
        '可以反问：您这边留存的目标值大概是多少？',
    });
    state.answerIdx = 1;
    $('statusPill').classList.add('live');
    $('statusText').textContent = '监听中';
    $('btnListen').classList.add('live');
    $('btnListen').classList.remove('primary');
    $('btnListenText').textContent = '停止监听';
    $('meterThem').style.width = '18%';
    $('meterMe').style.width = '62%';
    $('meterMe').classList.add('speaking');
    $('prompterEdit').value =
      '各位好，今天用十分钟介绍一下新用户留存提升方案。\n\n第一部分，现在的问题：新用户次日留存只有 28%，一半以上的人看完首页就走了。\n\n第二部分，我们的做法：新手引导改成选兴趣标签，首页推荐按标签冷启动，前三天推送个性化内容。\n\n第三部分，上线计划：三到四周，先灰度 10% 新用户，看数据再全量。';
    renderPrompter();
    renderTranscript();
    renderAnswer();
  }

  // 端到端测试：主进程送来一段音频文件，当作"对方"的系统声音播放进采集管线
  async function playTestAudio(bytes) {
    const ac = new AudioContext();
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const buf = await ac.decodeAudioData(view.slice().buffer);
    const dest = ac.createMediaStreamDestination();
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(dest);
    const gen = ++state.listenGen;
    state.starting = false;
    state.listening = true;
    state.listenSources = { ...listenSettings(), captureMic: false, captureSystem: true };
    closeOnboard(); // 测试直接看助手页
    await addCapture('them', dest.stream, gen);
    updateListenUI();
    src.onended = () => setTimeout(() => {
      stopListening();
      ac.close().catch(() => {});
    }, 300);
    src.start();
  }

  // -------------------------------------------------------------------------
  // 启动
  // -------------------------------------------------------------------------

  async function init() {
    S = await window.qc.getSettings();
    newSession();
    document.body.classList.toggle('mac', isMac());
    document.body.classList.toggle('win', S.platform === 'win32');
    applyLook();
    setupTabs();
    setupAssist();
    setupPrompter();
    setupSettings();
    setupProfiles();
    setupHistory();
    setupUpdate();
    setupOnboard();
    fillSettingsForm();
    window.qc.onAiEvent(onAiEvent);
    window.qc.onAsrEvent(onAsrEvent);
    window.qc.onUpdate(renderUpdate);
    window.qc.onShortcut(onShortcut);
    window.qc.onState(onAppState);
    window.qc.onTestAudio((bytes) => playTestAudio(bytes).catch((err) => showStatus('测试音频失败：' + err.message)));
    onAppState(await window.qc.getState());
    window.__qcShortcut = onShortcut;
    renderAnswerNav();
    if (params.get('demo')) loadDemo();
    else await resumeOnboard();
    const tab = params.get('tab');
    if (tab) showTab(tab);
  }

  init();
})();
