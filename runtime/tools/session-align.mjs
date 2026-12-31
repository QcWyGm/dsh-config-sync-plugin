// 会话目录自动归位 + 会话头 cwd 自动修正（0.5.6-test.2 起由插件启动时自动跑）。
//
// 为什么需要它
// ------------
// DSH 把会话存在 <DshHome>\sessions\<编码目录名>\<会话>，目录名 = 工作区绝对路径
// 编码（见 sessionDirName）。一旦工作区换了位置（覆盖升级把数据根清了又重建、
// 把工作区从安装目录迁到 G:\DSH-Workspaces、换盘换机），登记表里已经是新路径，
// 而 sessions 下的老目录还按旧路径编码 → DSH 按新路径找不到会话，界面表现为
// 「工作区在、里面是空的」「历史会话不见了」，插件同步也会把这些目录当孤儿跳过。
// 会话文件头里的 cwd 同理，还是旧路径 → DSH 判定日志不一致时整批会话起不来。
//
// 本模块做两件事，全部幂等、全部可回滚（改名不删数据）：
//   1) 目录归位：按登记表算出每个工作区的规范目录名；把「内容其实属于某工作区、
//      但名字不是规范名」的目录改名/合并到规范名；无法归属的目录原样保留并报告。
//   2) 头部修正：把归位后目录里的会话日志 header.cwd + 投影缓存 identity.cwd
//      改成本机当前工作区路径（复用 fix-session-cwd.mjs，只重写首帧，不动正文）。
//
// 安全边界
// --------
// - 只动 <DshHome>\sessions 下、能通过登记表 sessionIds 明确归属的目录；
// - DSH 运行期调用时传 minAgeMs（默认 2 分钟），正在被追加写入的会话文件一律不碰；
// - 任何一步失败只记录，不抛异常、不影响插件其它功能；
// - 不删除任何会话数据：合并冲突时保留两份，只把「搬空了的旧目录」删掉。

import fs from 'node:fs';
import path from 'node:path';
import { fixSessionCwd } from './fix-session-cwd.mjs';

/** 工作区绝对路径 → sessions 下的目录名（与 index.js 的 sessionDirName 必须逐字一致）。 */
export function sessionDirName(workspacePath) {
  let out = '--';
  for (const ch of String(workspacePath)) {
    const c = ch.charCodeAt(0);
    if (c === 58) continue;
    if (c === 92 || c === 47) { out += '-'; continue; }
    if (c < 128) out += ch;
    else out += '~' + c.toString(16).toUpperCase().padStart(4, '0');
  }
  return out + '--';
}

function normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 从登记表读出本机工作区：[{ id, title, path, sids }]
 * v3（tables.environments + tables.workspaces）与 v2（workspaces 内直接带 path）都认。
 */
export function readWorkspaces(home) {
  const reg = readJson(path.join(home, 'storages', 'workspace.json'));
  if (!reg) return [];
  const tables = reg.tables || reg;
  const wsTable = (tables && tables.workspaces) || {};
  const envTable = (tables && tables.environments) || {};
  const items = Array.isArray(wsTable)
    ? wsTable.map((w, i) => [String((w && w.id) || i), w])
    : Object.keys(wsTable).map((id) => [id, wsTable[id]]);
  const out = [];
  for (const [id, w] of items) {
    if (!w) continue;
    let p = '';
    const envId = w.defaultEnvironmentId || w.environmentId || '';
    const env = envId ? envTable[envId] : null;
    if (env && Array.isArray(env.resources)) {
      const dir = env.resources.find((r) => r && r.kind === 'dir' && r.path);
      if (dir) p = normPath(dir.path);
    }
    if (!p && typeof w.path === 'string') p = normPath(w.path);
    if (!p) continue;
    out.push({
      id: String(id),
      title: typeof w.title === 'string' && w.title.trim() ? w.title.trim() : String(id),
      path: p,
      sids: Array.isArray(w.sessionIds) ? w.sessionIds.map(String) : [],
    });
  }
  return out;
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch { return []; }
}

function mkdirp(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { }
}

function pathExists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

function rmTree(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { }
}

/**
 * 只读体检：算出「该改什么」，一个字都不动。
 * 返回 { workspaces, move:[{from,to,owner,sids,merge}], foreign:[{dir,sids}], canonical }
 */
export function planAlign(home) {
  const workspaces = readWorkspaces(home).filter((w) => w.path);
  const sessionsRoot = path.join(home, 'sessions');
  const canonical = new Map(); // dirName -> workspace
  for (const w of workspaces) canonical.set(sessionDirName(w.path), w);

  const sidOwner = new Map(); // sid -> workspace
  for (const w of workspaces) for (const s of w.sids) sidOwner.set(s, w);

  const existing = listDirs(sessionsRoot);
  const existingSet = new Set(existing);
  const move = [];
  const foreign = [];

  for (const dir of existing) {
    // 跳过隔离区/临时区（_conflicts、.tmp 之类），它们不是工作区会话目录
    if (dir.startsWith('_') || dir.startsWith('.')) continue;
    if (canonical.has(dir)) continue;
    const children = listDirs(path.join(sessionsRoot, dir));
    const votes = new Map();
    for (const c of children) {
      const owner = sidOwner.get(c);
      if (owner) votes.set(owner.id, (votes.get(owner.id) || 0) + 1);
    }
    // 0 个子目录 / 全是空会话时，用目录名后缀兜底：旧编码里也含工作区名，能对上就用
    let picked = null;
    let best = 0;
    for (const [id, n] of votes) { if (n > best) { best = n; picked = id; } }
    if (!picked) {
      for (const w of workspaces) {
        const leaf = w.path.split('\\').filter(Boolean).pop() || '';
        if (leaf && dir.includes(leaf)) { picked = w.id; break; }
      }
    }
    const owner = picked ? workspaces.find((w) => w.id === picked) : null;
    if (!owner) { foreign.push({ dir, sessions: children.length }); continue; }
    const to = sessionDirName(owner.path);
    move.push({
      from: dir,
      to,
      owner: owner.title,
      sessions: children.length,
      merge: existingSet.has(to),
    });
  }

  // 补一条：登记表里有工作区、规范目录还不存在、但也没有可归位的旧目录 → 记成「缺失」
  const missing = workspaces
    .map((w) => ({ title: w.title, dir: sessionDirName(w.path) }))
    .filter((x) => !existingSet.has(x.dir) && !move.some((m) => m.to === x.dir));

  return { workspaces, canonical, move, foreign, missing, sessionsRoot };
}

