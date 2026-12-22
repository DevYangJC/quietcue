'use strict';
// 网络请求的重试：断网、超时、429、5xx 时重试几次，每次单独计时，总耗时有上限。

const ATTEMPTS = 3;
const TIMEOUT_MS = 15000;
const TOTAL_MS = 35000;
const DELAYS_MS = [700, 1500];
const MIN_ATTEMPT_MS = 1000; // 剩下的时间连这么久都不到就不再试了

// 服务端返回了非 2xx
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class TimeoutError extends Error {}

// Chromium 的错误在 message 里（net::ERR_xxx），Node 的在 code / cause.code 里
function errorDetail(err) {
  if (!err) return '';
  const cause = err.cause || {};
  return [err.message, err.code, cause.message, cause.code].filter(Boolean).join(' ');
}

const NETWORK_RE = /net::ERR_|fetch failed|socket hang up|\b(ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE|UND_ERR_\w+)\b/;
const PERMANENT_RE = /ERR_(INVALID_URL|UNKNOWN_URL_SCHEME|DISALLOWED_URL_SCHEME|UNSAFE_PORT|CERT_\w+|INVALID_ARGUMENT)/; // 重试也不会好

function isTimeout(err) {
  return err instanceof TimeoutError || /ERR_(CONNECTION_)?TIMED_OUT|ETIMEDOUT|UND_ERR_\w*TIMEOUT/.test(errorDetail(err));
}

function isRetryable(err) {
  if (!err) return false;
  if (typeof err.status === 'number') return err.status === 429 || err.status >= 500;
  if (isTimeout(err)) return true;
  const detail = errorDetail(err);
  return NETWORK_RE.test(detail) && !PERMANENT_RE.test(detail);
}

// 给用户看的错误说明
function describeError(err) {
  const detail = errorDetail(err);
  if (err && typeof err.status === 'number') return err.message;
  if (isTimeout(err)) return '请求超时，服务器一直没有响应，检查一下网络或稍后再试';
  if (/ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE)|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN/.test(detail)) {
    return '网络断开了，或者接口地址填错了，检查一下网络';
  }
  if (NETWORK_RE.test(detail)) return `网络连接失败，检查一下网络或代理（${detail.slice(0, 100)}）`;
  return detail || String(err);
}

// 单次执行加超时。除了 abort 还自己计时，免得请求不理会 abort 时一直挂着
function runWithTimeout(run, ms) {
  const ctrl = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new TimeoutError(`超时（${ms}ms）`));
      ctrl.abort();
    }, ms);
  });
  return Promise.race([Promise.resolve().then(() => run(ctrl.signal)), timeout]).finally(() => clearTimeout(timer));
}

// run(signal) 每次都要重新发起请求；非 2xx 时抛 HttpError
async function withRetry(run, { attempts = ATTEMPTS, timeoutMs = TIMEOUT_MS, totalMs = TOTAL_MS, delaysMs = DELAYS_MS } = {}) {
  const deadline = Date.now() + totalMs;
  for (let i = 0; ; i++) {
    try {
      return await runWithTimeout(run, Math.min(timeoutMs, deadline - Date.now()));
    } catch (err) {
      const delay = delaysMs[Math.min(i, delaysMs.length - 1)] || 0;
      const outOfTime = deadline - Date.now() - delay < Math.min(MIN_ATTEMPT_MS, timeoutMs);
      if (i + 1 >= attempts || outOfTime || !isRetryable(err)) throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

module.exports = { withRetry, isRetryable, describeError, HttpError, TimeoutError };
