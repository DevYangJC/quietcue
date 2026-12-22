'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  net,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
} = require('electron');
const { createSSEParser } = require('./lib/sse');
const { buildMessages, buildSummaryMessages } = require('./lib/prompt');
const { withRetry, describeError, HttpError } = require('./lib/retry');
const { createSessionStore, toMarkdown, exportName } = require('./lib/sessions');
const profiles = require('./lib/profiles');
const { openAsrStream, checkStreamUrl } = require('./lib/asr-stream');
const { parseRelease } = require('./lib/update');
const { clampSetting, normalizeSettings, idsToAbort } = require('./lib/settings');
const { extractText, ExtractError, SUPPORTED_EXTS, MAX_FILE_BYTES } = require('./lib/extract');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

// 测试 / 调试用的环境变量只在开发模式（未打包，或显式 QC_DEV=1）下生效
const DEV = !app.isPackaged || process.env.QC_DEV === '1';
const devEnv = (k) => (DEV ? process.env[k] : undefined);

if (process.env.QC_USER_DATA) app.setPath('userData', process.env.QC_USER_DATA);

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

const DEFAULT_SHORTCUTS = {
  toggleWindow: 'CommandOrControl+\\',
  ask: 'CommandOrControl+Shift+Enter',
  clickThrough: 'CommandOrControl+Shift+\\',
  listen: 'CommandOrControl+Alt+L',
  // Windows 上 Ctrl+Alt+方向键常被显卡驱动占用（旋转屏幕），改用 PageUp/PageDown
  scrollUp: IS_WIN ? 'Control+Alt+PageUp' : 'CommandOrControl+Alt+Up',
  scrollDown: IS_WIN ? 'Control+Alt+PageDown' : 'CommandOrControl+Alt+Down',
  prompterPlay: 'CommandOrControl+Alt+P',
  shot: 'CommandOrControl+Alt+S',
};

const SHORTCUT_NAMES = {
  toggleWindow: '显示 / 隐藏窗口',
  ask: '生成回答',
  clickThrough: '鼠标穿透',
  listen: '开始 / 停止监听',
  scrollUp: '向上滚动',
  scrollDown: '向下滚动',
  prompterPlay: '提词滚动',
  shot: '截图提问',
};

const DEFAULTS = {
  deepseekKey: '',
  deepseekBaseUrl: 'https://api.deepseek.com',
  chatModel: 'deepseek-flash',
  thinking: false,
  asrProvider: 'deepseek', // deepseek | openai | realtime（阿里云百炼，边说边出字）
  rtUrl: '',
  rtKey: '',
  rtModel: 'paraformer-realtime-v2',
  asrBaseUrl: 'https://api.siliconflow.cn/v1',
  asrKey: '',
  asrModel: 'FunAudioLLM/SenseVoiceSmall',
  asrLanguage: '',
  captureSystem: true,
  captureMic: true,
  micDeviceId: 'default',
  vadSensitivity: 0.5,
  pauseMs: 700, // 对方停顿多久算说完一句（400~1500）
  autoAnswer: true,
  profiles: null, // 多套背景资料，见 lib/profiles.js
  activeProfile: '',
  saveSessions: true, // 对话记录存在本机
  checkUpdates: true,
  opacity: 0.94,
  fontSize: 15,
  contentProtection: true,
  hideDockIcon: true,
  macAudioBackend: 'sck', // sck | catap（改了要重启）
  prompterText: '',
  prompterSpeed: 30,
  prompterFontSize: 28,
  prompterFollow: false, // 跟着说话滚动
  bounds: null,
  onboarded: false, // 是否走完新手引导
  shortcuts: { ...DEFAULT_SHORTCUTS },
};

const SECRET_KEYS = ['deepseekKey', 'asrKey', 'rtKey'];
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
const secretErrors = new Set();
let secretsPlaintext = false;

function encryptSecret(value) {
  if (!value) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      secretsPlaintext = false;
      return 'enc:' + safeStorage.encryptString(value).toString('base64');
    }
  } catch (_) {
    /* 退回明文 */
  }
  secretsPlaintext = true;
  return 'raw:' + value;
}

function decryptSecret(key, stored) {
  if (!stored) return '';
  if (stored.startsWith('enc:')) {
    try {
      const v = safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
      secretErrors.delete(key);
      return v;
    } catch (_) {
      secretErrors.add(key);
      return '';
    }
  }
  if (stored.startsWith('raw:')) return stored.slice(4);
  return stored;
}

function loadSettings() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (_) {
    raw = {};
  }
  const out = normalizeSettings(raw, DEFAULTS);
  // 从没有会话记录的旧版升级上来的，没看过相关说明，不替他打开
  if (out.onboarded && typeof raw.saveSessions !== 'boolean') out.saveSessions = false;
  Object.assign(out, profiles.normalizeProfiles(out));
  // 旧版的单份资料已经迁移到 profiles 里，不再保留
  delete out.context;
  delete out.customPrompt;
  return out;
}

let settings = loadSettings();
const sessions = createSessionStore(path.join(app.getPath('userData'), 'sessions'));

function getSecret(key) {
  return decryptSecret(key, settings[key]);
}

// 先写临时文件再改名，避免写到一半崩溃把整份设置（含密钥）弄坏
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const tmp = SETTINGS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (err) {
    console.error('保存设置失败', err);
  }
}

