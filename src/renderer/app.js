(function () {
  'use strict';

  const { encodeWav } = window.QCWav;
  const { cleanTranscript, isNoise, isQuestion, similarity } = window.QCText;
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
    answers: [],
    answerIdx: -1,
    currentAskId: null,
    autoTimer: null,
    lastAutoLineId: null,
    activeTab: 'assist',
    prompterPlaying: false,
    prompterEditing: false,
    shortcutErrors: {},
  };
  let lineSeq = 0;

  const SHORTCUT_LABELS = {
    toggleWindow: '显示 / 隐藏窗口',
    ask: '生成回答',
    listen: '开始 / 停止监听',
    clickThrough: '鼠标穿透',
    scrollUp: '向上滚动',
    scrollDown: '向下滚动',
    prompterPlay: '提词滚动 开 / 停',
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
    bar.textContent = msg;
    bar.className = 'statusbar' + (kind === 'info' ? ' info' : '');
    bar.hidden = false;
    clearTimeout(statusTimer);
    if (kind === 'info') statusTimer = setTimeout(hideStatus, 4000);
  }

  function hideStatus() {
    $('statusbar').hidden = true;
  }

  // -------------------------------------------------------------------------
  // 外观 / 标签页
  // -------------------------------------------------------------------------

  function applyLook() {
    document.documentElement.style.setProperty('--fs', `${S.fontSize || 15}px`);
    document.documentElement.style.setProperty('--prompter-fs', `${S.prompterFontSize || 28}px`);
    $('unprotectedBadge').hidden = !!S.contentProtection && !S.protectionForced;
    $('kbdAsk').textContent = formatAccel(S.shortcuts && S.shortcuts.ask);
    $('btnAsk').title = `生成回答（${formatAccel(S.shortcuts && S.shortcuts.ask)}）`;
    $('btnListen').title = `开始 / 停止监听（${formatAccel(S.shortcuts && S.shortcuts.listen)}）`;
    $('btnHide').title = `隐藏窗口（${formatAccel(S.shortcuts && S.shortcuts.toggleWindow)} 再次显示）`;
    $('autoAnswer').checked = !!S.autoAnswer;
  }

  function showTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
    if (tab === 'settings') {
      refreshPerms();
      refreshMics();
    }
    if (tab === 'prompter') layoutPrompter();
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
      onSegment,
      onLevel,
      onEnded: (w) => {
        if (state.captures[w] !== cap) return;
        cap.stop();
        delete state.captures[w];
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
    return true;
  }

  async function startListening() {
    if (state.listening || state.starting) return;
    if (!S.captureSystem && !S.captureMic) {
      showStatus('设置里两种声音来源都关掉了', 'error');
      return;
    }
    const gen = ++state.listenGen;
    const stale = () => gen !== state.listenGen;
    state.starting = true;
    state.listening = true;
    state.listenSources = { captureMic: S.captureMic, captureSystem: S.captureSystem, micDeviceId: S.micDeviceId };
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
    state.listening = false;
    clearTimeout(state.autoTimer);
    updateListenUI();
  }

  function toggleListening() {
    if (state.listening || state.starting) stopListening();
    else startListening();
  }

  function onLevel(who, level, _thr, speaking) {
    const el = $(who === 'them' ? 'meterThem' : 'meterMe');
    if (!el) return;
    el.style.width = `${Math.min(100, Math.sqrt(level / 0.2) * 100)}%`;
    el.classList.toggle('speaking', speaking);
  }

  // -------------------------------------------------------------------------
  // 转写
  // -------------------------------------------------------------------------

  function onSegment(who, seg) {
    const line = { id: ++lineSeq, who, ts: Date.now() - seg.durationMs, text: '', pending: true, question: false, createdAt: Date.now() };
    state.lines.push(line);
    if (state.lines.length > 400) state.lines.splice(0, state.lines.length - 400);
    renderTranscript();
    const wav = encodeWav(seg.samples, seg.sampleRate);
    window.qc
      .transcribe(new Uint8Array(wav))
      .catch((err) => ({ ok: false, error: String(err && err.message ? err.message : err) }))
      .then((res) => {
        if (!res || !res.ok) {
          removeLine(line);
          showStatus((res && res.error) || '转写失败', 'error');
          return;
        }
        const text = cleanTranscript(res.text);
        if (isNoise(text)) return removeLine(line);
        if (who === 'me' && isEchoOfThem(text, line.ts)) return removeLine(line);
        line.text = text;
        line.pending = false;
        line.resolvedAt = Date.now();
        if (who === 'them') {
          line.question = isQuestion(text);
          dropEchoesOf(line);
        }
        renderTranscript();
        if (line.question && S.autoAnswer) scheduleAuto();
      });
  }

  function removeLine(line) {
    const i = state.lines.indexOf(line);
    if (i >= 0) state.lines.splice(i, 1);
    renderTranscript();
  }

  // 外放时麦克风会把对方的声音也收进来，和系统声音那一路对比去重
  function isEchoOfThem(text, ts) {
    return state.lines.some((l) => l.who === 'them' && !l.pending && Math.abs(l.ts - ts) < 12000 && similarity(l.text, text) > 0.6);
  }

  function dropEchoesOf(themLine) {
    for (let i = state.lines.length - 1; i >= 0; i--) {
      const l = state.lines[i];
      if (l.who === 'me' && !l.pending && Math.abs(l.ts - themLine.ts) < 12000 && similarity(l.text, themLine.text) > 0.6) {
        state.lines.splice(i, 1);
      }
    }
  }

  function renderTranscript() {
    const body = $('transcriptBody');
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    if (!state.lines.length) {
      body.innerHTML = '<div class="empty-hint small">实时转写会显示在这里</div>';
      return;
    }
    body.innerHTML = state.lines
      .map((l) => {
        const cls = ['line', l.who, l.pending ? 'pending' : '', l.question ? 'question' : ''].join(' ');
        const txt = l.pending ? '识别中…' : esc(l.text);
        return `<div class="${cls}"><span class="t">${clock(l.ts)}</span><span class="who">${l.who === 'them' ? '对方' : '我'}</span><span class="txt">${txt}</span></div>`;
      })
      .join('');
    if (nearBottom) body.scrollTop = body.scrollHeight;
  }

  const AUTO_DELAY_MS = 1000; // 对方问完后等一下，确认没有接着说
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

  async function ask({ trigger = 'manual', extra = '' } = {}) {
    const current = state.answers.find((a) => a.id === state.currentAskId);
    if (trigger === 'auto') {
      // 自动回答不抢用户手动发起、还没生成完的回答
      if (isActive(current) && current.trigger !== 'auto') return;
    } else {
      clearTimeout(state.autoTimer);
      state.lastManualAt = Date.now();
    }
    const hasContent = state.lines.some((l) => l.text || l.pending);
    if (!hasContent && !extra) {
      showStatus('还没有对话内容：先开始监听，或在下方输入问题', 'info');
      return;
    }
    if (state.currentAskId) window.qc.cancelAsk(state.currentAskId);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const answer = { id, text: '', status: 'waiting', ts: Date.now(), trigger, question: extra };
    state.answers.push(answer);
    if (state.answers.length > 40) state.answers.shift();
    state.answerIdx = state.answers.length - 1;
    state.currentAskId = id;
    renderAnswer();

    // 手动生成时，对方那句可能还在转写，稍等一下（最多 3 秒）
    if (trigger === 'manual') {
      await waitForPendingThem(3000);
      state.lastManualAt = Date.now();
      if (state.currentAskId !== id) return; // 等待期间又发起了新的
    }
    const transcript = state.lines
      .filter((l) => !l.pending && l.text)
      .slice(-80)
      .map(({ who, ts, text }) => ({ who, ts, text }));
    if (!transcript.length && !extra) {
      answer.status = 'error';
      answer.error = '还没有转写出内容';
      state.currentAskId = null;
      renderAnswer();
      return;
    }
    if (!extra) {
      const lastThem = [...transcript].reverse().find((l) => l.who === 'them');
      answer.question = (lastThem && lastThem.text) || '';
      renderAnswer();
    }
    await window.qc.ask({ id, transcript, extra });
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
    if (!a) return;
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
    if (!isActive(a) && state.currentAskId === a.id) state.currentAskId = null;
    if (state.answers[state.answerIdx] === a) queueRenderAnswer();
    else renderAnswerNav();
  }

  function inlineMd(s) {
    return esc(s)
      .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');
  }

  function renderMarkdownLite(text) {
    let html = '';
    let inList = false;
    let first = true;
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
  }

  function renderAnswer() {
    const body = $('answerBody');
    const a = state.answers[state.answerIdx];
    renderAnswerNav();
    if (!a) {
      $('answerMeta').textContent = '';
      return;
    }
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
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
    const label = { auto: '自动', manual: '手动', typed: '提问' }[a.trigger] || '';
    const q = a.question ? `「${a.question.slice(0, 26)}${a.question.length > 26 ? '…' : ''}」` : '';
    $('answerMeta').textContent = `${label} · ${clock(a.ts)} ${q}`;
    if (a.status === 'streaming' && nearBottom) body.scrollTop = body.scrollHeight;
  }

  function setupAssist() {
    $('btnListen').addEventListener('click', toggleListening);
    $('btnAsk').addEventListener('click', () => ask({ trigger: 'manual' }));
    $('autoAnswer').addEventListener('change', async (e) => {
      S = await window.qc.setSettings({ autoAnswer: e.target.checked });
      syncFormValue('autoAnswer');
    });
    $('btnClear').addEventListener('click', () => {
      state.lines = [];
      state.lastAutoLineId = null;
      renderTranscript();
    });
    $('btnPrev').addEventListener('click', () => {
      if (state.answerIdx > 0) {
        state.answerIdx--;
        renderAnswer();
      }
    });
    $('btnNext').addEventListener('click', () => {
      if (state.answerIdx < state.answers.length - 1) {
        state.answerIdx++;
        renderAnswer();
      }
    });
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
      if (e.key !== 'Escape' || e.isComposing || !state.currentAskId) return;
      const a = state.answers.find((x) => x.id === state.currentAskId);
      window.qc.cancelAsk(state.currentAskId);
      if (a && a.status === 'waiting') {
        // 还在等转写、请求没发出去
        a.status = 'cancelled';
        state.currentAskId = null;
        renderAnswer();
      }
    });
    setupDragDrop();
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
          try {
            reportImport(await extractDropped(list));
          } catch (err) {
            setImportResult([{ text: `导入失败：${(err && err.message) || err}`, kind: 'err' }]);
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
    try {
      const res = await window.qc.pickFiles();
      if (!res || !res.canceled) reportImport(res);
    } catch (err) {
      setImportResult([{ text: `导入失败：${(err && err.message) || err}`, kind: 'err' }]);
    } finally {
      btn.disabled = false;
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
    view.style.paddingTop = `${Math.max(0, Math.round(h * 0.33 - fs * 0.75))}px`;
    view.style.paddingBottom = `${Math.round(h * 0.67)}px`;
  }

  function renderPrompter() {
    const view = $('prompterView');
    const text = $('prompterEdit').value;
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

  function setPrompterPlaying(on) {
    if (on && state.prompterEditing) setPrompterEditing(false);
    state.prompterPlaying = on;
    $('btnPrompterPlay').textContent = on ? '暂停' : '开始滚动';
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
    $('btnPrompterEdit').addEventListener('click', () => setPrompterEditing(!state.prompterEditing));
    $('btnPrompterPlay').addEventListener('click', () => setPrompterPlaying(!state.prompterPlaying));
    $('btnPrompterTop').addEventListener('click', () => {
      $('prompterView').scrollTop = 0;
      prompterPos = 0;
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
    $('opacityValue').textContent = Math.round((S.opacity || 1) * 100) + '%';
    $('fontValue').textContent = (S.fontSize || 15) + 'px';
    $('asrOpenaiFields').hidden = S.asrProvider !== 'openai';
    $('secretWarning').hidden = !S.secretWarning;
    $('secretWarning').textContent = S.secretWarning || '';
    renderContextCount();
    const hint = $('protectHint');
    if (isMac()) {
      hint.className = 'hint warn';
      hint.textContent =
        '实测 macOS 26 上截整屏、截窗口都看不到本窗口；但个别会议软件的采集方式不同，正式使用前请用手机入会看一眼。最稳的做法是只共享单个窗口（如 PPT、浏览器），本窗口一定不会出现。';
    } else {
      hint.className = 'hint';
      hint.textContent = 'Windows 10 (2004) 及以上有效：共享屏幕、录屏、截图里都不会出现本窗口。';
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
  }

  let savedTimer = null;
  function flashSaved() {
    const tip = $('savedTip');
    tip.classList.add('show');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => tip.classList.remove('show'), 1200);
  }

  const pendingPatch = {};
  const flushPatch = debounce(async () => {
    const patch = { ...pendingPatch };
    for (const k of Object.keys(pendingPatch)) delete pendingPatch[k];
    const res = await window.qc.setSettings(patch);
    // 等待保存期间又改过的字段以本地为准，下一轮再保存
    S = { ...res, ...pendingPatch };
    onSettingsChanged(patch);
    flashSaved();
  }, 350);

  function onSettingsChanged(patch) {
    applyLook();
    updateSettingLabels();
    if ('vadSensitivity' in patch) {
      for (const cap of Object.values(state.captures)) cap.setSensitivity(S.vadSensitivity);
    }
    // 和本次监听开始时的声音来源对比
    const src = state.listenSources;
    if (state.listening && src && ['captureMic', 'captureSystem', 'micDeviceId'].some((k) => k in patch && src[k] !== S[k])) {
      showStatus('声音来源已修改，停止后重新开始监听生效', 'info');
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
    for (const [key, id] of [['mic', 'permMic'], ['screen', 'permScreen']]) {
      const el = $(id);
      el.textContent = label[st[key]] || st[key];
      el.className = st[key] === 'granted' ? 'ok' : st[key] === 'denied' ? 'bad' : '';
    }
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
    // 先把还没保存的修改保存掉
    if (Object.keys(pendingPatch).length) {
      const patch = { ...pendingPatch };
      for (const k of Object.keys(pendingPatch)) delete pendingPatch[k];
      S = await window.qc.setSettings(patch);
    }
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
      S = await window.qc.setSettings({ shortcuts: { [key]: e.target.value.trim() } });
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

    f.querySelectorAll('[data-perm]').forEach((btn) => btn.addEventListener('click', () => window.qc.openPrivacy(btn.dataset.perm)));
    $('btnImportContext').addEventListener('click', importContextFiles);
    $('btnRelaunch').addEventListener('click', () => window.qc.relaunch());
    $('btnQuit').addEventListener('click', () => window.qc.quit());
    $('btnTestDeepseek').addEventListener('click', () => runTest('btnTestDeepseek', 'testDeepseekResult', () => window.qc.testDeepseek()));
    $('btnTestAsr').addEventListener('click', () => runTest('btnTestAsr', 'testAsrResult', () => window.qc.testAsr()));
  }

  // -------------------------------------------------------------------------
  // 快捷键 / 主进程状态
  // -------------------------------------------------------------------------

  function onShortcut(action) {
    switch (action) {
      case 'ask':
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
      case 'prompterPlay':
        if (state.activeTab !== 'prompter') showTab('prompter');
        setPrompterPlaying(!state.prompterPlaying);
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
    state.lines = rows.map(([who, text, ago]) => ({ id: ++lineSeq, who, text, ts: now - ago, pending: false, question: who === 'them' && isQuestion(text) }));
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
    state.listenSources = { captureMic: false, captureSystem: true, micDeviceId: S.micDeviceId };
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
    document.body.classList.toggle('mac', isMac());
    document.body.classList.toggle('win', S.platform === 'win32');
    applyLook();
    setupTabs();
    setupAssist();
    setupPrompter();
    setupSettings();
    fillSettingsForm();
    window.qc.onAiEvent(onAiEvent);
    window.qc.onShortcut(onShortcut);
    window.qc.onState(onAppState);
    window.qc.onTestAudio((bytes) => playTestAudio(bytes).catch((err) => showStatus('测试音频失败：' + err.message)));
    onAppState(await window.qc.getState());
    window.__qcShortcut = onShortcut;
    renderAnswerNav();
    const tab = params.get('tab');
    if (tab) showTab(tab);
    if (params.get('demo')) loadDemo();
  }

  init();
})();
