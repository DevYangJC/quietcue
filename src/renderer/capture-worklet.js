// AudioWorklet：把输入混成单声道，每攒 4096 个采样点发回主线程一次。
// 收到 'stop' 后让 process 返回 false，节点才能被回收。
class QCCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(4096);
    this.n = 0;
    this.alive = true;
    this.port.onmessage = (e) => {
      if (e.data === 'stop') this.alive = false;
    };
  }

  process(inputs) {
    if (!this.alive) return false;
    const input = inputs[0];
    if (input && input.length && input[0]) {
      const channels = input.length;
      const len = input[0].length;
      for (let i = 0; i < len; i++) {
        let v = 0;
        for (let c = 0; c < channels; c++) v += input[c][i];
        this.buf[this.n++] = v / channels;
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf.slice(0));
          this.n = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('qc-capture', QCCaptureProcessor);