function publicSettings() {
  const out = { ...settings, shortcuts: { ...settings.shortcuts } };
  for (const k of SECRET_KEYS) out[k] = getSecret(k);
  delete out.bounds;
  const active = profiles.activeOf(settings);
  out.context = active.context;
  out.customPrompt = active.customPrompt;
  out.profiles = settings.profiles.map((p) => ({ id: p.id, name: p.name }));
  out.version = app.getVersion();
  out.platform = process.platform;
  out.defaultShortcuts = DEFAULT_SHORTCUTS;
  out.protectionForced = devEnv('QC_NO_PROTECT') === '1';
  out.secretWarning = secretErrors.size
    ? '已保存的 API Key 无法解密（常见于重新安装或升级后，钥匙串授权被拒绝），请重新填写。'
    : secretsPlaintext
      ? '系统不支持加密存储，API Key 以明文保存在本机设置文件里。'
      : '';
  return out;
}

// ---------------------------------------------------------------------------
// macOS 系统声音：让 Chromium 通过 ScreenCaptureKit / Core Audio Tap 抓系统音频
// （必须在 app ready 之前追加开关）
// ---------------------------------------------------------------------------

if (IS_MAC) {
  const existing = app.commandLine.getSwitchValue('enable-features');
  const flags = ['MacLoopbackAudioForScreenShare'];
  flags.push(settings.macAudioBackend === 'catap' ? 'MacCatapSystemAudioLoopbackCapture' : 'MacSckSystemAudioLoopbackOverride');
  app.commandLine.appendSwitch('enable-features', [existing, ...flags].filter(Boolean).join(','));
}

const gotLock = devEnv('QC_SNAPSHOT') ? true : app.requestSingleInstanceLock();
if (!gotLock) app.quit();

// ---------------------------------------------------------------------------
// 只信任本应用自己的页面
// ---------------------------------------------------------------------------

const RENDERER_DIR = path.join(__dirname, 'renderer');

function isAppUrl(u) {
  if (!u || !String(u).startsWith('file:')) return false;
  try {
    let p = fileURLToPath(u);
    let dir = RENDERER_DIR;
    if (IS_WIN) {
      p = p.toLowerCase();
      dir = dir.toLowerCase();
    }
    return p.startsWith(dir + path.sep);
  } catch (_) {
    return false;
  }
}

function fromApp(e) {
  return Boolean(e && e.senderFrame && isAppUrl(e.senderFrame.url));
}

// 所有 IPC 都校验来源页面
function handle(channel, fn) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!fromApp(e)) throw new Error('forbidden');
    return fn(e, ...args);
  });
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

let win = null;
let tray = null;
let clickThrough = false;
let quitting = false;
const shortcutErrors = {};

function defaultBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  const width = 440;
  const height = 640;
  return { width, height, x: area.x + area.width - width - 24, y: area.y + 48 };
}

function boundsVisible(b) {
  if (!b || typeof b !== 'object') return false;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x < a.x + a.width - 40 && b.x + b.width > a.x + 40 && b.y >= a.y - 10 && b.y < a.y + a.height - 40;
  });
}

function applyProtection() {
  if (!win) return;
  win.setContentProtection(Boolean(settings.contentProtection) && devEnv('QC_NO_PROTECT') !== '1');
}

function applyOpacity() {
  if (win && !win.isDestroyed()) win.setOpacity(Math.min(1, Math.max(0.3, Number(settings.opacity) || 0.94)));
}

function applyDock() {
  if (!IS_MAC || !app.dock) return;
  if (settings.hideDockIcon) app.dock.hide();
  else app.dock.show();
}

function createWindow() {
  let bounds = boundsVisible(settings.bounds) ? settings.bounds : defaultBounds();
  if (devEnv('QC_POS')) {
    const [x, y] = devEnv('QC_POS').split(',').map(Number);
    bounds = { ...bounds, x, y };
  }
  if (devEnv('QC_SIZE')) {
    const [width, height] = devEnv('QC_SIZE').split(',').map(Number);
    bounds = { ...bounds, width, height };
  }

  win = new BrowserWindow({
    ...bounds,
    minWidth: 320,
    minHeight: 260,
    frame: false,
    transparent: false,
    backgroundColor: '#15171c',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: true,
    show: false,
    title: 'QuietCue',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  applyProtection();
  win.setAlwaysOnTop(true, 'screen-saver');
  // 显示 Dock 图标时无法盖在其他应用的全屏空间上（macOS 限制），设置页有说明
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  if (IS_MAC && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);
  applyOpacity();

  // 不允许页面跳走或弹新窗口（比如把文件、链接拖进窗口）
  win.webContents.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const query = {};
  if (devEnv('QC_TAB')) query.tab = devEnv('QC_TAB');
  if (devEnv('QC_DEMO')) query.demo = devEnv('QC_DEMO');
  win.loadFile(path.join(RENDERER_DIR, 'index.html'), { query });

  win.once('ready-to-show', () => {
    if (devEnv('QC_SNAPSHOT')) win.showInactive();
    else win.show();
  });
  win.on('show', updateTrayMenu);
  win.on('hide', () => {
    updateTrayMenu();
    sendToRenderer('shortcut', 'windowHidden');
  });

  let saveTimer = null;
  const rememberBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      settings.bounds = win.getBounds();
      saveSettings();
    }, 500);
  };
  win.on('moved', rememberBounds);
  win.on('resized', rememberBounds);
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });

  // 端到端测试：把一段音频当成"系统声音"喂给渲染进程，走完整的断句 → 转写 → 回答流程
  if (devEnv('QC_TEST_AUDIO')) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        const bytes = fs.readFileSync(devEnv('QC_TEST_AUDIO'));
        sendToRenderer('test:audio', new Uint8Array(bytes));
      }, 800);
    });
  }

  if (devEnv('QC_SNAPSHOT')) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(devEnv('QC_SNAPSHOT'), img.toPNG());
        if (!devEnv('QC_KEEP_OPEN')) quitApp();
      }, Number(devEnv('QC_SNAPSHOT_DELAY') || 1500));
    });
  }
}

