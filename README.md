# QuietCue · 隐形悬浮提词器

一个只有你自己能看到的置顶悬浮窗（macOS / Windows）：

- **防录屏**：共享屏幕、录屏、截图时，对方看不到这个窗口。
- **实时转写**：同时听系统声音（对方）和麦克风（你），自动断句后转成文字。
- **AI 回答建议**：对方问完问题，自动用 DeepSeek 生成一段能直接照着说的回答；也能手动生成或打字提问。
- **提词稿**：粘贴讲稿或直接拖入 `.txt` / `.md` 文件，自动滚动，第一行对准视线引导带。

只需要**一个 DeepSeek API Key**：语音转写用 DeepSeek 的语音识别接口（`/v1/tools/asr`），回答用 `deepseek-flash`。

---

## 安装

### 方式一：用打包好的安装包

到本仓库的 [Releases](../../releases) 页面下载；还没有发布安装包时，按文末"开发"一节自己打包（Mac 上能同时打出 macOS 和 Windows 版）。

| 平台 | 文件 | 说明 |
| --- | --- | --- |
| macOS（Apple 芯片） | `QuietCue-1.0.0-mac-arm64.dmg` | 拖进"应用程序"。没有 Apple 开发者签名，第一次打开要在"访达"里**右键 → 打开**，或到 系统设置 → 隐私与安全性 → "仍要打开" |
| Windows 10/11 x64 | `QuietCue-Setup-1.0.0.exe` | 安装版。SmartScreen 拦截时点"更多信息 → 仍要运行" |
| Windows 10/11 x64 | `QuietCue-1.0.0-portable.exe` | 免安装，双击就能运行 |

### 方式二：源码运行（需要 Node.js 20+）

```bash
npm install
npm start
```

国内网络下载 Electron 慢的话，先设置镜像再安装：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
```

---

## 第一次使用

1. 打开后窗口在屏幕右上角。点 **设置**，填入 DeepSeek API Key（[platform.deepseek.com](https://platform.deepseek.com) 获取）。
2. 点 **测试连接**、**测试转写接口**，两个都显示正常就行。
3. 可选：在"背景资料"里贴上简历、产品资料或讲稿要点，AI 回答会优先参考。
4. 回到 **助手** 页，点 **开始监听**。

### macOS 权限

- **麦克风**：第一次开始监听时系统会询问，点允许。
- **屏幕与系统录音**：抓系统声音要用到它（只取声音，不保存画面）。第一次会弹出授权，或者到 设置 → 声音来源 点"打开系统设置"，勾上 QuietCue，然后**重启应用**。
- 安装包没有 Apple 开发者签名，**升级或重装后**系统会把它当成新应用：需要重新授权上面两项，已保存的 API Key 也可能读不出来（设置页会提示），重新填一次即可。

### Windows 权限

- 麦克风：设置 → 隐私和安全性 → 麦克风，允许桌面应用访问。
- 系统声音不需要额外权限。只采集**默认播放设备**的声音：会议软件要输出到默认的扬声器 / 耳机，输出到其他设备时听不到。

---

## 防录屏效果

| 系统 | 效果 |
| --- | --- |
| Windows 10 2004 及以上 | 系统级排除：共享屏幕、录屏、截图里都不会出现本窗口 |
| macOS | 在 macOS 26.6 上实测：用系统录屏接口截整屏、截单个窗口，都看不到本窗口。但 Electron 官方文档提醒过，部分使用新录屏接口（ScreenCaptureKit）的应用可能仍会拍到 |

**正式使用前，务必自己验证一次**：用手机加入同一个会议，电脑共享屏幕，看手机上能不能看到悬浮窗。

最稳的做法是**只共享单个窗口**（比如 PPT、浏览器），而不是"整个屏幕"。这样不管什么系统、什么会议软件，悬浮窗都不会出现。

其他细节：
- macOS 默认隐藏程序坞图标，Windows 不显示任务栏按钮，共享整个屏幕时不会露出图标。可以通过菜单栏 / 托盘图标找回窗口。
- macOS 上如果在设置里关掉"隐藏程序坞图标"，悬浮窗就不能盖在全屏应用上了。
- 菜单栏或托盘的小图标在共享整个屏幕时是看得到的（样子是三条横线）。

---

## 快捷键

| 功能 | macOS | Windows |
| --- | --- | --- |
| 显示 / 隐藏窗口 | ⌘ \\ | Ctrl + \\ |
| 生成回答 | ⌘ ⇧ ↵ | Ctrl + Shift + Enter |
| 鼠标穿透（点击穿过窗口） | ⌘ ⇧ \\ | Ctrl + Shift + \\ |
| 开始 / 停止监听 | ⌘ ⌥ L | Ctrl + Alt + L |
| 向上 / 向下滚动 | ⌘ ⌥ ↑ / ↓ | Ctrl + Alt + PageUp / PageDown |
| 提词滚动 开 / 停 | ⌘ ⌥ P | Ctrl + Alt + P |
| 取消正在生成的回答 | Esc（窗口有焦点时） | Esc |

全局快捷键会在所有应用里生效。和其他软件冲突的话，可以在 设置 → 快捷键 里修改或清空。

用快捷键显示窗口时**不会抢焦点**，你还停留在会议软件里。

---

## 费用

按 DeepSeek 2026-12 的官方价格：

- 语音转写：$0.116 / 小时音频（限时 5 折 $0.058）。只有检测到有人说话的片段才会上传，静音不计费。
- 回答：`deepseek-flash` 每次几百 token，一场一小时的会议通常不到 ¥1。

也可以在设置里把转写换成其他 OpenAI 兼容接口，比如硅基流动的 `FunAudioLLM/SenseVoiceSmall`（Base URL `https://api.siliconflow.cn/v1`）。

