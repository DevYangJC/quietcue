'use strict';
// 导入背景资料：各种文件转纯文本。
// fixtures/resume.pdf 由 Electron printToPDF 生成（苹方字体，PDF 里的部分汉字映射成部首字符），
// fixtures/resume.docx 由 macOS textutil 从 HTML 转换（含有序列表和表格）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { extractText, decodeText, tidy, ExtractError, MAX_FILE_BYTES } = require('../src/lib/extract');
const { cjkPdf } = require('./fixtures/make-pdf');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
const RADICALS = /[⺀-⿟]/;

async function rejects(promise, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ExtractError, `应抛出 ExtractError，实际：${err && err.stack}`);
    assert.match(err.message, pattern);
    return true;
  });
}

test('文本文件：UTF-8、带 BOM、UTF-16、GBK 都能正确解码', () => {
  const s = '面试准备：项目经历';
  assert.equal(decodeText(Buffer.from(s, 'utf8')), s);
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')])), s);
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])), s);
  // GBK 编码的"面试准备：项目经历"
  assert.equal(decodeText(Buffer.from('c3e6cad4d7bcb1b8a3bacfeec4bfbeadc0fa', 'hex')), s);
  assert.equal(decodeText(new Uint8Array(Buffer.from(s, 'utf8'))), s);
  const be = Buffer.from(s, 'utf16le').swap16();
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), s);
});

test('UTF-8 文件里混进个别坏字节时仍按 UTF-8 解，不会整篇变乱码', () => {
  const b = Buffer.concat([Buffer.from('简历：王小明，'), Buffer.from([0xa0]), Buffer.from('三年经验，负责增长')]);
  assert.equal(decodeText(b), '简历：王小明，\ufffd三年经验，负责增长');
});

test('tidy：统一换行、去行尾空白、合并空行、部首字符换回正常汉字', () => {
  assert.equal(tidy('a  \r\nb\r\n\r\n\r\n\r\nc\u0000\t\n'), 'a\nb\n\nc');
  assert.equal(tidy('王⼩明 ⾼级 ⻚⾯'), '王小明 高级 页面');
  // 兼容汉字（U+F900 区）按 NFC 换成统一汉字
  assert.equal(tidy('\uf900'), '\u8c48');
  assert.equal(tidy('第一段\n\n\n\n第二段', { keepBlankLines: true }), '第一段\n\n\n\n第二段');
});

test('tidy：行中间有很长一串空格也不会卡住（避免正则回溯）', () => {
  const t0 = Date.now();
  const out = tidy('姓名' + ' '.repeat(1e6) + '电话\n' + '\u3000'.repeat(1e6) + '\n结尾' + '\u00a0'.repeat(1e5));
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
  assert.ok(out.startsWith('姓名') && out.endsWith('\n\n结尾'));
});

test('txt / md 文件：返回去掉路径的文件名和整理后的文字', async () => {
  const r = await extractText('../../资料/问答.md', Buffer.from('# 常见问题\r\n\r\n\r\n\r\n- 离职原因：想做更大的产品  \n', 'utf8'));
  assert.equal(r.name, '问答.md');
  assert.equal(r.text, '# 常见问题\n\n- 离职原因：想做更大的产品');
  const gbk = await extractText('notes.TXT', Buffer.from('c3e6cad4', 'hex'));
  assert.equal(gbk.text, '面试');
});

test('docx：提取段落、列表和表格文字，收紧空行和制表符', async () => {
  const { text } = await extractText('简历.docx', fixture('resume.docx'));
  for (const s of ['简历 · 王小明', '求职意向：高级产品经理', '次日留存从 28% 提升到 35%', '数据分析、A/B 测试、SQL', 'CET-6']) {
    assert.ok(text.includes(s), `缺少：${s}\n${text}`);
  }
  assert.ok(!text.includes('\t'), '不应残留制表符');
  assert.ok(!text.includes('\n\n'), '段落之间不应有空行');
});

test('pdf：Chrome 导出的中文 PDF，部首字符会被还原', async () => {
  const { text } = await extractText('简历.pdf', fixture('resume.pdf'));
  for (const s of ['王小明', '求职意向：高级产品经理', '项目经历', '次日留存从 28% 提升到 35%', '兴趣选择页', 'CET-6']) {
    assert.ok(text.includes(s), `缺少：${s}\n${text}`);
  }
  assert.ok(!RADICALS.test(text), `不应残留部首字符：${text}`);
  assert.ok(text.split('\n').length >= 6, '应保留换行');
});

test('pdf：没嵌字体、靠预定义 CMap 的中文 PDF 也能读出文字', async () => {
  const { text } = await extractText('a.pdf', cjkPdf(['面试准备：项目经历', '负责支付系统重构，QPS 提升 3 倍']));
  assert.equal(text, '面试准备：项目经历\n负责支付系统重构，QPS 提升 3 倍');
});

test('连续读多个 PDF 不互相影响', async () => {
  const results = await Promise.all([
    extractText('1.pdf', cjkPdf(['第一份'])),
    extractText('2.pdf', cjkPdf(['第二份'])),
    extractText('3.pdf', fixture('resume.pdf')),
  ]);
  assert.equal(results[0].text, '第一份');
  assert.equal(results[1].text, '第二份');
  assert.ok(results[2].text.includes('王小明'));
});

test('读不了的文件给出能直接看懂的提示', async () => {
  await rejects(extractText('简历.doc', Buffer.from('x')), /\.docx/);
  await rejects(extractText('表格.xlsx', Buffer.from('x')), /只支持/);
  await rejects(extractText('无扩展名', Buffer.from('x')), /只支持/);
  await rejects(extractText('空.txt', Buffer.from('  \n\n ')), /没有文字/);
  await rejects(extractText('坏的.pdf', Buffer.from('这不是 PDF')), /读不了这个 PDF/);
  await rejects(extractText('假的.docx', Buffer.from('这不是 Word')), /读不了这个 Word/);
  await rejects(extractText('扫描件.pdf', cjkPdf([])), /扫描件/);
  await rejects(extractText('大.txt', Buffer.alloc(MAX_FILE_BYTES + 1, 0x61)), /30 MB/);
  await rejects(extractText('x.txt', 'not a buffer'), /无效/);
});
