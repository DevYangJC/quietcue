'use strict';
// 组装发给 DeepSeek 的消息。

const SYSTEM_PROMPT = `你是用户在实时会议/通话中的隐形提词助手，只有用户本人能看到你的输出。
你会收到一段实时语音转写（可能有错别字、断句不准）：「对方」是其他与会者（来自系统声音），「我」是用户本人（来自麦克风）。

你的任务：针对对方最近提出的问题或话题，写出用户可以直接照着说出口的回答。

输出格式：
- 第一行用 **加粗** 写核心回答，一句话，不超过 30 个字。
- 接着 2~4 条要点，每条以 "- " 开头，一句话、口语化，方便直接念出来。
- 如果需要追问澄清，最后加一行 "可以反问：……"。

要求：
- 不复述问题，不客套，不要提到自己是 AI。
- 有背景资料时优先依据背景资料；资料里没有的具体数字、经历、事实不要编造，用稳妥、概括的说法代替。
- 转写里没有明确问题时，根据最近的内容给出用户接下来可以说的话。
- 使用与对话相同的语言回答。`;

const WHO_LABEL = { them: '对方', me: '我' };

function pad(n) {
  return String(n).padStart(2, '0');
}

function formatTime(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatTranscript(lines, maxChars = 6000) {
  const out = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l || !l.text) continue;
    const row = `[${formatTime(l.ts || Date.now())}] ${WHO_LABEL[l.who] || l.who}：${l.text}`;
    if (total + row.length > maxChars && out.length) break;
    out.unshift(row);
    total += row.length + 1;
  }
  return out.join('\n');
}

function buildMessages({ transcript = [], context = '', customPrompt = '', extra = '' } = {}) {
  let system = SYSTEM_PROMPT;
  if (customPrompt && customPrompt.trim()) {
    system += `\n\n用户的额外要求（优先遵守）：\n${customPrompt.trim()}`;
  }

  const parts = [];
  if (context && context.trim()) {
    parts.push(`【背景资料】\n${context.trim().slice(0, 30000)}`);
  }
  const t = formatTranscript(transcript);
  parts.push(`【最近的对话转写】\n${t || '（暂无转写内容）'}`);
  if (extra && extra.trim()) {
    parts.push(`【用户这次想问的】\n${extra.trim()}`);
    parts.push('请直接回答用户这次想问的内容，可以参考对话转写。');
  } else {
    parts.push('请针对对方最近的问题给出回答。');
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

module.exports = { buildMessages, formatTranscript, SYSTEM_PROMPT };
