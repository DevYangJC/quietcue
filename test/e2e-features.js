'use strict';
// 端到端测试：会话记录、总结、多套资料、截图提问、提前转写、实时转写、语音跟随、检查更新。
// 本地模拟 DeepSeek、阿里云实时转写和 GitHub 接口，启动真实应用，通过调试端口操作界面。
// 用法：node test/e2e-features.js [输出目录] [upgrade|assist|follow|realtime，省略则各部分同时跑]
// 只能在 macOS 上跑。截图提问要求终端有屏幕录制权限，没有时只检查提示
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qc-e2e-feat-')));
fs.mkdirSync(OUT, { recursive: true });
const PORT = 20000 + Math.floor(Math.random() * 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUESTION = '这个方案多久能上线？';
const SCRIPT = `各位好，今天介绍一下新用户留存方案。\n${'先说现状，次日留存只有百分之二十八。\n'}${'再说做法，新手引导改成选择兴趣标签。\n'}${'最后说计划，三到四周灰度上线。\n'}`.concat('补充材料放在附录里。\n'.repeat(30));

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? '✔' : '✘'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`);
}

// ---- 模拟服务 ----
const log = { asr: [], chat: [], rt: { auth: '', bytes: 0, actions: [] } };
let asrText = QUESTION;

function wsFrame(text) {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255]);
  return Buffer.concat([head, data]);
}

function onUpgrade(req, socket) {
  log.rt.auth = req.headers.authorization;
  const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('error', () => {});
  const sentence = (s) => socket.write(wsFrame(JSON.stringify({ header: { event: 'result-generated' }, payload: { output: { sentence: s } } })));
  let buf = Buffer.alloc(0);
  let step = 0;
  let mine = 0;
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 15;
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4]);
      buf = buf.subarray(off + 4 + len);
      if (op === 1) {
        const { action } = JSON.parse(data.toString()).header;
        log.rt.actions.push(action);
        if (action === 'run-task') socket.write(wsFrame(JSON.stringify({ header: { event: 'task-started' } })));
        if (action === 'finish-task') socket.write(wsFrame(JSON.stringify({ header: { event: 'task-finished' } })));
      } else if (op === 2) {
        log.rt.bytes += len;
        mine += len;
        if (step === 0 && mine > 16000) {
          step = 1;
          sentence({ text: '你们团队有', begin_time: 100, end_time: 400, sentence_end: false });
        } else if (step === 1 && mine > 80000) {
          step = 2;
          sentence({ text: '你们团队有多少人？', begin_time: 100, end_time: 1800, sentence_end: true });
        }
      } else if (op === 8) socket.end();
    }
  });
}

function startMock() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const json = (o) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (req.url === '/release') return json({ tag_name: 'v99.0.0' });
      if (req.url === '/v1/tools/asr') {
        log.asr.push({ at: Date.now(), bytes: body.length });
        await sleep(300);
        return json({ text: asrText });
      }
      const chat = JSON.parse(body.toString());
      log.chat.push({ at: Date.now(), body: chat });
      if (!chat.stream) return json({ choices: [{ finish_reason: 'stop', message: { content: '## 概要\n聊了上线时间。\n## 待办\n- 我：确认排期' } }] });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '**大约 4 到 6 周。**\n- 先确认需求' } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  server.on('upgrade', onUpgrade);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

// ---- 调试端口 ----
async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = pages.find((p) => p.type === 'page' && /index\.html/.test(p.url));
      if (page) return page.webSocketDebuggerUrl;
    } catch (_) {
      /* 还没起来 */
    }
    await sleep(200);
  }
  throw new Error('连不上应用');
}

function cdp(url) {
  const ws = new WebSocket(url);
  const waiting = new Map();
  let seq = 0;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (!waiting.has(m.id)) return;
    const [ok, bad] = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) bad(new Error(m.error.message));
    else ok(m.result);
  };
  const ready = new Promise((r) => (ws.onopen = r));
  const send = async (method, params = {}) => {
    await ready;
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, bad) => waiting.set(id, [ok, bad]));
  };
  const run = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`页面脚本出错：${JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails).slice(0, 400)}`);
    return r.result.value;
  };
  const until = async (expression, ms = 12000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await run(expression);
      if (v) return v;
      await sleep(80);
    }
    throw new Error(`等待超时：${expression}`);
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(r.data, 'base64'));
  };
  return { run, until, shot, close: () => ws.close() };
}

const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click(), true`;
const text = (id) => `document.getElementById(${JSON.stringify(id)}).textContent`;
const setValue = (sel, v, ev = 'input') =>
  `(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event(${JSON.stringify(ev)}, { bubbles: true })); return true; })()`;

