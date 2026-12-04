// 会话 ID 跨 project segment 重复检测 / 备份隔离 / 采集去重计划
//
// 背景（0.4.56）：DSH 的 dsh-workspace 启动时扫描 <home>\sessions\<project-segment>\<session-id>\，
// 同一个 session id 若出现在多个 project 目录（segment），会直接抛
//   "duplicate JSONL session id "<sid>" appears in multiple project directories"
// 导致 workspace 服务 failed、workspaceRegistry 缺失，依赖它的 dsh-session-manager 等插件
// 连锁 pending，前端拿到 404 空 body 后 r.json() 报 "Unexpected end of JSON input"，
// 左下角工作区/会话为空。典型成因：工作区路径迁移（如 D:\Backup\... → C:\Users\...\Documents\...）
// 后旧 segment 残留；跨机 pull 的「会话只增不删」也会把旧副本保留下来。
//
// 本脚本只做三件事，且默认只读：
//   1) dry-run（默认）：扫描所有 segment，按 session id 分组，结合 storages\workspace.json
//      的注册表归属与每个会话首帧 header.cwd 判定权威副本，输出 JSON 报告（不写任何文件）。
//   2) --apply：把「非权威」副本的整个会话目录**移动**到 <home>\backups\session-dup-<时间戳>\
//      （同盘 rename，失败回退复制+删除），保留 segment 目录结构并写 RESTORE-README.txt；
//      只移动、绝不删除；无法判定权威（ambiguous）的组跳过不动。幂等：重复运行不会再找到冗余。
//   3) --plan：输出 authorityBySid（sid → 权威 segment/目录），供 capture.ps1 采集时按 sid 去重，
//      同一 sid 只从权威 segment 入库，避免把多份副本同步到仓库。
//
// 用法：
//   node repair-session-duplicates.mjs [--dsh-home=<path>] [--app-root=<path>]
//                                      [--apply] [--plan] [--out=<result.json>]
// 退出码：0 = 无重复 / apply 全部成功；1 = dry-run/plan 发现重复（诊断结果，属正常）/ apply 有部分失败；
//         2 = 用法或运行环境错误（如 Node 不支持 zstd）。
//
// 安全：只枚举 <home>\sessions 下的 segment/session 目录，不跟随符号链接；移动目标严格限制在
// backups 目录内；不碰 attachments、storages、projcache 等其它数据。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';

const args = process.argv.slice(2);
const opts = { dshHome: '', appRoot: '', apply: false, plan: false, out: '' };
for (const a of args) {
  if (a.startsWith('--dsh-home=')) opts.dshHome = a.slice('--dsh-home='.length);
  else if (a.startsWith('--app-root=')) opts.appRoot = a.slice('--app-root='.length);
  else if (a === '--apply') opts.apply = true;
  else if (a === '--plan') opts.plan = true;
  else if (a.startsWith('--out=')) opts.out = a.slice('--out='.length);
}

const emit = (obj) => {
  const text = JSON.stringify(obj, null, 2);
  if (opts.out) {
    try { fs.writeFileSync(opts.out, text, 'utf8'); } catch { console.log(text); }
  } else {
    console.log(text);
  }
};

if (typeof zlib.zstdDecompressSync !== 'function') {
  emit({ ok: false, code: 2, error: `当前 Node ${process.version} 不支持 zstd 解压（需 Node >= 22.15 / 24）` });
  process.exit(2);
}