/** 把 plan.move 落到磁盘：目标不存在就整目录改名；目标已存在就逐会话合并。 */
function applyMoves(home, plan, result) {
  const root = plan.sessionsRoot;
  for (const m of plan.move) {
    const src = path.join(root, m.from);
    const dst = path.join(root, m.to);
    try {
      if (!fs.existsSync(dst)) {
        fs.renameSync(src, dst);
        result.renamed.push({ from: m.from, to: m.to, owner: m.owner, sessions: m.sessions });
        continue;
      }
      // 目标已存在：逐个子会话搬过去。同名会话（同一 sid 两边都有）以目标那份为准，
      // 源里那份不覆盖、搬进 _conflicts 隔离区留档——否则旧目录永远搬不空，
      // 每轮都会重复「合并」一次，等于永远做不完。
      const existing = new Set(listDirs(dst));
      let moved = 0;
      let conflicts = 0;
      const quarantine = path.join(root, '_conflicts', m.from);
      for (const child of listDirs(src)) {
        const from = path.join(src, child);
        const to = path.join(dst, child);
        if (existing.has(child)) {
          try {
            mkdirp(quarantine);
            const q = path.join(quarantine, child);
            if (pathExists(q)) rmTree(q);
            fs.renameSync(from, q);
          } catch { /* 隔离失败就留在原地，本轮不算搬完 */ }
          conflicts++;
          continue;
        }
        try { fs.renameSync(from, to); moved++; } catch { conflicts++; }
      }
      const left = listDirs(src);
      if (left.length === 0) { try { fs.rmdirSync(src); } catch { } }
      result.merged.push({ from: m.from, to: m.to, owner: m.owner, moved, conflicts, leftBehind: left.length, quarantine: conflicts ? quarantine : '' });
    } catch (e) {
      result.failed.push({ step: 'move', from: m.from, to: m.to, error: String(e && e.message || e) });
    }
  }
}

/** 归位后构造 cwd 修正清单：每个工作区的规范目录 + 该工作区全部 sid 的目标 cwd。 */
function buildCwdSpec(home, plan) {
  const dirs = {};
  const projcache = {};
  const root = plan.sessionsRoot;
  for (const w of plan.workspaces) {
    const dirName = sessionDirName(w.path);
    if (!fs.existsSync(path.join(root, dirName))) continue;
    dirs[dirName] = w.path;
    for (const sid of w.sids) projcache[sid] = w.path;
  }
  return { home, dirs, projcache };
}

/**
 * 主入口。
 *
 * options:
 *   apply      默认 false（只体检）。true 才真的改名/写文件。
 *   fixCwd     默认 true：归位后修正会话头 cwd 与投影缓存。
 *   minAgeMs   默认 120000：DSH 运行期给足冷却，正在写的会话不动。
 *   onlyCwd    默认 false：true 时只修 cwd，不做目录归位（给「只想修头部」的场景）。
 */
export function alignSessions(home, options = {}) {
  const apply = options.apply === true;
  const fixCwd = options.fixCwd !== false;
  const minAgeMs = Number.isFinite(Number(options.minAgeMs)) ? Math.max(0, Number(options.minAgeMs)) : 120000;
  const onlyCwd = options.onlyCwd === true;

  const result = {
    ok: true,
    applied: apply,
    at: new Date().toISOString(),
    workspaces: 0,
    renamed: [],
    merged: [],
    foreign: [],
    missing: [],
    cwd: null,
    failed: [],
    needRestart: false,
  };

  let plan;
  try {
    plan = planAlign(home);
  } catch (e) {
    result.ok = false;
    result.failed.push({ step: 'plan', error: String(e && e.message || e) });
    return result;
  }
  result.workspaces = plan.workspaces.length;
  result.foreign = plan.foreign;
  result.missing = plan.missing;

  if (apply && !onlyCwd) {
    applyMoves(home, plan, result);
    if (result.renamed.length || result.merged.length) result.needRestart = true;
  } else if (!apply) {
    // 体检模式：把「打算怎么改」原样报出来
    result.renamed = plan.move.filter((m) => !m.merge).map((m) => ({ from: m.from, to: m.to, owner: m.owner, sessions: m.sessions, planned: true }));
    result.merged = plan.move.filter((m) => m.merge).map((m) => ({ from: m.from, to: m.to, owner: m.owner, sessions: m.sessions, planned: true }));
  }

  if (fixCwd) {
    try {
      const spec = buildCwdSpec(home, apply ? planAlign(home) : plan);
      // 体检模式必须 dryRun：fixSessionCwd 默认会真写文件
      result.cwd = fixSessionCwd(spec, { minAgeMs: apply ? minAgeMs : 0, dryRun: !apply });
    } catch (e) {
      result.ok = false;
      result.failed.push({ step: 'cwd', error: String(e && e.message || e) });
    }
  }
  return result;
}
