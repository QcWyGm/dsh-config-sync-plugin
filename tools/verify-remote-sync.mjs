#!/usr/bin/env node
/**
 * verify-remote-sync.mjs —— 另一台机器同步到位验证（对齐当前 0.4.34 版本与同步逻辑）
 *
 * 用法（在另一台机器上）：
 *   node verify-remote-sync.mjs
 *   node verify-remote-sync.mjs --repo "D:\dsh-config" --app-root "D:\DSH"
 *   node verify-remote-sync.mjs --dsh-home "C:\Users\xxx\.dsh" --json
 *
 * 设计原则（与旧版脚本的区别）：
 *   1. 不臆造具体文件名 —— 动态遍历目录、按 manifest 核对，而不是猜 memories.json 存不存在；
 *   2. 仓库路径按 sync.ps1 真实逻辑定位，不用写死的 <DshHome>\config-sync；
 *   3. 重点抓 0.4.34/0.4.33/0.4.30 修过的真实故障：
 *      - JSON 非法转义（\U \C \D \W —— Windows 路径没转成正斜杠写进 JSON）
 *      - 裸占位符 token 残留在关键配置里
 *      - apply 落地检查 pull-landing-check.json 的 missing/count-short/diff
 *      - PS7-only 参数残留（Split-Path -Extension）
 *   4. 只读，不改任何文件。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const EXPECTED_VERSION = '0.4.40';

// 按 sync.ps1 的分组顺序：这些是 capture/apply 真正处理的组
const SYNC_GROUPS = [
  'profile', 'prompt', 'skills', 'presets', 'storages-record', 'settings',
  'mnemon', 'plugin-data', 'extra', 'workspace', 'conversations',
  'local-plugins', 'mcp-connectors', 'connector-accounts',
];
// 必需存在的组（缺了基本等于没同步）
const REQUIRED_GROUPS = ['profile', 'settings', 'mnemon', 'plugin-data'];

// 会写进 JSON/文本的关键路径（0.4.34 坏转义高发区）：仓库里是 token，本机运行时是展开路径
// 逐文件校验 JSON 合法性的目录白名单：这些是插件/宿主会真正 JSON.parse 的配置。
// 刻意排除 workspace/（用户项目文件）与 mnemon/skills/trajectories/（证据轨迹是 JSONL 片段拼接，非标准 JSON）。
const CRITICAL_JSON_DIRS = ['mnemon', 'settings', 'profile', 'plugin-data'];
const JSON_SKIP_REL = /(^|[\\/])workspace[\\/]|(^|[\\/])trajectories[\\/]|(^|[\\/])cache[\\/]/;
const CRITICAL_JSON_SINGLE = [
  'mnemon/runtime/memories.json',
  'mnemon/skills/evals.json',
  'mnemon/skills/ledger.json',
  'mnemon/skills/preferences.json',
  'mnemon/skills/auto-adoption-budget.json',
  'mnemon/data/.dsh-memory-bodies.json',
  'mnemon/state/memory-providers.json',
  'settings/config-sync-toggles.json',
  'settings/dsh-workspaces.json',
  'profile/package.json',
  'plugin-data/manifest.json',
];

function parseArgs() {
  const args = process.argv.slice(2);
  const o = { dshHome: null, repo: null, appRoot: null, expected: EXPECTED_VERSION, json: false, verbose: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dsh-home' || a === '-d') o.dshHome = args[++i];
    else if (a === '--repo' || a === '-r') o.repo = args[++i];
    else if (a === '--app-root') o.appRoot = args[++i];
    else if (a === '--expected') o.expected = args[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--verbose' || a === '-v') o.verbose = true;
    else if (a === '--help' || a === '-h') {
      console.log('用法: node verify-remote-sync.mjs [--repo <path>] [--dsh-home <path>] [--app-root <path>] [--expected 0.4.34] [--json] [-v]');
      process.exit(0);
    }
  }
  return o;
}

function home() { return process.env.USERPROFILE || process.env.HOME || ''; }

/** 判断一个目录是不是 dsh-config 仓库（与 index.js:344 isRepoDir 完全一致：apply.ps1 + profile/package.json） */
function isRepoDir(dir) {
  return Boolean(dir) && existsSync(join(dir, 'apply.ps1')) && existsSync(join(dir, 'profile', 'package.json'));
}

