#!/usr/bin/env node
// dsh-config-sync 0.4.57 — mnemon 台账 JSON 损坏修复 / 恢复工具
//
// 背景：mnemon 插件自写的 skills/ledger.json 等可能因技能正文里未转义的引号/反斜杠
// 而整体 JSON.parse 失败；旧版 config-sync capture/apply 不校验就复制，坏文件跨机扩散，
// 对端技能管理页报 "Skills Source file is unreadable ... Expected ',' or '}' after property value"。
// 本工具只做：扫描定位 → 备份 →（可选）从 git 历史或 backups 恢复最后一个合法版；
// 找不到合法版时把坏文件隔离到 backups（mnemon 下次启动会懒重建空台账），不删除数据。
//
// 用法：
//   node tools/repair-mnemon-ledger.mjs [--app-root=D:\DeepSeekHarness]
//        [--dsh-home=C:\Users\Administrator\.dsh] [--mnemon-dir=<...\mnemon\skills>]
//        [--repo=D:\dsh-config] [--apply] [--restore-last-valid] [--out=report.json]
//
// 默认 dry-run：只扫描并打印报告，不写任何文件。
//   --apply                 执行备份 / 恢复 / 隔离（默认只 dry-run）
//   --restore-last-valid    备份坏文件后，优先从 --repo 的 git 历史、其次从 <dsh-home>\backups
//                           找最后一个 JSON 合法版本恢复；都找不到则仅隔离备份（mnemon 重建）
//   --out=<path>            把 JSON 报告写到文件
//
// 退出码：0 = 全部合法或 apply 全部成功；1 = dry-run 发现损坏 / apply 部分失败；2 = 环境或参数错误。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
function arg(name, def = '') {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
}
const has = (name) => args.includes(`--${name}`);

const APP_ROOT = arg('app-root');
const DSH_HOME = arg('dsh-home') || path.join(os.homedir(), '.dsh');
const REPO = arg('repo');
const MNEMON_DIR_ARG = arg('mnemon-dir');
const APPLY = has('apply');
const RESTORE = has('restore-last-valid');
const OUT = arg('out');

// 相对 mnemon\skills 的目标文件（ledger/evals 为高频损坏，preferences/budget 一并体检）。
const TARGETS = [
  'skills/ledger.json',
  'skills/evals.json',
  'skills/preferences.json',
  'skills/auto-adoption-budget.json',
];

function parseJsonSafe(text) {
  try {
    JSON.parse(text);
    return { ok: true };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    let position = -1, line = -1, column = -1;
    let m = msg.match(/position\s+(\d+)/i);
    if (m) position = Number(m[1]);
    m = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (m) { line = Number(m[1]); column = Number(m[2]); }
    return { ok: false, error: msg, position, line, column };
  }
}

function resolveMnemonDir() {
  if (MNEMON_DIR_ARG) {
    return fs.existsSync(MNEMON_DIR_ARG) && fs.statSync(MNEMON_DIR_ARG).isDirectory() ? MNEMON_DIR_ARG : null;
  }
  const candidates = [];
  if (APP_ROOT) candidates.push(path.join(APP_ROOT, 'mnemon', 'skills'));
  for (const drv of ['D:', 'G:', 'C:', 'E:']) {
    candidates.push(path.join(`${drv}\\`, 'DeepSeekHarness', 'mnemon', 'skills'));
  }
  candidates.push(path.join(DSH_HOME, 'mnemon', 'skills'));
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
    } catch { /* ignore */ }
  }
  return null;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
}

// 同盘 rename 优先，跨卷 EXDEV 回退复制 + 删除（与 repair-session-duplicates 一致，不删除数据）。
function moveFileCrossVolume(src, dst) {
  mkdirp(path.dirname(dst));
  try {
    fs.renameSync(src, dst);
    return 'rename';
  } catch (e) {
    if (e && (e.code === 'EXDEV' || e.code === 'EPERM')) {
      fs.copyFileSync(src, dst);
      fs.unlinkSync(src);
      return 'copy+unlink';
    }
    throw e;
  }
}

function copyFileSafe(src, dst) {
  mkdirp(path.dirname(dst));
  fs.copyFileSync(src, dst);
}