// focus=false 时不抢会议软件的焦点
function showWindow(focus) {
  if (!win) return;
  if (IS_MAC && typeof app.show === 'function') app.show();
  if (focus) win.show();
  else win.showInactive();
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible()) win.hide();
  else showWindow(false);
}

function revealWindow() {
  showWindow(true);
  setClickThrough(false);
}

function setClickThrough(on) {
  clickThrough = on;
  if (win) win.setIgnoreMouseEvents(on, { forward: true });
  sendState();
  updateTrayMenu();
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

function sendState() {
  sendToRenderer('app:state', { clickThrough, shortcutErrors: { ...shortcutErrors } });
}

// 以"用户手势"身份在页面里执行动作：getDisplayMedia（抓系统声音）要求有用户手势，
// 全局快捷键、托盘菜单触发时页面本身没有点击，所以用 executeJavaScript(..., true)。
function runShortcut(action) {
  if (!win || win.isDestroyed()) return;
  const code = `window.__qcShortcut && window.__qcShortcut(${JSON.stringify(action)})`;
  win.webContents.executeJavaScript(code, true).catch((err) => console.error('快捷键执行失败', err));
}

// ---------------------------------------------------------------------------
// 快捷键 & 托盘
// ---------------------------------------------------------------------------

function normalizeAccel(a) {
  const mod = IS_MAC ? 'cmd' : 'ctrl';
  return a
    .split('+')
    .map((k) => k.trim().toLowerCase())
    .map((k) => ({ commandorcontrol: mod, cmdorctrl: mod, command: 'cmd', control: 'ctrl', option: 'alt', return: 'enter' })[k] || k)
    .sort()
    .join('+');
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  for (const k of Object.keys(shortcutErrors)) delete shortcutErrors[k];
  const handlers = {
    toggleWindow: () => toggleWindow(),
    clickThrough: () => setClickThrough(!clickThrough),
    ask: () => runShortcut('ask'),
    listen: () => runShortcut('listen'),
    scrollUp: () => runShortcut('scrollUp'),
    scrollDown: () => runShortcut('scrollDown'),
    prompterPlay: () => runShortcut(win && win.isVisible() ? 'prompterPlay' : 'prompterPlayHidden'),
    shot: () => runShortcut('shot'),
  };
  const seen = new Map();
  for (const [name, fn] of Object.entries(handlers)) {
    const accel = String(settings.shortcuts[name] || '').trim();
    if (!accel) continue;
    const norm = normalizeAccel(accel);
    if (seen.has(norm)) {
      shortcutErrors[name] = `和「${SHORTCUT_NAMES[seen.get(norm)]}」重复了`;
      continue;
    }
    seen.set(norm, name);
    try {
      if (!globalShortcut.register(accel, fn)) shortcutErrors[name] = '被其他程序占用';
    } catch (_) {
      shortcutErrors[name] = '格式不对';
    }
  }
  sendState();
}

function trayIcon() {
  const file = IS_MAC ? 'trayTemplate.png' : 'tray.png';
  const candidates = [path.join(__dirname, '..', 'assets', file), path.join(process.resourcesPath || '', 'assets', file)];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p); // 会自动带上同目录的 @2x 版本
      if (IS_MAC) img.setTemplateImage(true);
      return img;
    }
  }
  return nativeImage.createEmpty();
}

function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: win && win.isVisible() ? '隐藏窗口' : '显示窗口', click: toggleWindow },
    { label: '开始 / 停止监听', click: () => runShortcut('listen') },
    { label: '鼠标穿透', type: 'checkbox', checked: clickThrough, click: () => setClickThrough(!clickThrough) },
    {
      label: '打开设置',
      click: () => {
        revealWindow();
        runShortcut('openSettings');
      },
    },
    { type: 'separator' },
    { label: '退出 QuietCue', click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('QuietCue');
  if (IS_WIN) tray.on('click', toggleWindow);
  updateTrayMenu();
}