/** 按 index.js resolveRepo 的真实逻辑定位仓库：显式 > settings.repoPath > env > 插件 runtime > 常见位置 */
function locateRepo(opts, dshHome) {
  if (opts.repo) return { path: resolve(opts.repo), source: '--repo 参数' };

  // 1) 设置文件里的 repoPath（index.js:353 readSettings(dshHome).repoPath）—— 这是面板「仓库路径」填的值
  const settingsFile = join(dshHome, 'dsh-config-sync.json');
  let settingsRepo = '';
  if (existsSync(settingsFile)) {
    try {
      const j = JSON.parse(readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''));
      settingsRepo = j.repoPath || '';
    } catch { /* ignore */ }
  }
  if (settingsRepo && isRepoDir(settingsRepo)) return { path: resolve(settingsRepo), source: settingsFile + ' → repoPath' };

  // 2) 环境变量 DSH_CONFIG_REPO（index.js:371）
  const envRepo = process.env.DSH_CONFIG_REPO || '';
  if (envRepo && isRepoDir(envRepo)) return { path: resolve(envRepo), source: 'env DSH_CONFIG_REPO' };

  // 3) 插件 runtime 目录（sync.ps1:45 默认 RepoRoot = $PSScriptRoot）
  const runtimeDir = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-config-sync-plugin', 'runtime');
  if (isRepoDir(runtimeDir)) return { path: runtimeDir, source: '插件 runtime（sync.ps1 默认）' };

  // 4) 常见位置（index.js:379 完全一致的清单）
  for (const c of ['D:\\dsh-config', 'G:\\dsh-config', 'C:\\dsh-config', join(home(), 'dsh-config')]) {
    if (isRepoDir(c)) return { path: resolve(c), source: '自动探测' };
  }

  // 用户填了 repoPath 但目录不对 —— 原样报回去，让他知道填的是什么
  if (settingsRepo) return { path: resolve(settingsRepo), source: settingsFile + ' → repoPath（目录无效）', missing: true };
  return { path: settingsRepo || join(dshHome, 'config-sync'), source: '未定位（请用 --repo 指定）', missing: true };
}

function locateAppRoot(opts, dshHome) {
  if (opts.appRoot) return resolve(opts.appRoot);
  // apply/capture 里 mnemon 从 AppRoot 取（capture.ps1:1046 Join-Path $AppRoot 'mnemon'）
  try {
    const rootsPath = join(dshHome, 'config-sync-roots.json');
    if (existsSync(rootsPath)) {
      const j = JSON.parse(readFileSync(rootsPath, 'utf8').replace(/^\uFEFF/, ''));
      if (j.appRoot) return resolve(j.appRoot);
    }
  } catch { /* ignore */ }
  return '';
}

function jsonCheck(file) {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    // JSON.parse 是坏转义的权威判据：0.4.34 那种单反斜杠 Windows 路径（\U \C \D）必然解析失败。
    // 不再二次扫描大写转义 —— 合法 JSON 里的双反斜杠路径转义是正常的，二次扫描会误报。
    const data = JSON.parse(raw);
    return { ok: true, data, raw };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 裸占位符：token 后不跟 / 或 \ —— 0.4.30 之后正文里的字面 token 是受保护的，
 *  所以这里只把它当 warning，除非它出现在「已知会被宿主当路径解析」的关键配置里。*/
const BARE_TOKEN = /\{\{(?:APP_ROOT|DSH_HOME|WORKSPACE_HOME)\}\}(?!\s*[\\/])/g;
function bareTokenCount(file) {
  try {
    const raw = readFileSync(file, 'utf8');
    return (raw.match(BARE_TOKEN) || []).length;
  } catch { return 0; }
}

function walk(root, exts, max = 20000) {
  const out = [];
  if (!existsSync(root)) return out;
  const stack = [root];
  let n = 0;
  while (stack.length && n < max) {
    const d = stack.pop();
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (n >= max) break;
      const full = join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        if (exts && !exts.some(x => e.name.toLowerCase().endsWith(x))) continue;
        out.push(full); n++;
      }
    }
  }
  return out;
}

function countFiles(root) {
  if (!existsSync(root)) return -1;
  let n = 0;
  try { n = walk(root, null).length; } catch { return -1; }
  return n;
}

