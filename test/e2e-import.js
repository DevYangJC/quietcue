'use strict';
// 端到端测试：导入背景资料。
// 启动应用（带 Chrome 调试端口）→ 在设置页模拟拖入 PDF / Word / 不支持的文件 → 检查资料框、字数、提示、
// 保存到磁盘的设置；再在助手页拖入 Word，检查是否进了提词稿。最后截一张设置页的图。
// 用法：node test/e2e-import.js [输出目录] [打包后的可执行文件，省略则用源码运行]
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { cjkPdf } = require('./fixtures/make-pdf');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qc-e2e-import-')));
const EXE = process.argv[3] ? path.resolve(process.argv[3]) : null;
const PORT = 9300 + Math.floor(Math.random() * 500);
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

async function connect() {
  for (let i = 0; i < 100; i++) {
    try {
      const pages = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      const page = pages.find((p) => p.type === 'page' && /index\.html/.test(p.url));
      if (page) return page.webSocketDebuggerUrl;
    } catch (_) {
      /* 应用还没起来 */
    }
    await sleep(200);
  }
  throw new Error('连不上应用的调试端口');
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };
  const ready = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const send = async (method, params = {}) => {
    await ready;
    const id = ++seq;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
  };
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`页面脚本出错：${JSON.stringify(r.exceptionDetails).slice(0, 500)}`);
    return r.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

// 在页面里构造 File 并派发 drop 事件
function dropScript(selector, files) {
  const list = files.map((f) => ({ name: f.name, b64: Buffer.from(f.data).toString('base64') }));
  return `(() => {
    const dt = new DataTransfer();
    for (const f of ${JSON.stringify(list)}) {
      const bin = atob(f.b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name));
    }
    const el = document.querySelector(${JSON.stringify(selector)});
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    return true;
  })()`;
}

async function waitFor(page, expression, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await page.evaluate(expression);
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`等待超时：${expression}`);
}