function quitApp() {
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------------------
// 权限 & 系统声音
// ---------------------------------------------------------------------------

const ALLOWED_PERMISSIONS = new Set(['media', 'display-capture', 'clipboard-sanitized-write', 'clipboard-read']);

function isOurContents(wc) {
  return Boolean(wc && win && !win.isDestroyed() && wc.id === win.webContents.id && isAppUrl(wc.getURL()));
}

function setupSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission) && isOurContents(wc)));
  ses.setPermissionCheckHandler((wc, permission) => ALLOWED_PERMISSIONS.has(permission) && isOurContents(wc));

  // 渲染进程调用 getDisplayMedia 时，直接给"整块屏幕 + 系统声音 loopback"，不弹选择框。
  // 画面轨道会在渲染进程里立刻停掉，只留音频。Windows 上 loopback 采集的是"默认播放设备"。
  ses.setDisplayMediaRequestHandler(
    async (request, callback) => {
      if (!request.frame || !isAppUrl(request.frame.url)) return callback(null);
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        if (!sources.length) return callback(null);
        callback({ video: sources[0], audio: 'loopback' });
      } catch (err) {
        console.error('获取系统声音失败', err);
        callback(null);
      }
    },
    { useSystemPicker: false }
  );
}

function permissionStatus() {
  if (!IS_MAC) return { mic: 'granted', screen: 'granted' };
  return {
    mic: systemPreferences.getMediaAccessStatus('microphone'),
    screen: systemPreferences.getMediaAccessStatus('screen'),
  };
}

const PRIVACY_PANES = {
  mic: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  audio: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture',
};

// ---------------------------------------------------------------------------
// DeepSeek / 转写 API（用 Electron 的 net.fetch，走系统代理）
// ---------------------------------------------------------------------------

function trimSlash(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

function deepseekBase() {
  return trimSlash(settings.deepseekBaseUrl || DEFAULTS.deepseekBaseUrl);
}

// ASR 接口固定在根路径下的 /v1/tools/asr
function deepseekRoot() {
  return deepseekBase().replace(/\/v1$/, '');
}

function isDeepseekHost() {
  return /deepseek\.com/i.test(deepseekBase());
}

function errMsg(err) {
  return String(err && err.message ? err.message : err);
}

async function readError(res) {
  let text = '';
  try {
    text = await res.text();
    const j = JSON.parse(text);
    text = (j.error && (j.error.message || j.error)) || j.message || j.detail || text;
  } catch (_) {
    /* 保留原文 */
  }
  const hint =
    res.status === 401 ? '（API Key 不对或已失效）' : res.status === 402 ? '（账户余额不足）' : res.status === 429 ? '（请求太频繁）' : res.status === 404 ? '（地址或模型名不对）' : '';
  return `HTTP ${res.status}${hint} ${String(text).slice(0, 200)}`.trim();
}

function toBuffer(x) {
  if (!x) return null;
  if (Buffer.isBuffer(x)) return x;
  if (x instanceof ArrayBuffer) return Buffer.from(x);
  if (ArrayBuffer.isView(x)) return Buffer.from(x.buffer, x.byteOffset, x.byteLength);
  return null;
}

function multipart(fields, file) {
  const boundary = '----QuietCue' + crypto.randomBytes(12).toString('hex');
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  parts.push(file.data);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function transcribe(wav, provider = settings.asrProvider) {
  const buf = toBuffer(wav);
  if (!buf || buf.length < 100) throw new Error('音频为空');
  if (buf.length > 8 * 1024 * 1024) throw new Error('音频太大');
  const useDeepseek = provider !== 'openai';
  const key = useDeepseek ? getSecret('deepseekKey') : getSecret('asrKey');
  if (!key) throw new Error(useDeepseek ? '还没填 DeepSeek API Key（设置页）' : '还没填转写服务的 API Key（设置页）');

  const url = useDeepseek ? `${deepseekRoot()}/v1/tools/asr` : `${trimSlash(settings.asrBaseUrl)}/audio/transcriptions`;
  const fields = {};
  if (!useDeepseek) {
    fields.model = settings.asrModel || 'whisper-1';
    fields.response_format = 'json';
    if (settings.asrLanguage) fields.language = settings.asrLanguage;
  }
  const { body, contentType } = multipart(fields, { name: 'speech.wav', type: 'audio/wav', data: buf });

  try {
    return await withRetry(async (signal) => {
      const res = await net.fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': contentType },
        body, // Buffer 可以反复发送
        signal,
      });
      if (!res.ok) throw new HttpError(res.status, await readError(res));
      const json = await res.json();
      return typeof json.text === 'string' ? json.text : '';
    });
  } catch (err) {
    throw new Error('转写失败：' + describeError(err));
  }
}

const inflight = new Map();

function chatBody(messages, stream) {
  const body = {
    model: settings.chatModel || DEFAULTS.chatModel,
    messages,
    stream,
    max_tokens: settings.thinking ? 4000 : 1200,
  };
  if (isDeepseekHost()) body.thinking = { type: settings.thinking ? 'enabled' : 'disabled' };
  if (!settings.thinking) body.temperature = 0.6;
  return body;
}

function sanitizeAsk(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const transcript = Array.isArray(p.transcript)
    ? p.transcript
        .slice(-200)
        .filter((l) => l && typeof l.text === 'string')
        .map((l) => ({ who: l.who === 'me' ? 'me' : 'them', text: l.text.slice(0, 2000), ts: Number(l.ts) || Date.now() }))
    : [];
  return { transcript, extra: typeof p.extra === 'string' ? p.extra.slice(0, 4000) : '', shot: p.shot === true };
}

const CONNECT_TIMEOUT_MS = 25000;
const IDLE_TIMEOUT_MS = 20000;

