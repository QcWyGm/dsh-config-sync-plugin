// 修正会话日志头部的 cwd —— 跨机还原会话的必要一步。
//
// 背景：DSH 把会话存在 <home>\sessions\<编码目录名>\<会话>\session.v4.jsonl.zstd，
// 目录名由「工作区绝对路径」编码而来；同时会话文件第一行 header 里还存着 cwd。
// 换机器/换盘/换数据根后目录名按本机路径重新编码，但文件里的 cwd 仍是旧路径，
// DSH 校验两者不一致 → 判定 corrupt session log → sessionController 起不来 →
// 工作区/会话列表全空、界面报 "web boot: 1 entry did not activate"。
//
// 0.5.6-test.2：本文件从「只能当命令行用」改成「导出一个函数 + 仍可当命令行用」，
// 好让插件启动时自动调用（见 runtime/tools/session-align.mjs），不再需要人手工拼 spec.json。
//
// ⚠ 关键：这些 .zstd 是**追加写入的多帧文件**（一个事件一帧，几百上千帧）。
// Node 的 zstdDecompressSync 会把**所有帧解压并拼接**返回，并非只解第一帧。
// 若按"解压全文 → 改 header → 整文件重新压缩"来做，会把整段正文重压进首帧、
// 再拼上原字节，导致文件几乎翻倍（实测 64MB→128MB）；反过来若误以为只解首帧
// 而整文件重压，又会丢掉第二帧起的正文。所以这里只重写第一帧：
// 先扫描第二个帧头（见 decodeFirstFrame / firstFrameEnd）切出首帧字节，
// 只解压/替换这一帧，后面的字节原样保留。
//
// 用法（命令行）：node fix-session-cwd.mjs <spec.json> [结果输出文件]
//   spec.json = { "home": "<DSH home>", "dirs": { "<编码目录名>": "<本机工作区路径>" } }
// 只改 header 的 cwd，正文一帧都不动；已正确则跳过（幂等）。
//
// 第三个参数是给「客户端自带 Electron 当 node 跑」（ELECTRON_RUN_AS_NODE=1）用的：
// Electron 是 GUI 子系统程序，stdout 抓不到，结果必须落到文件里由 PowerShell 读。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
// magic 之后紧跟 1 字节 Frame_Header_Descriptor：bit3(reserved)/bit4(unused)
// 都是保留位，合法帧头必须为 0。加这一位校验可排除压缩数据里碰巧出现的
// 28 B5 2F FD 假帧头；更重要的是不再依赖「从该点能否独立解压」——不同
// Node/Electron 的 zstd 对截断多帧数据的行为不一致，跨机器会误判边界。
const isFrameMagic = (b, i) =>
  i + 4 < b.length && b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd &&
  ((b[i + 4] >> 3) & 0x3) === 0;

/**
 * 只解压第一个 zstd 帧的文本。
 *
 * zstdDecompressSync 对多帧文件会解压全部帧并拼接返回，并非只返回首帧。
 * 旧实现把整个 buf 传进去，等于把整段正文当成「首帧」解出，cwd 替换后重压成
 * 一个巨大单帧，再加上原样保留的 rest，导致文件几乎翻倍（实测 64MB→128MB）。
 * 这里先扫描第二个帧头切出首帧字节再解压，保证 newFrame + rest 拼接不丢不胀。
 */
function decodeFirstFrame(buf) {
  let end = buf.length;
  for (let i = 4; i + 3 < buf.length; i++) {
    if (isFrameMagic(buf, i)) { end = i; break; }
  }
  return zlib.zstdDecompressSync(buf.subarray(0, end));
}

/** 首帧是否带 zstd content checksum（帧头描述符 FHD 的 bit2）。 */
function frameHasChecksum(buf) {
  return buf.length > 4 && ((buf.readUInt8(4) >> 2) & 1) === 1;
}

/**
 * 第一帧的结束偏移（即下一帧的起点）。
 *
 * 主算法：扫描第二个 zstd frame magic；magic 扫描不依赖解压器对截断前缀的行为，
 * 跨 Node 版本稳定（60/60 样本与正确边界一致）。二分法保留为找不到第二帧头时的
 * 兜底（单帧文件）。
 */