// 从同步仓库 git 历史找该文件最后一个 JSON 合法版本（rel 为仓库内正斜杠路径，如 mnemon/skills/ledger.json）。
function gitLastValid(repo, repoRel) {
  if (!repo || !fs.existsSync(path.join(repo, '.git'))) return null;
  let shas = [];
  try {
    const out = execFileSync('git', ['-C', repo, 'log', '--format=%H', '--', repoRel], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    shas = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
  for (const sha of shas) {
    try {
      const txt = execFileSync('git', ['-C', repo, 'show', `${sha}:${repoRel}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 128 * 1024 * 1024,
      });
      if (parseJsonSafe(txt).ok) return { source: `git:${sha.slice(0, 10)}`, text: txt };
    } catch { /* 该版本不存在或不可读，继续更早提交 */ }
  }
  return null;
}

// 在 <dsh-home>\backups 下递归找同名文件，按修改时间新到旧，返回第一个 JSON 合法版本。
function backupLastValid(dshHome, fileName) {
  const roots = [path.join(dshHome, 'backups')];
  const candidates = [];
  const walk = (dir, depth) => {
    if (depth > 7) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, depth + 1);
      else if (ent.isFile() && ent.name === fileName) {
        try { candidates.push({ p, mtime: fs.statSync(p).mtimeMs }); } catch { /* ignore */ }
      }
    }
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r, 0);
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const c of candidates) {
    let txt;
    try { txt = fs.readFileSync(c.p, 'utf8'); } catch { continue; }
    if (parseJsonSafe(txt).ok) return { source: `backup:${c.p}`, text: txt };
  }
  return null;
}

function main() {
  const mnemonDir = resolveMnemonDir();
  if (!mnemonDir) {
    console.error('[repair-mnemon-ledger] 找不到 mnemon\\skills 目录；请用 --app-root 或 --mnemon-dir 显式指定。');
    process.exit(2);
  }

  const report = {
    tool: 'repair-mnemon-ledger',
    version: '0.4.57',
    at: new Date().toISOString(),
    mnemonDir,
    dshHome: DSH_HOME,
    repo: REPO || null,
    apply: APPLY,
    restoreLastValid: RESTORE,
    items: [],
  };

  let badCount = 0;
  let failCount = 0;
  const backupRoot = APPLY ? path.join(DSH_HOME, 'backups', `mnemon-ledger-repair-${stamp()}`) : null;

  for (const rel of TARGETS) {
    const file = path.join(mnemonDir, path.basename(rel));
    const item = { rel, file, status: 'missing', error: '', position: -1, line: -1, column: -1, backup: '', restoredFrom: '' };
    if (!fs.existsSync(file)) {
      report.items.push(item);
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const parsed = parseJsonSafe(text);
    if (parsed.ok) {
      item.status = 'valid';
      report.items.push(item);
      continue;
    }

    badCount++;
    item.status = 'bad';
    item.error = parsed.error;
    item.position = parsed.position;
    item.line = parsed.line;
    item.column = parsed.column;

    if (!APPLY) {
      report.items.push(item);
      continue;
    }

    // 1) 先备份坏文件（跨卷安全移动 / 复制）。
    const backupPath = path.join(backupRoot, rel);
    try {
      if (RESTORE) {
        copyFileSafe(file, backupPath); // 恢复场景保留坏文件原件副本，不移动原文件
        item.backup = backupPath;
      } else {
        const how = moveFileCrossVolume(file, backupPath);
        item.backup = backupPath;
        item.moveHow = how;
      }
    } catch (e) {
      failCount++;
      item.status = 'backup-failed';
      item.error = `备份失败: ${e && e.message ? e.message : e}`;
      report.items.push(item);
      continue;
    }

    // 2) 可选：找最后合法版恢复。
    if (RESTORE) {
      const repoRel = `mnemon/${rel.replace(/\\/g, '/')}`;
      const found = gitLastValid(REPO, repoRel) || backupLastValid(DSH_HOME, path.basename(rel));
      if (found) {
        try {
          fs.writeFileSync(file, found.text, { encoding: 'utf8' });
          item.status = 'restored';
          item.restoredFrom = found.source;
        } catch (e) {
          failCount++;
          item.status = 'restore-failed';
          item.error = `写回恢复版失败: ${e && e.message ? e.message : e}`;
        }
      } else {
        // 找不到合法版：坏文件已备份，把原位置移走（上面 RESTORE 分支只复制未移动），让 mnemon 懒重建。
        try {
          fs.unlinkSync(file);
          item.status = 'quarantined';
          item.restoredFrom = 'none (mnemon will rebuild empty ledger)';
        } catch (e) {
          failCount++;
          item.status = 'quarantine-failed';
          item.error = `隔离坏文件失败: ${e && e.message ? e.message : e}`;
        }
      }
    } else {
      item.status = 'backed-up';
    }
    report.items.push(item);
  }

  report.badCount = badCount;
  report.failCount = failCount;
  report.backupRoot = backupRoot;

  const json = JSON.stringify(report, null, 2);
  if (OUT) {
    mkdirp(path.dirname(path.resolve(OUT)));
    fs.writeFileSync(OUT, json, 'utf8');
  }
  console.log(json);

  if (failCount > 0) process.exit(1);
  if (!APPLY && badCount > 0) process.exit(1);
  process.exit(0);
}

main();
