'use strict';
// 最小 SSE 解析器：按行解析，空行分发一个事件；处理 \r\n 跨块边界。

function createSSEParser(onData) {
  let buf = '';
  let dataLines = [];

  function dispatch() {
    if (dataLines.length) {
      onData(dataLines.join('\n'));
      dataLines = [];
    }
  }

  function handleLine(line) {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return; // 注释 / keep-alive
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') dataLines.push(value);
  }

  return {
    push(chunk) {
      buf += chunk;
      // 末尾单独的 \r 可能和下一块的 \n 组成 \r\n，先留着
      let keep = '';
      if (buf.endsWith('\r')) {
        keep = '\r';
        buf = buf.slice(0, -1);
      }
      buf = buf.replace(/\r\n?/g, '\n');
      const lines = buf.split('\n');
      buf = lines.pop() + keep;
      for (const line of lines) handleLine(line);
    },
    end() {
      if (buf) {
        handleLine(buf.replace(/\r$/, ''));
        buf = '';
      }
      dispatch();
    },
  };
}

module.exports = { createSSEParser };