const dshHome = (opts.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')).replace(/[\\/]+$/, '');
const sessionsRoot = path.join(dshHome, 'sessions');
const wsRegistryPath = path.join(dshHome, 'storages', 'workspace.json');

/** 规范化路径用于比对：去 \\?\ 前缀、统一斜杠、去尾斜杠、小写。 */
function normPath(p) {
  if (!p) return '';
  let s = String(p).trim();
  if (s.startsWith('\\\\?\\')) s = s.slice(4);
  return s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}
/** 存在的路径解析真实路径（统一 8.3 短名/符号链接）；不存在则回退规范化字符串。 */
function realPathSafe(p) {
  if (!p) return '';
  try { return normPath(fs.realpathSync(p)); } catch { return normPath(p); }
}
/** 复刻 capture.ps1 / apply.ps1 的 Get-SessionDirName（BMP 字符与 PS UTF-16 单元一致）。 */
function encodeSessionDir(p) {
  let s = '--';
  for (const ch of String(p || '')) {
    const c = ch.codePointAt(0);
    if (c === 58) continue;                 // ':' 丢弃
    if (c === 92 || c === 47) { s += '-'; continue; } // \ / → -
    if (c < 128) s += ch;
    else s += '~' + c.toString(16).toUpperCase().padStart(4, '0');
  }
  return s + '--';
}
function sidKeyOf(dirName) {
  return String(dirName).replace(/^session-/i, '').toLowerCase();
}
function isSessionLog(name) {
  return /^session\.v\d+\.jsonl\.zstd$/i.test(name);
}

/** 只读会话日志首帧 header.cwd（多帧 zstd 时 Node 只解第一帧，header 必在首帧）。 */
function readHeaderCwd(logFile) {
  try {
    const buf = fs.readFileSync(logFile);
    let first;
    try { first = zlib.zstdDecompressSync(buf); } catch { return null; }
    const nl = first.indexOf(0x0a);
    const line = nl >= 0 ? first.subarray(0, nl) : first;
    const header = JSON.parse(line.toString('utf8'));
    return typeof header.cwd === 'string' ? header.cwd : null;
  } catch {
    return null;
  }
}

/** 读 workspace 注册表（unit workspace v2：tables.workspaces 是对象 map）。 */
function loadWorkspaceRegistry() {
  const reg = { wsById: new Map(), pathToWs: new Map(), sidToWs: new Map(), defaultWsId: '' };
  let doc = null;
  try { doc = JSON.parse(fs.readFileSync(wsRegistryPath, 'utf8')); } catch { return reg; }
  const wss = doc && doc.tables && doc.tables.workspaces;
  if (wss && typeof wss === 'object') {
    for (const [id, w] of Object.entries(wss)) {
      if (!w || typeof w !== 'object') continue;
      const ws = { id, path: String(w.path || ''), title: String(w.title || ''), sessionIds: new Set() };
      for (const sid of Array.isArray(w.sessionIds) ? w.sessionIds : []) {
        if (sid) ws.sessionIds.add(sidKeyOf(String(sid)));
      }
      reg.wsById.set(id, ws);
      const raw = normPath(ws.path);
      const real = realPathSafe(ws.path);
      if (raw) reg.pathToWs.set(raw, id);
      if (real && real !== raw) reg.pathToWs.set(real, id);
      for (const k of ws.sessionIds) {
        if (!reg.sidToWs.has(k)) reg.sidToWs.set(k, new Set());
        reg.sidToWs.get(k).add(id);
      }
    }
  }
  reg.defaultWsId = (doc && doc.global && doc.global.defaultWorkspaceId) ? String(doc.global.defaultWorkspaceId) : '';
  return reg;
}

/** 枚举本机所有会话副本（segment/sid 目录 + 日志文件 + 首帧 cwd）。 */
function enumerateCopies(reg) {
  const copies = [];
  if (!fs.existsSync(sessionsRoot)) return copies;
  let segEntries = [];
  try { segEntries = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return copies; }
  for (const seg of segEntries) {
    if (!seg.isDirectory() || seg.isSymbolicLink()) continue;
    const segDir = path.join(sessionsRoot, seg.name);
    let sidEntries = [];
    try { sidEntries = fs.readdirSync(segDir, { withFileTypes: true }); } catch { continue; }
    for (const sidEnt of sidEntries) {
      if (!sidEnt.isDirectory() || sidEnt.isSymbolicLink()) continue;
      const sidDir = path.join(segDir, sidEnt.name);
      let files = [];
      try { files = fs.readdirSync(sidDir, { withFileTypes: true }); } catch { continue; }
      const logs = files.filter((f) => f.isFile() && isSessionLog(f.name));
      if (!logs.length) continue; // 非会话目录（如附件/缓存）跳过
      let logFile = null;
      let logStat = null;
      for (const lf of logs) {
        const fp = path.join(sidDir, lf.name);
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        if (!logFile || st.mtimeMs > logStat.mtimeMs || st.size > logStat.size) { logFile = fp; logStat = st; }
      }
      if (!logFile) continue;
      const cwd = readHeaderCwd(logFile);
      const cwdNorm = normPath(cwd);
      const cwdReal = realPathSafe(cwd);
      const wsIdByCwd = (cwdNorm && reg.pathToWs.get(cwdNorm)) || (cwdReal && reg.pathToWs.get(cwdReal)) || '';
      const sidKey = sidKeyOf(sidEnt.name);
      const registryWs = reg.sidToWs.get(sidKey) || new Set();
      const encMatchWs = new Set();
      for (const [wid, ws] of reg.wsById) {
        if (ws.path && encodeSessionDir(ws.path) === seg.name) encMatchWs.add(wid);
      }
      let dirStat;
      try { dirStat = fs.statSync(sidDir); } catch { dirStat = logStat; }
      copies.push({
        sidKey,
        sidDirName: sidEnt.name,
        segment: seg.name,
        segmentDir: segDir,
        sidDir,
        logFile,
        bytes: logStat ? logStat.size : 0,
        mtimeMs: logStat ? logStat.mtimeMs : (dirStat ? dirStat.mtimeMs : 0),
        cwd: cwd || '',
        cwdNorm,
        wsIdByCwd,
        inRegistry: registryWs.size > 0,
        registryWs: [...registryWs],
        encMatchWs: [...encMatchWs],
      });
    }
  }
  return copies;
}

/** 权威评分（整数档位；同档按 mtime/bytes 兜底排序）。分数越高越可能是权威副本。 */
function scoreCandidate(c) {
  const regWs = new Set(c.registryWs);
  if (c.wsIdByCwd && regWs.has(c.wsIdByCwd)) return 100;                 // cwd 与注册表归属一致
  if (c.wsIdByCwd && regWs.size > 0) return 62;                          // cwd 命中别的注册工作区（迁移中）
  if (c.wsIdByCwd) return 55;                                            // cwd 命中注册工作区（sessionIds 滞后）
  if (c.encMatchWs.length) return 48;                                     // segment 名编码匹配注册工作区
  if (c.inRegistry) return 45;                                           // sid 在注册表但 cwd 是旧路径
  return 10;                                                             // 无任何注册信号的孤儿副本
}

function groupCopies(copies) {
  const bySid = new Map();
  for (const c of copies) {
    if (!bySid.has(c.sidKey)) bySid.set(c.sidKey, []);
    bySid.get(c.sidKey).push(c);
  }
  const groups = [];
  for (const [sidKey, cands0] of bySid) {
    if (cands0.length < 2) continue; // 单副本不算重复
    const cands = cands0.map((c) => ({ ...c, score: scoreCandidate(c) }))
      .sort((a, b) => (b.score - a.score) || (b.mtimeMs - a.mtimeMs) || (b.bytes - a.bytes));
    const top = cands[0];
    const second = cands[1];
    let ambiguous = false;
    let reason = '';
    if (top.score < 45) { ambiguous = true; reason = '所有副本都缺少注册表/cwd 归属信号，无法判定权威'; }
    else if (second && second.score === top.score && top.score < 100) { ambiguous = true; reason = '多个副本同分且归属不唯一，需人工确认'; }
    const authority = ambiguous ? null : top;
    const redundant = ambiguous ? [] : cands.slice(1);
    groups.push({
      sid: sidKey,
      duplicateCount: cands.length,
      ambiguous,
      reason,
      authority: authority ? {
        segment: authority.segment,
        sidDir: authority.sidDirName,
        cwd: authority.cwd,
        wsId: authority.wsIdByCwd || (authority.registryWs[0] || ''),
        score: authority.score,
        mtime: new Date(authority.mtimeMs).toISOString(),
        bytes: authority.bytes,
      } : null,
      candidates: cands.map((c) => ({
        segment: c.segment,
        sidDir: c.sidDirName,
        cwd: c.cwd,
        wsId: c.wsIdByCwd || '',
        registryWs: c.registryWs,
        encMatchWs: c.encMatchWs,
        score: c.score,
        mtime: new Date(c.mtimeMs).toISOString(),
        bytes: c.bytes,
        isAuthority: authority ? c.sidDir === authority.sidDir && c.segment === authority.segment : false,
      })),
      redundant: redundant.map((c) => ({ segment: c.segment, sidDir: c.sidDirName, from: c.sidDir, cwd: c.cwd, score: c.score })),
    });
  }
  groups.sort((a, b) => b.duplicateCount - a.duplicateCount || a.sid.localeCompare(b.sid));
  return groups;
}

function moveWithFallback(src, dst) {
  try {
    fs.renameSync(src, dst);
    return 'moved';
  } catch (e) {
    if (e && (e.code === 'EXDEV' || e.code === 'EPERM' || e.code === 'EACCES')) {
      fs.cpSync(src, dst, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
      return 'copied+removed';
    }
    throw e;
  }
}

function writeRestoreReadme(backupRoot, moved, dshHome) {
  const lines = [];
  lines.push('dsh-config-sync 0.4.56 会话重复修复备份');
  lines.push('生成时间：' + new Date().toISOString());
  lines.push('DSH home：' + dshHome);
  lines.push('');
  lines.push('这些目录是「同一 session id 跨 project segment 重复」时被隔离的非权威副本，');
  lines.push('仅移动、未删除。权威副本仍保留在 <dshHome>\\sessions\\ 下，DSH 可正常启动。');
  lines.push('');
  lines.push('恢复方法（完全退出 DSH，含托盘）：');
  lines.push('  1. 把本目录下的 <segment>\\<session-dir> 移回 <dshHome>\\sessions\\<segment>\\<session-dir>；');
  lines.push('  2. 重新启动 DSH。');
  lines.push('');
  lines.push('本次隔离清单：');
  for (const m of moved) {
    lines.push(`  - [${m.status}] sid=${m.sid}  ${m.from}  ->  ${m.to}`);
  }
  fs.writeFileSync(path.join(backupRoot, 'RESTORE-README.txt'), lines.join('\n') + '\n', 'utf8');
}

function runApply(groups, dshHome) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backupRoot = path.join(dshHome, 'backups', `session-dup-${stamp}`);
  const moved = [];
  const errors = [];
  let attempted = 0;
  for (const g of groups) {
    if (g.ambiguous) continue;
    for (const r of g.redundant) {
      attempted++;
      try {
        const src = r.from;
        const rel = path.relative(sessionsRoot, src);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('源路径越界，拒绝移动');
        if (!fs.existsSync(src)) { moved.push({ sid: g.sid, segment: r.segment, from: src, to: '', status: 'missing' }); continue; }
        const dst = path.join(backupRoot, r.segment, r.sidDir);
        const dstRel = path.relative(backupRoot, dst);
        if (dstRel.startsWith('..') || path.isAbsolute(dstRel)) throw new Error('目标路径越界，拒绝移动');
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        let finalDst = dst;
        if (fs.existsSync(finalDst)) finalDst = dst + '-' + Date.now();
        const status = moveWithFallback(src, finalDst);
        moved.push({ sid: g.sid, segment: r.segment, from: src, to: finalDst, status });
      } catch (e) {
        errors.push({ sid: g.sid, segment: r.segment, from: r.from, error: String((e && e.message) || e) });
      }
    }
  }
  if (moved.length) writeRestoreReadme(backupRoot, moved, dshHome);
  return { backupRoot, moved, errors, attempted };
}

function main() {
  const reg = loadWorkspaceRegistry();
  const copies = enumerateCopies(reg);
  const groups = groupCopies(copies);
  const redundantCopies = groups.reduce((n, g) => n + (g.ambiguous ? 0 : g.redundant.length), 0);
  const ambiguousGroups = groups.filter((g) => g.ambiguous).length;

  if (opts.plan) {
    // capture.ps1 采集去重计划：sid → 权威 segment/目录（ambiguous 不进 map，保守保留全部）
    const authorityBySid = {};
    for (const g of groups) {
      if (g.ambiguous || !g.authority) continue;
      authorityBySid[g.sid] = { segment: g.authority.segment, sidDir: g.authority.sidDir, wsId: g.authority.wsId, cwd: g.authority.cwd };
    }
    emit({
      ok: true, mode: 'plan', dshHome, sessionsRoot,
      scannedSegments: new Set(copies.map((c) => c.segment)).size,
      scannedSessions: copies.length,
      duplicateGroups: groups.length,
      authorityBySid,
      groups,
    });
    process.exit(groups.length ? 1 : 0);
  }

  if (!opts.apply) {
    emit({
      ok: true, mode: 'dry-run', dshHome, sessionsRoot,
      workspaceRegistry: {
        workspaces: reg.wsById.size,
        defaultWorkspaceId: reg.defaultWsId,
      },
      scannedSegments: new Set(copies.map((c) => c.segment)).size,
      scannedSessions: copies.length,
      duplicateGroups: groups.length,
      redundantCopies,
      ambiguousGroups,
      groups,
      summary: {
        groups: groups.length,
        redundantCopies,
        ambiguous: ambiguousGroups,
        note: groups.length
          ? '发现同一 session id 跨 segment 重复。默认只读不改动；确认权威副本后可用 --apply 把非权威副本备份隔离（不删除），随后完全退出并重启 DSH。'
          : '未发现跨 segment 重复会话。',
      },
    });
    process.exit(groups.length ? 1 : 0);
  }

  // --apply：只移动非权威副本；ambiguous 组跳过
  const { backupRoot, moved, errors, attempted } = runApply(groups, dshHome);
  emit({
    ok: errors.length === 0, mode: 'apply', dshHome, sessionsRoot, backupRoot,
    attempted, movedCount: moved.length, errorCount: errors.length,
    moved, errors,
    summary: {
      moved: moved.length,
      errors: errors.length,
      ambiguousSkipped: ambiguousGroups,
      note: '已把非权威副本移动到 backups（可回滚）。请完全退出 DSH（含托盘）后重新启动，让 workspace 服务重建索引。',
    },
  });
  process.exit(errors.length ? 1 : 0);
}

main();