async function askStream(id, payload) {
  const send = (ev) => sendToRenderer('ai:event', { id, ...ev });
  const key = getSecret('deepseekKey');
  if (!key) return send({ type: 'error', message: '还没填 DeepSeek API Key（设置页）' });

  const ctrl = new AbortController();
  inflight.set(id, ctrl);
  let timer = null;
  let timeoutReason = '';
  const arm = (ms, reason) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timeoutReason = reason;
      ctrl.abort();
    }, ms);
  };

  try {
    const { transcript, extra, shot } = sanitizeAsk(payload);
    const { context, customPrompt } = profiles.activeOf(settings);
    const image = shot ? await captureScreen() : '';
    if (ctrl.signal.aborted) return send({ type: 'cancelled' });
    const messages = buildMessages({ transcript, context, customPrompt, extra, image });
    arm(CONNECT_TIMEOUT_MS, `连接超时（${CONNECT_TIMEOUT_MS / 1000} 秒没有响应）`);
    const res = await net.fetch(`${deepseekBase()}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ ...chatBody(messages, true), ...(shot ? { model: visionModel() } : {}) }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(await readError(res));

    let gotContent = false;
    let streamError = '';
    let truncated = false;
    const parser = createSSEParser((data) => {
      if (data === '[DONE]') return;
      let json;
      try {
        json = JSON.parse(data);
      } catch (_) {
        return;
      }
      if (json.error) {
        streamError = (json.error && (json.error.message || JSON.stringify(json.error))) || '服务端返回错误';
        return;
      }
      const choice = json.choices && json.choices[0];
      if (!choice) return;
      if (choice.finish_reason === 'length') truncated = true;
      const delta = choice.delta;
      if (!delta) return;
      if (delta.reasoning_content) send({ type: 'thinking' });
      if (delta.content) {
        gotContent = true;
        send({ type: 'delta', text: delta.content });
      }
    });

    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    arm(IDLE_TIMEOUT_MS, `回答中断（${IDLE_TIMEOUT_MS / 1000} 秒没有新内容）`);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      arm(IDLE_TIMEOUT_MS, `回答中断（${IDLE_TIMEOUT_MS / 1000} 秒没有新内容）`);
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.end();

    if (streamError) send({ type: 'error', message: streamError });
    else if (!gotContent) send({ type: 'error', message: '模型没有返回内容（可能被内容审核拦截），换个说法再试' });
    else send({ type: 'done', truncated });
  } catch (err) {
    if (timeoutReason) send({ type: 'error', message: timeoutReason });
    else if (ctrl.signal.aborted) send({ type: 'cancelled' });
    else send({ type: 'error', message: errMsg(err) });
  } finally {
    clearTimeout(timer);
    inflight.delete(id);
  }
}

// DeepSeek 目前只有 flash 能看图；用别家接口时按用户填的模型来
function visionModel() {
  const model = settings.chatModel || DEFAULTS.chatModel;
  return isDeepseekHost() && !/flash/i.test(model) ? 'deepseek-flash' : model;
}

const SHOT_MAX_SIDE = 2048;

// 一张一张截：同时截两张时，先完成的会把窗口恢复显示，结果被另一张拍进去
let shotQueue = Promise.resolve();
function captureScreen() {
  const shot = shotQueue.then(grabScreen);
  shotQueue = shot.catch(() => {});
  return shot;
}

// 截下鼠标所在的那块屏幕，返回 data URL。只在内存里，不存文件
async function grabScreen() {
  if (IS_MAC && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    throw new Error('没有"屏幕与系统录音"权限：请到 设置 → 声音来源 打开权限，授权后重启应用');
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { width, height } = display.size;
  const scale = Math.min(display.scaleFactor, SHOT_MAX_SIDE / Math.max(width, height));
  // 本窗口不该进截图：Windows 靠防录屏排除，其他情况先变透明
  const fade = win && win.isVisible() && (IS_MAC || !settings.contentProtection || devEnv('QC_NO_PROTECT') === '1');
  try {
    if (fade) {
      win.setOpacity(0);
      await new Promise((r) => setTimeout(r, 80));
    }
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
    });
    const source = sources.find((s) => s.display_id === String(display.id)) || (sources.length === 1 ? sources[0] : null);
    if (!source || source.thumbnail.isEmpty()) throw new Error('截屏失败，没有拿到画面');
    return `data:image/jpeg;base64,${source.thumbnail.toJPEG(85).toString('base64')}`;
  } finally {
    if (fade) applyOpacity();
  }
}

async function summarize(id) {
  const session = sessions.get(id);
  if (!session) throw new Error('这条记录不在了');
  if (!session.lines.length) throw new Error('这条记录里没有对话，没法总结');
  const key = getSecret('deepseekKey');
  if (!key) throw new Error('还没填 DeepSeek API Key（设置页）');
  const res = await net.fetch(`${deepseekBase()}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...chatBody(buildSummaryMessages(session), false), max_tokens: settings.thinking ? 12000 : 4000 }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(await readError(res));
  const json = await res.json();
  const choice = json.choices && json.choices[0];
  const text = String((choice && choice.message && choice.message.content) || '').trim();
  if (!text) throw new Error('模型没有返回内容（可能被内容审核拦截）');
  return sessions.update(id, {
    summary: choice.finish_reason === 'length' ? `${text}\n\n（总结太长，后面被截断了）` : text,
    lineCount: session.lines.length, // 等结果期间可能又说了新的话
  });
}

