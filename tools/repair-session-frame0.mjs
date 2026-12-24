// 幂等重建存量「首帧含正文」污染仓库会话
//
// 背景：0.4.106 及更早版本的 fix-session-cwd 把整份日志正文重新压进首帧，
// 再拼接首帧之后的原始字节，导致同一批事件在仓库里平铺两遍（首帧第 2 行起 +
// 后续帧各一行）。这类档 restAfterHeader 与本机逐字节相同，护栏字节快路径会误判
// keep_dst，拉取门禁 parseLog 也只取首帧第一行做 header 而漏检重复 seq。
//
// 本脚本按 P0-1 硬不变量「首帧仅 1 行 header + 每事件独立一帧」重建：
//   1) 全帧解压校验（不跳过任何帧）；
//   2) 首行 JSON 作为 header，其余行按 seq 用 Map 去重（文本冲突写报告，保留首次出现）；
//   3) 重建 frame0=header 一行 + 每事件一帧（与 session-log-lib.mjs mergeLogs 同口径）；
//   4) 原文件先备份到仓库外，再同目录临时文件原子替换；
//   5) 默认 --dry-run 只读，只有显式 --apply 才写盘；重复执行天然幂等（干净档直接 skipped）。
//
// 用法：
//   node tools/repair-session-frame0.mjs <repoDir> [--apply] [--json] [--repo=<path>]
//                                        [--backup=<dir>] [--report=<path>]
// stdout 单个 JSON 对象：{ mode, scanned, polluted, repaired, skipped, conflicts, backups, report, errors }
// 退出码：0=无错误，1=有错误

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseBuf, mergeLogs } from '../runtime/tools/session-log-lib.mjs';

const argv = process.argv.slice(2);
let repoArg = '';
let apply = false;
let backupDir = '';
let reportFile = '';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--apply') apply = true;
  else if (a === '--json' || a === '--dry-run') { /* 默认即输出 JSON / 只读 */ }
  else if (a.startsWith('--repo=')) repoArg = a.slice('--repo='.length);
  else if (a.startsWith('--backup=')) backupDir = a.slice('--backup='.length);
  else if (a.startsWith('--report=')) reportFile = a.slice('--report='.length);
  else if (a.startsWith('--')) { /* 忽略未知开关 */ }
  else if (!repoArg) repoArg = a;
}

const result = {
  mode: apply ? 'apply' : 'dry-run',
  scanned: 0,
  polluted: 0,
  repaired: 0,
  skipped: 0,
  conflicts: 0,
  backups: 0,
  report: [],
  errors: [],
};

if (!repoArg) {
  result.errors.push('缺少 <repoDir> 参数（或 --repo=<path>）');
  console.log(JSON.stringify(result, null, 2));
  process.exit(1);
}
const repoDir = path.resolve(repoArg);
if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
  result.errors.push(`仓库目录不存在：${repoDir}`);
  console.log(JSON.stringify(result, null, 2));
  process.exit(1);
}

// 备份目录默认在仓库外（os.tmpdir()），禁止落在仓库内部以免被再次同步
const backupRoot = backupDir
  ? path.resolve(backupDir)
  : path.join(os.tmpdir(), `dsh-repair-session-frame0-${new Date().toISOString().replace(/[:.]/g, '-')}`);
if (apply) {
  const relCheck = path.relative(repoDir, backupRoot);
  if (!relCheck.startsWith('..') && !path.isAbsolute(relCheck)) {
    result.errors.push(`备份目录必须在仓库外：${backupRoot}（仓库 ${repoDir}）`);
    console.log(JSON.stringify(result, null, 2));
    process.exit(1);
  }
  fs.mkdirSync(backupRoot, { recursive: true });
}

function walk(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p, suffix));
    else if (ent.isFile() && ent.name.endsWith(suffix)) out.push(p);
  }
  return out.sort();
}

