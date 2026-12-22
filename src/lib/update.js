'use strict';
// 版本比较和 GitHub 发布信息的解析。

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(String(v || '').trim());
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: Boolean(m[4]) } : null;
}

// a 比 b 新吗。认不出的版本号一律当作不新，免得误报
function isNewer(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i];
  return y.pre && !x.pre;
}

function parseRelease(json, current) {
  if (!json || json.draft || json.prerelease || !isNewer(json.tag_name, current)) return null;
  return { version: String(json.tag_name).trim().replace(/^v/, '') };
}

module.exports = { isNewer, parseRelease };