function makeWav() {
  const aiff = path.join(OUT, 'q.aiff');
  const wav = path.join(OUT, 'q.wav');
  execFileSync('say', ['-o', aiff, `[[slnc 800]]${QUESTION}[[slnc 2500]]`]);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@48000', '-c', '1', aiff, wav]);
  return wav;
}

function launch(userData, port, wav, playAsOther) {
  const child = spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`, '--use-fake-device-for-media-stream', '--disable-features=AudioServiceSandbox', `--use-file-for-fake-audio-capture=${wav}`], {
    cwd: ROOT,
    env: { ...process.env, QC_USER_DATA: userData, ...(playAsOther ? { QC_TEST_AUDIO: wav } : {}), QC_SIZE: '440,700', QC_POS: '60,80', QC_UPDATE_API: `http://127.0.0.1:${port}/release` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => (child.log += d));
  child.stderr.on('data', (d) => (child.log += d));
  return child;
}

async function quit(page, child) {
  const gone = new Promise((r) => child.on('exit', r));
  page.run('window.qc.quit(), true').catch(() => {});
  await Promise.race([gone, sleep(5000)]);
  if (child.exitCode === null) child.kill();
}


const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// 记录、总结、资料、更新、截图
async function partAssist({ page, child, userData, settingsFile }) {
  await page.until(`window.qc && document.querySelector('#transcriptBody .line.them .txt') && true`);
  await page.until(`/4 到 6 周/.test(${text('answerBody')})`);
  check('提前转写：同一句只上传一次', log.asr.length === 1, `${log.asr.length} 次`);
  check('自动回答只触发一次', log.chat.length === 1, `${log.chat.length} 次`);
  console.log(`  从上传声音到发出回答请求：${log.chat[0].at - log.asr[0].at} 毫秒（其中模拟转写 300 毫秒）`);
  check('旧版资料迁移后照常发给 AI', JSON.stringify(log.chat[0].body.messages).includes('旧资料'));

  await page.run(click('.tab[data-tab=history]'));
  await page.until(`document.querySelector('.session') && true`);
  check('记录列表用对方的话当标题', (await page.run(`document.querySelector('.session b').textContent`)) === QUESTION);
  await page.shot('history-list');
  await page.run(click('.session'));
  await page.until(`!document.getElementById('historyDetail').hidden`);
  await page.run(click('#btnSummarize'));
  await page.until(`/聊了上线时间/.test(${text('sessionBody')})`);
  const sum = log.chat.at(-1).body;
  check('总结请求带着转写，不带背景资料', !sum.stream && sum.messages[1].content.includes(QUESTION) && !JSON.stringify(sum).includes('旧资料'));
  await page.shot('history-detail');
  const dir = path.join(userData, 'sessions');
  const saved = readJson(path.join(dir, fs.readdirSync(dir)[0]));
  check('记录存进一个文件，含对话、回答和总结', fs.readdirSync(dir).length === 1 && saved.lines.length === 1 && saved.answers.length === 1 && Boolean(saved.summary));

  await page.run(click('.tab[data-tab=settings]'));
  await page.run(setValue('#contextInput', '旧资料改过'));
  await page.run(click('#btnProfileAdd'));
  await page.until(`document.getElementById('contextInput').value === ''`);
  await page.run(setValue('#contextInput', '客户甲的资料'));
  await page.run(setValue('#profileName', '客户甲', 'change'));
  await sleep(700);
  const s = readJson(settingsFile);
  check('没保存的修改落在原来那套，两套各存各的', JSON.stringify(s.profiles.map((p) => [p.name, p.context])) === JSON.stringify([['默认', '旧资料改过'], ['客户甲', '客户甲的资料']]), JSON.stringify(s.profiles));
  await page.run(`document.getElementById('profileSelect').scrollIntoView({ block: 'center' }), true`);
  await page.shot('profiles');
  await page.run(setValue('#profileQuick', 'default', 'change'));
  check('助手页能切回原来那套', await page.until(`document.getElementById('contextInput').value === '旧资料改过'`));

  await page.until(`/99\\.0\\.0/.test(${text('updateText')})`);
  check('提示有新版本，不能自己装的只给下载页', (await page.run(text('btnUpdate'))) === '打开下载页');

  await page.run(click('.tab[data-tab=assist]'));
  await page.shot('assist');
  await page.run(setValue('#askInput', '图里是什么'));
  const chats = log.chat.length;
  await page.run(click('#btnShot'));
  const err = await page.until(
    `(() => { const e = document.querySelector('#answerBody .error'); return e ? e.textContent : /4 到 6 周/.test(${text('answerBody')}) && /截图/.test(${text('answerMeta')}) && 'ok'; })()`, 20000);
  if (err === 'ok') {
    const parts = log.chat.at(-1).body.messages[1].content;
    const url = Array.isArray(parts) && parts[1].image_url.url;
    check('截图提问发送 JPEG 和问题', log.chat.length === chats + 1 && /^data:image\/jpeg;base64,/.test(url) && parts[0].text.includes('图里是什么'));
    if (url) fs.writeFileSync(path.join(OUT, 'sent-screen.jpg'), Buffer.from(url.split(',')[1], 'base64'));
  } else check('没有录屏权限时给出提示，不发请求', /权限/.test(err) && log.chat.length === chats, err);

  // 收到回答后马上退出，不等自动保存
  await page.run(setValue('#askInput', '退出前的问题'));
  await page.run(`document.getElementById('askInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), true`);
  await page.until(`/退出前的问题/.test(${text('answerMeta')}) && /4 到 6 周/.test(${text('answerBody')})`);
  await sleep(150);
  await quit(page, child);
  const all = fs.readdirSync(dir).flatMap((f) => readJson(path.join(dir, f)).answers.map((a) => a.question));
  check('马上退出也不丢记录，且仍是同一场', all.includes('退出前的问题') && fs.readdirSync(dir).length === 1, all.join('、'));
}