// 兼容 <repoDir>/conversations/sessions/** 与 <repoDir>/sessions/**
const files = [
  ...walk(path.join(repoDir, 'conversations', 'sessions'), '.zstd'),
  ...walk(path.join(repoDir, 'sessions'), '.zstd'),
];
const seen = new Set();
for (const f of files) {
  const norm = path.normalize(f);
  if (seen.has(norm)) continue;
  seen.add(norm);
}

function conflictDetails(log) {
  const bySeq = new Map();
  const list = [];
  for (const r of log.rows) {
    if (r.text === null || typeof r.seq !== 'number') continue;
    const cur = bySeq.get(r.seq);
    if (!cur) bySeq.set(r.seq, r.text);
    else if (cur !== r.text) {
      list.push({ seq: r.seq, firstText: cur.slice(0, 300), dupText: r.text.slice(0, 300) });
    }
  }
  return list;
}

for (const file of seen) {
  result.scanned++;
  const rel = path.relative(repoDir, file).split(path.sep).join('/');
  try {
    const buf = fs.readFileSync(file);
    // 独立全帧解压校验：任何一帧损坏都拒绝重建，避免把坏档「修」成丢事件的档
    zlib.zstdDecompressSync(buf);
    const log = parseBuf(buf, file);
    const dups = new Set();
    const seenSeq = new Set();
    for (const r of log.rows) {
      if (typeof r.seq === 'number') {
        if (seenSeq.has(r.seq)) dups.add(r.seq);
        else seenSeq.add(r.seq);
      }
    }
    const polluted = log.frame0HasBody || dups.size > 0;
    if (!polluted || !log.header || !log.headerText) {
      result.skipped++;
      result.report.push({ rel, status: polluted ? 'skipped_invalid_header' : 'clean', frame0Lines: log.frame0Lines, duplicateSeqs: dups.size });
      if (polluted) result.errors.push(`首帧污染但缺 header，跳过：${rel}`);
      continue;
    }

    result.polluted++;
    const conflicts = conflictDetails(log);
    const rebuilt = mergeLogs(log, log, log.headerText);
    if (rebuilt.holes.length > 0) {
      result.errors.push(`重建后 seq 仍有空洞，跳过：${rel} holes=${JSON.stringify(rebuilt.holes.slice(0, 3))}`);
      result.report.push({ rel, status: 'holes', frame0Lines: log.frame0Lines, duplicateSeqs: dups.size, holes: rebuilt.holes.slice(0, 5) });
      continue;
    }

    const entry = {
      rel,
      status: apply ? 'repaired' : 'would_repair',
      frame0Lines: log.frame0Lines,
      frame0BodyLines: log.frame0BodyLines,
      duplicateSeqs: dups.size,
      beforeBytes: buf.length,
      afterBytes: rebuilt.buffer.length,
      beforeRows: log.rows.length,
      afterRows: rebuilt.rows,
      conflicts: conflicts.length,
    };
    if (conflicts.length) {
      result.conflicts += conflicts.length;
      entry.conflictSamples = conflicts.slice(0, 5);
    }
    if (apply) {
      const backupPath = path.join(backupRoot, rel.replace(/[\\/]/g, '__'));
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.copyFileSync(file, backupPath);
      result.backups++;
      entry.backup = backupPath;
      const tmp = `${file}.repair-${process.pid}.tmp`;
      fs.writeFileSync(tmp, rebuilt.buffer);
      try {
        fs.renameSync(tmp, file);
      } catch {
        fs.copyFileSync(tmp, file);
        fs.unlinkSync(tmp);
      }
      result.repaired++;
    }
    result.report.push(entry);
  } catch (e) {
    result.errors.push(`处理失败 ${rel}：${e.message}`);
    result.report.push({ rel, status: 'error', error: e.message });
  }
}

if (reportFile) {
  fs.mkdirSync(path.dirname(path.resolve(reportFile)), { recursive: true });
  fs.writeFileSync(reportFile, JSON.stringify(result, null, 2), 'utf8');
}
console.log(JSON.stringify(result, null, 2));
process.exit(result.errors.length ? 1 : 0);
