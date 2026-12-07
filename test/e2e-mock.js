'use strict';
// 端到端测试（macOS，用系统 say 合成中文语音）：
// 本地模拟 DeepSeek 的 ASR 和流式对话接口 → 启动应用 → 把一句"对方提问"的语音当作系统声音喂进去
// → 检查：断句、上传的 WAV 格式、转写结果、自动触发回答、流式输出，最后截取页面画面。
// 用法：node test/e2e-mock.js [输出目录]
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qc-e2e-')));
fs.mkdirSync(OUT, { recursive: true });

const QUESTION = '你们这个方案上线周期大概要多久？中间需要我们配合什么？';
const ANSWER =
  '**一般 4 到 6 周可以上线。**\n- 第一周确认需求，需要贵方指定对接人\n- 中间三周开发联调，需要接口文档和测试账号\n- 最后两周试运行和培训\n可以反问：您期望什么时候上线？';

function pickChineseVoice() {
  try {
    const list = execFileSync('say', ['-v', '?'], { encoding: 'utf8' });
    const line = list.split('\n').find((l) => /zh_CN/.test(l));
    if (line) return line.split(/\s{2,}/)[0].trim();
  } catch (_) {
    /* ignore */
  }
  return null;
}

function makeAudio() {
  const aiff = path.join(OUT, 'question.aiff');
  const wav = path.join(OUT, 'question.wav');
  const voice = pickChineseVoice();
  const args = ['-o', aiff, `[[slnc 1200]]${QUESTION}[[slnc 1800]]`];
  if (voice) args.unshift('-v', voice);
  execFileSync('say', args);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@48000', '-c', '1', aiff, wav]);
  return { wav, voice };
}

function parseWavInMultipart(body) {
  const idx = body.indexOf(Buffer.from('RIFF'));
  if (idx < 0) return null;
  return {
    format: body.toString('ascii', idx + 8, idx + 12),
    channels: body.readUInt16LE(idx + 22),
    sampleRate: body.readUInt32LE(idx + 24),
    bits: body.readUInt16LE(idx + 34),
    dataBytes: body.readUInt32LE(idx + 40),
  };
}

function startMock() {
  const log = { asr: [], chat: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'POST' && req.url === '/v1/tools/asr') {
        const wav = parseWavInMultipart(body);
        log.asr.push({ auth: req.headers.authorization, hasFileField: /name="file"/.test(body.toString('latin1', 0, 400)), wav });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ request_id: 'mock', text: QUESTION, duration_ms: wav ? Math.round((wav.dataBytes / 2 / wav.sampleRate) * 1000) : 0 }));
        return;
      }
      if (req.method === 'POST' && req.url === '/chat/completions') {
        const json = JSON.parse(body.toString('utf8'));
        log.chat.push({ auth: req.headers.authorization, body: json });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const pieces = ANSWER.match(/[\s\S]{1,6}/g);
        for (const p of pieces) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
          await new Promise((r) => setTimeout(r, 25));
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, log, port: server.address().port })));
}

function check(name, ok, detail) {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
}

(async () => {
  const { wav, voice } = makeAudio();
  console.log(`合成语音：${wav}（声音：${voice || '系统默认'}）`);
  const { server, log, port } = await startMock();

  const userData = path.join(OUT, 'userdata');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'settings.json'),
    JSON.stringify({ deepseekKey: 'raw:test-key', deepseekBaseUrl: `http://127.0.0.1:${port}`, captureMic: false, autoAnswer: true })
  );

  const snapshot = path.join(OUT, 'e2e.png');
  const electron = require('electron'); // 在 Node 里 require 得到的是可执行文件路径
  const child = spawn(electron, ['.'], {
    cwd: ROOT,
    env: {
      ...process.env,
      QC_USER_DATA: userData,
      QC_TEST_AUDIO: wav,
      QC_SNAPSHOT: snapshot,
      QC_SNAPSHOT_DELAY: '11000',
      QC_POS: '60,80',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.on('data', (d) => (stderr += d));
  const code = await new Promise((r) => child.on('exit', r));
  server.close();

  console.log(`应用退出码：${code}`);
  check('收到转写请求', log.asr.length >= 1, `${log.asr.length} 次`);
  const a = log.asr[0];
  if (a) {
    check('转写请求带 Bearer Key', a.auth === 'Bearer test-key');
    check('multipart 里有 file 字段', a.hasFileField);
    check(
      '上传的是 16kHz 单声道 16-bit WAV',
      a.wav && a.wav.format === 'WAVE' && a.wav.sampleRate === 16000 && a.wav.channels === 1 && a.wav.bits === 16,
      a.wav ? `${a.wav.sampleRate}Hz ${a.wav.channels}ch ${a.wav.bits}bit ${(a.wav.dataBytes / 32000).toFixed(2)}s` : '无 WAV'
    );
  }
  check('只自动触发了一次回答', log.chat.length === 1, `${log.chat.length} 次`);
  const c = log.chat[0];
  if (c) {
    check('对话请求参数正确', c.body.model === 'deepseek-flash' && c.body.stream === true && c.auth === 'Bearer test-key', `model=${c.body.model} stream=${c.body.stream}`);
    const userMsg = (c.body.messages[1] || {}).content || '';
    check('提示词里带着对方的提问', userMsg.includes(`对方：${QUESTION}`));
  }
  check('生成了页面截图', fs.existsSync(snapshot), snapshot);
  const errLines = stderr.split('\n').filter((l) => /error|失败/i.test(l) && !/gpu_process|network_service|mach_port_rendezvous|shared_memory_switch/i.test(l));
  if (errLines.length) console.log('应用日志里的报错：\n' + errLines.join('\n'));
})();
