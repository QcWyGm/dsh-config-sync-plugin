// 配置同步阻断式一致性门禁（0.4.106）
//
// 目的：push 前把「本机与仓库数据不一致 / 坏档 / 缺包」挡在 commit 之前，
//       push 后把「云端 HEAD == 本机 HEAD」落成可验证证据。
//
// 用法：
//   node sync-consistency-gate.mjs capture <inputJson> [reportPath]
//     inputJson: { repoDir, guard?, capturedAt? }
//       guard = Invoke-SessionLogGuard 的结果对象（Ok/Total/Take/Merge/Keep/Failed/Results/Skipped/Reason）
//     exit 0=通过，1=阻断（调用方必须 Die，不得继续 commit/push）
//   node sync-consistency-gate.mjs push <repoDir> [reportPath]
//     校验 git rev-parse HEAD == git ls-remote origin HEAD，并把证据写进报告。
//
// 报告默认落 ~/.dsh/config-sync-consistency-gate.json。
// 门禁只做只读校验（除报告文件外不写任何同步目录）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseBuf, findGaps } from './session-log-lib.mjs';

const DEFAULT_REPORT = path.join(os.homedir(), '.dsh', 'config-sync-consistency-gate.json');

function walk(dir, ext) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (!ext || ent.name.endsWith(ext)) out.push(p);
    }
  }
  return out;
}

function writeReport(reportPath, report) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex').toUpperCase();
}

function checkJsonFile(file, errors, stats) {
  if (!fs.existsSync(file)) {
    errors.push(`缺失清单文件：${file}`);
    return null;
  }
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    stats.manifests.push(path.relative(stats.repoDir, file));
    return obj;
  } catch (e) {
    errors.push(`清单 JSON 损坏：${file}（${e.message}）`);
    return null;
  }
}