// ---------------------------------------------------------------------------
// 实时转写：声音由页面采集后传过来，每个声道一条连接
// ---------------------------------------------------------------------------

const asrStreams = new Map();
let asrStreamSeq = 0;

function realtimeOptions() {
  const key = getSecret('rtKey');
  const url = String(settings.rtUrl || '').trim();
  if (!key) throw new Error('还没填实时转写的 API Key（设置页）');
  const bad = checkStreamUrl(url);
  if (bad) throw new Error(bad);
  return { url, key, model: settings.rtModel || DEFAULTS.rtModel, language: settings.asrLanguage, pauseMs: settings.pauseMs };
}

function startAsrStream(who, watch) {
  const id = ++asrStreamSeq;
  const send = (ev) => sendToRenderer('asr:event', { id, who, ...ev });
  const stream = openAsrStream({
    ...realtimeOptions(),
    watch,
    onStart: () => send({ type: 'started' }),
    onText: (t) => send({ type: 'text', ...t }),
    onError: (message, stalled) => send({ type: 'error', message, stalled }),
    onClose: () => {
      asrStreams.delete(id);
      send({ type: 'closed' });
    },
  });
  asrStreams.set(id, stream);
  return id;
}

function testRealtime() {
  return new Promise((resolve, reject) => {
    let error = '';
    let started = false;
    const stream = openAsrStream({
      ...realtimeOptions(),
      onStart: () => {
        started = true;
        stream.close();
      },
      onText: () => {},
      onError: (message) => (error = message),
      onClose: () => (started ? resolve('实时转写接口正常') : reject(new Error(error || '连接被关闭'))),
    });
  });
}

// ---------------------------------------------------------------------------
// 检查更新
// ---------------------------------------------------------------------------

const RELEASES_URL = 'https://github.com/stargif/quietcue/releases/latest';
const RELEASES_API = 'https://api.github.com/repos/stargif/quietcue/releases/latest';

// 能自己装的：Windows 安装版、签过名的 macOS 版。便携版和没签名的 macOS 版只能提示去下载
const CAN_SELF_UPDATE =
  app.isPackaged && (IS_WIN ? !process.env.PORTABLE_EXECUTABLE_DIR : IS_MAC && require('../package.json').signedBuild === true);

// status：'' 没有更新，available，downloading，ready，error
let update = { status: '', version: '', selfUpdate: CAN_SELF_UPDATE, percent: 0, message: '' };
let updater = null;

function setUpdate(patch) {
  update = { ...update, ...patch };
  sendToRenderer('update:state', update);
}

async function checkUpdate() {
  if (['downloading', 'ready'].includes(update.status)) return update;
  const res = await net.fetch(devEnv('QC_UPDATE_API') || RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`检查更新失败：HTTP ${res.status}`);
  const found = parseRelease(await res.json(), app.getVersion());
  setUpdate(found ? { status: 'available', version: found.version, message: '' } : { status: '', version: '', message: '' });
  return update;
}

function getUpdater() {
  if (updater) return updater;
  updater = require('electron-updater').autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false; // 只在用户点了之后才装
  updater.on('download-progress', (p) => setUpdate({ percent: Math.round(p.percent) }));
  updater.on('update-downloaded', (info) => setUpdate({ status: 'ready', version: info.version }));
  updater.on('error', (err) => setUpdate({ status: 'error', message: errMsg(err).slice(0, 200) }));
  return updater;
}

async function applyUpdate() {
  if (update.status === 'ready') {
    quitting = true; // 否则窗口的 close 会被拦成隐藏
    getUpdater().quitAndInstall();
    return;
  }
  if (!CAN_SELF_UPDATE || update.status === 'error') {
    await shell.openExternal(RELEASES_URL);
    return;
  }
  if (update.status !== 'available') return;
  setUpdate({ status: 'downloading', percent: 0 });
  try {
    await getUpdater().checkForUpdates();
    await getUpdater().downloadUpdate();
  } catch (err) {
    setUpdate({ status: 'error', message: errMsg(err).slice(0, 200) });
  }
}

