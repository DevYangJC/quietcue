'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { withRetry, isRetryable, describeError, HttpError, TimeoutError } = require('../src/lib/retry');

const FAST = { delaysMs: [1, 2] };

// 前几次依次抛出 errors，之后成功
function failing(errors) {
  const run = async () => {
    run.calls++;
    const err = errors[run.calls - 1];
    if (err) throw err;
    return 'ok';
  };
  run.calls = 0;
  return run;
}

test('withRetry：断网、超时、429、5xx 会重试', async () => {
  const errors = [
    new Error('net::ERR_INTERNET_DISCONNECTED'),
    new Error('net::ERR_CONNECTION_RESET'),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    new TimeoutError('超时'),
    ...[429, 500, 502, 503, 504].map((s) => new HttpError(s, `HTTP ${s}`)),
  ];
  for (const err of errors) {
    const run = failing([err, err]);
    assert.equal(await withRetry(run, FAST), 'ok', err.message);
    assert.equal(run.calls, 3);
  }
});

test('withRetry：Key 不对、余额不足等不重试', async () => {
  const errors = [
    ...[400, 401, 402, 403, 404].map((s) => new HttpError(s, `HTTP ${s}`)),
    new Error('net::ERR_INVALID_URL'),
    new Error('net::ERR_CERT_DATE_INVALID'),
    new SyntaxError('Unexpected token <'),
  ];
  for (const err of errors) {
    const run = failing([err]);
    await assert.rejects(withRetry(run, FAST), (e) => e === err);
    assert.equal(run.calls, 1, err.message);
    assert.equal(isRetryable(err), false);
  }
});

test('withRetry：最多 3 次，间隔递增，最后抛出原错误', async () => {
  const err = new HttpError(500, 'HTTP 500');
  const at = [];
  const run = async () => {
    at.push(Date.now());
    throw err;
  };
  await assert.rejects(withRetry(run, { delaysMs: [40, 120] }), (e) => e === err);
  assert.equal(at.length, 3);
  assert.ok(at[1] - at[0] >= 35, `${at[1] - at[0]}`);
  assert.ok(at[2] - at[1] >= 110, `${at[2] - at[1]}`);
});

test('withRetry：单次超时会中断请求，请求不理会中断也不会挂住', async () => {
  const signals = [];
  const run = (signal) => {
    signals.push(signal);
    return new Promise(() => {});
  };
  await assert.rejects(withRetry(run, { ...FAST, timeoutMs: 30 }), TimeoutError);
  assert.equal(signals.length, 3);
  assert.ok(signals.every((s) => s.aborted));
});

test('withRetry：默认参数下一直没响应，总耗时不超过 35 秒', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const timeouts = [];
  let startedAt = 0;
  const run = (signal) => {
    startedAt = Date.now();
    signal.addEventListener('abort', () => timeouts.push(Date.now() - startedAt));
    return new Promise(() => {});
  };
  let finishedAt = null;
  const done = withRetry(run).catch((err) => {
    finishedAt = Date.now();
    return err;
  });
  await new Promise((r) => setImmediate(r)); // 先让第一次请求发出去，再拨时间
  for (let i = 0; i < 600 && finishedAt === null; i++) {
    t.mock.timers.tick(100);
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(finishedAt !== null && finishedAt <= 35100, `${finishedAt}`);
  assert.ok((await done) instanceof TimeoutError);
  assert.equal(timeouts.length, 3);
  assert.equal(timeouts[0], 15000);
  assert.equal(timeouts[1], 15000);
});

test('withRetry：真实 HTTP 请求重试时，每次都带上完整的 body', async (t) => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks));
      if (bodies.length === 1) return req.socket.destroy(); // 连接断开
      res.writeHead(bodies.length === 2 ? 500 : 200);
      res.end('done');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const body = Buffer.alloc(50000, 7);
  const text = await withRetry(async (signal) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', body, signal });
    if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status}`);
    return res.text();
  }, FAST);
  assert.equal(text, 'done');
  assert.equal(bodies.length, 3);
  for (const b of bodies) assert.ok(b.equals(body));
});

test('describeError：断网和超时有看得懂的中文提示', () => {
  assert.match(describeError(new Error('net::ERR_INTERNET_DISCONNECTED')), /网络断开/);
  assert.match(describeError(new Error('net::ERR_NAME_NOT_RESOLVED')), /接口地址/);
  assert.match(describeError(new TimeoutError('x')), /超时/);
  assert.match(describeError(new Error('net::ERR_CONNECTION_TIMED_OUT')), /超时/);
  assert.match(describeError(new Error('net::ERR_CONNECTION_REFUSED')), /网络连接失败.*ERR_CONNECTION_REFUSED/);
  assert.equal(describeError(new HttpError(401, 'HTTP 401（API Key 不对或已失效）')), 'HTTP 401（API Key 不对或已失效）');
});
