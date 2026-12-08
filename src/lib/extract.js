'use strict';
// 把导入的文件转成纯文本：txt / md 等文本文件、Word（.docx）、PDF。只在主进程里用。

const path = require('path');
const { pathToFileURL } = require('url');

const MAX_FILE_BYTES = 30 * 1024 * 1024;
const TEXT_EXTS = ['.txt', '.md', '.markdown', '.text', '.csv'];
const SUPPORTED_EXTS = [...TEXT_EXTS, '.docx', '.pdf'];

class ExtractError extends Error {}

function fail(msg) {
  return new ExtractError(msg);
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw fail('文件内容无效');
}

// 文本文件：认 BOM；不是 UTF-8 时按 GB18030 解（Windows 记事本早年默认存成 GBK）。
// UTF-8 文件里偶尔混进几个坏字节（截断、拼接、混入 Windows-1252 引号）时仍按 UTF-8，免得整篇变乱码
function decodeText(data) {
  const b = toBuffer(data);
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  const utf8 = new TextDecoder('utf-8').decode(b);
  let bad = 0;
  for (let i = utf8.indexOf('\ufffd'); i >= 0; i = utf8.indexOf('\ufffd', i + 1)) bad++;
  if (bad <= Math.max(3, utf8.length * 0.001)) return utf8;
  return new TextDecoder('gb18030').decode(b);
}

// PDF 里的汉字常被映射成长得一样的"部首"字符（如 ⼩ U+2F29、⻚ U+2EDA），
// 按 Unicode EquivalentUnifiedIdeograph.txt 换回正常汉字，否则 AI 读起来像乱码
const RADICALS_FROM = '⺁⺂⺃⺄⺅⺆⺇⺈⺉⺊⺋⺌⺍⺎⺏⺐⺑⺒⺓⺔⺕⺖⺗⺘⺙⺛⺜⺝⺞⺟⺠⺡⺢⺣⺤⺥⺦⺧⺨⺩⺪⺫⺬⺭⺮⺯⺰⺱⺲⺳⺴⺵⺶⺷⺸⺹⺺⺻⺼⺽⺾⺿⻀⻁⻂⻃⻄⻅⻆⻇⻈⻉⻊⻋⻌⻍⻎⻏⻐⻑⻒⻓⻔⻕⻖⻗⻘⻙⻚⻛⻜⻝⻞⻟⻠⻡⻢⻣⻤⻥⻦⻧⻨⻩⻪⻫⻬⻭⻮⻯⻰⻱⻲⻳⼀⼁⼂⼃⼄⼅⼆⼇⼈⼉⼊⼋⼌⼍⼎⼏⼐⼑⼒⼓⼔⼕⼖⼗⼘⼙⼚⼛⼜⼝⼞⼟⼠⼡⼢⼣⼤⼥⼦⼧⼨⼩⼪⼫⼬⼭⼮⼯⼰⼱⼲⼳⼴⼵⼶⼷⼸⼹⼺⼻⼼⼽⼾⼿⽀⽁⽂⽃⽄⽅⽆⽇⽈⽉⽊⽋⽌⽍⽎⽏⽐⽑⽒⽓⽔⽕⽖⽗⽘⽙⽚⽛⽜⽝⽞⽟⽠⽡⽢⽣⽤⽥⽦⽧⽨⽩⽪⽫⽬⽭⽮⽯⽰⽱⽲⽳⽴⽵⽶⽷⽸⽹⽺⽻⽼⽽⽾⽿⾀⾁⾂⾃⾄⾅⾆⾇⾈⾉⾊⾋⾌⾍⾎⾏⾐⾑⾒⾓⾔⾕⾖⾗⾘⾙⾚⾛⾜⾝⾞⾟⾠⾡⾢⾣⾤⾥⾦⾧⾨⾩⾪⾫⾬⾭⾮⾯⾰⾱⾲⾳⾴⾵⾶⾷⾸⾹⾺⾻⾼⾽⾾⾿⿀⿁⿂⿃⿄⿅⿆⿇⿈⿉⿊⿋⿌⿍⿎⿏⿐⿑⿒⿓⿔⿕';
const RADICALS_TO = '厂乛乚乙亻冂𠘨刀刂卜㔾小小兀尣尢𡯂巳幺彑𫜹忄心扌攵旡日月歺母民氵氺灬爫爫丬牛犭王𤴔目示礻𥫗糹纟罓罒㓁冗𦉫羊𦍌𦍋耂肀聿肉𦥑艹艹艹虎衤覀西见角𧢲讠贝𧾷车辶辶辶邑钅長镸长门𨸏阝雨青韦页风飞食𩙿飠饣𩠐马骨鬼鱼鸟卤麦黄黾斉齐歯齿竜龙龜亀龟一丨丶丿乙亅二亠人儿入八冂冖冫几凵刀力勹匕匚匸十卜卩厂厶又口囗土士夂夊夕大女子宀寸小尢尸屮山巛工己巾干幺广廴廾弋弓彐彡彳心戈戶手支攴文斗斤方无日曰月木欠止歹殳毋比毛氏气水火爪父爻爿片牙牛犬玄玉瓜瓦甘生用田疋疒癶白皮皿目矛矢石示禸禾穴立竹米糸缶网羊羽老而耒耳聿肉臣自至臼舌舛舟艮色艸虍虫血行衣襾見角言谷豆豕豸貝赤走足身車辛辰辵邑酉釆里金長門阜隶隹雨靑非面革韋韭音頁風飛食首香馬骨高髟鬥鬯鬲鬼魚鳥鹵鹿麥麻黃黍黑黹黽鼎鼓鼠鼻齊齒龍龜龠';
const RADICAL_MAP = (() => {
  const from = Array.from(RADICALS_FROM);
  const to = Array.from(RADICALS_TO);
  const m = new Map();
  from.forEach((c, i) => m.set(c, to[i]));
  return m;
})();

