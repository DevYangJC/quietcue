'use strict';
// 会话记录：每次会议一个 JSON 文件，存在本机 userData/sessions 下。只在主进程用。

const fs = require('fs');
const path = require('path');

// 编号由页面在一场开始时生成：日期-时间-随机尾巴
const ID_RE = /^\d{8}-\d{6}-[a-z0-9]{4}$/;
const MAX_LINES = 20000;
const MAX_ANSWERS = 2000;
const WHO_LABEL = { them: '对方', me: '我' };

function pad(n) {
  return String(n).padStart(2, '0');
}

function isSessionId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const time = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback);

// 页面传来的内容不直接落盘，只留认识的字段
function sanitizeSession(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const startedAt = time(src.startedAt, Date.now());
  const lines = (Array.isArray(src.lines) ? src.lines : [])
    .filter((l) => l && typeof l.text === 'string' && l.text.trim())
    .slice(-MAX_LINES)
    .map((l) => ({ who: l.who === 'me' ? 'me' : 'them', ts: time(l.ts, startedAt), text: str(l.text, 4000) }))
    .sort((a, b) => a.ts - b.ts);
  const answers = (Array.isArray(src.answers) ? src.answers : [])
    .filter((a) => a && typeof a.text === 'string' && a.text.trim())
    .slice(-MAX_ANSWERS)
    .map((a) => ({ ts: time(a.ts, startedAt), question: str(a.question, 4000), text: str(a.text, 20000) }));
  return { id: src.id, title: str(src.title, 80).trim(), profile: str(src.profile, 40), startedAt, updatedAt: time(src.updatedAt, Date.now()), lines, answers };
}

function defaultTitle(session) {
  const first = session.lines.find((l) => l.who === 'them' && l.text.length >= 4) || session.lines[0];
  const text = first ? first.text : session.answers[0] ? session.answers[0].question : '';
  if (!text) return '未命名会话';
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

function createSessionStore(dir) {
  const fileOf = (id) => {
    if (!isSessionId(id)) throw new Error('会话编号不对');
    return path.join(dir, `${id}.json`);
  };

  function get(id) {
    try {
      const s = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
      return s && s.id === id && Array.isArray(s.lines) && Array.isArray(s.answers) ? s : null;
    } catch (err) {
      if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  // 先写临时文件再改名，写到一半崩溃也不会弄坏已有记录。文件只有本人能读
  function write(session) {
    const file = fileOf(session.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return session;
  }

  // 保存对话内容。标题和总结由别的操作写入，这里保留文件里已有的
  function save(raw) {
    const next = sanitizeSession(raw);
    if (!isSessionId(next.id)) throw new Error('会话编号不对');
    if (!next.lines.length && !next.answers.length) return null;
    const old = get(next.id);
    if (old) {
      next.title = old.title;
      if (old.summary) next.summary = old.summary;
    }
    return write(next);
  }

  function update(id, patch) {
    const old = get(id);
    if (!old) throw new Error('这条记录不在了');
    const next = { ...old };
    if (typeof patch.title === 'string') next.title = patch.title.trim().slice(0, 80);
    if (typeof patch.summary === 'string') next.summary = { text: patch.summary, ts: Date.now(), lineCount: Number.isInteger(patch.lineCount) ? patch.lineCount : old.lines.length };
    return write(next);
  }

  function list() {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    return names
      .filter((n) => n.endsWith('.json') && isSessionId(n.slice(0, -5)))
      .sort()
      .reverse()
      .map((n) => get(n.slice(0, -5)))
      .filter(Boolean)
      .map((s) => ({
        id: s.id,
        title: s.title || defaultTitle(s),
        startedAt: s.startedAt,
        updatedAt: s.updatedAt,
        lineCount: s.lines.length,
        answerCount: s.answers.length,
        hasSummary: Boolean(s.summary),
      }));
  }

  function remove(id) {
    fs.rmSync(fileOf(id), { force: true });
  }

  return { save, get, update, list, remove };
}

function stamp(ts, withDate) {
  const d = new Date(ts);
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return withDate ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}` : hms;
}

function toMarkdown(session) {
  const out = [`# ${session.title || defaultTitle(session)}`, '', `时间：${stamp(session.startedAt, true)} 至 ${stamp(session.updatedAt, true)}`];
  if (session.profile) out.push('', `背景资料：${session.profile}`);
  if (session.summary) out.push('', '## 总结', '', session.summary.text.trim());
  if (session.lines.length) {
    out.push('', '## 对话', '');
    for (const l of session.lines) out.push(`- ${stamp(l.ts)} **${WHO_LABEL[l.who]}**：${l.text.replace(/\s*\n\s*/g, ' ')}`);
  }
  if (session.answers.length) {
    out.push('', '## AI 回答建议');
    for (const a of session.answers) {
      out.push('', `### ${stamp(a.ts)} ${(a.question || '手动生成').replace(/\s*\n\s*/g, ' ')}`, '', a.text.trim());
    }
  }
  return `${out.join('\n')}\n`;
}

// 导出时的默认文件名：去掉各系统不允许的字符
function exportName(session) {
  const title = (session.title || defaultTitle(session)).replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. …]+$/, '');
  return `${stamp(session.startedAt, true).slice(0, 10)} ${title || '会话'}.md`;
}

module.exports = { createSessionStore, isSessionId, sanitizeSession, defaultTitle, toMarkdown, exportName };
