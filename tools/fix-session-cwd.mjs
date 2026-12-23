// 修正会话日志头部的 cwd —— 跨机还原会话的必要一步。
//
// 背景：DSH 把会话存在 <home>\sessions\<编码目录名>\<会话>\session.v4.jsonl.zstd，
// 目录名由「工作区绝对路径」编码而来；同时会话文件第一行 header 里还存着 cwd。
// 换机器/换盘后目录名按本机路径重新编码，但文件里的 cwd 仍是源机路径，
// DSH 校验两者不一致 → 判定 corrupt session log → sessionController 起不来 →
// 工作区/会话列表全空、界面报 "web boot: 1 entry did not activate"。
//
// ⚠ 关键：这些 .zstd 是**追加写入的多帧文件**（一个事件一帧，几百上千帧）。
// Node 的 zstdDecompressSync 会把**所有帧解压并拼接**返回，并非只解第一帧。
// 若按"解压全文 → 改 header → 整文件重新压缩"来做，会把整段正文重压进首帧、
// 再拼上原字节，导致文件几乎翻倍（实测 64MB→128MB）；反过来若误以为只解首帧
// 而整文件重压，又会丢掉第二帧起的正文。所以这里只重写第一帧：
// 先扫描第二个帧头（见 decodeFirstFrame / firstFrameEnd）切出首帧字节，
// 只解压/替换这一帧，后面的字节原样保留。
//
// 用法：node fix-session-cwd.mjs <spec.json> [结果输出文件]
//   spec.json = { "home": "<DSH home>", "dirs": { "<编码目录名>": "<本机工作区路径>" } }
// 只改 header 的 cwd，正文一帧都不动；已正确则跳过（幂等）。
//
// 第三个参数是给「客户端自带 Electron 当 node 跑」（ELECTRON_RUN_AS_NODE=1）用的：
// Electron 是 GUI 子系统程序，stdout 抓不到，结果必须落到文件里由 PowerShell 读。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const specPath = process.argv[2];
const outPath = process.argv[3] || '';
if (!specPath) {
  console.error('用法：node fix-session-cwd.mjs <spec.json> [out.json]');
  process.exit(2);
}
const emit = (obj) => {
  const text = JSON.stringify(obj);
  if (outPath) {
    try { fs.writeFileSync(outPath, text, 'utf8'); } catch { console.log(text); }
  } else {
    console.log(text);
  }
};
if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
  console.error(`当前 Node ${process.version} 不支持 zstd，无法修正会话头部`);
  process.exit(2);
}

