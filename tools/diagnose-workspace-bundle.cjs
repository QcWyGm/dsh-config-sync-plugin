#!/usr/bin/env node
/**
 * diagnose-workspace-bundle.cjs —— 诊断「另一台机器 apply 后 workspace 工作区
 * content-verify 海量 diff（missing=0、diff≈工作区文件数）」的根因。
 *
 * 背景（0.4.40+ 静态大目录 bundle）：
 *   - capture 把大工作区（如 DSH破甲，约 4.9 万文件）打成 bundle 包（workspace/bundles/*.tgz），
 *     同时保留逐文件副本（workspace/<slot>/）。
 *   - apply 还原走 bundle 解包快路径：每个包先验 sha256，不符就 Warn+continue（静默跳过），
 *     最后仍报 Ok —— 于是一旦某个包校验失败或没同步过来，本机该文件保留旧内容，
 *     content-verify 逐文件比对仓库副本时就会出现「文件都在、内容全不同」的海量 diff。
 *
 * 本脚本只读，检查三件事：
 *   1) bundle 包 sha256 是否与 manifest 一致（复现 apply 的 Test-BundlePackage）；
 *   2) bundle 包内文件数、以及包内内容 vs 仓库逐文件副本是否一致（确认 bundle 本身完好）；
 *   3) 仓库逐文件副本 vs B 机本地工作区目录是否一致（确认落地是否生效）。
 *
 * 用法（在出问题的那台机器跑）：
 *   node diagnose-workspace-bundle.cjs --repo <同步仓库路径> [--app-root <客户端根>] [--dsh-home <.dsh>] [--slot <工作区名>] [--limit <抽样数>]
 * 例：
 *   node diagnose-workspace-bundle.cjs --repo "D:\dsh-config" --app-root "D:\DSH"
 *
 * 只需 Node（DSH 自带 runtime 的 node 即可）：
 *   C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function parseArgs() {
  const a = process.argv.slice(2);
  const o = { repo: '', appRoot: '', dshHome: '', slot: '', limit: 200 };
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (k === '--repo' || k === '-r') o.repo = a[++i];
    else if (k === '--app-root') o.appRoot = a[++i];
    else if (k === '--dsh-home') o.dshHome = a[++i];
    else if (k === '--slot') o.slot = a[++i];
    else if (k === '--limit') o.limit = parseInt(a[++i], 10) || 200;
  }
  return o;
}
function sha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); }
function walk(root) {
  const out = [];
  const st = [root];
  while (st.length) {
    const d = st.pop();
    let es = [];
    try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of es) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) st.push(f);
      else if (e.isFile()) out.push(f);
    }
  }
  return out;
}
function tarExe() { return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'); }
function ok(m) { console.log('  [OK]   ' + m); }
function bad(m) { console.log('  [FAIL] ' + m); }
function info(m) { console.log('  [i]    ' + m); }

function verifySlot(o, slot, w) {
  console.log('\n========== 工作区 slot: ' + slot + ' ==========');
  const wsDir = path.join(o.repo, 'workspace');
  const bundleDir = path.join(wsDir, 'bundles');
  const mfPath = path.join(bundleDir, 'bundle-manifest.json');
  const regPath = path.join(wsDir, 'workspace-registry.json');

  // 该 slot 是否为 bundle 工作区
  if (!fs.existsSync(mfPath)) { info('仓库无 bundle-manifest.json（非 bundle 工作区），本次 diff 与本诊断无关'); return; }
  const bm = readJson(mfPath);
  const entry = (bm.bundles || {})[slot];
  if (!entry) { info('该 slot 未打包成 bundle（走逐文件还原），本次 diff 与本诊断无关'); return; }

  // 1) 每个 bundle 包 sha256 校验
  console.log('--- 1) bundle 包 sha256 校验（复现 apply 的 Test-BundlePackage）---');
  let pkgAllOk = true;
  for (const pkg of (entry.packages || [])) {
    const pp = path.join(bundleDir, pkg.name);
    if (!fs.existsSync(pp)) { bad('包缺失：' + pkg.name + '（这就是 apply 静默跳过的根因）'); pkgAllOk = false; continue; }
    const actual = sha(pp);
    const match = actual.toLowerCase() === String(pkg.sha256 || '').toLowerCase();
    if (match) ok(pkg.name + '  sha256 匹配  ' + (fs.statSync(pp).size / 1048576).toFixed(1) + ' MB');
    else { bad(pkg.name + '  sha256 不符！apply 会跳过此包 → 该包内文件保持旧内容'); pkgAllOk = false; }
  }

  // 2) bundle 包内文件数（只读 mtimes，不全解包）+ 抽样内容比对仓库副本
  console.log('--- 2) bundle 内容 vs 仓库逐文件副本（抽样 ' + o.limit + '）---');
  const repoSlotDir = path.join(wsDir, slot);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbd-'));
  let bundleTotal = 0, same = 0, diff = 0, noRepo = 0;
  const diffs = [];
  try {
    for (const pkg of (entry.packages || [])) {
      const pp = path.join(bundleDir, pkg.name);
      if (!fs.existsSync(pp)) continue;
      // 只解 __bundle_mtimes.json 拿文件数
      let keys = 0;
      try {
        execFileSync(tarExe(), ['-xzf', pp, '-C', tmp, '__bundle_mtimes.json'], { stdio: 'ignore' });
        const mf = path.join(tmp, '__bundle_mtimes.json');
        if (fs.existsSync(mf)) { keys = Object.keys(readJson(mf)).length; fs.rmSync(mf, { force: true }); }
      } catch { }
      bundleTotal += keys;
      // 抽样：从 mtimes 里取前 N 个 key，用 tar -xOf 单文件抽取比对
      if (same + diff < o.limit) {
        let sampleKeys = [];
        try {
          execFileSync(tarExe(), ['-xzf', pp, '-C', tmp, '__bundle_mtimes.json'], { stdio: 'ignore' });
          const mf = path.join(tmp, '__bundle_mtimes.json');
          if (fs.existsSync(mf)) { sampleKeys = Object.keys(readJson(mf)).slice(0, o.limit); fs.rmSync(mf, { force: true }); }
        } catch { }
        for (const rel of sampleKeys) {
          if (same + diff >= o.limit) break;
          const rf = path.join(repoSlotDir, rel);
          if (!fs.existsSync(rf)) { noRepo++; continue; }
          let inside;
          try { inside = execFileSync(tarExe(), ['-xOf', pp, './' + rel.replace(/\\/g, '/')], { maxBuffer: 64 * 1024 * 1024 }); }
          catch { continue; }
          if (inside.equals(fs.readFileSync(rf))) same++;
          else { diff++; if (diffs.length < 5) diffs.push(rel); }
        }
      }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const repoCount = fs.existsSync(repoSlotDir) ? walk(repoSlotDir).length : 0;
  info('bundle 包内文件数合计=' + bundleTotal + '  仓库逐文件副本=' + repoCount + '  差=' + (repoCount - bundleTotal));
  if (same + diff > 0) {
    if (diff === 0) ok('bundle 抽样内容 ' + same + '/' + (same + diff) + ' 与仓库副本一致（bundle 本身完好）');
    else { bad('bundle 抽样内容 ' + diff + ' 个与仓库副本不同'); diffs.forEach(x => bad('  DIFF ' + x)); }
  }

  // 3) 仓库逐文件副本 vs B 机本地工作区目录
  console.log('--- 3) 仓库逐文件副本 vs 本机工作区目录（抽样 ' + o.limit + '）---');
  let localPath = '(未定位)';
  if (fs.existsSync(regPath)) {
    const reg = readJson(regPath);
    const rec = (reg.workspaces || []).find(x => x.slot === slot || x.id === slot);
    if (rec) {
      const appRootFwd = o.appRoot.replace(/\\/g, '/').replace(/\/$/, '');
      const wsHomeFwd = (o.dshHome ? path.join(path.dirname(o.dshHome), 'Documents', 'deepseek-harness') : '').replace(/\\/g, '/').replace(/\/$/, '');
      localPath = String(rec.path).replace(/\\/g, '/')
        .replace(/\{\{APP_ROOT\}\}/g, appRootFwd)
        .replace(/\{\{WORKSPACE_HOME\}\}/g, wsHomeFwd)
        .replace(/\/$/, '').replace(/\//g, path.sep);
    }
  }
  info('本机工作区落点（按 --app-root 展开）= ' + localPath);
  if (!fs.existsSync(localPath)) { bad('本机工作区目录不存在！apply 没解包到这里 / AppRoot 传错'); return; }
  const repoFiles = walk(repoSlotDir);
  let ls = 0, ld = 0, ln = 0; const ldiffs = [];
  for (const f of repoFiles.slice(0, o.limit)) {
    const rel = path.relative(repoSlotDir, f);
    const lf = path.join(localPath, rel);
    if (!fs.existsSync(lf)) { ln++; continue; }
    if (sha(f) === sha(lf)) ls++;
    else { ld++; if (ldiffs.length < 5) ldiffs.push(rel); }
  }
  info('本机工作区文件数=' + walk(localPath).length + '  仓库副本=' + repoCount);
  if (ld === 0 && ln === 0) ok('本机 ' + (ls) + ' 个抽样文件与仓库副本一致（落地正常）');
  else {
    bad('本机落地差异：内容不同=' + ld + '、缺失=' + ln + '（这就是 content-verify 报的 diff）');
    ldiffs.forEach(x => bad('  DIFF ' + x));
    info('→ 若第 1 步包 sha 不符：apply 静默跳过了该包，本机保留旧内容');
    info('→ 若第 1 步全 OK 但这里 diff：bundle 解包没落地 / 解到别的路径（检查 --app-root 是否与拉取时一致）');
  }
}

function main() {
  const o = parseArgs();
  if (!o.repo) {
    console.log('用法: node diagnose-workspace-bundle.cjs --repo <同步仓库路径> [--app-root <客户端根>] [--dsh-home <.dsh>] [--slot <工作区名>] [--limit N]');
    process.exit(2);
  }
  o.repo = path.resolve(o.repo);
  o.dshHome = o.dshHome || path.join(os.homedir(), '.dsh');
  if (!o.appRoot) {
    // 常见客户端根猜测
    for (const c of ['D:\\DSH', 'G:\\DeepSeekHarness', 'C:\\DeepSeekHarness', path.join(os.homedir(), 'DeepSeekHarness')]) {
      if (fs.existsSync(path.join(c, 'resources', 'app'))) { o.appRoot = c; break; }
    }
  }
  o.appRoot = o.appRoot || '(未探测到)';
  console.log('=== 工作区 bundle 落地诊断（只读）===');
  console.log('repo     = ' + o.repo);
  console.log('appRoot  = ' + o.appRoot);
  console.log('dshHome  = ' + o.dshHome);
  if (!fs.existsSync(o.repo)) { bad('仓库路径不存在：' + o.repo); process.exit(2); }

  const wsDir = path.join(o.repo, 'workspace');
  if (!fs.existsSync(wsDir)) { bad('仓库里没有 workspace 目录'); process.exit(2); }
  // 有 bundle 的工作区
  const mfPath = path.join(wsDir, 'bundles', 'bundle-manifest.json');
  let slots = [];
  if (fs.existsSync(mfPath)) {
    const bm = readJson(mfPath);
    slots = Object.keys(bm.bundles || {}).filter(k => (bm.bundles[k] || {}).status === 'active');
  }
  if (o.slot) slots = [o.slot];
  if (!slots.length) { info('没有 active 的 bundle 工作区，本次 diff 可能不是 bundle 引起'); }
  for (const s of slots) verifySlot(o, s, null);
  console.log('\n=== 诊断结束（只读，未改动任何文件）===');
}
main();