export function run(opts = parseArgs()) {
  const dshHome = resolve(opts.dshHome || process.env.DSH_HOME || join(home(), '.dsh'));
  const repoInfo = locateRepo(opts, dshHome);
  const repo = repoInfo.path;
  const appRoot = locateAppRoot(opts, dshHome);
  const R = { passed: 0, failed: 0, warnings: 0, details: [], meta: { dshHome, repo, appRoot, repoSource: repoInfo.source } };
  const ok = (msg) => { R.passed++; R.details.push({ level: 'ok', msg }); };
  const bad = (msg) => { R.failed++; R.details.push({ level: 'error', msg }); };
  const warn = (msg) => { R.warnings++; R.details.push({ level: 'warn', msg }); };

  // 0. 仓库定位
  if (repoInfo.missing) bad(`仓库未定位到（${repo}）。请用 --repo "<另一台机器的仓库路径>" 指定。`);
  else ok(`仓库定位：${repo}（来源：${repoInfo.source}）`);

  // 1. 插件版本
  const pluginPkg = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-config-sync-plugin', 'package.json');
  if (!existsSync(pluginPkg)) bad(`插件未安装：${pluginPkg}`);
  else {
    const c = jsonCheck(pluginPkg);
    if (!c.ok) bad(`插件 package.json 无法解析：${c.error}`);
    else if (c.data.version !== opts.expected) bad(`插件版本 ${c.data.version} ≠ 期望 ${opts.expected}`);
    else ok(`插件版本：${c.data.version}`);
  }

  // 2. version.json（发布元数据，不是同步内容；权威版本判据是上面的插件 package.json）
  // 同步仓库里本来就不该有 version.json —— 只有发布包/GitHub 才有。若某台机器的仓库里恰好有，
  // 顺带核对版本；没有就跳过，绝不当失败（否则每台机器都会误报）。
  const vjCandidates = [
    join(repo, 'version.json'),
    join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-config-sync-plugin', 'version.json'),
  ];
  const vjPath = vjCandidates.find(p => existsSync(p));
  if (!vjPath) ok('version.json 不在同步仓库（正常：属发布元数据，版本以插件 package.json 为准）');
  else {
    const c = jsonCheck(vjPath);
    if (!c.ok) bad(`version.json 无法解析：${c.error}`);
    else if (c.data.version !== opts.expected) warn(`version.json 版本 ${c.data.version} ≠ 期望 ${opts.expected}（不影响同步）`);
    else ok(`version.json 版本：${c.data.version}`);
  }

  // 3. 同步分组完整性
  for (const g of SYNC_GROUPS) {
    const p = join(repo, g);
    const n = countFiles(p);
    if (n < 0) {
      if (REQUIRED_GROUPS.includes(g)) bad(`缺失必需组：${g}`);
      else warn(`可选组未找到：${g}`);
    } else if (n === 0) {
      if (REQUIRED_GROUPS.includes(g)) bad(`必需组为空：${g}`);
      else warn(`可选组为空：${g}`);
    } else ok(`组 ${g}：${n} 个文件`);
  }

  // 4. 关键目录 JSON 合法性（0.4.34 坏转义核心检查）
  // 只查真正会被宿主 parse 的配置目录；排除 workspace（用户项目）与 trajectories（JSONL 证据片段）。
  const criticalJson = [];
  for (const d of CRITICAL_JSON_DIRS) criticalJson.push(...walk(join(repo, d), ['.json']));
  let jsonBad = 0;
  for (const f of criticalJson) {
    const rel = f.replace(repo, '');
    if (JSON_SKIP_REL.test(rel)) continue;
    const c = jsonCheck(f);
    // JSON.parse 失败即坏转义/坏语法，直接判失败（0.4.34 故障的权威判据）
    if (!c.ok) { jsonBad++; if (R.details.length < 200) bad(`JSON 非法：${rel} — ${c.error}`); }
  }
  if (jsonBad === 0) ok(`关键目录 JSON 全部合法（${criticalJson.length} 个，含 Windows 路径转义检查）`);

  // 5. 关键 JSON 单点确认（存在则必须合法）
  for (const rel of CRITICAL_JSON_SINGLE) {
    const f = join(repo, rel);
    if (!existsSync(f)) { warn(`关键文件不存在（可能本就没有）：${rel}`); continue; }
    const c = jsonCheck(f);
    if (!c.ok) bad(`关键 JSON 非法：${rel} — ${c.error}`);
    else ok(`关键 JSON 合法：${rel}`);
  }

  // 6. 关键配置里的裸 token（warning，正文里的字面 token 是受保护的）
  let bareTotal = 0;
  const textFiles = walk(repo, ['.json', '.yml', '.yaml', '.md', '.txt']);
  for (const f of textFiles) bareTotal += bareTokenCount(f);
  if (bareTotal === 0) ok('仓库无裸占位符 token');
  else warn(`仓库有 ${bareTotal} 处裸 token（0.4.30 后正文 token 受保护，可能正常，需人工确认是否该展开）`);

  // 7. plugin-data manifest 与槽一致性
  const mfPath = join(repo, 'plugin-data', 'manifest.json');
  if (!existsSync(mfPath)) bad('plugin-data/manifest.json 不存在');
  else {
    const c = jsonCheck(mfPath);
    if (!c.ok) bad(`plugin-data/manifest.json 非法：${c.error}`);
    else {
      const slots = c.data.slots || [];
      ok(`plugin-data manifest：${slots.length} 个槽`);
      let short = 0;
      for (const s of slots) {
        const d = join(repo, 'plugin-data', s.id);
        const n = countFiles(d);
        if (n >= 0 && n < (s.files || 0)) { short++; bad(`plugin-data 槽 ${s.id} 少文件：manifest ${s.files}，实际 ${n}`); }
      }
      if (short === 0) ok('plugin-data 各槽文件数 ≥ manifest 登记');
    }
  }

  // 8. apply 落地检查报告
  const landing = join(dshHome, 'pull-landing-check.json');
  if (!existsSync(landing)) warn('未找到 pull-landing-check.json（可能还没跑过 pull）');
  else {
    const c = jsonCheck(landing);
    if (!c.ok) bad(`pull-landing-check.json 非法：${c.error}`);
    else {
      if (c.data.ok === false || (c.data.issues || []).length > 0) {
        bad(`落地检查未通过：issues=${(c.data.issues || []).slice(0, 8).join(' | ')}`);
      } else ok('落地检查 ok=true、无 issues');
      const v = c.data.verify;
      if (v && (v.missing > 0 || v.diff > 0)) bad(`内容校验：missing=${v.missing} diff=${v.diff}`);
      else if (v) ok(`内容校验：checked=${v.checked} missing=0 diff=0`);
    }
  }

  // 9. 本机运行时 mnemon 数据（AppRoot\mnemon）—— 0.4.34 坏转义直接在这里炸
  if (appRoot) {
    const liveRoot = join(appRoot, 'mnemon');
    if (!existsSync(liveRoot)) warn(`AppRoot 下无 mnemon：${liveRoot}`);
    else {
      const liveJson = walk(liveRoot, ['.json']);
      let lb = 0, checked = 0;
      for (const f of liveJson) {
        const rel = f.replace(liveRoot, '');
        if (JSON_SKIP_REL.test(rel)) continue; // trajectories/cache 是 JSONL 片段，非标准 JSON
        checked++;
        const c = jsonCheck(f);
        if (!c.ok) { lb++; if (R.details.length < 200) bad(`本机 mnemon JSON 非法：${rel} — ${c.error}`); }
      }
      if (lb === 0) ok(`本机 mnemon 关键 JSON 全部合法（${checked} 个，已排除 trajectories/cache）`);
      ok(`本机 mnemon 运行目录：${liveRoot}`);
    }
  } else warn('未定位到 AppRoot，跳过本机 mnemon 运行时检查（可传 --app-root）');

  // 10. PS7-only 参数残留（0.4.33 修的 Split-Path -Extension）
  const psFiles = walk(join(repo, 'runtime'), ['.ps1']).concat(
    walk(join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-config-sync-plugin', 'runtime'), ['.ps1'])
  );
  let psBad = 0;
  for (const f of new Set(psFiles)) {
    try {
      const t = readFileSync(f, 'utf8');
      if (/Split-Path\s+.*-Extension/.test(t)) { psBad++; bad(`PS7-only 参数残留：${f}`); }
    } catch { /* ignore */ }
  }
  if (psBad === 0) ok('无 Split-Path -Extension 残留（PS 5.1 兼容）');

  R.verdict = R.failed === 0 ? 'ALL_PASS' : 'FAIL';
  return R;
}

function print(R) {
  for (const d of R.details) {
    const p = d.level === 'ok' ? '✅' : d.level === 'warn' ? '⚠️ ' : '❌';
    console.log(`${p} ${d.msg}`);
  }
  console.log('');
  console.log(`=== 汇总：${R.passed} 通过 / ${R.failed} 失败 / ${R.warnings} 警告 ===`);
  console.log(`DSH_HOME: ${R.meta.dshHome}`);
  console.log(`REPO:     ${R.meta.repo}（${R.meta.repoSource}）`);
  console.log(`AppRoot:  ${R.meta.appRoot || '未定位'}`);
  console.log(`VERDICT:  ${R.verdict}`);
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const opts = parseArgs();
  const R = run(opts);
  if (opts.json) console.log(JSON.stringify(R, null, 2));
  else print(R);
  process.exit(R.failed === 0 ? 0 : 1);
}