async function main() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-e2e-import-ud-'));
  const env = { ...process.env, QC_USER_DATA: userData, QC_DEV: '1', QC_SIZE: '440,760' };
  const args = [`--remote-debugging-port=${PORT}`];
  const child = EXE
    ? spawn(EXE, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(path.join(ROOT, 'node_modules', '.bin', 'electron'), ['.', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok });
    console.log(`${ok ? '✔' : '✘'} ${name}${ok || !detail ? '' : `\n    ${detail}`}`);
  };

  try {
    const page = cdp(await connect());
    await waitFor(page, `!!(window.qc && document.getElementById('contextInput') && document.getElementById('contextCount').textContent)`);

    // 设置页：已有一段资料，再拖入三个能读的文件和一个 .doc
    await page.evaluate(`(() => {
      document.querySelector('.tab[data-tab=settings]').click();
      const box = document.getElementById('contextInput');
      box.value = '自我介绍要点：三年增长产品经验';
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await page.evaluate(
      dropScript('#contextInput', [
        { name: '简历.pdf', data: fs.readFileSync(path.join(__dirname, 'fixtures', 'resume.pdf')) },
        { name: '简历.docx', data: fs.readFileSync(path.join(__dirname, 'fixtures', 'resume.docx')) },
        { name: '项目.pdf', data: cjkPdf(['支付系统重构：QPS 提升 3 倍']) },
        { name: '旧简历.doc', data: Buffer.from('x') },
      ])
    );
    const r = await waitFor(
      page,
      `(() => { const el = document.getElementById('contextImportResult'); const t = el.textContent;
        return t && t !== '正在读取…' && { result: t, ok: [...el.querySelectorAll('.ok')].map((x) => x.textContent),
          err: [...el.querySelectorAll('.err')].map((x) => x.textContent), value: document.getElementById('contextInput').value,
          count: document.getElementById('contextCount').textContent }; })()`
    );
    check('已有资料保留在最前面', r.value.startsWith('自我介绍要点：三年增长产品经验\n\n【简历.pdf】\n'), r.value.slice(0, 80));
    check('PDF 文字导入且部首字符已还原', r.value.includes('【简历.pdf】\n简历 · 王小明') && r.value.includes('次日留存从 28% 提升到 35%') && !/[⺀-⿟]/.test(r.value));
    check('Word 文字导入', r.value.includes('【简历.docx】\n简历 · 王小明'));
    check('靠 CMap 的 PDF 导入', r.value.includes('【项目.pdf】\n支付系统重构：QPS 提升 3 倍'));
    check('成功的一行（绿色）列出导入的文件和字数', r.ok.length === 1 && /^已导入 简历\.pdf、简历\.docx、项目\.pdf，共 [\d,]+ 字$/.test(r.ok[0]), JSON.stringify(r.ok));
    check('失败的一行（红色）提示 .doc 另存为 .docx', r.err.length === 1 && /^旧简历\.doc：.*\.docx/.test(r.err[0]), JSON.stringify(r.err));
    check('字数显示', new RegExp(`^${r.value.trim().length.toLocaleString('en-US')} / 30,000 字$`).test(r.count), r.count);

    await sleep(900);
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    check('资料已保存到设置文件', saved.profiles[0].context === r.value, String(saved.profiles[0].context).slice(0, 80));

    await page.evaluate(`document.getElementById('contextField').scrollIntoView({ block: 'center' }), true`);
    await sleep(300);
    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'settings-import.png'), Buffer.from(shot.data, 'base64'));

    // 超过 3 万字时字数变色提示
    await page.evaluate(`(() => {
      const box = document.getElementById('contextInput');
      box.value = '字'.repeat(30001);
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const over = await page.evaluate(`(() => { const el = document.getElementById('contextCount'); return { text: el.textContent, cls: el.className }; })()`);
    check('超过 3 万字时提示 AI 看不到', /30,001 字，超出 30,000 的部分 AI 看不到/.test(over.text) && /over/.test(over.cls), JSON.stringify(over));

    // 原有资料已满 3 万字时再导入：明确提示新内容 AI 看不到；不支持的格式不读内容也能给出提示
    await page.evaluate(`(document.getElementById('contextImportResult').textContent = ''), true`);
    await page.evaluate(
      dropScript('#contextInput', [
        { name: '补充.md', data: Buffer.from('# 补充\n离职原因：想做更大的产品') },
        { name: '录屏.mp4', data: Buffer.alloc(1024) },
      ])
    );
    const full = await waitFor(
      page,
      `(() => { const el = document.getElementById('contextImportResult'); const t = el.textContent;
        return t && t !== '正在读取…' && { ok: [...el.querySelectorAll('.ok')].map((x) => x.textContent), err: [...el.querySelectorAll('.err')].map((x) => x.textContent) }; })()`
    );
    check(
      '资料已满时提示新内容 AI 看不到',
      full.ok.length === 1 && full.err.some((t) => /原有资料已满 30,000 字/.test(t)) && full.err.some((t) => /^录屏\.mp4：只支持/.test(t)),
      JSON.stringify(full)
    );

    // 助手页拖入 Word：进提词稿
    await page.evaluate(`document.querySelector('.tab[data-tab=assist]').click(), true`);
    await page.evaluate(dropScript('body', [{ name: '讲稿.docx', data: fs.readFileSync(path.join(__dirname, 'fixtures', 'resume.docx')) }]));
    const p = await waitFor(
      page,
      `(() => { const v = document.getElementById('prompterEdit').value;
        return v.includes('王小明') && { active: document.querySelector('.tab.active').dataset.tab, view: document.getElementById('prompterView').textContent }; })()`
    );
    check('其他页拖入的 Word 进了提词稿', p.active === 'prompter' && p.view.includes('次日留存'), JSON.stringify(p).slice(0, 120));

    // 讲稿里用来停顿的连续空行要保留
    await page.evaluate(dropScript('body', [{ name: '讲稿.txt', data: Buffer.from('开场白\n\n\n\n停顿后继续') }]));
    const kept = await waitFor(page, `(() => { const v = document.getElementById('prompterEdit').value; return v.startsWith('开场白') && v; })()`);
    check('拖入讲稿保留连续空行', kept === '开场白\n\n\n\n停顿后继续', JSON.stringify(kept));

    page.close();
  } catch (err) {
    check('流程跑完', false, err.stack);
    console.log(log.slice(-2000));
  } finally {
    child.kill();
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过；截图：${path.join(OUT, 'settings-import.png')}`);
  process.exit(failed ? 1 : 0);
}

main();
