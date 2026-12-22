'use strict';
// 正式签名并公证的 macOS 打包配置，在 package.json 的 build 基础上改。
// 需要：钥匙串里有 "Developer ID Application" 证书（或设置 CSC_LINK / CSC_KEY_PASSWORD），
// 以及公证用的 APPLE_ID、APPLE_APP_SPECIFIC_PASSWORD、APPLE_TEAM_ID 三个环境变量。
const { build } = require('./package.json');

const missing = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'].filter((k) => !process.env[k]);
if (missing.length) throw new Error(`公证还缺环境变量：${missing.join('、')}`);

const { identity, ...mac } = build.mac; // 去掉临时签名，让它自动找 Developer ID 证书

module.exports = {
  ...build,
  forceCodeSigning: true, // 没找到证书就报错，不要悄悄打出没签名的包
  extraMetadata: { signedBuild: true }, // 应用靠它判断能不能自己更新
  mac: {
    ...mac,
    hardenedRuntime: true,
    entitlements: 'assets/entitlements.mac.plist',
    entitlementsInherit: 'assets/entitlements.mac.plist',
    notarize: true,
  },
};