function firstFrameEnd(buf, expected) {
  for (let i = 4; i + 3 < buf.length; i++) {
    if (isFrameMagic(buf, i)) return i;
  }
  let lo = 1;
  let hi = buf.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let ok = false;
    try {
      ok = decodeFirstFrame(buf.subarray(0, mid)).equals(expected);
    } catch {
      ok = false;
    }
    if (ok) hi = mid;
    else lo = mid + 1;
  }
  const min = lo;
  return Math.min(min + (frameHasChecksum(buf) ? 4 : 0), buf.length);
}

/**
 * 按 spec 修正 cwd（幂等）。返回统计对象，不抛异常。
 *
 * spec = {
 *   home: '<DSH home>',
 *   dirs: { '<编码目录名>': '<本机工作区路径>' },      // 会话日志
 *   projcache: { '<sessionId>': '<本机工作区路径>' },  // 投影缓存
 * }
 * options = {
 *   minAgeMs: 只处理 mtime 早于「现在 - minAgeMs」的文件（默认 0 = 全处理）。
 *             插件在 DSH 运行期自动跑时必须给正值，避免碰正在被追加写入的会话。
 *   dryRun:   true 只统计「需要改多少」，一个字节都不写（体检模式用）。
 * }
 */
export function fixSessionCwd(spec, options = {}) {
  const result = {
    fixed: 0, alreadyOk: 0, missing: 0, failed: [],
    projFixed: 0, projAlreadyOk: 0, projFailed: [],
    skippedRecent: 0,
  };
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    result.unsupported = `当前 Node ${process.version} 不支持 zstd，无法修正会话头部`;
    return result;
  }

  const minAgeMs = Number(options.minAgeMs) > 0 ? Number(options.minAgeMs) : 0;
  const dryRun = options.dryRun === true;
  const now = Date.now();
  const home = String((spec && spec.home) || '').replace(/\//g, '\\').replace(/\\+$/, '');
  const dirs = (spec && spec.dirs) || {};
  const sessionsRoot = path.join(home, 'sessions');
  const projSpec = (spec && spec.projcache) || {};

  if (!fs.existsSync(sessionsRoot) && !Object.keys(projSpec).length) return result;

  for (const [dirName, cwd] of Object.entries(dirs)) {
    const dirPath = path.join(sessionsRoot, dirName);
    if (!fs.existsSync(dirPath)) { result.missing++; continue; }
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dirPath, entry.name, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(file)) continue;
      try {
        if (minAgeMs > 0) {
          const st = fs.statSync(file);
          // 正在被写入的会话（mtime 很新）绝不动，留到下一轮
          if (now - st.mtimeMs < minAgeMs) { result.skippedRecent++; continue; }
        }
        const buf = fs.readFileSync(file);
        const first = decodeFirstFrame(buf);
        const nl = first.indexOf(0x0a);
        if (nl < 0) throw new Error('第一帧里没有 header 行');
        const header = JSON.parse(first.subarray(0, nl).toString('utf8'));
        if (header.cwd === cwd) { result.alreadyOk++; continue; }

        const text = first.toString('utf8');
        // 只替换首帧里的 cwd 值，首帧其余文本（含可能的追加行）原样保留
        const newText = text.replace(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/, `"cwd":${JSON.stringify(cwd)}`);
        const newFrame = zlib.zstdCompressSync(Buffer.from(newText, 'utf8'));
        let end = firstFrameEnd(buf, first);
        if (end <= 0 || end > buf.length) {
          throw new Error(`第一帧边界异常（${end} 字节），超出文件范围，已跳过以免丢正文`);
        }
        let boundaryText;
        try {
          boundaryText = zlib.zstdDecompressSync(buf.subarray(0, end)).toString('utf8');
          const boundaryHeader = JSON.parse(boundaryText.slice(0, boundaryText.indexOf('\n')));
          if (!boundaryHeader || typeof boundaryHeader.cwd !== 'string') {
            throw new Error('首帧缺少 header.cwd');
          }
        } catch (e) {
          throw new Error(`第一帧边界（${end} 字节）解压或 header 解析失败：${e.message}，已跳过以免丢正文`);
        }
        // 历史写坏的文件里，第一帧边界之后还残留着 4 字节旧 checksum，
        // 真正可用的下一帧在后面的帧头处——顺手把这段残缺尾巴丢掉（自愈）。
        if (end < buf.length && !isFrameMagic(buf, end)) {
          for (let k = end; k < Math.min(end + 9, buf.length); k++) {
            if (isFrameMagic(buf, k)) { end = k; break; }
          }
        }
        const rest = buf.subarray(end);
        if (rest.length && !isFrameMagic(rest, 0)) {
          throw new Error(`第一帧边界（${end}）之后不是 zstd 帧头，跳过以免写坏后续帧`);
        }
        const rebuilt = Buffer.concat([newFrame, rest]);
        // 先自检、后落盘：任何一项不过都不写文件
        const preText = decodeFirstFrame(rebuilt).toString('utf8');
        const preHeader = JSON.parse(preText.slice(0, preText.indexOf('\n')));
        if (preHeader.cwd !== cwd) throw new Error('自检失败：header.cwd 未生效，未写入');
        if (rebuilt.length > newFrame.length && !isFrameMagic(rebuilt, newFrame.length)) {
          throw new Error(`自检失败：第 ${newFrame.length} 字节处不是下一帧帧头，未写入`);
        }
        if (dryRun) { result.fixed++; continue; }
        fs.writeFileSync(file, rebuilt);

        const verifyText = decodeFirstFrame(fs.readFileSync(file)).toString('utf8');
        const verifyHeader = JSON.parse(verifyText.slice(0, verifyText.indexOf('\n')));
        if (verifyHeader.cwd !== cwd) throw new Error('写回后校验失败：header.cwd 未生效');
        result.fixed++;
      } catch (e) {
        result.failed.push({ file, error: e.message });
      }
    }
  }

  // projcache（<home>\storages\session_projcache\sessions\<sessionId>.json）里也存着
  // record.identity.cwd。它是纯 JSON，可以安全地只替换那一个字符串，其余字节不动。
  // 不换的话，DSH 打开这些会话时 cwd 仍指旧目录，历史对话回不到正确工作区。
  const projDir = path.join(home, 'storages', 'session_projcache', 'sessions');
  if (Object.keys(projSpec).length && fs.existsSync(projDir)) {
    for (const entry of fs.readdirSync(projDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
      const sid = entry.name.slice(0, -5);
      const target = projSpec[sid];
      if (!target) continue;
      const file = path.join(projDir, entry.name);
      try {
        if (minAgeMs > 0) {
          const st = fs.statSync(file);
          if (now - st.mtimeMs < minAgeMs) { result.skippedRecent++; continue; }
        }
        const text = fs.readFileSync(file, 'utf8');
        const doc = JSON.parse(text);
        const cur = doc && doc.record && doc.record.identity && doc.record.identity.cwd;
        if (typeof cur !== 'string') continue;
        if (cur === target) { result.projAlreadyOk++; continue; }
        // 只换第一处出现（record.identity.cwd 在文件靠前位置），其余字节原样保留
        const re = /"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/;
        const m = re.exec(text);
        if (!m) throw new Error('找不到 identity.cwd 的字面位置');
        const from = m[1];
        const to = JSON.stringify(target);
        if (from === to) { result.projAlreadyOk++; continue; }
        const next = text.slice(0, m.index) + '"cwd": ' + to + text.slice(m.index + m[0].length);
        // 只在「内容真的没变」时算已正确（不能只比长度：两台机路径等长会误判）
        if (next === text) { result.projAlreadyOk++; continue; }
        if (dryRun) { result.projFixed++; continue; }
        fs.writeFileSync(file, next, 'utf8');
        const check = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (check.record.identity.cwd !== target) throw new Error('写回后校验失败');
        result.projFixed++;
      } catch (e) {
        result.projFailed.push({ file, error: e.message });
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------- CLI
const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch { return false; }
})();

if (isMain) {
  const specPath = process.argv[2];
  const outPath = process.argv[3] || '';
  if (!specPath) {
    console.error('用法：node fix-session-cwd.mjs <spec.json> [out.json]');
    process.exit(2);
  }
  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  const result = fixSessionCwd(spec);
  if (result.unsupported) {
    console.error(result.unsupported);
    process.exit(2);
  }
  const text = JSON.stringify(result);
  if (outPath) {
    try { fs.writeFileSync(outPath, text, 'utf8'); } catch { console.log(text); }
  } else {
    console.log(text);
  }
  const bad = result.failed.length || result.projFailed.length || 0;
  process.exit(bad ? 1 : 0);
}