function captureGate(inputFile, reportPath) {
  const spec = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
  const repoDir = spec.repoDir;
  const report = {
    ok: false,
    mode: 'capture',
    checkedAt: new Date().toISOString(),
    capturedAt: spec.capturedAt || '',
    repoDir,
    checks: {},
    errors: [],
    warnings: [],
    stats: { repoDir, sessionLogs: 0, sessionEvents: 0, frame0BodyLogs: 0, duplicateSeqLogs: 0, manifests: [], bundles: 0, bundleBytes: 0 },
  };
  if (!repoDir || !fs.existsSync(repoDir)) {
    report.errors.push(`仓库目录不存在：${repoDir}`);
    writeReport(reportPath, report);
    return 1;
  }

  // 1) 会话日志 seq 护栏必须启用且零失败
  const guard = spec.guard || null;
  if (!guard || guard.Skipped) {
    report.checks.guard = 'skipped';
    report.errors.push(`会话日志 seq 护栏未启用（${guard ? guard.Reason : '缺少 guard 结果'}），禁止推送`);
  } else if (guard.Ok !== true || Number(guard.Failed) !== 0) {
    report.checks.guard = 'failed';
    report.errors.push(`会话日志 seq 护栏存在失败：Ok=${guard.Ok} Failed=${guard.Failed} Take=${guard.Take} Merge=${guard.Merge}`);
  } else {
    report.checks.guard = 'ok';
  }

  // 2) 仓库内全部会话日志全量 parseLog + findGaps（护栏字节快路径的坏档兜底）
  //    P0-1 硬不变量：首帧只允许 1 行 header，且 seq 严格单调不可重复；
  //    历史版 fix-session-cwd 把整份正文压进首帧后再拼同一批事件，会让
  //    restAfterHeader 字节一致掩盖 2 倍重复，这里显式拦截带病入库。
  const logDir = path.join(repoDir, 'conversations', 'sessions');
  const logs = walk(logDir, '.zstd');
  let badLogs = 0;
  for (const f of logs) {
    try {
      const log = parseBuf(fs.readFileSync(f), f);
      const g = findGaps(log.rows);
      if (log.frame0HasBody) {
        report.stats.frame0BodyLogs++;
        // 0.5.6-test.6：首帧含正文并不必然是坏档。短会话把 header 与首批事件写在同一帧是正常形态
        // （真实数据 1921 个会话里 167 个如此），此前被整批判坏，导致 capture 末尾「未提交/未推送」。
        // 只要首行仍是合法 header（parseBuf 已成功解析出 log.header）就降级为 warning；
        // 真正带病的是「首行解析不出 header」那种，仍按坏档计。
        if (log.header) {
          if (report.warnings.length < 30) report.warnings.push(`会话日志首帧含正文（正常形态，仅提示）：${path.relative(repoDir, f)} 首帧 ${log.frame0Lines} 行`);
        } else {
          badLogs++;
          if (report.errors.length < 30) report.errors.push(`会话日志首帧既无 header 又含正文：${path.relative(repoDir, f)} 首帧 ${log.frame0Lines} 行，正文 ${log.frame0BodyLines} 行`);
        }
      }
      if (g.duplicates.length > 0) {
        badLogs++;
        report.stats.duplicateSeqLogs++;
        if (report.errors.length < 30) report.errors.push(`会话日志 seq 重复：${path.relative(repoDir, f)} 共 ${g.duplicates.length} 处，样例 ${JSON.stringify(g.duplicates[0])}`);
      }
      if (g.gaps.length > 0) {
        badLogs++;
        if (report.errors.length < 30) report.errors.push(`会话日志 seq 跳号：${path.relative(repoDir, f)} 共 ${g.gaps.length} 处，样例 ${JSON.stringify(g.gaps[0])}`);
      }
      if (!log.header) {
        badLogs++;
        if (report.errors.length < 30) report.errors.push(`会话日志缺首帧 header：${path.relative(repoDir, f)}`);
      }
      report.stats.sessionEvents += g.seqs.length;
    } catch (e) {
      badLogs++;
      if (report.errors.length < 30) report.errors.push(`会话日志无法解析：${path.relative(repoDir, f)}（${e.message}）`);
    }
  }
  report.stats.sessionLogs = logs.length;
  report.checks.sessionLogs = badLogs === 0 ? 'ok' : `bad:${badLogs}`;

  // 3) 关键清单存在且 JSON 可解析
  for (const rel of [
    'conversations/session-index.json',
    'workspace/workspace-registry.json',
    'plugin-data/manifest.json',
    'extra/manifest.json',
  ]) {
    const p = path.join(repoDir, rel);
    if (!fs.existsSync(p) && (rel === 'extra/manifest.json' || rel === 'plugin-data/manifest.json')) continue;
    checkJsonFile(p, report.errors, report.stats);
  }
  report.checks.manifests = report.errors.some((e) => e.includes('清单')) ? 'bad' : 'ok';

  // 4) bundle 完整性：manifest 里每个 active 槽的全部包存在、非空、sha256 一致
  const bundleManifest = path.join(repoDir, 'workspace', 'bundles', 'bundle-manifest.json');
  if (fs.existsSync(bundleManifest)) {
    let mf = null;
    try { mf = JSON.parse(fs.readFileSync(bundleManifest, 'utf8')); }
    catch (e) { report.errors.push(`bundle-manifest.json 损坏：${e.message}`); }
    if (mf && mf.bundles) {
      for (const [key, entry] of Object.entries(mf.bundles)) {
        if (!entry || entry.status !== 'active' || !Array.isArray(entry.packages)) continue;
        for (const pkg of entry.packages) {
          const pkgPath = path.join(repoDir, 'workspace', 'bundles', String(pkg.name));
          report.stats.bundles++;
          if (!fs.existsSync(pkgPath)) {
            report.errors.push(`bundle 包缺失：${key} / ${pkg.name}`);
            continue;
          }
          const st = fs.statSync(pkgPath);
          if (st.size <= 0) {
            report.errors.push(`bundle 包为空：${key} / ${pkg.name}`);
            continue;
          }
          if (pkg.sha256 && pkg.bytes && Number(pkg.bytes) !== st.size) {
            report.errors.push(`bundle 包大小不符：${key} / ${pkg.name} 期望 ${pkg.bytes} 实际 ${st.size}`);
          } else if (pkg.sha256) {
            const actual = sha256File(pkgPath);
            if (actual !== String(pkg.sha256).toUpperCase()) {
              report.errors.push(`bundle 包 SHA256 不符：${key} / ${pkg.name} 期望 ${pkg.sha256} 实际 ${actual}`);
            }
          }
          report.stats.bundleBytes += st.size;
        }
      }
    }
    report.checks.bundles = report.errors.some((e) => e.includes('bundle')) ? 'bad' : 'ok';
  } else {
    report.checks.bundles = 'no_manifest';
  }

  report.ok = report.errors.length === 0;
  writeReport(reportPath, report);
  return report.ok ? 0 : 1;
}

function pushGate(repoDir, reportPath) {
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { /* 首次运行 */ }
  const report = {
    ...prev,
    ok: false,
    mode: 'push',
    checkedAt: new Date().toISOString(),
    repoDir,
    checks: { ...(prev.checks || {}) },
    errors: [...(prev.errors || [])],
  };
  try {
    report.localHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    report.remoteHead = execFileSync('git', ['-C', repoDir, 'ls-remote', 'origin', 'HEAD'], { encoding: 'utf8' }).trim().split(/\s+/)[0];
    if (!report.localHead || report.localHead !== report.remoteHead) {
      report.errors.push(`推送后云端 HEAD 与本机不一致：local=${report.localHead} remote=${report.remoteHead}`);
      report.checks.remoteHead = 'mismatch';
    } else {
      report.checks.remoteHead = 'ok';
      report.ok = report.errors.length === 0;
    }
  } catch (e) {
    report.errors.push(`推送后校验 HEAD 失败：${e.message}`);
    report.checks.remoteHead = 'error';
  }
  writeReport(reportPath, report);
  return report.ok ? 0 : 1;
}

const [mode, a, b] = process.argv.slice(2);
if (mode === 'capture' && a) {
  process.exit(captureGate(a, b || DEFAULT_REPORT));
} else if (mode === 'push' && a) {
  process.exit(pushGate(a, b || DEFAULT_REPORT));
} else {
  console.error('用法：sync-consistency-gate.mjs capture <inputJson> [reportPath] | push <repoDir> [reportPath]');
  process.exit(2);
}
