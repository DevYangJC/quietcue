// 实时音频断句：降采样 + 基于能量的 VAD，把连续音频切成一段段"一句话"。
// 渲染进程（<script> 全局 QCSegmenter）和 Node 测试（require）共用。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.QCSegmenter = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FRAME_MS = 30;

  function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  function rms(frame) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    return Math.sqrt(sum / (frame.length || 1));
  }

  function concat(chunks, total) {
    const out = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  }

  // 流式降采样（盒式平均，自带简单抗混叠），支持非整数倍率（如 44100 -> 16000）。
  class Downsampler {
    constructor(inRate, outRate = 16000) {
      this.ratio = inRate / outRate;
      this.pos = 0;
      this.acc = 0;
      this.count = 0;
    }

    process(input) {
      if (this.ratio <= 1) return Float32Array.from(input);
      const out = new Float32Array(Math.ceil(input.length / this.ratio) + 1);
      let n = 0;
      for (let i = 0; i < input.length; i++) {
        this.acc += input[i];
        this.count++;
        this.pos += 1;
        if (this.pos >= this.ratio) {
          out[n++] = this.acc / this.count;
          this.acc = 0;
          this.count = 0;
          this.pos -= this.ratio;
        }
      }
      return out.subarray(0, n).slice();
    }
  }

  class Segmenter {
    constructor(opts = {}) {
      this.sampleRate = opts.sampleRate || 16000;
      this.frameSize = Math.round((this.sampleRate * FRAME_MS) / 1000);
      this.sensitivity = clamp(opts.sensitivity == null ? 0.5 : opts.sensitivity, 0, 1);
      this.minSpeechMs = opts.minSpeechMs == null ? 300 : opts.minSpeechMs;
      this.maxSilenceMs = opts.maxSilenceMs == null ? 700 : opts.maxSilenceMs;
      this.maxSegmentMs = opts.maxSegmentMs == null ? 12000 : opts.maxSegmentMs;
      this.preRollMs = opts.preRollMs == null ? 300 : opts.preRollMs;
      this.onsetFrames = opts.onsetFrames == null ? 3 : opts.onsetFrames;
      this.absMin = opts.absMin == null ? 0.004 : opts.absMin;
      // 停顿到 earlyMs 就先把这句交出去提前转写，不等 maxSilenceMs；0 表示不用
      this.earlyMs = opts.earlyMs || 0;
      this.onEarly = opts.onEarly || (() => {});
      this.earlySeq = 0;
      this.earlyToken = 0; // 当前有效的快照编号；之后又出声就作废
      this.noiseFloor = opts.initialNoise == null ? 0.002 : opts.initialNoise;

      this.pending = new Float32Array(0);
      this.unread = 0; // 本次收到、还没处理到的采样数
      this.history = []; // 最近 ~5 秒每帧能量，用来估计底噪
      this.preRoll = [];
      this.frames = [];
      this.frameRms = [];
      this.inSpeech = false;
      this.continuation = false;
      this.speechFrames = 0;
      this.silenceFrames = 0;
      this.onsetCount = 0;
      this.frameCounter = 0;
      this.level = 0;
    }

    setSensitivity(v) {
      this.sensitivity = clamp(v, 0, 1);
    }

    // 停顿多久算说完一句
    setMaxSilence(ms) {
      if (!Number.isFinite(ms)) return;
      this.maxSilenceMs = clamp(ms, 300, 2000);
    }

    threshold() {
      const ratio = 4 - 2.5 * this.sensitivity; // 灵敏度 0 → 底噪 4 倍，1 → 1.5 倍
      const absMin = this.absMin * (1.5 - this.sensitivity);
      return Math.max(absMin, this.noiseFloor * ratio);
    }

    isSpeaking() {
      return this.inSpeech;
    }

    push(samples) {
      const segments = [];
      let data = samples;
      if (this.pending.length) {
        data = new Float32Array(this.pending.length + samples.length);
        data.set(this.pending, 0);
        data.set(samples, this.pending.length);
      }
      let offset = 0;
      while (offset + this.frameSize <= data.length) {
        const frame = data.slice(offset, offset + this.frameSize);
        offset += this.frameSize;
        this.unread = data.length - offset;
        const seg = this._processFrame(frame);
        if (seg) segments.push(seg);
      }
      this.pending = data.slice(offset);
      this.unread = this.pending.length;
      return segments;
    }

    flush() {
      if (!this.inSpeech) return null;
      return this._finish(this._trimmedLength());
    }

    // 正在说的这句最近 ms 毫秒的声音；没在说话时返回 null
    tail(ms) {
      if (!this.inSpeech || !this.frames.length) return null;
      const used = this.frames.slice(-Math.ceil(ms / FRAME_MS));
      return concat(used, used.length * this.frameSize);
    }

    _emitEarly() {
      const silentMs = this.silenceFrames * FRAME_MS;
      if (!this.earlyMs || this.earlyToken || silentMs < this.earlyMs || silentMs >= this.maxSilenceMs) return;
      if (!this.continuation && this.speechFrames * FRAME_MS < this.minSpeechMs) return;
      this.earlyToken = ++this.earlySeq;
      const used = this.frames.slice(0, this._trimmedLength());
      this.onEarly({ token: this.earlyToken, samples: concat(used, used.length * this.frameSize), sampleRate: this.sampleRate });
    }

    // 尾部静音只留 200ms
    _trimmedLength() {
      const keepTail = Math.round(200 / FRAME_MS);
      return this.frames.length - Math.max(0, this.silenceFrames - keepTail);
    }

    _updateNoise(level) {
      this.history.push(level);
      const maxHistory = Math.round(5000 / FRAME_MS);
      if (this.history.length > maxHistory) this.history.shift();
      this.frameCounter++;
      if (this.frameCounter % 10 === 0 && this.history.length >= 20) {
        this.noiseFloor = Math.max(1e-4, percentile(this.history, 0.15));
      }
    }

    _processFrame(frame) {
      const level = rms(frame);
      this.level = level;
      this._updateNoise(level);
      const voiced = level > this.threshold();

      if (!this.inSpeech) {
        this.preRoll.push({ frame, level });
        const maxPre = Math.max(this.onsetFrames, Math.round(this.preRollMs / FRAME_MS));
        while (this.preRoll.length > maxPre) this.preRoll.shift();
        this.onsetCount = voiced ? this.onsetCount + 1 : 0;
        if (this.onsetCount >= this.onsetFrames) {
          this.inSpeech = true;
          this.frames = this.preRoll.map((p) => p.frame);
          this.frameRms = this.preRoll.map((p) => p.level);
          this.preRoll = [];
          this.speechFrames = this.onsetCount;
          this.silenceFrames = 0;
          this.onsetCount = 0;
        }
        return null;
      }

      this.frames.push(frame);
      this.frameRms.push(level);
      if (voiced) {
        this.speechFrames++;
        this.silenceFrames = 0;
        this.earlyToken = 0;
      } else {
        this.silenceFrames++;
        this._emitEarly();
      }

      if (this.silenceFrames * FRAME_MS >= this.maxSilenceMs) {
        return this._finish(this._trimmedLength());
      }

      if (this.frames.length * FRAME_MS >= this.maxSegmentMs) {
        // 太长了：在最近 1.5 秒里找最安静的一帧切开，剩下的继续算作下一段。
        const look = Math.min(this.frames.length - 1, Math.round(1500 / FRAME_MS));
        let cut = this.frames.length - 1;
        let minLevel = Infinity;
        for (let i = this.frames.length - look; i < this.frames.length; i++) {
          if (this.frameRms[i] < minLevel) {
            minLevel = this.frameRms[i];
            cut = i;
          }
        }
        const restFrames = this.frames.slice(cut + 1);
        const restRms = this.frameRms.slice(cut + 1);
        const seg = this._finish(cut + 1, true);
        this.inSpeech = true;
        this.continuation = true; // 续段是一句话的后半截，再短也要保留（常常是"…吗？"这类结尾）
        this.frames = restFrames;
        this.frameRms = restRms;
        this.speechFrames = restRms.filter((l) => l > this.threshold()).length;
        this.silenceFrames = 0;
        return seg;
      }
      return null;
    }

    _finish(usedCount, forced) {
      const used = this.frames.slice(0, Math.max(0, usedCount));
      const dropped = (this.frames.length - used.length) * this.frameSize;
      const speechMs = this.speechFrames * FRAME_MS;
      const continuation = this.continuation;
      const earlyToken = forced ? 0 : this.earlyToken;
      this.earlyToken = 0;
      this.inSpeech = false;
      this.continuation = false;
      this.frames = [];
      this.frameRms = [];
      this.speechFrames = 0;
      this.silenceFrames = 0;
      this.preRoll = [];
      const minSpeech = continuation ? FRAME_MS * 2 : this.minSpeechMs;
      if (!forced && speechMs < minSpeech) return null;
      const total = used.reduce((n, f) => n + f.length, 0);
      if (!total) return null;
      const samples = concat(used, total);
      return {
        samples,
        sampleRate: this.sampleRate,
        durationMs: Math.round((samples.length / this.sampleRate) * 1000),
        speechMs,
        earlyToken, // 和提前转写的快照内容相同时是它的编号，否则为 0
        // 片段结尾到"现在"隔了多久：Date.now() - lagMs - durationMs 就是这句的开始时间
        lagMs: Math.round(((dropped + this.unread) / this.sampleRate) * 1000),
      };
    }
  }

  return { Segmenter, Downsampler, rms, FRAME_MS };
});