---

## 常见问题

**"我"那一行出现了对方说的话**：你在用外放，麦克风把对方的声音也录进去了。程序会自动去掉重复的内容，但戴耳机效果最好。

**系统声音没有转写**：
- macOS：检查"屏幕与系统录音"权限，授权后要重启应用。
- 看转写区顶部"对方"后面的音量条：有声音时会动。不动说明没采到声音。

**断句太碎或者太慢**：调整 设置 → 断句灵敏度。环境吵就调低，说话声音小就调高。

**自动回答太频繁**：关掉助手页的"自动"开关，需要时按快捷键手动生成。

**模型名报错**：DeepSeek 的模型名会更新，在 设置 → 模型 里改成官方文档里的新名字。

---

## 使用须知

- 录制他人声音前，请告知对方并遵守当地法律法规。
- 请遵守公司、学校、考试和面试的相关规定。

---

## 开发

```
src/
  main.js              主进程：悬浮窗、防录屏、快捷键、托盘、权限、DeepSeek / 转写接口
  preload.js           安全桥接（contextIsolation + sandbox）
  renderer/            界面：助手 / 提词 / 设置；audio.js 采集；capture-worklet.js 混音
  lib/                 断句 VAD、WAV 编码、文本处理、SSE 解析、提示词（Node 和页面共用）
test/
  lib.test.js          单元测试
  e2e-mock.js          端到端测试：模拟 DeepSeek 接口，用 say 合成语音喂进应用（仅 macOS）
```

```bash
npm test                      # 单元测试
node test/e2e-mock.js         # 端到端测试
npm run dist:mac              # 打包 macOS（Apple 芯片 arm64）
npm run dist:mac:x64          # 打包 macOS（Intel x64）
npm run dist:win              # 打包 Windows（x64，可以在 Mac 上交叉打包）
```

国内网络打包前，先设置镜像：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

调试用的环境变量：`QC_NO_PROTECT=1` 关闭防录屏，`QC_DEMO=1` 载入演示数据（这两个只在源码运行时生效，打包后的应用会忽略），`QC_USER_DATA=目录` 使用独立的设置目录。

---

## 许可证

[MIT](LICENSE)
