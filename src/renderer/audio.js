// 音频采集：麦克风（我）+ 系统声音（对方），各自断句后回调整段音频。
(function () {
  'use strict';
  const { Segmenter, Downsampler } = window.QCSegmenter;

  let ctx = null;
  let workletReady = null;
  let active = 0;

  async function getContext() {
    if (!ctx || ctx.state === 'closed') {
      try {
        // 固定 48k，避免蓝牙耳机等把系统采样率拉到 8k/16k 以下时降采样出错
        ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      } catch (_) {
        ctx = new AudioContext({ latencyHint: 'interactive' });
      }
      workletReady = null;
    }
    if (!workletReady) {
      workletReady = ctx.audioWorklet.addModule('capture-worklet.js').catch((err) => {
        workletReady = null; // 失败了下次重试
        throw err;
      });
    }
    await workletReady;
    if (ctx.state === 'suspended') await ctx.resume();
    return ctx;
  }

  // 没有任何采集时关掉 AudioContext，释放音频线程
  function releaseContextIfIdle() {
    if (active === 0 && ctx && ctx.state !== 'closed') {
      ctx.close().catch(() => {});
      ctx = null;
      workletReady = null;
    }
  }

  function stopTracks(stream) {
    if (stream) for (const t of stream.getTracks()) t.stop();
  }

  class StreamCapture {
    constructor({ who, stream, sensitivity, maxSilenceMs, earlyMs, onEarly, onAudio, onSegment, onLevel, onEnded }) {
      this.who = who;
      this.stream = stream;
      this.onSegment = onSegment;
      this.onAudio = onAudio || (() => {}); // 每一小块 16k 声音，实时转写用
      this.onLevel = onLevel || (() => {});
      this.onEnded = onEnded || (() => {});
      this.segmenter = new Segmenter({ sampleRate: 16000, sensitivity, maxSilenceMs, earlyMs, onEarly: (snap) => onEarly && onEarly(this.who, snap) });
      this.nodes = [];
      this.lastLevelAt = 0;
      this.peakLevel = 0;
      this.stopped = false;
      this.started = false;
    }

    async start() {
      try {
        const ac = await getContext();
        if (this.stopped) throw new Error('已取消');
        this.downsampler = new Downsampler(ac.sampleRate, 16000);
        const source = ac.createMediaStreamSource(this.stream);
        const node = new AudioWorkletNode(ac, 'qc-capture');
        const sink = ac.createGain();
        sink.gain.value = 0; // 只是为了让音频图被持续拉取，不会出声
        source.connect(node);
        node.connect(sink);
        sink.connect(ac.destination);
        this.nodes = [source, node, sink];
        node.port.onmessage = (e) => this._onChunk(e.data);
        for (const track of this.stream.getAudioTracks()) {
          track.addEventListener('ended', () => this.onEnded(this.who));
        }
        this.started = true;
        active++;
      } catch (err) {
        this._teardown();
        throw err;
      }
    }

    _onChunk(chunk) {
      if (this.stopped) return;
      const down = this.downsampler.process(chunk);
      this.onAudio(down);
      const segments = this.segmenter.push(down);
      if (this.segmenter.level > this.peakLevel) this.peakLevel = this.segmenter.level;
      const now = performance.now();
      if (now - this.lastLevelAt > 80) {
        this.lastLevelAt = now;
        this.onLevel(this.who, this.segmenter.level, this.segmenter.threshold(), this.segmenter.isSpeaking());
      }
      for (const seg of segments) this.onSegment(this.who, seg);
    }

    isSpeaking() {
      return this.segmenter.isSpeaking();
    }

    tail(ms) {
      return this.segmenter.tail(ms);
    }

    setSensitivity(v) {
      this.segmenter.setSensitivity(v);
    }

    setMaxSilence(ms) {
      this.segmenter.setMaxSilence(ms);
    }

    _teardown() {
      const node = this.nodes[1];
      if (node) {
        node.port.onmessage = null;
        try {
          node.port.postMessage('stop');
        } catch (_) {
          /* ignore */
        }
      }
      for (const n of this.nodes) {
        try {
          n.disconnect();
        } catch (_) {
          /* ignore */
        }
      }
      this.nodes = [];
      stopTracks(this.stream);
    }

    stop() {
      if (this.stopped) return;
      this.stopped = true;
      if (this.started) {
        const tail = this.segmenter.flush();
        if (tail) this.onSegment(this.who, tail);
        active = Math.max(0, active - 1);
      }
      this._teardown();
      this.onLevel(this.who, 0, 0, false);
      releaseContextIfIdle();
    }
  }

  // 返回 { stream, fellBack }：保存的麦克风被拔掉时自动退回系统默认
  async function openMic(deviceId) {
    const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    if (deviceId && deviceId !== 'default') {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: deviceId } }, video: false });
        return { stream, fellBack: false };
      } catch (err) {
        if (err && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: base, video: false });
          return { stream, fellBack: true };
        }
        throw err;
      }
    }
    return { stream: await navigator.mediaDevices.getUserMedia({ audio: base, video: false }), fellBack: false };
  }

  async function openSystemAudio() {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: true,
      video: { width: 320, height: 180, frameRate: 1 },
    });
    for (const t of stream.getVideoTracks()) {
      t.stop();
      stream.removeTrack(t);
    }
    if (!stream.getAudioTracks().length) {
      throw new Error('没有拿到系统声音（系统未提供音频轨道）');
    }
    return stream;
  }

  async function listMics() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'audioinput');
    } catch (_) {
      return [];
    }
  }

  window.QCAudio = { StreamCapture, openMic, openSystemAudio, listMics, stopTracks };
})();