// 语音跟随：假麦克风循环播放一段话，转写结果由模拟服务决定
async function partFollow({ page }) {
  await page.until(`window.__qcShortcut && true`); // 页面初始化完才能点
  asrText = '新手引导改成选择兴趣标签';
  await page.run(click('.tab[data-tab=prompter]'));
  await page.run(click('#btnPrompterEdit'));
  await page.run(setValue('#prompterEdit', SCRIPT));
  await page.run(click('#btnPrompterEdit'));
  await page.run(click('#prompterFollow'));
  check('打开跟随后隐藏速度条', await page.run(`document.getElementById('prompterFollow').checked && document.getElementById('prompterSpeedBox').hidden`));
  await page.run(click('#btnPrompterPlay'));
  await page.until(`document.getElementById('prompterView').scrollTop > 60`, 15000);
  await sleep(1500);
  const line = await page.run(`(() => {
    const view = document.getElementById('prompterView'), box = view.getBoundingClientRect();
    const y = box.top + parseFloat(document.getElementById('prompterStage').style.getPropertyValue('--guide-top'));
    const pos = document.caretPositionFromPoint(box.left + 60, y);
    return view.textContent.slice(Math.max(0, pos.offset - 6), pos.offset + 6);
  })()`);
  check('念到的那句落在引导带上', /标签/.test(line), line);
  await page.shot('follow');
  await page.run(click('#btnPrompterPlay'));
  const n = log.asr.length;
  await sleep(3500);
  check('暂停后不再上传声音', log.asr.length <= n + 1, `又上传了 ${log.asr.length - n} 次`);
}

