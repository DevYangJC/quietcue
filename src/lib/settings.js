'use strict';
// 设置和请求管理里的纯逻辑，从 main.js 拆出来方便单测。

const RANGES = {
  pauseMs: [400, 1500],
};

// 有范围限制的数字夹到范围内，其他原样返回
function clampSetting(key, value) {
  const range = RANGES[key];
  return range ? Math.min(range[1], Math.max(range[0], value)) : value;
}

// 把设置文件里的内容补成完整设置
function normalizeSettings(raw, defaults) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...defaults, ...src, shortcuts: { ...defaults.shortcuts, ...(typeof src.shortcuts === 'object' ? src.shortcuts : {}) } };
  for (const k of Object.keys(RANGES)) out[k] = clampSetting(k, Number.isFinite(out[k]) ? out[k] : defaults[k]);
  // 加这个字段之前就填过 Key 的是老用户，不用再走新手引导
  if (typeof src.onboarded !== 'boolean') out.onboarded = Boolean(src.deepseekKey || src.asrKey);
  return out;
}

// 发起新回答时要中断哪些进行中的回答；keepId 是要保留的那个
function idsToAbort(activeIds, id, keepId) {
  return [...activeIds].filter((x) => x !== id && !(typeof keepId === 'string' && x === keepId));
}

module.exports = { clampSetting, normalizeSettings, idsToAbort };