// 统一换行、去掉行尾空白和控制字符、合并多余空行（keepBlankLines：讲稿里用空行控制停顿，保留）。
// 行尾空白用 trimEnd 逐行去掉：/\s+$/m 这类正则遇到行中间一长串空格会平方级回溯，几万个空格就能卡住主进程
function tidy(text, { keepBlankLines = false } = {}) {
  let s = String(text)
    .replace(/[\u2e80-\u2fdf]/g, (c) => RADICAL_MAP.get(c) || c)
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n');
  if (!keepBlankLines) s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

async function docxText(buf) {
  const mammoth = require('mammoth');
  let res;
  try {
    res = await mammoth.extractRawText({ buffer: buf });
  } catch (_) {
    throw fail('读不了这个 Word 文件，请确认是 .docx 格式');
  }
  // mammoth 每段后面空一行、列表编号前后带制表符，收紧一下省字数
  return res.value
    .replace(/\n\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\t+/g, ' ').trim())
    .join('\n');
}

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    const entry = require.resolve('pdfjs-dist/legacy/build/pdf.mjs');
    pdfjsPromise = import(pathToFileURL(entry).href).then((pdfjs) => {
      // Node 里 pdf.js 在当前线程跑 worker 代码，指明 worker 文件的位置
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(path.dirname(entry), 'pdf.worker.mjs')).href;
      return pdfjs;
    });
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

async function pdfText(buf) {
  const pdfjs = await loadPdfjs();
  const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const task = pdfjs.getDocument({
    data: new Uint8Array(buf), // pdf.js 会接管这块内存，传一份拷贝
    // 中文 PDF 里没嵌字体时要靠 CMap 才能还原文字；pdf.js 在 Node 里直接按路径读文件，结尾必须是 /
    cMapUrl: path.join(root, 'cmaps') + '/',
    cMapPacked: true,
    verbosity: 0,
  });
  try {
    let doc;
    try {
      doc = await task.promise;
    } catch (err) {
      const name = err && err.name;
      if (name === 'PasswordException') throw fail('这个 PDF 设置了密码，先去掉密码再导入');
      if (name === 'InvalidPDFException' || name === 'FormatError') throw fail('读不了这个 PDF，文件可能已损坏');
      // 其他情况多半是 pdf.js 本身没加载起来，把原因带出来，方便排查
      console.error('[extract] PDF 打开失败', err);
      throw fail(`读不了这个 PDF：${(err && err.message) || err}`);
    }
    // 个别页面解析出错时跳过，不让整份文件失败
    const pages = [];
    let badPages = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      try {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        let s = '';
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          s += item.str;
          if (item.hasEOL) s += '\n';
        }
        pages.push(s);
        page.cleanup();
      } catch (err) {
        badPages++;
        console.error(`[extract] PDF 第 ${i} 页读取失败`, err);
      }
    }
    if (badPages && badPages === doc.numPages) throw fail('读不了这个 PDF，文件可能已损坏');
    return pages.join('\n\n');
  } finally {
    await task.destroy();
  }
}

// 返回 { name, text }；读不了时抛出 ExtractError，message 可以直接给用户看。
// opts.keepBlankLines：保留连续空行（当提词稿时用）
async function extractText(name, data, opts = {}) {
  const fileName = path.basename(String(name || ''));
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.doc') throw fail('暂不支持旧版 .doc，请在 Word 里另存为 .docx 再导入');
  if (!SUPPORTED_EXTS.includes(ext)) throw fail('只支持 txt、md、docx、pdf 文件');
  const buf = toBuffer(data);
  if (buf.length > MAX_FILE_BYTES) throw fail('文件超过 30 MB，太大了');

  let text;
  if (ext === '.pdf') text = await pdfText(buf);
  else if (ext === '.docx') text = await docxText(buf);
  else text = decodeText(buf);

  text = tidy(text, { keepBlankLines: Boolean(opts.keepBlankLines) });
  if (!text) {
    throw fail(ext === '.pdf' ? '没有读到文字，可能是扫描件或图片 PDF' : '文件里没有文字');
  }
  return { name: fileName, text };
}

module.exports = { extractText, decodeText, tidy, ExtractError, SUPPORTED_EXTS, MAX_FILE_BYTES };
