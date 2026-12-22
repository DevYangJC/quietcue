'use strict';
// 多套背景资料：每套有名字、资料正文和额外要求，同一时间只用一套。全是纯函数，返回新的设置字段。

const MAX_PROFILES = 30;
const NAME_MAX = 30;
const DEFAULT_ID = 'default';

function cleanName(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

// 重名时加序号：产品会、产品会 2、产品会 3
function uniqueName(profiles, name, exceptId) {
  const base = cleanName(name) || '新资料';
  const used = new Set(profiles.filter((p) => p.id !== exceptId).map((p) => p.name));
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) {
    const tail = ` ${i}`;
    const candidate = base.slice(0, NAME_MAX - tail.length) + tail;
    if (!used.has(candidate)) return candidate;
  }
}

// 旧版只有一份 context / customPrompt，读进来变成名为「默认」的一套
function normalizeProfiles(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const profiles = [];
  for (const p of Array.isArray(src.profiles) ? src.profiles : []) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id || profiles.some((x) => x.id === p.id)) continue;
    profiles.push({
      id: p.id,
      name: uniqueName(profiles, p.name),
      context: typeof p.context === 'string' ? p.context : '',
      customPrompt: typeof p.customPrompt === 'string' ? p.customPrompt : '',
    });
  }
  if (!profiles.length) {
    profiles.push({
      id: DEFAULT_ID,
      name: '默认',
      context: typeof src.context === 'string' ? src.context : '',
      customPrompt: typeof src.customPrompt === 'string' ? src.customPrompt : '',
    });
  }
  const activeProfile = profiles.some((p) => p.id === src.activeProfile) ? src.activeProfile : profiles[0].id;
  return { profiles, activeProfile };
}

function activeOf(state) {
  return state.profiles.find((p) => p.id === state.activeProfile) || state.profiles[0];
}

function patchProfile(state, id, patch) {
  const profiles = state.profiles.map((p) => {
    if (p.id !== id) return p;
    const next = { ...p };
    if (typeof patch.name === 'string' && cleanName(patch.name)) next.name = uniqueName(state.profiles, patch.name, id);
    if (typeof patch.context === 'string') next.context = patch.context;
    if (typeof patch.customPrompt === 'string') next.customPrompt = patch.customPrompt;
    return next;
  });
  return { ...state, profiles };
}

function addProfile(state, name, id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`) {
  if (state.profiles.length >= MAX_PROFILES) throw new Error(`最多 ${MAX_PROFILES} 套资料`);
  const profile = { id, name: uniqueName(state.profiles, name), context: '', customPrompt: '' };
  return { profiles: [...state.profiles, profile], activeProfile: id };
}

function removeProfile(state, id) {
  if (state.profiles.length <= 1) throw new Error('至少要留一套资料');
  const i = state.profiles.findIndex((p) => p.id === id);
  if (i < 0) return state;
  const profiles = state.profiles.filter((p) => p.id !== id);
  const activeProfile = state.activeProfile === id ? profiles[Math.min(i, profiles.length - 1)].id : state.activeProfile;
  return { profiles, activeProfile };
}

function activateProfile(state, id) {
  if (!state.profiles.some((p) => p.id === id)) throw new Error('这套资料不在了');
  return { ...state, activeProfile: id };
}

module.exports = { normalizeProfiles, activeOf, patchProfile, addProfile, removeProfile, activateProfile, MAX_PROFILES };