async function testDeepseek() {
  const key = getSecret('deepseekKey');
  if (!key) throw new Error('先填 API Key');
  const res = await net.fetch(`${deepseekBase()}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...chatBody([{ role: 'user', content: '只回复两个字：正常' }], false), max_tokens: 20 }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(await readError(res));
  const json = await res.json();
  const text = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  return `连接正常（${json.model || settings.chatModel}）：${String(text || '').trim().slice(0, 30)}`;
}

function silentWav(seconds = 1, rate = 16000) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  return buf;
}

// ---------------------------------------------------------------------------
// 导入背景资料
// ---------------------------------------------------------------------------

const MAX_IMPORT_FILES = 20;

// items: [{ name, load: () => Promise<Buffer|Uint8Array> }]，逐个提取，单个失败不影响其他文件
async function extractFiles(items, opts = {}) {
  const files = [];
  const errors = [];
  for (const item of items.slice(0, MAX_IMPORT_FILES)) {
    try {
      files.push(await extractText(item.name, await item.load(), opts));
    } catch (err) {
      if (!(err instanceof ExtractError)) console.error('[import] 读取失败', item.name, err);
      errors.push({ name: item.name, error: err instanceof ExtractError ? err.message : `读取失败：${errMsg(err)}` });
    }
  }
  if (items.length > MAX_IMPORT_FILES) {
    errors.push({ name: '', error: `一次最多导入 ${MAX_IMPORT_FILES} 个文件，其余的没有导入` });
  }
  return { files, errors };
}

// macOS 上选文件窗口以 sheet 形式挂在悬浮窗上，比悬浮窗宽得多；悬浮窗贴着屏幕边时系统会把它挪开
// 给 sheet 腾地方。记下原来的位置，选完放回原处
async function withFileDialog(open) {
  const before = win && !win.isDestroyed() ? win.getPosition() : null;
  try {
    return await open();
  } finally {
    if (before && win && !win.isDestroyed()) {
      const [x, y] = win.getPosition();
      if (x !== before[0] || y !== before[1]) win.setPosition(before[0], before[1]);
    }
  }
}

async function pickContextFiles() {
  const res = await withFileDialog(() =>
    dialog.showOpenDialog(win, {
      title: '导入背景资料',
      buttonLabel: '导入',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '文档（txt、md、docx、pdf）', extensions: SUPPORTED_EXTS.map((e) => e.slice(1)) }],
    })
  );
  if (res.canceled || !res.filePaths.length) return { canceled: true, files: [], errors: [] };
  return extractFiles(
    res.filePaths.map((p) => ({
      name: path.basename(p),
      load: async () => {
        const st = await fs.promises.stat(p);
        if (st.size > MAX_FILE_BYTES) throw new ExtractError('文件超过 30 MB，太大了');
        return fs.promises.readFile(p);
      },
    }))
  );
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function coerceSetting(k, v) {
  const def = DEFAULTS[k];
  if (typeof def === 'boolean') return Boolean(v);
  if (typeof def === 'number') {
    const n = Number(v);
    return clampSetting(k, Number.isFinite(n) ? n : def);
  }
  if (typeof def === 'string') return String(v == null ? '' : v).slice(0, 200000);
  return undefined;
}

function applySettingSideEffects(changed) {
  if (!win) return;
  if ('opacity' in changed) applyOpacity();
  if ('contentProtection' in changed) applyProtection();
  if ('hideDockIcon' in changed) {
    applyDock();
    // 切换 Dock 图标会让窗口失去置顶，重新设一次
    setTimeout(() => win && win.setAlwaysOnTop(true, 'screen-saver'), 200);
  }
  if ('shortcuts' in changed) registerShortcuts();
}

function setupIpc() {
  handle('settings:get', () => publicSettings());

  handle('settings:set', (_e, patch) => {
    if (!patch || typeof patch !== 'object') return publicSettings();
    const changed = {};
    // 资料正文写进当前那套
    const text = {};
    for (const k of ['context', 'customPrompt']) if (typeof patch[k] === 'string') text[k] = patch[k].slice(0, 200000);
    if (Object.keys(text).length) Object.assign(settings, profiles.patchProfile(settings, settings.activeProfile, text));
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULTS) || ['bounds', 'profiles', 'activeProfile'].includes(k)) continue;
      if (SECRET_KEYS.includes(k)) {
        const val = String(v || '').trim();
        if (val !== getSecret(k) || secretErrors.has(k)) {
          settings[k] = encryptSecret(val);
          secretErrors.delete(k);
          changed[k] = true;
        }
      } else if (k === 'shortcuts') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const next = { ...DEFAULT_SHORTCUTS, ...settings.shortcuts };
        for (const [name, accel] of Object.entries(v)) {
          if (name in DEFAULT_SHORTCUTS) next[name] = String(accel == null ? '' : accel).trim().slice(0, 60);
        }
        settings.shortcuts = next;
        changed.shortcuts = true;
      } else {
        const val = coerceSetting(k, v);
        if (val !== undefined && settings[k] !== val) {
          settings[k] = val;
          changed[k] = true;
        }
      }
    }
    saveSettings();
    applySettingSideEffects(changed);
    return publicSettings();
  });

  const PROFILE_ACTIONS = {
    add: (name) => profiles.addProfile(settings, name),
    rename: (name) => profiles.patchProfile(settings, settings.activeProfile, { name: String(name || '') }),
    remove: () => profiles.removeProfile(settings, settings.activeProfile),
    activate: (id) => profiles.activateProfile(settings, id),
  };
  handle('profiles:do', (_e, action, arg) => {
    if (!Object.hasOwn(PROFILE_ACTIONS, action)) throw new Error('不支持的操作');
    const next = PROFILE_ACTIONS[action](arg);
    settings.profiles = next.profiles;
    settings.activeProfile = next.activeProfile;
    saveSettings();
    return publicSettings();
  });

  const saveSession = (raw) => {
    if (settings.saveSessions && raw && typeof raw === 'object') sessions.save({ ...raw, profile: profiles.activeOf(settings).name });
  };
  handle('sessions:save', (_e, raw) => saveSession(raw));
  // 页面关闭时用：异步的来不及送到
  ipcMain.on('sessions:save-sync', (e, raw) => {
    try {
      if (fromApp(e)) saveSession(raw);
    } catch (err) {
      console.error('退出前保存会话记录失败', err);
    }
    e.returnValue = null; // 不设的话页面会一直卡住
  });
  handle('sessions:list', () => sessions.list());
  handle('sessions:get', (_e, id) => sessions.get(id));
  handle('sessions:rename', (_e, id, title) => sessions.update(id, { title: String(title || '') }));
  handle('sessions:remove', (_e, id) => sessions.remove(id));
  handle('sessions:summarize', async (_e, id) => {
    try {
      return { ok: true, session: await summarize(id) };
    } catch (err) {
      return { ok: false, error: describeError(err) };
    }
  });
  handle('sessions:export', async (_e, id) => {
    const session = sessions.get(id);
    if (!session) throw new Error('这条记录不在了');
    const res = await withFileDialog(() =>
      dialog.showSaveDialog(win, {
        title: '导出记录',
        defaultPath: path.join(app.getPath('documents'), exportName(session)),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
    );
    if (res.canceled || !res.filePath) return '';
    await fs.promises.writeFile(res.filePath, toMarkdown(session));
    return path.basename(res.filePath);
  });

  handle('asr:stream-start', (_e, who, opts) => {
    try {
      return { ok: true, id: startAsrStream(String(who).slice(0, 10), !(opts && opts.watch === false)) };
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  });
  ipcMain.on('asr:stream-push', (e, id, samples, voiced) => {
    const stream = fromApp(e) && asrStreams.get(id);
    if (stream && samples instanceof Float32Array && samples.length <= 48000) stream.push(samples, voiced === true);
  });
  handle('asr:stream-stop', (_e, id) => {
    const stream = asrStreams.get(id);
    if (stream) stream.finish();
  });

  handle('update:check', async () => {
    try {
      return { ok: true, update: await checkUpdate() };
    } catch (err) {
      return { ok: false, error: describeError(err) };
    }
  });
  handle('update:apply', () => applyUpdate());

  handle('files:pick', () => pickContextFiles());
  // 拖进窗口的文件由页面读成字节传过来；当提词稿时保留连续空行
  handle('files:extract', (_e, list, opts) =>
    extractFiles(
      (Array.isArray(list) ? list : []).map((f) => ({
        name: String((f && f.name) || ''),
        load: async () => f && f.data,
      })),
      { keepBlankLines: Boolean(opts && opts.keepBlankLines) }
    )
  );

  handle('asr:transcribe', async (_e, wav, provider) => {
    try {
      return { ok: true, text: await transcribe(wav, provider) };
    } catch (err) {
      return { ok: false, error: errMsg(err) };
    }
  });

  handle('ai:ask', (_e, payload) => {
    const id = String((payload && payload.id) || Date.now()).slice(0, 64);
    // 默认只留最新的回答；页面可以用 keepId 指定一个继续生成
    for (const otherId of idsToAbort(inflight.keys(), id, payload && payload.keepId)) inflight.get(otherId).abort();
    askStream(id, payload);
    return id;
  });

  handle('ai:cancel', (_e, id) => {
    const ctrl = inflight.get(String(id));
    if (ctrl) ctrl.abort();
  });

  handle('test:deepseek', async () => {
    try {
      return { ok: true, message: await testDeepseek() };
    } catch (err) {
      return { ok: false, message: errMsg(err) };
    }
  });

  handle('test:asr', async () => {
    try {
      if (settings.asrProvider === 'realtime') return { ok: true, message: await testRealtime() };
      const text = await transcribe(silentWav(1));
      return { ok: true, message: `转写接口正常（静音测试返回：${JSON.stringify(text)}）` };
    } catch (err) {
      return { ok: false, message: errMsg(err) };
    }
  });

  handle('perm:status', () => permissionStatus());
  handle('perm:askMic', async () => {
    if (!IS_MAC) return true;
    return systemPreferences.askForMediaAccess('microphone');
  });
  handle('perm:open', (_e, which) => {
    if (IS_MAC && PRIVACY_PANES[which]) return shell.openExternal(PRIVACY_PANES[which]);
    if (IS_WIN && which === 'mic') return shell.openExternal('ms-settings:privacy-microphone');
    if (IS_WIN && which === 'sound') return shell.openExternal('ms-settings:sound');
    return undefined;
  });

  handle('win:hide', () => {
    if (win) win.hide();
  });
  handle('win:clickThrough', (_e, on) => setClickThrough(Boolean(on)));
  handle('app:quit', () => quitApp());
  handle('app:relaunch', () => {
    app.relaunch();
    quitApp();
  });
  handle('app:state', () => ({ clickThrough, shortcutErrors: { ...shortcutErrors } }));
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

app.on('second-instance', () => revealWindow());
// macOS 从访达 / Spotlight 再次打开时只会触发 activate
app.on('activate', () => revealWindow());

app.whenReady().then(() => {
  if (!gotLock) return;
  if (IS_MAC) {
    // 隐藏 Dock 后仍需要菜单来支持 ⌘C / ⌘V / ⌘A
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { label: 'QuietCue', submenu: [{ label: '退出', accelerator: 'Command+Q', click: quitApp }] },
        { role: 'editMenu' },
      ])
    );
  } else {
    Menu.setApplicationMenu(null);
  }
  applyDock();
  setupSession();
  setupIpc();
  createWindow();
  createTray();
  registerShortcuts();
  if (settings.checkUpdates && (app.isPackaged || devEnv('QC_UPDATE_API'))) {
    setTimeout(() => checkUpdate().catch((err) => console.error('检查更新失败', errMsg(err))), 5000);
  }
});

app.on('before-quit', () => {
  quitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (quitting) app.quit();
});