async function partRealtime({ page, userData }) {
  await page.until(`window.qc && /你们团队有$/.test((document.querySelector('.line.pending .txt') || {}).textContent || '')`, 15000);
  check('说话途中就出字', true);
  await page.until(`/你们团队有多少人？/.test(${text('transcriptBody')}) && !document.querySelector('.line.pending')`);
  await page.until(`/4 到 6 周/.test(${text('answerBody')})`);
  check('说完后触发自动回答，不走整句接口', log.asr.length === 0 && log.rt.auth === 'Bearer rt' && log.rt.bytes > 80000);
  await page.until(`${text('statusText')} === '未监听'`);
  await sleep(300);
  check('停止监听时正常结束，不报错', log.rt.actions.join() === 'run-task,finish-task' && (await page.run(`document.getElementById('statusbar').hidden`)), log.rt.actions.join());
  await page.run(click('.tab[data-tab=history]'));
  await page.until(`document.querySelector('.session') && true`);
  const dir = path.join(userData, 'sessions');
  check('实时转写的内容也进记录', readJson(path.join(dir, fs.readdirSync(dir)[0])).lines[0].text.includes('多少人'));
}

const PARTS = {
  upgrade: { run: partUpgrade, settings: { saveSessions: undefined } },
  assist: { run: partAssist, settings: { context: '旧资料', customPrompt: '简短' } }, // 旧版设置：单份资料，没有 profiles
  follow: { run: partFollow, audio: false },
  realtime: { run: partRealtime, settings: (port) => ({ asrProvider: 'realtime', rtUrl: `ws://127.0.0.1:${port}/api-ws/v1/inference`, rtKey: 'raw:rt' }) },
};

// 从没有会话记录的旧版升级上来：不替用户打开保存
async function partUpgrade({ page, userData }) {
  await page.until(`window.__qcShortcut && true`);
  await page.until(`/4 到 6 周/.test(${text('answerBody')})`);
  await page.run(click('.tab[data-tab=history]'));
  await page.until(`/已关闭/.test(${text('historyList')})`);
  check('旧版升级后默认不保存对话', !fs.existsSync(path.join(userData, 'sessions')));
}

async function runPart(name) {
  const part = PARTS[name];
  const wav = makeWav();
  const { server, port } = await startMock();
  fs.mkdirSync(OUT, { recursive: true });
  const userData = fs.mkdtempSync(path.join(OUT, 'userdata-')); // 每次用新的，不受上一轮影响
  const settingsFile = path.join(userData, 'settings.json');
  const extra = typeof part.settings === 'function' ? part.settings(port) : part.settings;
  fs.writeFileSync(settingsFile, JSON.stringify({ deepseekKey: 'raw:k', deepseekBaseUrl: `http://127.0.0.1:${port}`, captureMic: false, onboarded: true, saveSessions: true, ...extra }));
  const child = launch(userData, port, wav, part.audio !== false);
  try {
    const page = cdp(await connect());
    await part.run({ page, child, userData, settingsFile });
  } catch (err) {
    check('流程跑完', false, `${err.stack}\n${child.log.slice(-1500)}`);
  } finally {
    if (child.exitCode === null) child.kill();
    server.close();
    server.closeAllConnections();
  }
}

// 各部分互不依赖，各开一个进程同时跑
async function runAll() {
  const jobs = Object.keys(PARTS).map(
    (name) =>
      new Promise((done) => {
        const p = spawn(process.execPath, [__filename, path.join(OUT, name), name]);
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.stderr.on('data', (d) => (out += d));
        p.on('exit', (code) => {
          if (code) failed++;
          console.log(`【${name}】\n${out}`);
          done();
        });
      })
  );
  await Promise.all(jobs);
  console.log(failed ? `${failed} 个部分没通过` : `全部通过；截图在 ${OUT}`);
}

(async () => {
  const name = process.argv[3];
  if (name) await runPart(name);
  else await runAll();
  process.exit(failed ? 1 : 0);
})();