const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const home = String(spec.home || '').replace(/\//g, '\\').replace(/\\+$/, '');
const dirs = spec.dirs || {};
const sessionsRoot = path.join(home, 'sessions');

const result = { fixed: 0, alreadyOk: 0, missing: 0, failed: [] };

/**
 * 只解压第一个 zstd 帧的文本。
 *
 * zstdDecompressSync 对多帧文件会解压全部帧并拼接返回，并非只返回首帧。
 * 旧实现把整个 buf 传进去，等于把整段正文当成「首帧」解出，cwd 替换后重压成
 * 一个巨大单帧，再加上原样保留的 rest，导致文件几乎翻倍（实测 64MB→128MB）。
 * 这里先扫描第二个帧头切出首帧字节再解压，保证 newFrame + rest 拼接不丢不胀。
 * isFrameMagic 定义在下方，但本函数只在第 120 行起的循环里被调用，届时已初始化。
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

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
// magic 之后紧跟 1 字节 Frame_Header_Descriptor：bit3(reserved)/bit4(unused)
// 都是保留位，合法帧头必须为 0。加这一位校验可排除压缩数据里碰巧出现的
// 28 B5 2F FD 假帧头；更重要的是不再依赖「从该点能否独立解压」——不同
// Node/Electron 的 zstd 对截断多帧数据的行为不一致，跨机器会误判边界。
const isFrameMagic = (b, i) =>
  i + 4 < b.length && b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd &&
  ((b[i + 4] >> 3) & 0x3) === 0;

/**
 * 第一帧的结束偏移（即下一帧的起点）。
 *
 * 早期用二分找「最小可解前缀」：解压器只要能出数据就返回成功，
 * 带 content checksum 的帧会算短 4 字节，于是补 4 再校正。
 * 但这个算法依赖「截断前缀解压失败、恰好等于第一帧时才成功」这一行为——
 * 不同 Node / zlib（尤其 Electron 的 ELECTRON_RUN_AS_NODE）对截断的多帧前缀
 * 处理不一致：有的版本容忍被截掉的后续帧、返回更长的解压结果，二分就一路
 * 收敛到文件中部（实测 562688 → 364066，end≈198844），随后变小守卫触发、
 * 整帧被跳过。这不是文件坏，是跨运行时二分法算错帧边界。
 *
 * 现在主算法改为「扫描第二个 zstd frame magic」：从偏移 4 起找第一个
 * 「从该点能独立解压出数据」的 28 B5 2F FD，即为第二帧起点 = 第一帧结束。
 * magic 扫描不依赖解压器对截断前缀的行为，跨 Node 版本稳定（60/60 样本与
 * 正确边界一致）。二分法保留为找不到第二帧头时的兜底（单帧文件）。
 */
function firstFrameEnd(buf, expected) {
  // 主算法：扫描第二个帧头。多帧文件第一个 magic 在偏移 0，这里从 4 起找下一个。
  for (let i = 4; i + 3 < buf.length; i++) {
    if (isFrameMagic(buf, i)) {
      // FHD 保留位校验已在 isFrameMagic 里完成，不依赖运行时 zstd 行为，
      // 跨 Node / ELECTRON_RUN_AS_NODE 都能稳定定位到同一个真帧头。
      return i;
    }
  }
  // 兜底：没有第二个帧头（单帧文件），沿用旧二分 + checksum 校正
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

const projSpec = spec.projcache || {};
if (!fs.existsSync(sessionsRoot) && !Object.keys(projSpec).length) {
  emit(result);
  process.exit(0);
}

for (const [dirName, cwd] of Object.entries(dirs)) {
  const dirPath = path.join(sessionsRoot, dirName);
  if (!fs.existsSync(dirPath)) { result.missing++; continue; }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dirPath, entry.name, 'session.v4.jsonl.zstd');
    if (!fs.existsSync(file)) continue;
    try {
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
      // 首帧边界不再设 65536 硬上限：会话首帧可能合法地包含 header + 一批事件
      // （实测合法首帧 267443 字节、全文件 66 帧），旧守卫把 329 个有效会话误判
      // 「第一帧边界异常」而跳过 cwd 修正，导致目标机留下 {{APP_ROOT}} 占位符。
      // 现在以 isFrameMagic 精确帧边界 + 该边界解压出的首帧 JSON 可解析 +
      // 后续帧头自检为准；绝不能用「文件大小不能变小」当守卫——那是误判根源（见下）。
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
      // 正文（首帧之后的字节）直接来自 buf.subarray(end)，原样拼接，天然不会丢帧。
      // 旧版这里用「文件大小不能变小超过 64 字节」当防丢正文的代理指标，但新首帧
      // 是重新压出来的：不同 Node/Electron 的 zstd 实现压缩率不同、目标 cwd 路径
      // 长度也会变，合法地变小 111/189/787 字节（多机实测）就被误判跳过，导致
      // 会话头部修正失败、那几个会话在目标机带着源机 cwd 无法登记。真正的防丢
      // 正文由上面的 end 合理性守卫 + 下面的帧头自检保证，不再看总字节数。
      // 先自检、后落盘：任何一项不过都不写文件
      const preText = decodeFirstFrame(rebuilt).toString('utf8');
      const preHeader = JSON.parse(preText.slice(0, preText.indexOf('\n')));
      if (preHeader.cwd !== cwd) throw new Error('自检失败：header.cwd 未生效，未写入');
      // 自检看的是「新首帧之后」，所以用新帧长度，不是旧文件的 end
      if (rebuilt.length > newFrame.length && !isFrameMagic(rebuilt, newFrame.length)) {
        throw new Error(`自检失败：第 ${newFrame.length} 字节处不是下一帧帧头，未写入`);
      }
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
// 不换的话，B 机打开这些会话时 cwd 仍指 A 机的目录，历史对话回不到正确工作区。
const projMap = projSpec;
const projDir = path.join(home, 'storages', 'session_projcache', 'sessions');
result.projFixed = 0;
result.projAlreadyOk = 0;
result.projFailed = [];
if (Object.keys(projMap).length && fs.existsSync(projDir)) {
  for (const entry of fs.readdirSync(projDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
    const sid = entry.name.slice(0, -5);
    const target = projMap[sid];
    if (!target) continue;
    const file = path.join(projDir, entry.name);
    try {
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
      // 只在「内容真的没变」时算已正确。早先这里用 next.length === text.length 判等，
      // 两台机器路径长度相同时（D:\DeepSeekHarness → E:\DeepSeekHarness 这种）会把
      // 该改的文件误判成「本就正确」，cwd 就留在源机路径上（隔离环境实测抓到）。
      if (next === text) { result.projAlreadyOk++; continue; }
      fs.writeFileSync(file, next, 'utf8');
      const check = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (check.record.identity.cwd !== target) throw new Error('写回后校验失败');
      result.projFixed++;
    } catch (e) {
      result.projFailed.push({ file, error: e.message });
    }
  }
}

emit(result);
process.exit((result.failed.length || result.projFailed.length) ? 1 : 0);
