/**
 * dsh-config-sync — 客户端半身（浏览器侧）
 *
 * 两个入口，共用一套数据：
 *   1) 左侧栏一行（slot: sidebar.panellist，id = config-sync）+ 配对的 main 面板，
 *      点开就是"配置同步"整页：仓库状态、版本契约、bundle 体检、立即推送/拉取与自动同步。
 *   2) 设置 → 通用 里的一行摘要（slot: settings.general.item），保留给习惯从设置进的人。
 *
 * 契约说明（从 dshmarket / dsh-mnemon 的实现里读出来的）
 *   - 侧栏行：ctx.slots.register({ name:'sidebar.panellist', id, order, label: () => '...' }, IconComponent)
 *     宿主按 id 负责点击后切换面板，所以必须再注册一个同名 key 的 main 面板：
 *   - 面板：ctx.slots.register({ name:'main', key: <同一 id> }, PageComponent)
 *     两者要在同一个 ctx.slots.inject('main', ...) 作用域里成对注册、成对回收。
 *
 * 纪律：不 import 任何 @deepseek-ai/dsh-client-* 包；样式只用 --dsw-alias-* token；
 * 不上 iframe；React 走 require('react')。
 * 唯一碰 document.body 的地方是"启动即弹上次同步结果"那个浮层：它必须在面板没打开时也能显示，
 * 只能自己 append 一个独立 div（不参与宿主布局，pointer-events:none，5 秒后自己移除）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-config-sync-plugin',
  factory: (require) => {
    // 官方 bundle 都在 factory 内部自建 module/exports —— 外层没有这两个名字，
    // 直接用外层的 exports 会在真实加载器里 ReferenceError，整个 bundle import 失败。
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const h = react.createElement

    const name = 'dsh-config-sync-plugin'
    const inject = ['slots']
    const PANEL_ID = 'config-sync'

    // ── 设计系统（杂志编辑 + 极简）──────────────────────────────────────────────
    // 只往 document.head 插一段 <style>，不引 Tailwind/shadcn/Google Fonts，不覆盖宿主 token。
    const THEME_ID = 'dsh-config-sync-theme'
    const THEME_CSS = [
      ":root {",
      "  --cs-font-display: \"Space Grotesk\", \"Syne\", \"Segoe UI Variable Display\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif;",
      "  --cs-font-ui: \"IBM Plex Sans\", \"DM Sans\", \"Segoe UI Variable Text\", \"PingFang SC\", \"Microsoft YaHei\", sans-serif;",
      "  --cs-font-mono: \"JetBrains Mono\", \"Fira Code\", \"Cascadia Code\", Consolas, ui-monospace, monospace;",
      "  --cs-brand: 222 88% 52%;",
      "  --cs-accent: 32 96% 54%;",
      "  --cs-ease: cubic-bezier(0.25, 0.46, 0.45, 0.94);",
      "  --cs-ring: 0 0 0 3px hsl(var(--cs-brand) / 0.16);",
      "  --cs-lift: 0 18px 38px -20px hsl(220 40% 12% / 0.36);",
      "}",
      ".cs-scope {",
      "  font-family: var(--cs-font-ui);",
      "  -webkit-font-smoothing: antialiased;",
      "  text-rendering: optimizeLegibility;",
      "}",
      ".cs-root {",
      "  background-image:",
      "    radial-gradient(1080px 440px at 4% -14%, hsl(var(--cs-brand) / 0.10), transparent 68%),",
      "    radial-gradient(860px 420px at 100% -20%, hsl(var(--cs-accent) / 0.08), transparent 70%);",
      "  background-repeat: no-repeat;",
      "  background-size: 100% 100%;",
      "}",
      ".cs-scope button { font-family: var(--cs-font-ui); letter-spacing: 0.2px; }",
      ".cs-scope button:hover:not(:disabled) { transform: translateY(-1px); }",
      ".cs-scope button:active:not(:disabled) { transform: translateY(0) scale(0.985); }",
      ".cs-scope button:focus-visible { outline: none; box-shadow: var(--cs-ring); }",
      ".cs-scope input, .cs-scope textarea, .cs-scope select { transition: box-shadow .15s ease, border-color .15s ease; }",
      ".cs-scope input:focus, .cs-scope textarea:focus, .cs-scope select:focus { outline: none; box-shadow: var(--cs-ring); }",
      ".cs-scope .cs-card {",
      "  position: relative;",
      "  overflow: hidden;",
      "  transition: transform .18s var(--cs-ease), box-shadow .18s var(--cs-ease), border-color .18s ease;",
      "}",
      ".cs-scope .cs-card::before {",
      "  content: '';",
      "  position: absolute;",
      "  inset: 0 0 auto 0;",
      "  height: 2px;",
      "  background: linear-gradient(90deg, hsl(var(--cs-brand) / 0.55), hsl(var(--cs-accent) / 0.35));",
      "  opacity: 0;",
      "  transition: opacity .2s ease;",
      "  pointer-events: none;",
      "}",
      ".cs-scope .cs-card:hover { transform: translateY(-2px); box-shadow: var(--cs-lift); }",
      ".cs-scope .cs-card:hover::before { opacity: 1; }",
      ".cs-section { animation: cs-fade-up .46s var(--cs-ease) both; }",
      ".cs-chip-warn { animation: cs-breathe 2.4s ease-in-out infinite; }",
      ".cs-chip-error { animation: cs-breathe 1.6s ease-in-out infinite; }",
      ".cs-toast { animation: cs-toast-in .32s var(--cs-ease) both; }",
      "@keyframes cs-fade-up { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }",
      "@keyframes cs-breathe { 0%, 100% { opacity: 1; } 50% { opacity: .62; } }",
      "@keyframes cs-toast-in { from { opacity: 0; transform: translate(-50%, -8px); } to { opacity: 1; transform: translate(-50%, 0); } }",
      ".cs-scope ::-webkit-scrollbar { width: 10px; height: 10px; }",
      ".cs-scope ::-webkit-scrollbar-track { background: transparent; }",
      ".cs-scope ::-webkit-scrollbar-thumb {",
      "  background: var(--dsw-alias-border-l2);",
      "  border: 3px solid transparent;",
      "  border-radius: 999px;",
      "  background-clip: content-box;",
      "}",
      "@media (prefers-reduced-motion: reduce) {",
      "  .cs-section, .cs-chip-warn, .cs-chip-error, .cs-toast { animation: none; }",
      "  .cs-scope button:hover:not(:disabled), .cs-scope .cs-card:hover { transform: none; }",
      "  .cs-scope button:active:not(:disabled) { transform: none; }",
      "}",
      '.cs-tb-wrap{margin-left:auto;padding-top:2px}',
      '.cs-tb-bar{display:inline-flex;align-items:center;gap:6px;padding:5px 6px;background:var(--dsw-alias-bg-alt,var(--dsw-alias-bg-layer-2));border:1px solid var(--dsw-alias-border-l1);border-radius:12px;box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 1px 2px rgba(0,0,0,.03)}',
      '.cs-tb-divider{width:1px;height:22px;background:var(--dsw-alias-border-l2);margin:0 3px;flex:0 0 auto}',
      '.cs-tb-icons{display:flex;align-items:center;gap:3px}',
      '.cs-tb-icon{position:relative;width:34px;height:34px;padding:0;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:1px solid transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background .15s,border-color .15s,color .15s,transform .12s var(--cs-ease)}',
      '.cs-tb-icon svg{width:18px;height:18px}',
      '.cs-tb-icon:hover{background:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);transform:translateY(-1px)}',
      '.cs-tb-icon:active{transform:translateY(0) scale(.94)}',
      '.cs-tb-icon.alert{color:var(--dsw-alias-state-warn-primary)}',
      '.cs-tb-icon.update{background:linear-gradient(135deg,hsl(var(--cs-brand)/.12),hsl(var(--cs-accent)/.08));border-color:hsl(var(--cs-brand)/.25);color:hsl(var(--cs-brand))}',
      '.cs-tb-dot{position:absolute;top:5px;right:5px;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-border-l2);box-shadow:0 0 0 2px var(--dsw-alias-bg-alt,var(--dsw-alias-bg-layer-2))}',
      '.cs-tb-dot.update{background:var(--dsw-alias-state-warn-primary);animation:cs-breathe 1.6s ease-in-out infinite}',
      '.cs-tb-dot.pending{background:hsl(var(--cs-brand))}',
      '.cs-tb-dot.ok{background:var(--dsw-alias-state-success-primary)}',
      '.cs-tb-dot.error{background:var(--dsw-alias-state-error-primary)}',
      '.cs-tb-icon.pending{background:hsl(var(--cs-brand)/.12);border-color:hsl(var(--cs-brand)/.3);color:hsl(var(--cs-brand))}',
      '.cs-tb-icon.pending:hover{background:hsl(var(--cs-brand)/.18);border-color:hsl(var(--cs-brand)/.45)}',
      '.cs-tb-icon.ok{color:var(--dsw-alias-state-success-primary)}',
      '.cs-tb-icon.error{color:var(--dsw-alias-state-error-primary)}',
      '.cs-tb-tip{position:absolute;bottom:calc(100% + 6px);left:50%;transform:translateX(-50%);padding:5px 9px;border-radius:6px;white-space:nowrap;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-label-primary-foreground);font-size:11.5px;line-height:1.4;opacity:0;visibility:hidden;transition:opacity .18s,visibility .18s;pointer-events:none;z-index:300}',
      '.cs-tb-icon:hover .cs-tb-tip{opacity:1;visibility:visible}',
      '.cs-tb-switches{display:flex;align-items:center;gap:4px}',
      '.cs-tb-bar-stack{flex-direction:column !important;align-items:stretch !important;gap:3px !important;padding:3px 5px !important}',
      '.cs-tb-bar-stack .cs-tb-icons{justify-content:center;gap:2px}',
      '.cs-tb-bar-stack .cs-tb-icon{width:28px;height:28px}',
      '.cs-tb-bar-stack .cs-tb-icon svg{width:16px;height:16px}',
      '.cs-tb-bar-stack .cs-tb-dot{top:3px;right:3px;width:6px;height:6px}',
      '.cs-tb-bar-stack .cs-tb-tip{bottom:calc(100% + 4px)}',
      '.cs-tb-bar-stack .cs-tb-switches{justify-content:space-between;gap:8px}',
      '.cs-tb-bar-stack .cs-tb-switch{padding:3px 7px;gap:6px}',
      '.cs-tb-bar-stack .cs-tb-track{width:28px;height:16px}',
      '.cs-tb-bar-stack .cs-tb-track::after{width:12px;height:12px;top:2px;left:2px}',
      '.cs-tb-bar-stack .cs-tb-switch.on .cs-tb-track::after{transform:translateX(12px)}',
      '.cs-tb-bar-stack .cs-tb-actions{justify-content:center;gap:4px}',
      '.cs-tb-bar-stack .cs-tb-actions .cs-tb-btn{flex:1 1 auto;justify-content:center;height:26px;font-size:11.5px;padding:0 9px}',
      '.cs-tb-sync-rows{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.cs-tb-sync-row{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.cs-tb-sync-row .cs-tb-switch{flex:1 1 auto;min-width:0}',
      '.cs-tb-switch{display:inline-flex;align-items:center;gap:7px;padding:6px 9px;border-radius:8px;cursor:pointer;background:transparent;border:1px solid transparent;transition:background .2s,border-color .2s;user-select:none}',
      '.cs-tb-switch:hover{background:var(--dsw-alias-bg-base)}',
      '.cs-tb-switch.on{background:hsl(var(--cs-brand)/.09);border-color:hsl(var(--cs-brand)/.22)}',
      '.cs-tb-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);transition:color .2s;white-space:nowrap}',
      '.cs-tb-switch.on .cs-tb-label{color:hsl(var(--cs-brand))}',
      '.cs-tb-switch input{position:absolute;opacity:0;width:0;height:0}',
      '.cs-tb-track{position:relative;flex:0 0 auto;width:32px;height:18px;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background .22s var(--cs-ease)}',
      '.cs-tb-track::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .22s var(--cs-ease)}',
      '.cs-tb-switch.on .cs-tb-track{background:hsl(var(--cs-brand))}',
      '.cs-tb-switch.on .cs-tb-track::after{transform:translateX(14px)}',
      '.cs-tb-switch input:focus-visible+.cs-tb-track{box-shadow:var(--cs-ring)}',
      '.cs-tb-actions{display:flex;align-items:center;gap:5px}',
      '.cs-tb-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:32px;padding:0 11px;border-radius:8px;cursor:pointer;font-size:12px;font-weight:600;white-space:nowrap;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);transition:background .15s,transform .12s var(--cs-ease),box-shadow .15s,filter .15s}',
      '.cs-tb-btn svg{width:14px;height:14px}',
      '.cs-tb-btn:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 3px 8px rgba(0,0,0,.06)}',
      '.cs-tb-btn:active:not(:disabled){transform:translateY(0) scale(.97)}',
      '.cs-tb-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.cs-tb-btn.primary{border-color:var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}',
      '.cs-tb-btn.primary:hover:not(:disabled){filter:brightness(1.06)}',
      '.cs-tb-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:hsl(0 70% 50%/.35)}',
      '.cs-tb-modal{position:fixed;inset:0;z-index:9001;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;padding:24px}',
      '.cs-tb-modal-panel{width:min(620px,100%);max-height:85vh;overflow:auto;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);box-shadow:0 24px 64px rgba(0,0,0,.3)}',
      '.cs-tb-modal-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);font-family:var(--cs-font-display);font-size:16px;font-weight:600}',
      '.cs-tb-modal-x{background:transparent;border:none;font-size:20px;cursor:pointer;color:var(--dsw-alias-label-tertiary);line-height:1}',
      '.cs-tb-modal-body{padding:18px}',
      // 本机路径弹窗：去掉里面 RootsCard 的卡片效果（边框/底色/圆角/顶线/hover 上浮），像普通内容块
      '.cs-tb-roots-body .cs-card{border:none!important;background:transparent!important;border-radius:0!important;padding:0!important;box-shadow:none!important;transform:none!important}',
      '.cs-tb-roots-body .cs-card::before{display:none}',
      '.cs-tb-roots-body .cs-card:hover{transform:none!important;box-shadow:none!important}',
      // 插件更新弹窗：同样去掉 updCard 的卡片效果
      '.cs-tb-update-body .cs-card{border:none!important;background:transparent!important;border-radius:0!important;padding:0!important;box-shadow:none!important;transform:none!important}',
      '.cs-tb-update-body .cs-card::before{display:none}',
      '.cs-tb-update-body .cs-card:hover{transform:none!important;box-shadow:none!important}',
      '.cs-tb-rb-sep{display:flex;align-items:center;gap:10px;margin:18px 0 12px;font-family:var(--cs-font-display);font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.cs-tb-rb-sep::after{content:"";flex:1;height:1px;background:var(--dsw-alias-border-l1)}',
      '.cs-tb-rb{display:flex;flex-direction:column;gap:10px}',
      '.cs-tb-rb-desc{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);margin-bottom:2px}',
      '.cs-tb-rb-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px}',
      '.cs-tb-rb-card{display:flex;flex-direction:column;gap:4px;align-items:flex-start;padding:11px 13px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-settings-card-fill);cursor:pointer;text-align:left;transition:border-color .15s,background .15s,transform .12s var(--cs-ease),box-shadow .15s}',
      '.cs-tb-rb-note-text{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-secondary);font-weight:400;width:100%;box-sizing:border-box;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;cursor:help}',
      '.cs-tb-rb-note-tip{position:fixed;z-index:10000;max-width:min(420px,84vw);max-height:min(60vh,420px);overflow-y:auto;white-space:pre-wrap;word-break:break-word;padding:9px 11px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base,var(--dsw-alias-settings-card-fill));box-shadow:0 10px 30px rgba(0,0,0,.28);font-size:12px;line-height:1.6;font-weight:400;color:var(--dsw-alias-label-primary);pointer-events:auto;cursor:auto}',
      '.cs-tb-rb-card:hover:not(:disabled){border-color:hsl(var(--cs-brand)/.45);transform:translateY(-1px);box-shadow:0 3px 10px rgba(0,0,0,.06)}',
      '.cs-tb-rb-card.sel{border-color:hsl(var(--cs-brand));background:hsl(var(--cs-brand)/.09);box-shadow:var(--cs-ring)}',
      '.cs-tb-rb-card:disabled{opacity:.5;cursor:not-allowed}',
      '.cs-tb-rb-ver{font-family:var(--cs-font-mono);font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.cs-tb-rb-card.sel .cs-tb-rb-ver{color:hsl(var(--cs-brand))}',
      '.cs-tb-rb-meta{font-size:10.5px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.cs-tb-rb-empty{padding:14px;border-radius:8px;border:1px dashed var(--dsw-alias-border-l2);font-size:12px;color:var(--dsw-alias-label-tertiary);text-align:center}',
      '.cs-tb-rb-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:2px}',
      '.cs-tb-rb-more{display:flex;align-items:center;justify-content:center;width:100%;padding:8px;border-radius:8px;border:1px dashed var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,color .15s}',
      '.cs-tb-rb-more:hover:not(:disabled){background:var(--dsw-alias-bg-hover,var(--dsw-alias-bg-base));border-color:hsl(var(--cs-brand)/.4);color:hsl(var(--cs-brand))}',
      '.cs-tb-rb-more:disabled{opacity:.5;cursor:not-allowed}',
      '.cs-tb-rb-note{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-tertiary);padding:8px 10px;border-radius:8px;background:var(--dsw-alias-settings-card-fill)}',
      '.cs-tb-rb-err{font-size:11.5px;color:var(--dsw-alias-state-error-primary)}',
      '.cs-tb-rb-msg{font-size:11.5px;color:var(--dsw-alias-state-success-primary)}',
      '.cs-tb-notes{margin-top:12px;padding:12px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-settings-card-fill)}',
      '.cs-tb-notes-title{font-family:var(--cs-font-display);font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:8px;letter-spacing:.2px}',
      '.cs-tb-notes-body{display:flex;flex-direction:column;gap:5px;max-height:220px;overflow-y:auto;padding-right:4px}',
      '.cs-tb-notes-h{font-size:11.5px;font-weight:600;color:hsl(var(--cs-brand));margin-top:2px}',
      '.cs-tb-notes-li{display:flex;gap:8px;align-items:flex-start;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.cs-tb-notes-mark{flex:0 0 auto;min-width:16px;font-family:var(--cs-font-mono);color:hsl(var(--cs-brand));font-weight:600}',
      '.cs-tb-notes-p{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);padding-left:2px}',
      '.cs-tb-cross{display:flex;flex-direction:column;gap:4px;margin-bottom:10px;padding-bottom:10px;border-bottom:1px dashed var(--dsw-alias-border-l1)}',
      '.cs-tb-cross-title{font-size:11px;font-weight:600;color:hsl(var(--cs-brand));letter-spacing:.2px}',
      '.cs-tb-cross-row{display:flex;gap:10px;align-items:baseline;font-size:11.5px;line-height:1.5}',
      '.cs-tb-cross-ver{flex:0 0 auto;font-family:var(--cs-font-mono);font-size:11px;font-weight:600;color:var(--dsw-alias-label-primary);min-width:44px}',
      '.cs-tb-cross-note{color:var(--dsw-alias-label-secondary)}',
      '@media(max-width:1180px){.cs-tb-bar{flex-wrap:wrap;justify-content:flex-end}}',
      // 0.4.73：待拉取常驻浮窗（shell.overlay slot portal，不 append body）
      '.cs-pn-wrap{position:fixed;right:22px;bottom:22px;z-index:2147482000;max-width:min(380px,90vw);pointer-events:auto;font-family:var(--dsw-alias-font-sans,system-ui,sans-serif)}',
      '.cs-pn-card{padding:14px 16px;border-radius:12px;box-shadow:0 10px 34px rgba(0,0,0,.36);background:var(--dsw-alias-settings-card-fill);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:10px}',
      '.cs-pn-head{display:flex;align-items:center;gap:8px}',
      '.cs-pn-dot{width:8px;height:8px;border-radius:50%;background:hsl(var(--cs-accent));box-shadow:0 0 0 3px hsl(var(--cs-accent)/.18);flex:0 0 auto}',
      '.cs-pn-title{font-family:var(--cs-font-display);font-size:14px;font-weight:700;letter-spacing:-.2px}',
      '.cs-pn-body{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.cs-pn-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}'
    ].join('\n')

    // 样式只插一份，但内容始终刷成最新：老版本留下的同名 <style> 若只判断"存在"就跳过，
    // 新工具栏的 .cs-tb-* 规则永远进不去 —— 这正是跨版本升级后图标消失的根因。
    function injectTheme() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        let style = document.getElementById(THEME_ID)
        if (style) {
          if (style.textContent !== THEME_CSS) style.textContent = THEME_CSS
          return
        }
        style = document.createElement('style')
        style.id = THEME_ID
        style.textContent = THEME_CSS
        document.head.appendChild(style)
      } catch (error) {
        try { console.warn('[dsh-config-sync] theme injection failed:', error) } catch { }
      }
    }

    // 分区章节号：页头眉标与 Section 眉标共用同一套序号，顺序即页面顺序
    // 高级开关（0.4.28 起）不在页面分区里：入口固定在页头右上角，点开是弹窗，所以不占章节号。
    const CHAPTER_LABEL = {
      overview: ['01 · 状态', '01 · Status'],
      conflict: ['02 · 冲突', '02 · Conflict'],
      roots: ['03 · 路径', '03 · Paths'],
      targets: ['04 · 目标', '04 · Targets'],
      automation: ['05 · 自动化', '05 · Automation'],
      restore: ['06 · 还原', '06 · Restore'],
      scope: ['07 · 范围', '07 · Scope'],
      extra: ['08 · 插件数据', '08 · Plugin data'],
      workspace: ['09 · 工作区', '09 · Workspace'],
      feedback: ['10 · 反馈', '10 · Feedback'],
    }
    const SECTION_SEQ = ['overview', 'conflict', 'roots', 'targets', 'automation', 'restore', 'scope', 'storage', 'extra', 'workspace', 'feedback']
    const chapterOf = (id) => { const pair = CHAPTER_LABEL[id]; return pair ? M(pair[0], pair[1]) : '' }

    /**
     * 语言：跟随客户端。zh-* 走中文，其余一律英文。
     *
     * 判定顺序（DSH 自己切换界面语言时**不会**改 navigator.language，所以不能只看它）：
     *   1. document.documentElement.lang —— DSH 切语言时写在这里（en / zh-CN …）；
     *   2. 页面里 dsh 暴露的语言设置（若有的版本只存设置不改 html lang）；
     *   3. navigator.languages / navigator.language —— 系统语言兜底。
     * 每次调用现读，不缓存：用户在设置里切语言后不必重启客户端就能跟着变。
     */
    const readTags = () => {
      const tags = []
      try {
        const html = document.documentElement && document.documentElement.getAttribute('lang')
        if (html) tags.push(String(html))
      } catch { }
      try {
        for (const item of [document.body && document.body.getAttribute('lang'), document.body && document.body.getAttribute('data-lang')]) {
          if (item) tags.push(String(item))
        }
      } catch { }
      try {
        const list = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language || '']
        for (const item of list) if (item) tags.push(String(item))
      } catch { }
      return tags
    }
    const langIsZh = () => {
      const tags = readTags()
      for (const item of tags) {
        const tag = String(item || '').trim().toLowerCase()
        if (!tag) continue
        if (/^(zh|cn|chinese)/.test(tag)) return true
        if (/^(en|english)/.test(tag)) return false
      }
      return true
    }
    const M = (zh, en) => (langIsZh() ? zh : en)
    const localeNow = () => (langIsZh() ? 'zh-CN' : 'en-US')
    const langHeaders = () => ({ 'accept-language': langIsZh() ? 'zh-CN,zh;q=0.9' : 'en-US,en;q=0.9' })

    const S = {
      // 侧栏 / 设置摘要行
      row: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '6px 0', width: '100%' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', width: '100%' },
      headText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      title: { fontFamily: 'var(--cs-font-display)', fontSize: '14.5px', lineHeight: '21px', fontWeight: 600, letterSpacing: '-0.1px', color: 'var(--dsw-alias-label-primary)' },
      sub: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all' },
      chip: { display: 'inline-flex', alignItems: 'center', fontSize: '11px', lineHeight: '16px', padding: '2px 9px', borderRadius: '999px', whiteSpace: 'nowrap', letterSpacing: '0.2px' },
      btn: {
        fontSize: '12px', lineHeight: '20px', padding: '6px 14px', borderRadius: '10px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-settings-card-fill, transparent)',
        color: 'var(--dsw-alias-label-primary)', fontWeight: 550, letterSpacing: '0.2px',
        transition: 'background .15s ease, border-color .15s ease, transform .12s var(--cs-ease)',
      },
      btnPrimary: {
        fontSize: '12px', lineHeight: '20px', padding: '6px 15px', borderRadius: '10px', cursor: 'pointer',
        border: '1px solid var(--dsw-alias-button-primary-fill)',
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)', fontWeight: 650, letterSpacing: '0.2px',
        boxShadow: '0 8px 18px -12px var(--dsw-alias-button-primary-fill)',
        transition: 'background .15s ease, border-color .15s ease, transform .12s var(--cs-ease)',
      },
      // 面板整页：竖向两段式 —— 页头固定在上、下面这段才是滚动区
      page: {
        height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden',
        boxSizing: 'border-box', background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      },
      pageHeaderWrap: {
        flex: '0 0 auto', zIndex: 50, padding: '26px 30px 0',
        background: 'var(--dsw-alias-bg-base)',
      },
      pageHeaderInner: { maxWidth: '1180px', margin: '0 auto' },
      pageBody: {
        flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overflowX: 'hidden',
        padding: '26px 30px 56px', boxSizing: 'border-box',
        // 0.5.6-test.7：内容区浅灰底，白卡浮在上面才有层次
        background: 'var(--dsw-alias-bg-layer-1, rgba(120,130,145,0.05))',
      },
      pageInner: { maxWidth: '1180px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '34px' },
      pageTitle: { fontFamily: 'var(--cs-font-display)', fontSize: '30px', lineHeight: '1.12', fontWeight: 700, letterSpacing: '-0.8px', color: 'var(--dsw-alias-label-primary)' },
      pageLead: { fontSize: '12.5px', lineHeight: '20px', color: 'var(--dsw-alias-label-tertiary)', margin: 0, maxWidth: '640px' },
      // 刊头眉标：一行等宽小字 + 细线 + 右侧版本号，杂志刊头的第一行
      eyebrow: {
        display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'nowrap', width: '100%', overflow: 'hidden',
      },
      eyebrowText: {
        fontFamily: 'var(--cs-font-mono)', fontSize: '10.5px', lineHeight: '16px', flexShrink: 0,
        letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--dsw-alias-label-tertiary)',
      },
      eyebrowRule: { flex: '1 1 auto', minWidth: '16px', height: '1px', background: 'var(--dsw-alias-border-l1)' },
      eyebrowTag: {
        fontFamily: 'var(--cs-font-mono)', fontSize: '10.5px', lineHeight: '16px', flexShrink: 0,
        letterSpacing: '0.8px', color: 'var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary))',
      },
      // 页头：左侧「标题 + 徽标 + 元信息 + 一句说明」，右侧独立操作区，底部一条分隔线
      pageHeader: {
        display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '22px', flexWrap: 'wrap',
        padding: '2px 0 16px', borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      pageHeaderMain: { display: 'flex', flexDirection: 'column', gap: '11px', minWidth: 0, flex: '1 1 520px' },
      pageTitleRow: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' },
      badgeGroup: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      badgeKey: { fontFamily: 'var(--cs-font-mono)', fontSize: '10px', lineHeight: '16px', letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--dsw-alias-label-tertiary)' },
      headerActions: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', paddingTop: '2px' },
      // 标题下的一行元信息：小灰点分隔，只放"一眼要看"的事实，长句一律不进这里
      meta: {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 10px',
        fontFamily: 'var(--cs-font-mono)', fontSize: '11.5px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)',
      },
      metaSep: { color: 'var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary))', opacity: 0.8 },
      // 指标条：替代原来两张 Kv 卡，5 个小格子一行看完
      strip: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))',
        gap: '1px', borderRadius: '14px', overflow: 'hidden',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-border-l1)',
      },
      metric: {
        display: 'flex', flexDirection: 'column', gap: '4px', padding: '13px 14px', minWidth: 0,
        background: 'var(--dsw-alias-settings-card-fill)',
      },
      metricLabel: {
        fontFamily: 'var(--cs-font-mono)', fontSize: '10px', lineHeight: '16px', fontWeight: 600,
        letterSpacing: '0.9px', textTransform: 'uppercase', color: 'var(--dsw-alias-label-tertiary)',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      },
      metricValue: {
        fontFamily: 'var(--cs-font-display)', fontSize: '19px', lineHeight: '26px', fontWeight: 600,
        letterSpacing: '-0.3px', color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all',
      },
      // 卡片标题行：标题 + 右侧状态/操作，统一成一行
      cardHead: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      // 卡片底部的一行灰字（原先是整段解释，压缩成一句）
      footnote: { fontSize: '11px', lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'break-word' },
      // 卡片分组：章节眉标 + 标题 + 右侧细线 + 说明
      section: { display: 'flex', flexDirection: 'column', gap: '14px' },
      sectionHead: { display: 'flex', alignItems: 'baseline', gap: '12px', flexWrap: 'wrap' },
      sectionHeadMain: { display: 'flex', alignItems: 'baseline', gap: '10px', flexShrink: 0 },
      sectionKicker: {
        fontFamily: 'var(--cs-font-mono)', fontSize: '10px', lineHeight: '16px', fontWeight: 600,
        letterSpacing: '1.2px', textTransform: 'uppercase', color: 'hsl(var(--cs-brand) / 0.85)',
      },
      sectionTitle: {
        fontFamily: 'var(--cs-font-display)', fontSize: '17px', lineHeight: '24px', fontWeight: 700,
        letterSpacing: '-0.3px', color: 'var(--dsw-alias-label-primary)',
      },
      sectionRule: { flex: '1 1 60px', minWidth: '24px', height: '1px', background: 'var(--dsw-alias-border-l1)' },
      sectionHint: { fontSize: '11.5px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', maxWidth: '560px' },
      grid: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
        gap: '14px', alignItems: 'stretch',
      },
      card: {
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '20px 22px', minWidth: 0,
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '16px',
        background: 'var(--dsw-alias-settings-card-fill)',
        // 0.5.6-test.7：卡片浮起一层，页面底色压暗后层次不再糊在一起
        boxShadow: '0 1px 2px rgba(16,24,40,0.04), 0 12px 28px -18px rgba(16,24,40,0.18)',
        transition: 'box-shadow .18s ease',
      },
      cardTitle: { fontFamily: 'var(--cs-font-display)', fontSize: '13.5px', lineHeight: '19px', fontWeight: 600, letterSpacing: '-0.1px', color: 'var(--dsw-alias-label-primary)' },
      kvRow: { display: 'flex', gap: '10px', fontSize: '12px', lineHeight: '18px', alignItems: 'flex-start', padding: '2px 0' },
      kvKey: { minWidth: '100px', width: '100px', flexShrink: 0, color: 'var(--dsw-alias-label-tertiary)' },
      kvVal: { flex: 1, minWidth: 0, color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'break-word' },
      advice: { fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)', margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '2px' },
      actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
      hint: { fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-tertiary)', wordBreak: 'break-all' },
      code: {
        fontSize: '12px', lineHeight: '18px', padding: '9px 11px', borderRadius: '8px',
        background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))', color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'var(--cs-font-mono)', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
      },
      panel: {
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px',
        background: 'var(--dsw-alias-settings-card-fill)',
      },
      input: {
        flex: 1, minWidth: 0, fontSize: '12px', lineHeight: '18px', padding: '6px 10px',
        borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'var(--cs-font-mono)', outline: 'none',
      },
      inputReadonly: {
        flex: 1, minWidth: 0, fontSize: '12px', lineHeight: '18px', padding: '6px 10px',
        borderRadius: '8px', border: '1px solid transparent',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'var(--cs-font-mono)',
      },
      // 高级开关弹窗：遮罩铺满可视区，面板限高 + 内部滚动（开关再多也不会把弹窗顶出屏幕）
      modalOverlay: {
        position: 'fixed', inset: 0, zIndex: 9000,
        background: 'rgba(0, 0, 0, 0.34)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '28px 20px', boxSizing: 'border-box',
      },
      modalPanel: {
        display: 'flex', flexDirection: 'column',
        width: 'min(920px, 100%)', maxHeight: '100%',
        borderRadius: '16px', overflow: 'hidden',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-base))',
        color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 24px 64px rgba(0, 0, 0, 0.28)',
      },
      modalHead: {
        flex: '0 0 auto', display: 'flex', alignItems: 'flex-start', gap: '12px',
        padding: '16px 20px 13px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      // 分类胶囊条：夹在头部与滚动区之间，自己不滚 —— 开关多往下翻时胶囊一直固定在顶上，
      // 随时能跳另一类（放滚动区里就会跟着一起滚走，翻到后半段想换类还得先滚回顶部）
      modalChips: {
        flex: '0 0 auto', display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center',
        padding: '9px 20px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-base))',
      },
      modalBody: {
        flex: '1 1 auto', minHeight: 0, overflowY: 'auto',
        padding: '4px 20px 16px', boxSizing: 'border-box',
      },
      modalFoot: {
        flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
        padding: '12px 20px', borderTop: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-secondary, var(--dsw-alias-bg-base))',
      },
    }

    function chipStyle(kind) {
      // 底色用随主题翻转的 tertiary（light 淡彩 / dark 深彩），文字一律用正文色：
      // secondary 在 light/dark 都是同一批 400 级亮色、不翻转，dark 下亮底配近白字会看不清
      const map = {
        ok: 'var(--dsw-alias-state-success-tertiary)',
        warn: 'var(--dsw-alias-state-warn-tertiary)',
        pull: 'var(--dsw-alias-state-warn-tertiary)',
        init: 'var(--dsw-alias-state-warn-tertiary)',
        // 0.4.61（issue #7）：云端有更新（drift）是正常提示，不是故障 —— 以前复用 error 配色
        // 加"检查失败"文案，用户以为同步坏了。
        drift: 'var(--dsw-alias-state-warn-tertiary)',
        error: 'var(--dsw-alias-state-error-tertiary, var(--dsw-alias-file-diff-deleted-bg))',
        idle: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-base))',
      }
      return Object.assign({}, S.chip, {
        background: map[kind] || map.idle,
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 500,
      })
    }

    /** 一个分区：小标题 + 一句说明 + 内部网格。卡片少时自动单列，宽了并排两列。 */
    function Section(title, hint, cards, id) {
      const list = (cards || []).filter(Boolean)
      if (!list.length) return null
      // 入场动画按分区序号错开 55ms：整页一次性铺开时不会显得同时「闪」一下
      const chapter = chapterOf(id)
      const seq = SECTION_SEQ.indexOf(id)
      const delay = (seq < 0 ? 0 : seq) * 55
      const style = id
        ? { ...S.section, scrollMarginTop: '8px', animationDelay: delay + 'ms' }
        : { ...S.section, animationDelay: delay + 'ms' }
      return h('div', { id: id ? 'sync-section-' + id : undefined, className: 'cs-section', style },
        h('div', { style: S.sectionHead },
          h('div', { style: S.sectionHeadMain },
            h('div', { style: S.sectionTitle }, title),
          ),
          h('div', { style: S.sectionRule }, null),
          hint ? h('div', { style: S.sectionHint }, hint) : null,
        ),
        h('div', { style: S.grid }, list),
      )
    }

    // 状态口径统一：后端 0.4.10 起用 uncommitted，旧快照/旧版本可能只有 dirty；
    // 这里统一取值函数，local.pending / repo.pending 仍是“待推送”语义，保持原样。
    const uncommittedOf = (repo) => (repo?.uncommitted ?? repo?.dirty ?? 0)

    /**
     * 左侧徽标：只说**本机自身**的状态（配置是否齐、依赖是否缺、有没有未提交/未推送的改动）。
     * 「云端比本机领先多少」一律交给右侧云端徽标（cloudLine），否则标题行会同时出现
     * 「待处理」和「一致」两句都是在讲同一件事，看着像互相矛盾。
     */
    function summarize(data) {
      if (!data) return { kind: 'idle', text: M('尚未检测', 'Not checked yet') }
      const { repo, version, bundles, deps } = data
      if (!repo || (!repo.exists && !repo.empty)) return { kind: 'error', text: M('仓库路径未配置（见「本机仓库」卡）', 'Repo path not set (see the Local repo card)') }
      // 云端地址缺失只算"待处理"：云端有没有更新由右侧云端徽标讲，这里不重复报错
      if (!data.remote || !data.remote.configured) return { kind: 'warn', text: M('云端仓库地址未配置', 'Cloud remote not set') }
      if (bundles.unresolved.length || deps.missing.length) {
        return {
          kind: 'error',
          text: M(
            `${bundles.unresolved.length} 个 bundle 解析不到 · ${deps.missing.length} 个依赖缺失`,
            `${bundles.unresolved.length} bundle(s) unresolved · ${deps.missing.length} dependency(ies) missing`,
          ),
        }
      }
      // 本机自身问题优先报完之后，才轮到「仓库还没内容」——空目录只是初始状态，不是错误
      if (repo.empty || repo.phase === 'missing') {
        return repo.mode === 'await-init'
          ? { kind: 'init', text: M('本机与云端都还没有内容：待「初始化推送」', 'Local repo and cloud are both empty — Initialize push') }
          : { kind: 'pull', text: M('本机仓库还没有内容：待从云端「拉取」', 'Local repo has no content yet — pull it from the cloud') }
      }
      // 0.4.10 起：本机/契约版本不一致不再算告警——拉取不再因版本不一致被阻断，只保留左上角信息条展示。
      if (repo.behind === null) return { kind: 'idle', text: M('读不到本机 git 状态（git 不可用或没 upstream）', 'Cannot read local git state (git missing or no upstream)') }
      if (uncommittedOf(repo) > 0) return { kind: 'warn', text: M(`本机有 ${uncommittedOf(repo)} 处未提交改动，建议推送`, `${uncommittedOf(repo)} uncommitted change(s) — consider pushing`) }
      if (repo.ahead > 0) return { kind: 'warn', text: M(`本机有 ${repo.ahead} 个提交还没推送`, `${repo.ahead} local commit(s) not pushed yet`) }
      // 方案A：fast 阶段（partial=true）还没扫本机文件，local.pending 恒为 0。
      // 这里必须拦一下，否则会误报「仓库与本机一致」——等 full 数据回来再给最终结论。
      if (data.partial) return { kind: 'idle', text: M('正在检查本机文件改动…', 'Scanning local files…') }
      // git 干净不代表没东西要推：新会话/新资料还躺在 ~\.dsh 里，没 capture 之前仓库是完全干净的
      const local = data.local || {}
      if (local.known && local.pending > 0) {
        return {
          kind: 'warn',
          text: M(
            `本机有 ${local.pending} 个文件在上次同步后有更新，建议推送`,
            `${local.pending} local file(s) changed since the last sync — consider pushing`,
          ),
        }
      }
      return { kind: 'ok', text: M('仓库与本机一致', 'Repo matches this machine') }
    }

    function chipLabel(kind) {
      if (kind === 'ok') return M('一致', 'In sync')
      if (kind === 'error') return M('有问题', 'Problem')
      if (kind === 'pull') return M('待拉取', 'To pull')
      if (kind === 'drift') return M('有更新', 'Update available')
      if (kind === 'init') return M('待初始化', 'To initialize')
      if (kind === 'warn') return M('待推送', 'To push')
      return M('未检测', 'Unchecked')
    }

    function badJson(res) { return new Error(M(`${res.status} 返回非 JSON`, `${res.status} returned non-JSON`)) }

    // 0.4.63 提速：status 首屏会被 useSync / auto-check / 启动 toast 各拉一次（每次约 1.1s）。
    // 这里做一个 5 秒短缓存，让「启动 toast」直接复用面板首帧已经拿到的结果，少一次重复往返。
    // refresh() 仍走裸 callStatus() 强制刷新，不受缓存影响，保证点按钮后的数据是最新的。
    let statusSnap = { at: 0, data: null }

    // 0.4.64 提速：把 status 快照落到 localStorage。配置同步面板冷启动时后端 inspect 要跑
    // git 状态 + 目录扫描（实测稳态 ~1s，冷启动更久），首帧同步等它返回之前整页都是骨架。
    // 现在首帧直接读上次快照秒显，后台 callStatus() 拉实时数据覆盖；时效性字段（徽标、
    // 待办、自动队列）一律以实时结果为准，且这些动作本身走独立的 /config-sync/auto 接口，
    // 不受快照影响。快照超过 10 分钟就不再当"最近状态"用，避免拿陈旧数据误导。
    const STATUS_SNAP_KEY = 'dsh-config-sync:status-snap:v1'
    const STATUS_SNAP_MAX_AGE = 10 * 60 * 1000
    /** 0.4.70 __0470_badge__：checking 是后端 status 的瞬时字段，绝不从快照恢复，也不落进快照。
     *  0.4.69 的 run(true) 首调跳过 refresh；若首帧读到残留 checking:true，徽标会永久卡在"云端检查中"。
     *  读写两端都过一遍这个函数，老版本遗留的脏快照在升级后第一次打开即被净化。 */
    function sanitizeSnapData(data) {
      if (!data || !data.auto || !data.auto.checking) return data
      return { ...data, auto: { ...data.auto, checking: false } }
    }
    function readStatusSnapInfo() {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return null
        const raw = window.localStorage.getItem(STATUS_SNAP_KEY)
        if (!raw) return null
        const o = JSON.parse(raw)
        if (!o || !o.data || o.data.ok !== true || !Number.isFinite(o.at)) return null
        if (Date.now() - o.at > STATUS_SNAP_MAX_AGE) return null
        return { ...o, data: sanitizeSnapData(o.data) }
      } catch { return null }
    }
    function readStatusSnap() {
      const info = readStatusSnapInfo()
      return info ? info.data : null
    }
    /** 把快照写入时刻格式化成本地时间（HH:MM:SS），用于提示里显示"缓存数据时间"。 */
    function formatSnapTime(at) {
      try {
        if (!Number.isFinite(at)) return ''
        return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
      } catch { return '' }
    }
    function writeStatusSnap(data) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return
        if (!data || data.ok !== true) return
        window.localStorage.setItem(STATUS_SNAP_KEY, JSON.stringify({ at: Date.now(), data: sanitizeSnapData(data) }))
      } catch { /* 隐私模式 / 配额满：静默跳过，不影响面板 */ }
    }

    /** 单次 status 请求：15 秒超时（后端正常应在 2 秒内答完，超时基本就是后端卡住了）。__0469_force__ force=true 时加 ?force=1 绕过后端 3s 缓存。方案A：fast=true 走 ?fast=1，后端跳过本机全盘扫描先返回快数据。 */
    async function statusOnce(force, fast) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => { try { controller.abort() } catch { } }, 15000) : null
      try {
        const qs = []
        if (force) qs.push('force=1')
        if (fast) qs.push('fast=1')
        const url = '/config-sync/status' + (qs.length ? '?' + qs.join('&') : '')
        const res = await fetch(url, {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: langHeaders(),
          signal: controller ? controller.signal : undefined,
        })
        const text = await res.text()
        let body
        try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
        if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
        // 方案A：fast 是部分数据（partial=true），不写 5s 短缓存、不写 localStorage 快照 ——
        // 否则残缺结果会被启动 toast / 下次冷启动首帧当成完整数据用。full 请求回来才写。
        if (fast) return body
        // 0.4.63：写 5 秒短缓存，供启动 toast 复用（见 callStatusCached）；refresh 强制刷新不受影响。
        statusSnap = { at: Date.now(), data: body }
        // 0.4.64：把实时结果落 localStorage，供下次冷启动首帧秒显。
        writeStatusSnap(body)
        return body
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    /**
     * status 会自动重试：一次抖动（宿主代理断流、后端那一刻正忙、请求被掐断）
     * 不该让面板停在「读取失败」上等用户手动点「重新检测」。
     * 3 次都失败才抛——并且文案里明确说重试过，免得用户以为是永久故障。
     */
    async function callStatus(force, fast) {
      let last = null
      for (let i = 0; i < 3; i++) {
        try {
          return await statusOnce(force, fast)
        } catch (e) {
          last = e
          const aborted = Boolean(e && (e.name === 'AbortError' || /abort/i.test(String(e.message || ''))))
          if (aborted) last = new Error(M('读取超时（15 秒没有响应）', 'Read timed out (no response in 15s)'))
          if (i < 2) await new Promise((r) => setTimeout(r, i === 0 ? 800 : 1800))
        }
      }
      const reason = String((last && last.message) || last || '')
      throw new Error(M(`${reason}（已自动重试 3 次）`, `${reason} (retried 3 times)`))
    }

    /** 每个 POST 都带 accept-language：宿主的建议句/错误信息按它出中文或英文。 */
    // 函数化：每次请求现读语言，避免面板加载后才切换语言时 POST 仍带旧 accept-language。
    const jsonHeaders = () => ({ 'content-type': 'application/json', ...langHeaders() })


    async function callSettings(payload) {
      const res = await fetch('/config-sync/settings', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 自动同步接口：check / pull-now / push-now / divergence-log / resolve-divergence / cancel。 */
    async function callAuto(payload) {
      const res = await fetch('/config-sync/auto', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 同步内容勾选：GET 取十组内容与当前勾选，POST 落盘 `<DshHome>\config-sync-scope.json`。
     * 落盘后 capture.ps1 / apply.ps1 立刻按它跳过未勾选的内容（推送与拉取两侧同时生效）。
     */
    async function callScope(payload) {
      const res = await fetch('/config-sync/scope', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 0.4.100：查当前生效远端 / 序号 / 配额状态（GET）。 */
    async function callRemoteStatus() {
      const res = await fetch('/config-sync/remote-status', {
        cache: 'no-store', credentials: 'same-origin', headers: langHeaders(),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 0.4.100：配额满后手动/自动建新仓并切 origin（POST {reason}）。 */
    async function callCreateRepo(reason) {
      const res = await fetch('/config-sync/create-repo', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin',
        headers: jsonHeaders(), body: JSON.stringify({ reason: reason || '' }),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 0.4.101：清理旧仓（dryRun=true 只预览不发 DELETE）。 */
    async function callCleanupRepos(dryRun) {
      const res = await fetch('/config-sync/cleanup-repos', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin',
        headers: jsonHeaders(), body: JSON.stringify({ dryRun: dryRun === true }),
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      // 部分删除失败时服务端仍回 200 + errors 数组，交给调用方决定怎么展示。
      if (!res.ok || !body || typeof body !== 'object') throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 插件数据 / 额外路径规则：GET 取 <DshHome>\config-sync-extra.json（排除名单、单文件上限、自选路径），
     * POST 覆盖保存。单文件上限服务端封顶 100MB（GitHub 拒收更大文件）。
     */
    async function callExtraConfig(payload) {
      const res = await fetch('/config-sync/extra-config', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 高级开关（0.4.28）：GET 取 schema 展开后的全部分类开关与当前值，POST 保存。
     * 保存后服务端立刻把 sync=true 的项写进 <Repo>\settings\config-sync-toggles.json，
     * 所以另一台机器下次拉取就能拿到同一套策略。
     */
    async function callToggles(payload) {
      const res = await fetch('/config-sync/toggles', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 同步冲突：GET 取清单（两侧预览 + 每项当前选择），POST 存选择 / 还原单项 / 放弃清单。
     * 落地由 sync.ps1 在下次拉取时按同一份规则执行，这里只改文件不动仓库。
     */
    async function callConflict(payload) {
      const res = await fetch('/config-sync/conflict', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 插件更新：读版本清单（服务端缓存 30 分钟），check 时强制重查。 */
    async function callUpdate(payload) {
      const res = await fetch('/config-sync/update', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 本机路径根：GET 拿当前值 + 待确认清单，POST 存用户选的本机路径。 */
    async function callRoots(payload) {
      const res = await fetch('/config-sync/roots', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 工作区存储：GET 体检（数据根 / 记忆目录 / 逐条落点），POST migrate|setpolicy|setcompat。 */
    async function callWorkspaceStorage(payload) {
      const res = await fetch('/config-sync/workspace-storage', payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /**
     * 工作区存储卡（0.5.02）。
     *
     * 解决的问题：工作区建在安装目录里，DSH 覆盖升级会整目录替换 → 工作区连同会话一起没了。
     * 这张卡把「数据根 / 记忆目录 / 每个工作区的落点」摊开，并把迁移做成一次点击：
     * 复制 → 校验 → 改登记表 → 旧位置留链接，绝不删源（搬完还能手动回退）。
     */
    function WorkspaceStorageCard() {
      const [data, setData] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [sel, setSel] = react.useState({})
      const [keepLink, setKeepLink] = react.useState(true)
      const [confirming, setConfirming] = react.useState(false)
      const [showCompat, setShowCompat] = react.useState(false)

      const load = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callWorkspaceStorage()
          setData(r)
          // 默认勾选：不在数据根里、且目录真实存在的那些（已经就位的没必要勾）
          const nextSel = {}
          for (const row of (r.rows || [])) {
            nextSel[row.id] = row.exists && !row.inDataRoot
          }
          setSel(nextSel)
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      const rows = (data && data.rows) || []
      const selected = rows.filter((r) => sel[r.id])
      const inApp = rows.filter((r) => r.tag === 'in-app-root')
      const missing = rows.filter((r) => r.tag === 'missing')
      const mono = { fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' }
      const tagOf = (t) => ({
        'in-app-root': { text: M('在安装目录里（危险）', 'inside install dir (risky)'), color: 'var(--dsw-alias-state-error-primary)' },
        'in-data-root': { text: M('已在数据根', 'in data root'), color: 'var(--dsw-alias-state-success-primary, #2e7d32)' },
        other: { text: M('数据根之外', 'outside data root'), color: 'var(--dsw-alias-state-warn-primary)' },
        missing: { text: M('目录不存在', 'folder missing'), color: 'var(--dsw-alias-state-error-primary)' },
      })[t] || { text: t, color: 'inherit' }
      const fmtSize = (n) => {
        const v = Number(n) || 0
        if (v > 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`
        if (v > 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
        if (v > 1024) return `${(v / 1024).toFixed(0)} KB`
        return `${v} B`
      }

      const doMigrate = async () => {
        const ids = selected.map((r) => r.id)
        if (!ids.length) { setErr(M('先勾选要迁移的工作区', 'Select the workspaces to move first')); return }
        setBusy(true); setErr(''); setMsg(''); setConfirming(false)
        try {
          const r = await callWorkspaceStorage({ action: 'migrate', ids, keepLink })
          const done = (r.results || []).filter((x) => x.ok)
          const fail = (r.results || []).filter((x) => !x.ok)
          setMsg([
            done.length ? M(`已迁移 ${done.length} 个工作区（原数据仍保留在原位置）`, `Moved ${done.length} workspace(s); the original data is still in place`) : '',
            ...done.map((x) => `· ${x.slot} → ${x.to}（${x.files} 个文件）`),
            ...fail.map((x) => `⚠ ${x.slot}：${x.reason}`),
          ].filter(Boolean).join(' '))
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const setPolicy = async (policy) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          await callWorkspaceStorage({ action: 'setpolicy', policy })
          setMsg(policy === 'unify'
            ? M('已设为「统一到数据根」：拉取时默认工作区也会落到数据根', 'Set to "unify": the default workspace will also live in the data root on pull')
            : M('已设为「保留本机」：默认工作区留在它现在的位置', 'Set to "keep": the default workspace stays where it is'))
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const setCompat = async (key, value) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callWorkspaceStorage({ action: 'setcompat', compat: { [key]: value } })
          setData((d) => ({ ...(d || {}), compat: r.compat || (d && d.compat) || {} }))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const compatItems = [
        { key: 'roots.v3Adapter', label: M('读写工作区登记表 v3 结构', 'Read/write registry schema v3'), hint: M('新版 DSH 把工作区路径存在 environments 表里，关掉会读不到路径', 'Newer DSH keeps workspace paths in the environments table; turning this off loses them') },
        { key: 'roots.dataRootFromPanel', label: M('以面板设置的数据根为准', 'Honour the data root set in the panel'), hint: M('关掉就只用自动探测出来的目录', 'Off = only use the auto-detected folder') },
        { key: 'roots.mnemonFromConfig', label: M('记忆目录按本机配置对齐', 'Realign the memory folder from local config'), hint: M('拉取后把 cordis.patch.yml 的 dataDir 改成本机实际位置', 'After a pull, point cordis.patch.yml dataDir at the real local folder') },
        { key: 'roots.autoHealLinks', label: M('自动补安装目录里的链接', 'Auto-heal links in the install folder'), hint: M('旧会话记着的是安装目录里的路径，覆盖升级后会失效', 'Old sessions remember install-folder paths, which an in-place upgrade wipes') },
        { key: 'roots.preferLocalPath', label: M('优先本机已有路径', 'Prefer the existing local path'), hint: M('本机目录已存在就沿用，不按仓库里的值重指', 'Keep the existing local folder instead of re-pointing to the repo value') },
        { key: 'roots.atomicWrite', label: M('登记表原子写入', 'Atomic registry writes'), hint: M('先写临时文件再替换，避免写一半断电留下坏文件', 'Write to a temp file first so a crash cannot leave a broken file') },
      ]

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('工作区存储', 'Workspace storage')),
          h('div', { style: { flex: 1 } }, null),
          inApp.length
            ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-error-primary)' } }, M(`${inApp.length} 个在安装目录里`, `${inApp.length} inside install dir`))
            : (data ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-success-primary, #2e7d32)' } }, M('落点正常', 'All good')) : null),
          h('div', { style: S.actions },
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load },
              busy ? M('体检中…', 'Checking…') : M('重新体检', 'Re-check')))),
        data
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('数据根', 'Data root')),
            h('div', { style: S.kvVal },
              h('div', { style: mono }, data.dataRoot || '—'),
              h('div', { style: S.footnote },
                M(`来源 ${data.dataRootSource || '?'} · 登记表结构 v${data.schema || '?'}${data.schemaBroken ? '（读坏了）' : ''}`,
                  `Source ${data.dataRootSource || '?'} · registry schema v${data.schema || '?'}${data.schemaBroken ? ' (unreadable)' : ''}`))))
          : h('div', { style: S.hint }, M('读取中…', 'Loading…')),
        // 危险提示：工作区还在安装目录里
        inApp.length
          ? h('div', { style: { ...S.panel, gap: '4px' } },
            h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } },
              M(`有 ${inApp.length} 个工作区建在客户端安装目录里：DSH 覆盖升级会把整个安装目录替换掉，这些工作区和里面的会话会一起消失。勾选它们、点「迁移到数据根」即可。`,
                `${inApp.length} workspace(s) live inside the client install folder. An in-place DSH upgrade replaces that whole folder and takes the workspaces (and their sessions) with it. Tick them and click "Move to data root".`)))
          : null,
        missing.length
          ? h('div', { style: { ...S.panel, gap: '4px' } },
            h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`${missing.length} 个工作区的目录本机不存在：拉取时插件会按数据根重建空目录（内容不在本机，需要从别的机器/旧副本恢复）。`,
                `${missing.length} workspace folder(s) do not exist here. A pull recreates empty folders; the content itself must come from another machine or an older copy.`)))
          : null,
        rows.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            rows.map((row) => {
              const tg = tagOf(row.tag)
              return h('div', { key: row.id, style: S.kvRow },
                h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', minWidth: '190px' } },
                  h('input', {
                    type: 'checkbox', checked: !!sel[row.id], disabled: busy || !row.exists,
                    onChange: (e) => setSel((s) => ({ ...s, [row.id]: e.target.checked })),
                  }),
                  h('span', { style: { fontWeight: 500 } }, row.title || row.id),
                  row.isDefault ? h('span', { style: { ...S.chip, fontSize: '10px' } }, M('默认', 'default')) : null),
                h('div', { style: S.kvVal },
                  h('div', { style: mono }, row.path || M('（空）', '(empty)')),
                  h('div', { style: { ...S.footnote, color: tg.color } },
                    `${tg.text} · ${row.files} ${M('个文件', 'files')} · ${fmtSize(row.sizeBytes)}`)))
            }))
          : null,
        // 迁移操作区
        h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', style: S.btnPrimary, disabled: busy || !selected.length,
            onClick: () => setConfirming(true),
          }, busy ? M('处理中…', 'Working…') : M(`迁移到数据根（${selected.length}）`, `Move to data root (${selected.length})`)),
          h('label', { style: { ...S.hint, display: 'flex', gap: '6px', alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: keepLink, disabled: busy, onChange: (e) => setKeepLink(e.target.checked) }),
            M('在旧位置留链接（旧会话还能打开）', 'Leave a link at the old location (old sessions still open)'))),
        confirming
          ? h('div', { style: { ...S.panel, gap: '6px' } },
            h('div', { style: S.hint },
              M(`将把 ${selected.length} 个工作区复制到数据根，校验文件数与体积后再改登记表；原数据不删除${keepLink ? '，旧位置留一个指向新位置的链接' : ''}。迁移期间请不要在 DSH 里操作这些工作区。`,
                `${selected.length} workspace(s) will be copied into the data root, verified (file count and size) and then re-pointed in the registry. The original data is not deleted${keepLink ? '; a link to the new location stays behind' : ''}. Avoid touching these workspaces in DSH while it runs.`)),
            h('div', { style: { display: 'flex', gap: '8px' } },
              h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: doMigrate }, M('确认迁移', 'Confirm')),
              h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setConfirming(false) }, M('取消', 'Cancel'))))
          : null,
        // 默认工作区策略
        data
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('默认工作区', 'Default workspace')),
            h('div', { style: { display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' } },
              h('label', { style: { ...S.hint, display: 'flex', gap: '6px', alignItems: 'center' } },
                h('input', {
                  type: 'radio', checked: (data.defaultWsPolicy || 'keep') !== 'unify', disabled: busy,
                  onChange: () => setPolicy('keep'),
                }),
                M('保留本机（它在 Documents 下）', 'Keep local (it lives under Documents)')),
              h('label', { style: { ...S.hint, display: 'flex', gap: '6px', alignItems: 'center' } },
                h('input', {
                  type: 'radio', checked: (data.defaultWsPolicy || 'keep') === 'unify', disabled: busy,
                  onChange: () => setPolicy('unify'),
                }),
                M('也统一到数据根', 'Also unify into the data root'))))
          : null,
        // 高级兼容（折叠）
        data
          ? h('div', null,
            h('button', {
              type: 'button', style: { ...S.btn, alignSelf: 'flex-start' },
              onClick: () => setShowCompat((v) => !v),
            }, showCompat ? M('收起高级兼容', 'Hide compatibility') : M('高级兼容（6 项）', 'Compatibility (6)')),
            showCompat
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' } },
                compatItems.map((it) => h('label', { key: it.key, style: { display: 'flex', gap: '8px', alignItems: 'flex-start' } },
                  h('input', {
                    type: 'checkbox', checked: (data.compat || {})[it.key] !== false, disabled: busy,
                    onChange: (e) => setCompat(it.key, e.target.checked),
                  }),
                  h('span', null,
                    h('div', { style: S.hint }, it.label),
                    h('div', { style: S.footnote }, it.hint)))))
              : null)
          : null,
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`失败：${err}`, `Failed: ${err}`)) : null,
        data
          ? h('div', { style: S.footnote }, M(
            '迁移只改「本机登记表 + 文件位置」，不动仓库里存的路径模板；推送时按数据根重新编码为 {{WORKSPACE_HOME}}（每台机器展开成自己的数据根）。',
            'Moving only changes the local registry and file locations; the path templates stored in the repo are untouched and are re-encoded as {{WORKSPACE_HOME}} on push (each machine expands it to its own data root).'))
          : null,
      )
    }

    /** 问题反馈：GET 读 GitHub Issue 列表，POST 建 issue / 存令牌 / 补发队列，PATCH 改状态。 */
    async function callFeedback(payload, opts = {}) {
      const query = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
      const method = opts.method || (payload ? 'POST' : 'GET')
      const res = await fetch(`/config-sync/feedback${query}`, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        headers: payload ? jsonHeaders() : langHeaders(),
        body: payload ? JSON.stringify(payload) : undefined,
      })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 工作区显示状态：三态（显示 / 隐藏会话 / 归档工作区）+ 会话级独立隐藏。 */
    /** 0.4.47：静态大目录分包主动探测（GET）。前端按钮触发，扫本机源目录列可分包槽名。
     *  0.4.48：带 payload 时走 POST 记录决策（走/不走分包），写进高级开关的 include/exclude 名单。 */
    async function callBundleProbe(payload) {
      const isPost = Boolean(payload)
      const res = await fetch('/config-sync/bundle-probe', isPost
        ? { method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: jsonHeaders(), body: JSON.stringify(payload) }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 0.4.54：跨机同步后插件 API 空响应（Unexpected end of JSON input）诊断/修复。
     *  GET 只读诊断；POST {fix:true} 跑 pnpm 修复（可能耗时较久）。 */
    async function callRepairDeps(payload) {
      const isPost = Boolean(payload)
      const res = await fetch('/config-sync/repair-deps', isPost
        ? { method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: jsonHeaders(), body: JSON.stringify(payload) }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 0.4.56：会话 ID 跨 segment 重复检测/备份隔离。GET 只读 dry-run；POST {fix:true} 备份隔离非权威副本。 */
    async function callSessionHealth(payload) {
      const isPost = Boolean(payload)
      const res = await fetch('/config-sync/session-health', isPost
        ? { method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: jsonHeaders(), body: JSON.stringify(payload) }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body) throw new Error((body && body.error) || `${res.status}`)
      return body
    }

    /** 0.4.55：跨机同步后第三方插件「Unexpected end of JSON input」运行时只读探测。
     *  在 DSH 面板浏览器上下文里同源 fetch 插件 API（命令行无凭证打不通，面板内可以）。
     *  只读取状态码/响应体，不修改任何插件；用于区分 404(路由未注册)/401(认证)/空 body/断连。 */
    async function probePluginApi() {
      const targets = [
        { name: 'config-sync（通道对照）', url: '/config-sync/repair-deps' },
        { name: 'dsh-session-manager · 会话标记', url: '/session-manager/api/annotations' },
        { name: 'dsh-session-manager · 工作区', url: '/session-manager/api/workspaces' },
      ]
      const out = []
      for (const t of targets) {
        const row = { name: t.name, url: t.url, status: 0, kind: 'unknown', detail: '', summary: '' }
        try {
          const res = await fetch(t.url, { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
          row.status = res.status
          const text = await res.text()
          if (res.status === 200) {
            let parsed = null
            try { parsed = text ? JSON.parse(text) : null } catch { parsed = null }
            if (!text || parsed === null) {
              row.kind = 'empty'
              row.detail = M('HTTP 200 但响应体为空或非 JSON（与 Unexpected end of JSON input 同源）：插件 host 可能返回空 body，建议完全退出 DSH（含托盘）后重启。', 'HTTP 200 but empty/non-JSON body (same symptom as Unexpected end of JSON input): the plugin host may return an empty body; fully quit DSH (incl. tray) and restart.')
            } else {
              row.kind = 'ok'
              const r = parsed.result || parsed.data || parsed
              const n = (r && Array.isArray(r.annotations)) ? r.annotations.length
                : (r && Array.isArray(r.workspaces)) ? r.workspaces.length : null
              row.summary = n === null ? M('响应正常（JSON 可解析）', 'OK (valid JSON)') : M(`响应正常（${n} 条）`, `OK (${n} items)`)
              row.detail = M('插件 host 路由已注册并返回 JSON；若界面仍报错，刷新面板或重开 DSH。', 'Host route registered and returned JSON; if the UI still errors, refresh the panel or reopen DSH.')
            }
          } else if (res.status === 401 || res.status === 403) {
            row.kind = 'auth'
            row.detail = M('host 在线但当前面板会话未通过该前缀认证（401/403）。请刷新 DSH 窗口或重开配置同步面板；仍如此则完全退出 DSH（含托盘）后重启。', 'Host is up but the panel session is not authorized for this prefix (401/403). Refresh the DSH window / reopen the sync panel; if it persists, fully quit and restart DSH.')
          } else if (res.status === 404) {
            row.kind = 'missing'
            row.detail = M('该插件 API 路由未注册（404）：插件 host 未加载、被禁用或加载失败。请：①完全退出 DSH（含托盘）再启动；②在「插件」页禁用再启用 dsh-session-manager；③仍异常可升级到最新版（第三方插件，升级前先备份 profile）。', 'Plugin API route not registered (404): host not loaded, disabled or failed. 1) Fully quit DSH (incl. tray) and restart; 2) disable then re-enable dsh-session-manager in Plugins; 3) if it persists, upgrade to the latest version (third-party; back up profile first).')
          } else if (res.status >= 500) {
            row.kind = 'server'
            row.detail = M(`插件 host 内部错误（${res.status}）：完全退出 DSH（含托盘）后重启；仍复现请查看 DSH 日志中 dsh-session-manager 段。`, `Plugin host error (${res.status}): fully quit DSH (incl. tray) and restart; if it repeats, inspect dsh-session-manager lines in DSH logs.`)
          } else {
            row.kind = 'other'
            row.detail = M(`未预期状态码 ${res.status}，请重启 DSH 后重试。`, `Unexpected status ${res.status}; restart DSH and retry.`)
          }
        } catch (e) {
          row.kind = 'network'
          row.summary = String((e && e.message) || e)
          row.detail = M('请求未到达 host（连接中断，或面板协议层未代理该前缀）：完全退出 DSH（含托盘）后重启；若仅该第三方前缀不可达而配置同步正常，属插件/协议层限制，可在 DSH 主界面直接重试该功能。', 'Request did not reach the host (connection dropped or the panel protocol does not proxy this prefix): fully quit DSH (incl. tray) and restart; if only this third-party prefix is unreachable while config-sync works, it is a plugin/protocol limitation — retry the feature in the main DSH UI.')
        }
        out.push(row)
      }
      return out
    }

    async function callWorkspaceView(payload, opts) {
      // 两类默认折叠的会话各有一个开关：agents=1 放回智能体，blank=1 放回空会话。
      const q = []
      if (opts && opts.includeAgents) q.push('agents=1')
      if (opts && opts.includeBlank) q.push('blank=1')
      const query = q.length > 0 ? '?' + q.join('&') : ''
      const res = await fetch('/config-sync/workspace-view' + query, payload
        ? {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify(payload),
        }
        : { cache: 'no-store', credentials: 'same-origin', headers: langHeaders() })
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : null } catch { throw badJson(res) }
      if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || `${res.status}`)
      return body
    }
    function useSync() {
      // 0.4.64 提速：首帧先用 localStorage 快照秒显（stale=true 表示"这是上次的缓存，正在取实时"），
      // 后台 callStatus() 拉到实时数据后立即覆盖并把 stale 置 false。没有快照时行为与以前一致（空白到实时）。
      const cachedInfo = readStatusSnapInfo()
      const cached = cachedInfo ? cachedInfo.data : null
      const [data, setData] = react.useState(cached)
      const [stale, setStale] = react.useState(Boolean(cached))
      const [snapTime, setSnapTime] = react.useState(cachedInfo ? formatSnapTime(cachedInfo.at) : '')
      const [err, setErr] = react.useState('')
      const [busy, setBusy] = react.useState(false)

      const refresh = react.useCallback(async (done) => {
        setBusy(true)
        setErr('')
        try {
          const d = await callStatus(true)
          setData(d)
          setStale(false)
          if (typeof done === 'function') done(null, d)
        } catch (e) {
          const msg = String((e && e.message) || e)
          setErr(msg)
          if (typeof done === 'function') done(msg, null)
        } finally { setBusy(false) }
      }, [])

      react.useEffect(() => {
        let alive = true
        let fullApplied = false
        // 方案A：没有本地快照时，先发一次 fast（跳过本机全盘扫描，~300ms 回来）让卡片先出内容，
        // 再发 full 补齐本机待同步数据。有快照时它已是完整数据，直接用它首帧秒显，不再用 partial 覆盖。
        // fast 用单次请求不重试（避免抖动拖慢首帧，full 自带 3 次重试兜底）；失败静默，等 full。
        if (!cached) {
          statusOnce(false, true)
            .then((d) => { if (alive && !fullApplied) { setData(d); setStale(true) } })
            .catch(() => {})
        }
        callStatus()
          .then((d) => { if (alive) { fullApplied = true; setData(d); setStale(false) } })
          .catch((e) => { if (alive) setErr(String((e && e.message) || e)) })
        return () => { alive = false }
      }, [])

      return { data, err, busy, stale, snapTime, refresh }
    }

    function Kv(props) {
      return h('div', { style: S.kvRow },
        h('div', { style: S.kvKey }, props.k),
        h('div', { style: S.kvVal }, props.v),
      )
    }

    function Advice(props) {
      return h('ul', { style: S.advice }, (props.items || []).map((a, i) => h('li', { key: i }, a)))
    }


    /**
     * 本机仓库卡：仓库目录（哪台机器上那份 dsh-config）。
     * 默认只读；没配过就强制停在编辑态——不先指定仓库，推送/拉取/还原都无从生成。
     */
    function RepoCard(props) {
      const repo = (props.data && props.data.repo) || {}
      // 空目录不算「没配好」：它是新机器还没拉取的状态，不该把人按在编辑态
      const missing = Boolean(props.data) && !repo.exists && !repo.empty
      const [editing, setEditing] = react.useState(false)
      const [path, setPath] = react.useState(repo.path || '')
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const sourceLabel = (s) => s === 'settings' ? M('本机设置', 'Machine settings')
        : (s === 'config' ? M('插件配置（cordis.patch.yml）', 'Plugin config (cordis.patch.yml)')
          : (s === 'env' ? M('环境变量 DSH_CONFIG_REPO', 'Env var DSH_CONFIG_REPO')
            : (s === 'auto' ? M('自动探测', 'Auto-detected') : M('未配置', 'Not set'))))

      // 没配仓库 = 强制编辑态，且不允许「取消」回到只读
      const forced = missing
      const isEditing = editing || forced

      const startEdit = () => { setPath(repo.path || ''); setErr(''); setMsg(''); setEditing(true) }
      const cancelEdit = () => { setEditing(false); setErr(''); setMsg('') }
      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callSettings({ repoPath: path })
          setMsg(M(
            `已保存仓库路径${(r.repo && r.repo.hasGit) ? '' : '（空目录：首次「拉取」会自动 git init + fetch + checkout，把它变成仓库；在那之前只允许拉取）'}`,
            `Repo path saved${(r.repo && r.repo.hasGit) ? '' : ' (empty folder: the first Pull runs git init + fetch + checkout to turn it into the repo; until then only pull is allowed)'}`,
          ))
          setEditing(false)
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const row = h('div', { style: S.kvRow },
        h('div', { style: S.kvKey }, M('仓库路径', 'Repo path')),
        isEditing
          ? h('input', {
            type: 'text', style: S.input, value: path, spellCheck: false,
            placeholder: M('D:\\dsh-config（那台机器上装仓库的目录）', 'D:\\dsh-config (directory holding the repo on this machine)'),
            onChange: (e) => setPath(e.target.value),
          })
          : h('div', { style: { ...S.kvVal, fontFamily: 'var(--cs-font-mono)' } }, repo.path || M('（未配置）', '(not set)')),
      )

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('本机仓库', 'Local repo')),
          isEditing && forced
            ? h('div', { style: { ...S.hint, flex: 1 } }, M('先填好仓库目录才能同步', 'Set the repo path first to enable sync'))
            : null,
          h('div', { style: S.actions },
            isEditing
              ? h(react.Fragment, null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !path.trim(), onClick: save }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                forced ? null : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
              )
              : h('button', { type: 'button', style: S.btn, disabled: !props.data, onClick: startEdit }, M('修改', 'Edit')),
          ),
        ),
        row,
        h(Kv, {
          k: M('路径来源', 'Path source'),
          v: sourceLabel(repo.source) + (repo.exists ? '' : (repo.empty ? M('（空目录，待首次拉取）', ' (empty folder, waiting for the first pull)') : M('（这个路径不可用）', ' (path unavailable)'))),
        }),
        h(Kv, {
          k: M('分支 / HEAD', 'Branch / HEAD'),
          v: repo.exists ? `${repo.branch || '?'} @ ${repo.head || '?'}` : (repo.empty ? M('（待首次拉取）', '(after the first pull)') : M('（不可用）', '(unavailable)')),
        }),
        h(Kv, {
          k: M('远端', 'Remote'),
          v: repo.exists
            ? M(
              `落后 ${repo.behind ?? '?'} · 领先 ${repo.ahead ?? '?'} · 未提交 ${uncommittedOf(repo)}` + (repo.pending ? `（本机待同步 ${repo.pending}）` : ''),
              `behind ${repo.behind ?? '?'} · ahead ${repo.ahead ?? '?'} · uncommitted ${uncommittedOf(repo)}` + (repo.pending ? ` (${repo.pending} pending on this machine)` : ''),
            )
            : (repo.empty ? M('（拉取之后才有得比）', '(available after the first pull)') : M('（不可用）', '(unavailable)')),
        }),
        (repo.empty || repo.phase === 'missing')
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            repo.mode === 'await-init'
              ? M(
                '本机仓库和云端仓库都还没有内容：点「初始化推送」把本机配置作为初始内容写进仓库并推上去（自动 git init + 写仓库骨架 + capture + 提交 + 推送）。这时拉取没有东西可拉。',
                'Both the local repo and the cloud are empty: Initialize push writes this machine\'s config in as the initial content (git init + repo skeleton + capture + commit + push). There is nothing to pull yet.',
              )
              : M(
                '本机仓库还没有内容：点「拉取」会从云端把仓库内容拉到这个路径（自动 git init + fetch + checkout）；拉下来之前不支持推送。',
                'The local repo has no content yet: Pull fetches the whole repo into this path (git init + fetch + checkout). Push is disabled until then.',
              ))
          : null,
        h('div', { style: S.footnote }, M(
          '路径只存本机设置文件（~\\.dsh\\dsh-config-sync.json），不进仓库，各机器各配各的。',
          'The path lives only in the local settings file (~\\.dsh\\dsh-config-sync.json), never in the repo.',
        )),
        forced
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } },
            M(
              '必须先把仓库目录配好：否则推送/拉取/还原三份脚本都无法生成，体检也只能看个空壳。',
              'Configure the repo directory first — otherwise push/pull/restore cannot be generated and the check has nothing to inspect.',
            ))
          : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`保存失败：${err}`, `Save failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
      )
    }

    /**
     * 云端仓库卡：远端地址 + SSH 私钥路径。
     * 默认只读展示；点「修改」才变成可编辑，保存走 POST /config-sync/settings，
     * 宿主那边会同时 git remote set-url，失败则回滚设置文件并回显错误。
     */
    function RemoteCard(props) {
      const remote = (props.data && props.data.remote) || {}
      // 没配过云端仓库 = 强制编辑态：不给「取消」，也不许就这么放着去推送/拉取
      const missing = Boolean(props.data) && !remote.configured
      const [editing, setEditing] = react.useState(false)
      const [url, setUrl] = react.useState(remote.url || '')
      const [key, setKey] = react.useState(remote.sshKey || '')
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      // 0.4.100：配额满自动建仓续推
      const [autoCreate, setAutoCreate] = react.useState(remote.autoCreateRepoOnQuota === true)
      const [tokenInput, setTokenInput] = react.useState('')
      const [prefix, setPrefix] = react.useState(remote.repoNamePrefix || 'config')
      const [apiBase, setApiBase] = react.useState(remote.giteeApiBase || '')
      const [creating, setCreating] = react.useState(false)
      const [created, setCreated] = react.useState(null)
      // 0.4.101：建仓后自动清理旧仓
      const [autoCleanup, setAutoCleanup] = react.useState(remote.autoCleanupOldRepos === true)
      const [keepCount, setKeepCount] = react.useState(String(remote.keepRepoCount || 2))
      const [cleaning, setCleaning] = react.useState(false)
      const [cleanupResult, setCleanupResult] = react.useState(null)
      const isEditing = editing || missing
      const sourceLabel = (s) => s === 'settings' ? M('本机设置', 'Machine settings')
        : (s === 'git' ? M('git 配置', 'git config')
          : (s === 'default' ? M('自动探测', 'Auto-detected') : M('未配置', 'Not set')))

      const startEdit = () => {
        setUrl(remote.url || '')
        setKey(remote.sshKey || '')
        setAutoCreate(remote.autoCreateRepoOnQuota === true)
        setPrefix(remote.repoNamePrefix || 'config')
        setApiBase(remote.giteeApiBase || '')
        setTokenInput('')
        setAutoCleanup(remote.autoCleanupOldRepos === true)
        setKeepCount(String(remote.keepRepoCount || 2))
        setCleanupResult(null)
        setErr('')
        setMsg('')
        setEditing(true)
      }
      const cancelEdit = () => { setEditing(false); setErr(''); setMsg('') }
      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const patch = {
            remoteUrl: url, sshKey: key, autoCreateRepoOnQuota: autoCreate,
            repoNamePrefix: prefix, giteeApiBase: apiBase,
            autoCleanupOldRepos: autoCleanup,
            keepRepoCount: Math.max(1, Math.floor(Number(keepCount) || 2)),
          }
          if (tokenInput) patch.giteeCreateToken = tokenInput
          const r = await callSettings(patch)
          if (tokenInput) setTokenInput('')
          setMsg(M(
            `已保存${r.gitRemoteSet ? '，并已更新本机 git origin' : ''}`,
            `Saved${r.gitRemoteSet ? ' and updated the local git origin' : ''}`,
          ))
          setEditing(false)
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const doCreate = async () => {
        setCreating(true); setErr(''); setMsg('')
        try {
          const r = await callCreateRepo('manual')
          setCreated(r)
          setMsg(M(`已建仓 ${r.name}（序号 ${r.sequence}），origin 已切到 ${r.activeRemoteUrl}`, `Created ${r.name} (sequence ${r.sequence}); origin switched to ${r.activeRemoteUrl}`))
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setCreating(false) }
      }

      const doCleanup = async (dryRun) => {
        setCleaning(true); setErr(''); setMsg('')
        try {
          const r = await callCleanupRepos(dryRun)
          setCleanupResult(r)
          const names = r.removedNames || []
          const tail = names.length ? `（${names.join(', ')}）` : ''
          if (Array.isArray(r.errors) && r.errors.length) {
            setErr(`${dryRun ? M('预览失败', 'Preview failed') : M('清理部分失败', 'Cleanup partially failed')}：${r.errors.join('；')}`)
          } else {
            setMsg(dryRun
              ? M(`预览完成：保留 ${r.keptNames.length} 个，待删 ${names.length} 个${tail}`, `Preview ready: keep ${r.keptNames.length}, remove ${names.length}${tail}`)
              : M(`清理完成：保留 ${r.keptNames.length} 个，已删 ${names.length} 个${tail}`, `Cleanup done: kept ${r.keptNames.length}, removed ${names.length}${tail}`))
          }
          if (!dryRun && typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setCleaning(false) }
      }

      const field = (label, value, onChange, placeholder) => h('div', { style: S.kvRow },
        h('div', { style: S.kvKey }, label),
        isEditing
          ? h('input', {
            type: 'text', style: S.input, value, placeholder, spellCheck: false,
            onChange: (e) => onChange(e.target.value),
          })
          : h('div', { style: { ...S.kvVal, fontFamily: 'var(--cs-font-mono)' } }, value || M('（未配置）', '(not set)')),
      )

      // 0.5.6-test.8：排版改「分组」——连接 / 仓库轮换 / 高级 三块，键值行两列对齐，
      // 复选框统一成右侧 On/Off 胶囊，长尾说明收进底部一条灰字，不再一行行堆到底。
      const seqText = String((created && created.sequence) || (remote.pointer && remote.pointer.sequence) || 0)
      const groupRow = (label, children) => h('div', {
        style: {
          display: 'flex', flexDirection: 'column', gap: '2px', paddingTop: '12px', marginTop: '4px',
          borderTop: '1px solid var(--dsw-alias-border-l1)',
        },
      },
        h('div', {
          style: {
            fontFamily: 'var(--cs-font-mono)', fontSize: '10px', lineHeight: '16px', letterSpacing: '1.1px',
            textTransform: 'uppercase', color: 'hsl(var(--cs-brand) / 0.8)', marginBottom: '2px',
          },
        }, label),
        ...(Array.isArray(children) ? children.filter(Boolean) : [children].filter(Boolean)),
      )
      const toggleRow = (checked, onChange, text, disabled) => h('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 0' },
      },
        h('label', {
          style: {
            display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', lineHeight: '19px',
            cursor: disabled ? 'default' : 'pointer', flex: 1, minWidth: 0,
          },
        },
          h('input', { type: 'checkbox', checked, disabled, onChange: (e) => onChange(e.target.checked) }),
          h('span', null, text)),
        h('span', {
          style: {
            ...S.chip,
            background: checked ? 'var(--dsw-alias-state-success-surface, #eef8f1)' : 'var(--dsw-alias-fill-l1, rgba(120,130,145,0.12))',
            color: checked ? 'var(--dsw-alias-state-success-primary, #2e7d32)' : 'var(--dsw-alias-label-tertiary)',
          },
        }, checked ? M('已开启', 'On') : M('已关闭', 'Off')),
      )
      const actionRow = (buttons, note) => h('div', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '6px 0' },
      },
        ...buttons.filter(Boolean),
        note ? h('span', { style: { ...S.footnote, flex: 1, minWidth: '180px' } }, note) : null)

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('云端仓库', 'Cloud repo')),
          h('span', { style: { ...S.chip, fontFamily: 'var(--cs-font-mono)', color: 'var(--dsw-alias-label-tertiary)' } }, `#${seqText}`),
          remote.quotaFull
            ? h('span', {
              style: { ...S.chip, background: 'var(--dsw-alias-state-error-surface, #fdeceb)', color: 'var(--dsw-alias-state-error-primary)' },
            }, M('配额已满', 'Quota full'))
            : h('span', {
              style: { ...S.chip, background: 'var(--dsw-alias-state-success-surface, #eef8f1)', color: 'var(--dsw-alias-state-success-primary, #2e7d32)' },
            }, M('余量正常', 'Quota ok')),
          isEditing && missing
            ? h('div', { style: { ...S.hint, flex: 1 } }, M('先填远端地址才能推送/拉取', 'Set the remote URL to enable push/pull'))
            : h('div', { style: { flex: 1 } }, null),
          isEditing
            ? h('div', { style: S.actions },
              h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !url.trim(), onClick: save }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
              missing ? null : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
            )
            : h('div', { style: S.actions },
              h('button', { type: 'button', style: S.btn, disabled: !props.data, onClick: startEdit }, M('修改', 'Edit')),
            ),
        ),

        groupRow(M('连接', 'Connection'), [
          field(M('远端地址', 'Remote URL'), isEditing ? url : (remote.url || ''), setUrl, 'git@<host>:you/dsh-config.git'),
          field(M('SSH 私钥', 'SSH key'), isEditing ? key : (remote.sshKey || ''), setKey, M('C:\\Users\\你\\.ssh\\id_ed25519', 'C:\\Users\\you\\.ssh\\id_ed25519')),
          h(Kv, {
            k: M('当前生效远端', 'Active remote'),
            v: (created && created.activeRemoteUrl) || (remote.pointer && remote.pointer.activeRemoteUrl) || remote.url || M('（未配置）', '(not set)'),
          }),
          h(Kv, {
            k: M('私钥来源', 'Key source'),
            v: `${sourceLabel(remote.sshKeyFrom)}${remote.sshKeyExists ? '' : M('（文件不存在）', ' (file missing)')}`,
          }),
          h(Kv, { k: M('地址来源', 'URL source'), v: sourceLabel(remote.urlSource) }),
        ]),

        groupRow(M('仓库轮换', 'Repo rotation'), [
          remote.quotaFull
            ? h('div', {
              style: {
                fontSize: '11.5px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)',
                padding: '6px 9px', borderRadius: '9px', background: 'var(--dsw-alias-state-error-surface, #fdeceb)',
              },
            }, M(
              '云端仓库已达配额上限：下一次推送会被拒绝。开启下方「配额满自动建仓」可自动续推。',
              'The cloud repo hit its quota: the next push will be rejected. Enable "Auto-create repo on quota" below to keep pushing.',
            ))
            : null,
          toggleRow(autoCreate, setAutoCreate, M('配额满自动建仓续推', 'Auto-create repo on quota'), !isEditing),
          autoCreate
            ? actionRow([
              h('button', {
                type: 'button', style: S.btn, disabled: creating || busy, onClick: doCreate,
              }, creating ? M('建仓中…', 'Creating…') : M('立即新建仓库', 'Create repo now')),
            ], M(
              '新仓命名 <前缀>-N，N 取已有仓库最大序号 +1；建好后写 config-sync-pointer.json 并切本机 origin。',
              'New repo is <prefix>-N with N = max existing +1; writes config-sync-pointer.json and switches local origin.',
            ))
            : null,
          toggleRow(autoCleanup, setAutoCleanup, M('建仓后自动清理旧仓', 'Auto-clean old repos after creating'), !isEditing),
          h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('保留最近 N 个仓', 'Keep latest N repos')),
            isEditing
              ? h('input', {
                type: 'number', min: 1, step: 1, style: { ...S.input, maxWidth: '108px' }, value: keepCount,
                onChange: (e) => setKeepCount(e.target.value),
              })
              : h('div', { style: S.kvVal }, String(keepCount)),
          ),
          actionRow([
            h('button', {
              type: 'button', style: S.btn, disabled: cleaning, onClick: () => doCleanup(true),
            }, cleaning ? M('预览中…', 'Previewing…') : M('预览清理', 'Preview cleanup')),
            h('button', {
              type: 'button', style: S.btn, disabled: cleaning, onClick: () => doCleanup(false),
            }, cleaning ? M('清理中…', 'Cleaning…') : M('立即清理', 'Cleanup now')),
          ], M(
            '只删匹配前缀的旧仓；活跃仓和最近 N 个仓永不删除。',
            'Only old repos matching the prefix are deleted; the active repo and latest N repos are never removed.',
          )),
        ]),

        groupRow(M('高级', 'Advanced'), [
          h(Kv, { k: M('设置文件', 'Settings file'), v: remote.settingsPath || M('（未知）', '(unknown)') }),
          isEditing ? field(M('建仓令牌', 'Create token'), tokenInput, setTokenInput, remote.giteeCreateTokenSet ? M('已设置，留空不改', 'Set — leave blank to keep') : M('Gitee access_token（带 projects 权限）', 'Gitee access_token with projects scope')) : null,
          isEditing ? field(M('仓库名前缀', 'Repo name prefix'), prefix, setPrefix, 'config') : null,
          isEditing ? field(M('Gitee API 地址', 'Gitee API base'), apiBase, setApiBase, M('留空用官方 https://gitee.com/api/v5', 'Blank = https://gitee.com/api/v5')) : null,
        ]),

        h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: '3px', paddingTop: '12px', marginTop: '4px',
            borderTop: '1px solid var(--dsw-alias-border-l1)',
          },
        },
          h('div', { style: S.footnote }, M(
            '远端地址支持任意 git 托管平台（Gitee / GitHub / GitLab / 自建 Gitea）：git@host:owner/repo.git、ssh://、https:// 三种写法都行；例：git@gitee.com:you/dsh-config.git。SSH 地址用上面的私钥/ssh config 认证，https 地址用 Git 凭据管理器里的账号或令牌。',
            'Any git host works (Gitee / GitHub / GitLab / self-hosted Gitea): git@host:owner/repo.git, ssh:// and https:// are all accepted; e.g. git@gitee.com:you/dsh-config.git. SSH URLs authenticate with the key or ssh config above; https URLs use the account or token in Git Credential Manager.',
          )),
          h('div', { style: S.footnote }, M(
            '只存私钥路径不存内容；保存远端地址会同步更新本机 git origin，git 失败则整套回滚。',
            'Only the key path is stored; saving also updates the local git origin, rolling everything back if git fails.',
          )),
          missing && !remote.sshKeyExists
            ? h('div', { style: S.footnote }, M(
              '私钥可留空：认证交给 .ssh\\config 或 Git 默认选择；填了才写进脚本的 GIT_SSH_COMMAND。',
              'The key is optional — auth falls back to .ssh\\config or Git defaults; fill it only to write GIT_SSH_COMMAND into scripts.',
            ))
            : null,
        ),

        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`保存失败：${err}`, `Save failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
      )
    }

    /**
     * 「还原备份」卡：先看备份目录在哪（默认 <DshHome>\backups，可改成别的绝对路径），
     * 再把该目录下的快照逐份列出来（时间 / 相对时间 / 文件数 / 大小 / 插件数 / 能不能拿来还原）。
     *
     * 「立即还原」= 和「立即拉取」同一条流水线：点快照 → 弹确认框（服务端现算差异：会撤走哪些插件、
     * 会覆盖/写回哪些文件、会移走哪些快照之后新增的文件）→ 确认后排队 auto-sync，客户端退出后
     * 由 post-exit.ps1 弹可见窗口跑 restore.ps1 -RollbackToPoint → 完成后自动重启客户端。
     *
     * 为什么不能"点了就直接覆盖"：profile 文件在 DSH 运行时被客户端持有，边跑边覆盖会被退出时的
     * 回写再盖回去，甚至把 profile 弄坏。所以仍然必须走"退出后执行"：点快照排队还原，
     * 客户端退出后由 post-exit.ps1 自动跑 restore.ps1，完成后重启。
     */
    function RestoreCard(props) {
      const backup = (props.data && props.data.backup) || {}
      const remote = (props.data && props.data.remote) || {}
      const snapshots = Array.isArray(backup.snapshots) ? backup.snapshots
        : (Array.isArray(backup.candidates) ? backup.candidates : [])
      const defaultRoot = backup.defaultRoot || remote.backupRoot || ''
      const [editing, setEditing] = react.useState(false)
      const [root, setRoot] = react.useState(remote.backupRoot || defaultRoot)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [confirm, setConfirm] = react.useState(null)   // { snap, preview }：确认环节
      const [queued, setQueued] = react.useState(null)     // restore-now 的排队结果
      const [manual, setManual] = react.useState(null)     // 认不出类型时的「手动还原」指引

      const startEdit = () => { setRoot(remote.backupRootCustom ? (remote.backupRoot || '') : ''); setErr(''); setMsg(''); setEditing(true) }
      const cancelEdit = () => { setEditing(false); setErr(''); setMsg('') }

      const save = async (payload) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callSettings(payload)
          setMsg(payload.clearBackupRoot
            ? M('已恢复默认备份目录', 'Backup folder reset to the default')
            : M(`已保存备份目录：${(r.remote && r.remote.backupRoot) || ''}`, `Backup folder saved: ${(r.remote && r.remote.backupRoot) || ''}`))
          setEditing(false)
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      /**
       * 第一步：点「立即还原」不是直接动手，先向服务端要一份差异预览 ——
       * 会撤走哪些插件、会覆盖哪些文件、会移走哪些快照之后新增的文件，全部摆出来让人确认。
       */
      const askRestore = async (snap) => {
        setBusy(true); setErr(''); setMsg(''); setQueued(null)
        try {
          const r = await callAuto({ action: 'restore-preview', backupDir: snap.dir })
          setConfirm({ snap, preview: (r && r.preview) || {} })
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      /** 第二步：确认之后才排队「退出后还原」，随后请求客户端正常关闭（和立即拉取同一条流水线）。 */
      const doRestore = async () => {
        if (!confirm) return
        setBusy(true); setErr('')
        try {
          const r = await callAuto({ action: 'restore-now', backupDir: confirm.snap.dir })
          setQueued({ snap: confirm.snap, resp: r })
          setConfirm(null)
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const when = (at) => (at ? new Date(at).toLocaleString(localeNow(), { hour12: false }) : '?')
      /** 相对时间：备份列表里"3 分钟前"比一串年月日更好判断新旧，具体时刻仍保留在旁边 */
      const rel = (at) => {
        if (!at) return '?'
        const diff = Date.now() - Number(at)
        if (diff < 0 || diff < 60000) return M('刚刚', 'just now')
        const min = Math.floor(diff / 60000)
        if (min < 60) return M(`${min} 分钟前`, `${min} min ago`)
        const hr = Math.floor(min / 60)
        if (hr < 24) return M(`${hr} 小时前`, `${hr} h ago`)
        const day = Math.floor(hr / 24)
        if (day < 30) return M(`${day} 天前`, `${day} d ago`)
        return M(`${Math.floor(day / 30)} 个月前`, `${Math.floor(day / 30)} mo ago`)
      }
      const size = (n) => {
        const v = Number(n) || 0
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
        if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
        return `${v} B`
      }

      /**
       * 快照类型。备份根 ~\.dsh\backups 是**三用途共用**的：
       *   配置快照（能回到某个时间点）/ 插件本体备份（能回滚插件）/ 会话目录备份（能还原会话）
       * 0.3.49 起三类都给还原入口；认不出类型的（冲突对照、手工拷来的）给手动还原指引 —— 不留死路。
       */
      const KIND_ZH = { profile: '配置', plugin: '插件', session: '会话', other: '其它' }
      const KIND_EN = { profile: 'config', plugin: 'plugin', session: 'session', other: 'other' }
      const kindOf = (s) => ((s && s.kind) || 'profile')
      const kindLabel = (k) => M(KIND_ZH[k] || KIND_ZH.other, KIND_EN[k] || KIND_EN.other)
      const kindBadge = (k) => h('span', {
        style: {
          ...S.hint,
          padding: '0 5px', borderRadius: '4px', lineHeight: '16px',
          border: '1px solid var(--dsw-alias-border-l1)',
          color: k === 'other' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
        },
      }, kindLabel(k))
      const snapSummary = (s) => {
        const k = kindOf(s)
        if (k === 'profile') return M(`${s.plugins || 0} 个插件`, `${s.plugins || 0} plugins`)
        const n = Number(s.entries || 0)
        if (k === 'plugin') return M(`插件本体 ${n} 项`, `plugin files, ${n} items`)
        if (k === 'session') return M(`${n} 个会话目录`, `${n} session folders`)
        return M(`认不出类型，${n} 项`, `unrecognised, ${n} items`)
      }
      // 「手动还原」指引里的目标位置：认不出类型时按内容猜不到，索性把三类常见落点都摆出来
      const manualTargets = () => [
        M('插件本体 → 插件安装目录（如 D:\\DeepSeekHarness\\dsh-config-sync-plugin-<ver>）', 'Plugin files → the plugin install folder (e.g. D:\\DeepSeekHarness\\dsh-config-sync-plugin-<ver>)'),
        M('会话目录（--xxx--）→ ~\\.dsh\\sessions', 'Session folders (--xxx--) → ~\\.dsh\\sessions'),
        M('配置五件套（package.json / pnpm-lock.yaml / cordis.yml…）→ ~\\.dsh\\profiles\\desktop', 'Config files (package.json / pnpm-lock.yaml / cordis.yml…) → ~\\.dsh\\profiles\\desktop'),
      ]
      const rows = snapshots.length
        ? h('div', { style: { maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column' } },
          snapshots.map((s) => h('div', {
            key: s.dir || s.name,
            style: {
              display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
              padding: '7px 2px',
              borderTop: '1px solid var(--dsw-alias-border-l1)',
            },
          },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
              kindBadge(kindOf(s)),
              h('div', {
                style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)', fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' },
              }, s.name)),
            h('div', { style: S.hint },
              `${when(s.at)} · ${rel(s.at)} · ${snapSummary(s)}`
              + (kindOf(s) !== 'profile' && s.entryNames && s.entryNames.length
                ? M('（含 ', ' (contains ') + s.entryNames.slice(0, 3).join('、') + (Number(s.entries) > 3 ? '…' : '') + M('）', ')')
                : '')),
          ),
          kindOf(s) === 'other'
            // 认不出类型的备份也给入口：弹一段「手动还原」指引（路径 + 里面有什么 + 该拷到哪）
            ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setManual(s) }, M('手动还原', 'How to restore'))
            : (s.usable === false
              ? h('button', { type: 'button', style: { ...S.btn, opacity: 0.5, cursor: 'not-allowed' }, disabled: true }, M('空备份', 'Empty backup'))
              : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => askRestore(s) },
                kindOf(s) === 'plugin' ? M('回滚插件', 'Roll back plugin')
                  : (kindOf(s) === 'session' ? M('还原会话', 'Restore sessions') : M('立即还原', 'Restore now')),
              )),
          )))
        : h('div', { style: S.hint }, backup.exists
          ? M('这个目录下还没有快照（每次拉取/落地前会自动打一份）', 'No snapshots in this backup folder yet (apply.ps1 makes one before every pull/apply)')
          : M(`备份目录不存在：${backup.root || defaultRoot}`, `Backup folder does not exist: ${backup.root || defaultRoot}`))

      /**
       * 确认环节 + 排队回执 + 上次还原结果。
       * 三个块都直接挂在卡片里（不是弹窗），这样确认时能同时看到快照列表做对照。
       */
      const listBox = (title, items, tone) => (items && items.length)
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('div', { style: { ...S.hint, color: tone || 'var(--dsw-alias-label-secondary)' } }, title),
          h('div', {
            style: {
              ...S.hint, fontFamily: 'var(--cs-font-mono)',
              maxHeight: '110px', overflowY: 'auto', wordBreak: 'break-all',
            },
          }, items.join('  ·  ')))
        : null

      const pv = (confirm && confirm.preview) || {}
      const pvRemovePlugins = pv.pluginsRemove || []
      const pvInstallPlugins = pv.pluginsInstall || []
      const pvRemoveFiles = pv.willRemove || []
      const pvOverwrite = pv.willOverwrite || []
      const pvWrite = pv.willWrite || []

      const confirmKind = confirm ? kindOf(confirm.snap) : 'profile'
      const boxStyle = {
        display: 'flex', flexDirection: 'column', gap: '5px',
        padding: '9px 11px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-module-platform)',
      }
      const confirmTitle = !confirm ? '' : (confirmKind === 'plugin'
        ? M(`确认把插件回滚到 ${confirm.snap.name}？`, `Roll the plugin back to ${confirm.snap.name}?`)
        : (confirmKind === 'session'
          ? M(`确认还原会话备份 ${confirm.snap.name}？`, `Restore session backup ${confirm.snap.name}?`)
          : M(`确认还原到 ${confirm.snap.name}？`, `Restore to ${confirm.snap.name}?`)))
      const confirmPrimary = confirmKind === 'plugin'
        ? M('确认回滚插件', 'Confirm plugin rollback')
        : (confirmKind === 'session' ? M('确认还原会话', 'Confirm session restore') : M('确认还原', 'Confirm restore'))

      // 插件 / 会话备份的确认块：只讲「写到哪、写几个、先备份到哪」，不给 willRemove —— 它们不是时点回退
      const kindConfirmBlock = (confirm && confirmKind !== 'profile')
        ? h('div', { style: boxStyle },
          h('div', { style: { ...S.cardTitle, fontSize: '13px' } }, confirmTitle),
          h('div', { style: S.hint }, M(
            `备份时间 ${when(confirm.snap.at)}（${rel(confirm.snap.at)}）· ${snapSummary(confirm.snap)}`,
            `Backup ${when(confirm.snap.at)} (${rel(confirm.snap.at)}) · ${snapSummary(confirm.snap)}`,
          )),
          listBox(M(`将写回到：${pv.target || ''}`, `Writing back into: ${pv.target || ''}`), pv.source ? [pv.source] : [], 'var(--dsw-alias-label-secondary)'),
          listBox(M(`会写回 ${Number(pv.total || 0)} 项`, `Writing back ${Number(pv.total || 0)} item(s)`), pv.items || []),
          h('div', { style: S.hint }, pv.note || ''),
          h('div', { style: S.hint }, M(
            `动手前先整份备份当前位置到 ${pv.backupTo || 'backups\\<自动命名>'}，不满意还能再退回来。`,
            `The current location is copied to ${pv.backupTo || 'backups\\<auto-named>'} first, so you can undo it.`,
          )),
          h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warning-primary)' } }, M(
            '确认后：客户端正常退出 → 弹出进度窗口执行 → 完成后自动重启客户端。',
            'After confirming: the client closes normally, a progress window runs it, then the client restarts automatically.',
          )),
          h('div', { style: S.actions },
            h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: doRestore },
              busy ? M('排队中…', 'Queuing…') : confirmPrimary),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setConfirm(null) }, M('取消', 'Cancel')),
          ),
        )
        : null

      const confirmBlock = (confirm && confirmKind === 'profile')
        ? h('div', {
          style: boxStyle,
        },
        h('div', { style: { ...S.cardTitle, fontSize: '13px' } }, confirmTitle),
        h('div', { style: S.hint }, M(
          `快照时间 ${when(confirm.snap.at)}（${rel(confirm.snap.at)}）· ${confirm.snap.files || 0} 个文件 · ${size(confirm.snap.bytes)} · ${confirm.snap.plugins || 0} 个插件`,
          `Snapshot ${when(confirm.snap.at)} (${rel(confirm.snap.at)}) · ${confirm.snap.files || 0} files · ${size(confirm.snap.bytes)} · ${confirm.snap.plugins || 0} plugins`,
        )),
        listBox(
          M(`将撤走 ${pvRemovePlugins.length} 个快照之后装上的插件`, `Removing ${pvRemovePlugins.length} plugin(s) installed after this snapshot`),
          pvRemovePlugins, 'var(--dsw-alias-state-error-primary)',
        ),
        listBox(
          M(`将移走 ${pvRemoveFiles.length} 个快照之后新增的文件`, `Moving out ${pvRemoveFiles.length} file(s) created after this snapshot`),
          pvRemoveFiles, 'var(--dsw-alias-state-error-primary)',
        ),
        listBox(
          M(`将覆盖 ${pvOverwrite.length} 个、写回 ${pvWrite.length} 个文件`, `Overwriting ${pvOverwrite.length}, writing back ${pvWrite.length} file(s)`),
          [].concat(pvOverwrite, pvWrite),
        ),
        listBox(
          M(`还原后要重新安装 ${pvInstallPlugins.length} 个插件`, `Re-installing ${pvInstallPlugins.length} plugin(s) afterwards`),
          pvInstallPlugins,
        ),
        h('div', { style: S.hint }, M(
          '动手前会把当前配置整份存到 backups\\manual-<时间戳>；撤走的东西另有 rollback 清单，随时能再还原回来。',
          'The current config is copied to backups\\manual-<timestamp> first, and everything removed is listed in a rollback manifest — both can be restored later.',
        )),
        h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warning-primary)' } }, M(
          '确认后：客户端正常退出 → 弹出进度窗口执行还原 → 完成后自动重启客户端。',
          'After confirming: the client closes normally, a progress window runs the restore, then the client restarts automatically.',
        )),
        h('div', { style: S.actions },
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: doRestore },
            busy ? M('排队中…', 'Queuing…') : M('确认还原', 'Confirm restore')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setConfirm(null) }, M('取消', 'Cancel')),
        ),
        )
        : null

      /**
       * 认不出类型的备份也不是死路：弹出「手动还原」指引 ——
       * 备份位置、里面有什么、按内容对照目标位置、拷之前先另存。
       * 不硬猜目标：猜错一次就是把 profile 覆盖成插件包（0.3.48 前那类误判的教训）。
       */
      const manualBlock = manual
        ? h('div', { style: boxStyle },
          h('div', { style: { ...S.cardTitle, fontSize: '13px' } }, M(`手动还原：${manual.name}`, `Manual restore: ${manual.name}`)),
          h('div', {
            style: { ...S.hint, fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' },
          }, M(`备份位置：${manual.dir}`, `Backup path: ${manual.dir}`)),
          h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warning-primary)' } }, M(
            '这份备份认不出类型，自动还原不知道该写回哪，按下面三步手动拷：',
            'This backup cannot be classified, so there is no automatic target. Copy it by hand:',
          )),
          h('div', { style: S.hint }, M('1. 先完全退出 DSH —— 配置、插件、会话在运行时都被客户端持有。', '1. Quit DSH completely — config, plugins and sessions are held while it runs.')),
          h('div', { style: S.hint }, M('2. 打开上面的备份目录，按里面的内容对照目标位置：', '2. Open the backup folder and match its contents to a target:')),
          manualTargets().map((line, i) => h('div', { key: 'mt' + i, style: { ...S.hint, paddingLeft: '12px' } }, line)),
          manual.entryNames && manual.entryNames.length
            ? h('div', {
              style: { ...S.hint, paddingLeft: '12px', fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' },
            }, M('这份里看到：', 'Contains: ') + manual.entryNames.join('  ·  '))
            : null,
          h('div', { style: S.hint }, M('3. 拷之前把目标位置现有文件另存一份；拷完重启客户端。', '3. Back up the target first, then copy and restart the client.')),
          h('div', { style: S.actions },
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setManual(null) }, M('知道了', 'Got it')),
          ),
        )
        : null

      const queuedBlock = queued
        ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } },
          M(
            `已排队：还原到 ${queued.snap.name}。客户端即将退出，退出后会弹出进度窗口；完成后自动重启。`,
            `Queued: restoring to ${queued.snap.name}. The client will close, a progress window will run it, then it restarts.`,
          ))
        : null

      const lastRes = props.data && props.data.auto && props.data.auto.lastResult
      const lastRestoreBlock = (lastRes && lastRes.mode === 'restore')
        ? h('div', { style: { ...S.footnote, color: lastRes.ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)' } },
          M(
            `上次还原：${lastRes.ok ? '成功' : '失败'} · ${when(lastRes.at)} · ${lastRes.message || ''}${lastRes.log ? ` · 日志 ${lastRes.log}` : ''}`,
            `Last restore: ${lastRes.ok ? 'ok' : 'failed'} · ${when(lastRes.at)} · ${lastRes.message || ''}${lastRes.log ? ` · log ${lastRes.log}` : ''}`,
          ))
        : null

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('还原备份', 'Restore backup')),
          h('span', { style: { ...S.footnote, fontFamily: 'var(--cs-font-mono)' } },
            backup.exists ? M(`${backup.count || 0} 份快照`, `${backup.count || 0} snapshot(s)`) : M('目录不存在', 'folder missing')),
          h('div', { style: { flex: 1 } }, null),
          h('div', { style: S.actions },
            editing
              ? h(react.Fragment, null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: () => save({ backupRoot: root.trim() }) }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => save({ clearBackupRoot: true }) }, M('恢复默认', 'Use default')),
                h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
              )
              : h('button', { type: 'button', style: S.btn, disabled: !props.data || busy, onClick: startEdit }, M('修改', 'Edit')),
          ),
        ),
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('备份目录', 'Backup folder')),
          editing
            ? h('input', {
              type: 'text', style: S.input, value: root, spellCheck: false,
              placeholder: defaultRoot || M('留空 = 默认 <用户目录>\\.dsh\\backups', 'Empty = default <home>\\.dsh\\backups'),
              onChange: (e) => setRoot(e.target.value),
            })
            : h('div', { style: { ...S.kvVal, fontFamily: 'var(--cs-font-mono)' } },
              `${remote.backupRoot || backup.root || defaultRoot}${(remote.backupRootCustom ? M('（本机设置）', ' (machine setting)') : M('（默认）', ' (default)'))}`),
        ),
        rows,
        confirmBlock,
        kindConfirmBlock,
        manualBlock,
        queuedBlock,
        lastRestoreBlock,
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
        h('div', { style: S.footnote }, M(
          '留空 = 默认 ~\\.dsh\\backups；只能选该目录下的备份。备份根里混着三类：配置快照（回到该时间点，之后新增的文件与插件移进 rollback，可再还原）· 插件备份（回滚插件本体）· 会话备份（把会话目录写回）。'
          + '认不出类型的给「手动还原」指引（路径 + 里面有什么 + 该拷到哪）。每类动手前都先把当前位置整份备份，不留糊涂账。',
          'Empty = default ~\\.dsh\\backups; only backups inside it are offered. Three kinds share this folder: config snapshots (roll back to that point; later additions move into the rollback folder and stay restorable), plugin backups (roll the plugin itself back), session backups (write session folders back).'
          + ' Anything unrecognised gets a manual restore hint (path, contents, and where to copy). Every kind backs up the current state first.',
        )),
      )
    }

    /**
     * 「同步冲突」卡：拉取被本机文件挡住时，sync.ps1 会先备份本机副本、再写一份冲突清单
     * （<DshHome>\sync-conflicts.json，含两侧预览）。
     * 这里逐项列出，点行展开看两边内容，选「用本机 / 用云端」，保存后由 sync.ps1 在下次拉取时落地：
     *   用云端 = 丢掉本机那份（备份里留着，随时可「还原」）
     *   用本机 = 先让云端版本落地，再把本机那份写回工作区，下次推送带上
     * 没冲突时这张卡不出现（不占版面）。
     */
    function ConflictCard(props) {
      const [state, setState] = react.useState(null)
      const [open, setOpen] = react.useState({})
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [divLog, setDivLog] = react.useState('')
      const [divLogOpen, setDivLogOpen] = react.useState(false)

      const load = async () => {
        setBusy(true); setErr('')
        try { setState(await callConflict()) } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      const size = (n) => {
        const v = Number(n) || 0
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
        if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
        return `${v} B`
      }

      if (!state) {
        return h('div', { className: 'cs-card', style: S.card },
          h('div', { style: S.cardTitle }, M('同步冲突', 'Sync conflicts')),
          h('div', { style: S.hint }, err
            ? M(`读取失败：${err}`, `Read failed: ${err}`)
            : M('正在读取冲突清单…', 'Loading conflicts…')),
        )
      }
      if (!state.exists) return null

      const items = Array.isArray(state.items) ? state.items : []
      const pending = items.filter((it) => !it.choice).length
      const chosen = items.length - pending

      const setChoice = (path, choice) => {
        setMsg('')
        setState({ ...state, items: items.map((it) => (it.path === path ? { ...it, choice } : it)) })
      }
      const setAll = (choice) => {
        setMsg('')
        setState({ ...state, items: items.map((it) => ({ ...it, choice })) })
      }
      const save = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callConflict({ items: items.map((it) => ({ path: it.path, choice: it.choice || '' })) })
          setMsg(r.pending
            ? M(`已保存：${r.chosen}/${r.total} 项已选，还有 ${r.pending} 项没选（选完才能拉取）`, `Saved: ${r.chosen}/${r.total} chosen, ${r.pending} still unset (a pull needs them all)`)
            : M(`已保存：${r.chosen}/${r.total} 项都选好了，去点「立即拉取」`, `Saved: all ${r.chosen}/${r.total} chosen — now click "Pull now"`))
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      const restore = async (path, side) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          await callConflict({ action: 'restore', path, side })
          setMsg(side === 'cloud'
            ? M(`已从备份把云端副本还原到：${path}`, `Cloud copy restored from backup: ${path}`)
            : M(`已从备份把本机副本还原到：${path}`, `Local copy restored from backup: ${path}`))
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      const discard = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          await callConflict({ action: 'reset' })
          setState({ exists: false })
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const divergenceBranch = () => String((state.divergence && state.divergence.branch) || 'main')
      const divergenceRepo = () => String(state.repo || '')
      const behindBranch = () => String((state.remoteAhead && state.remoteAhead.branch) || 'main')
      const behindRepo = () => String(state.repo || '')

      const showDivergenceLog = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callAuto({ action: 'divergence-log', repo: divergenceRepo() })
          setDivLog(String(r.log || ''))
          setDivLogOpen(true)
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const resolveDivergence = async (strategy) => {
        const confirmText = strategy === 'rebase-push'
          ? M('确认保留本机提交？\n\n会把本机分叉提交 rebase 到云端分支之上，再推送到云端；云端历史以 rebase 后的结果为准。处理前会把当前 HEAD 与 .git 关键引用备份到 divergence-* 目录。', 'Keep local commits?\n\nYour forked commits will be rebased onto the cloud branch, then pushed; the cloud history becomes the rebased result. Current HEAD and key git refs are backed up to a divergence-* folder first.')
          : M('确认丢弃本机提交？\n\n会执行 git reset --hard origin/<branch>，本机分叉提交将被丢弃（处理前已备份 HEAD 与 .git 关键引用到 divergence-* 目录）。此操作不可撤销。', 'Discard local commits?\n\nThis runs git reset --hard origin/<branch>; your forked commits will be dropped (HEAD and key git refs are backed up to a divergence-* folder first). This cannot be undone.')
        const ok = (typeof window.confirm === 'function') ? window.confirm(confirmText) : true
        if (!ok) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callAuto({ action: 'resolve-divergence', strategy, branch: divergenceBranch(), repo: divergenceRepo() })
          setMsg(M(
            `分叉已处理（${strategy}），备份：${r.backupDir || '?'}。正在排队「立即拉取」…`,
            `Divergence resolved (${strategy}), backup: ${r.backupDir || '?'}. Queueing "Pull now"…`,
          ))
          setState({ ...state, exists: false })
          try { await callAuto({ action: 'pull-now' }) } catch (pullErr) { setErr(String((pullErr && pullErr.message) || pullErr)) }
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const resolveBehind = async (strategy) => {
        const confirmText = strategy === 'force-push'
          ? M('确认强制推送覆盖云端？\n\n会用本机 HEAD 强推覆盖云端分支，丢弃云端领先的提交（这些提交里若有另一台机器的会话/配置将无法恢复）。处理前已备份 HEAD 与 .git 关键引用到 divergence-* 目录。', 'Force push to overwrite the cloud?\n\nYour local HEAD will be force-pushed to overwrite the cloud branch, dropping the cloud-ahead commits (commits from another machine, including sessions/config, cannot be recovered). HEAD and key git refs are backed up to a divergence-* folder first.')
          : strategy === 'pull-then-push'
            ? M('确认先拉取再推送？\n\n会把云端领先的提交快进合并到本机（本机领先 0 时才可行），再排队「立即拉取」把云端配置落到本机；本机改动请在拉取后再点「推送」。处理前已备份 HEAD 到 divergence-* 目录。', 'Pull then push?\n\nCloud-ahead commits will be fast-forward merged locally (works only when local is 0 ahead), then "Pull now" is queued to apply cloud config. Push your local changes afterwards. HEAD is backed up to a divergence-* folder first.')
            : M('确认停止本次推送？\n\n只是清掉这条拦截记录，本机改动保持原样，不做任何 git 操作。', 'Stop this push?\n\nOnly clears this block record; local changes stay as-is, no git operation is performed.')
        const ok = (typeof window.confirm === 'function') ? window.confirm(confirmText) : true
        if (!ok) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callAuto({ action: 'resolve-behind', strategy, branch: behindBranch(), repo: behindRepo() })
          setMsg(M(
            `云端领先处理完成（${strategy}）` + (r.backupDir ? `，备份：${r.backupDir}` : '') + '。',
            `Cloud-ahead handled (${strategy})` + (r.backupDir ? `, backup: ${r.backupDir}` : '') + '.',
          ))
          setState({ ...state, exists: false })
          if (r.next === 'pull-now' || r.next === 'push-now') {
            try { await callAuto({ action: r.next }) } catch (nextErr) { setErr(String((nextErr && nextErr.message) || nextErr)) }
          }
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      const preview = (title, text, empty) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
        h('div', { style: S.hint }, title),
        h('pre', {
          style: {
            margin: 0, padding: '6px 8px', maxHeight: '180px', overflow: 'auto',
            fontSize: '11px', lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            fontFamily: 'var(--cs-font-mono)',
            border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '6px',
            background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary))',
          },
        }, text || empty),
      )

      const rows = items.map((it) => {
        const expanded = open[it.path] === true
        return h('div', {
          key: it.path,
          style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '6px', paddingBottom: '2px' },
        },
          h('div', {
            style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' },
            onClick: () => setOpen({ ...open, [it.path]: !expanded }),
          },
            h('span', { style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, expanded ? '▾' : '▸'),
            h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1px' } },
              h('div', {
                style: { fontSize: '12px', lineHeight: '18px', fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' },
              }, it.path),
              h('div', { style: S.hint },
                M(
                  `${it.kind === 'untracked' ? '本机未入库' : '本机已修改'} · 本机 ${size(it.localSize)} vs 云端 ${size(it.remoteSize)}${it.binary ? ' · 二进制，只看大小' : ''}`,
                  `${it.kind === 'untracked' ? 'untracked' : 'modified'} · local ${size(it.localSize)} vs cloud ${size(it.remoteSize)}${it.binary ? ' · binary, size only' : ''}`,
                )),
            ),
            h('div', { style: { display: 'flex', gap: '4px', flexShrink: 0 } },
              h('button', {
                type: 'button',
                style: it.choice === 'local' ? S.btnPrimary : S.btn,
                onClick: (e) => { e.stopPropagation(); setChoice(it.path, 'local') },
              }, M('用本机', 'Keep local')),
              h('button', {
                type: 'button',
                style: it.choice === 'cloud' ? S.btnPrimary : S.btn,
                onClick: (e) => { e.stopPropagation(); setChoice(it.path, 'cloud') },
              }, M('用云端', 'Use cloud')),
            ),
          ),
          expanded
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginLeft: '18px', marginTop: '6px' } },
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
                preview(M('本机版本（工作区）', 'Local (working tree)'), it.localPreview,
                  M('（空文件 / 无法预览）', '(empty or not previewable)')),
                preview(M('云端版本（远端提交）', 'Cloud (remote commit)'), it.remotePreview,
                  M('（空文件 / 无法预览）', '(empty or not previewable)')),
              ),
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button',
                  style: S.btn,
                  disabled: busy || !it.localSaved,
                  onClick: () => restore(it.path, 'local'),
                }, M('还原本机副本', 'Restore local copy')),
                h('button', {
                  type: 'button',
                  style: S.btn,
                  disabled: busy || !it.cloudSaved,
                  onClick: () => restore(it.path, 'cloud'),
                }, M('还原云端副本', 'Restore cloud copy')),
                h('span', { style: S.footnote },
                  M(
                    (it.localSaved ? '本机副本已备份' : '本机副本备份缺失') + ' · ' + (it.cloudSaved ? '云端副本已备份' : '云端副本备份缺失（旧清单或备份失败）'),
                    (it.localSaved ? 'local copy saved' : 'local copy MISSING') + ' · ' + (it.cloudSaved ? 'cloud copy saved' : 'cloud copy MISSING (older list or backup failed)'),
                  )),
              ),
              h('div', { style: S.footnote },
                M('备份目录：' + (state.backupDir || '?'), 'Backup folder: ' + (state.backupDir || '?')),
              ),
            )
            : null,
        )
      })

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('同步冲突', 'Sync conflicts')),
          h('span', { style: { ...S.footnote } },
            M(`${items.length} 个文件挡住拉取`, `${items.length} file(s) blocking the pull`)),
          h('div', { style: { flex: 1 } }, null),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        state.divergence ? h('div', { style: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'pre-wrap' } },
            M(
              '⚠ 本地有提交导致分支分叉（本地领先 ' + state.divergence.localAhead + '、云端领先 ' + state.divergence.remoteAhead + '），无法快进。逐项选「用本机/用云端」解决不了分叉，请选下面一种处理方式；处理完会自动排队「立即拉取」：',
              '⚠ Branches diverged by local commits (local ahead ' + state.divergence.localAhead + ', cloud ahead ' + state.divergence.remoteAhead + '); fast-forward blocked. Per-file choices cannot fix this. Pick one handling option below; "Pull now" is queued automatically afterwards:',
            )),
          h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: showDivergenceLog }, busy ? M('读取中…', 'Loading…') : M('① 查看分叉 git log', '① View divergence git log')),
            h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: () => resolveDivergence('rebase-push') }, M('② 保留本机提交（rebase→推送）', '② Keep local commits (rebase → push)')),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => resolveDivergence('reset-pull') }, M('③ 丢弃本机提交（reset→拉取）', '③ Discard local commits (reset → pull)')),
          ),
          divLogOpen ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h('span', { style: S.hint }, M('最近 20 条提交图：', 'Last 20 commits (graph):')),
              h('button', { type: 'button', style: S.btn, onClick: () => setDivLogOpen(false) }, M('收起', 'Collapse')),
            ),
            preview(M('git log', 'git log'), divLog, M('（日志为空）', '(empty log)')),
          ) : null,
          h('div', { style: S.footnote }, M(
            '固定一台推送、另一台只拉取：选定一台作为唯一写入端，另一台关闭自动推送、只保留自动拉取，可避免再次分叉。',
            'Keep one machine as the only writer and set the other to pull-only (disable auto push, keep auto pull) to avoid future divergence.',
          )),
        ) : null,
        state.remoteAhead ? h('div', { style: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '6px', padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'pre-wrap' } },
            M(
              '⚠ 云端比本机领先 ' + state.remoteAhead.behind + ' 个提交，自动推送被前置检查拦下（本机改动还没抓取/提交）。选一种处理方式：',
              '⚠ The cloud is ' + state.remoteAhead.behind + ' commits ahead; auto push was blocked by the preflight check (local changes are not captured/committed yet). Pick a handling option:',
            )),
          h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: () => resolveBehind('pull-then-push') }, M('① 先拉取再推送（推荐）', '① Pull then push (recommended)')),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => resolveBehind('force-push') }, M('② 强制推送覆盖云端（丢弃云端领先提交）', '② Force push to overwrite cloud (drop cloud-ahead commits)')),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => resolveBehind('stop') }, M('③ 停止本次推送', '③ Stop this push')),
          ),
          h('div', { style: S.footnote }, M(
            '先拉取再推送最安全：保留云端提交；强制推送会丢弃另一台机器的云端提交，请确认那些改动可以放弃。',
            'Pull then push is safest: cloud commits are kept; force push drops the other machine\'s cloud commits — confirm those changes are disposable.',
          )),
        ) : null,
        h('div', { style: S.hint },
          M(
            '这些文件本机有、云端也有同名版本，git 不肯直接覆盖。逐项选：用云端 = 丢弃本机那份；用本机 = 先让云端落地、再把本机版写回，下次推送带上。两份副本都会存进备份目录，展开后哪一份都能还原。',
            'These paths exist both locally and in the cloud, so git refuses to overwrite them. Pick per file: Cloud = drop the local copy; Local = apply the cloud version, then write the local one back so the next push carries it. Both copies are saved in the backup folder and either one can be restored.',
          )),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '420px', overflowY: 'auto' } }, rows),
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '4px' } },
          h('span', { style: S.hint },
            M(`已选 ${chosen}/${items.length}${pending ? `，${pending} 项未选` : ''}`, `${chosen}/${items.length} chosen${pending ? `, ${pending} unset` : ''}`)),
          h('div', { style: { flex: 1 } }, null),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setAll('cloud') }, M('全部用云端', 'All cloud')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setAll('local') }, M('全部用本机', 'All local')),
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: save }, busy ? M('保存中…', 'Saving…') : M('保存选择', 'Save')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: discard }, M('放弃清单', 'Discard')),
        ),
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,
        h('div', { style: S.footnote },
          M(
            '保存后点「立即拉取」：脚本按选择先移走被挡的文件、快进到云端，再把「用本机」的写回。清单与备份都留在本机。',
            'After saving, click "Pull now": the script clears the blocked files, fast-forwards, then writes back the local ones. The list and backup stay on this machine.',
          )),
      )
    }

    /** 面板整页：左侧栏「配置同步」点开后看到的就是这个。 */
    /**
     * 「同步内容」卡：把云端同步的十组内容逐组列出，点行即可展开看明细，明细项也能单独取消。
     * 默认全勾；取消勾选后推送不再抓、拉取不再还原（两侧共用 <DshHome>\config-sync-scope.json）。
     * deleteCloud（默认关）是唯一的破坏性选项：打开后取消勾选会顺手删掉仓库里的副本。
     * 只读优先：进卡先只看不改，点「修改」才解锁勾选，改完点「保存」才落盘（取消=丢弃这次改动）。
     */
    /**
     * 「插件数据与额外路径」卡：新插件自己往 <DshHome>\<插件名>\ 或自选目录里写的配置/数据，
     * 靠这组的规则决定哪些跟着配置走。规则落在 <DshHome>\config-sync-extra.json：
     *   - 单文件上限（默认 100MB，GitHub 单文件硬限，调大也按 100MB 算）
     *   - 排除名单（通配，一行一条；可恢复默认）
     *   - 额外路径（自己加的绝对路径，目录或单个文件）
     * 保存后 capture 立刻按新规则抓取，apply 按 manifest 反向展开写回。
     */
    function ExtraCard() {
      const [data, setData] = react.useState(null)
      const [draft, setDraft] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [editing, setEditing] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [newPath, setNewPath] = react.useState('')
      const [newLabel, setNewLabel] = react.useState('')

      const toDraft = (d) => ({
        pdEnabled: d.config.pluginData.enabled !== false,
        exEnabled: d.config.extra.enabled !== false,
        paths: (d.config.extra.paths || []).map((p) => ({ ...p })),
      })

      const load = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callExtraConfig()
          setData(r)
          setDraft(toDraft(r))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      const save = async () => {
        if (!data || !draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callExtraConfig({
            config: {
              pluginData: {
                enabled: draft.pdEnabled,
              },
              extra: {
                enabled: draft.exEnabled,
                paths: draft.paths.map((p) => ({ id: p.id, src: p.src, label: p.label })),
              },
            },
          })
          setData(r)
          setDraft(toDraft(r))
          setEditing(false)
          setMsg(M('已保存规则，下次推送按新规则抓取', 'Rules saved; the next push follows them'))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      // 取消：丢掉草稿，回到最后一次保存的状态（与「同步内容」卡同一套手势）
      const cancel = () => {
        if (data) setDraft(toDraft(data))
        setEditing(false)
        setErr(''); setMsg('')
      }

      const addPath = () => {
        const p = newPath.trim()
        if (!p || !draft || !editing) return
        if (!/^([A-Za-z]:[\\/]|\\\\)/.test(p)) {
          setErr(M('要填绝对路径，如 C:\\Users\\你\\某个目录（相对路径换机后对不上）', 'Use an absolute path such as C:\\Users\\you\\some-folder'))
          return
        }
        const label = newLabel.trim() || p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'extra'
        setDraft({ ...draft, paths: [...draft.paths, { id: label, src: p, label }] })
        setNewPath(''); setNewLabel(''); setErr('')
        setMsg(M('已加进列表，点「保存」才真正生效', 'Added to the list — click Save to apply'))
      }
      const removePath = (idx) => {
        if (!draft || !editing) return
        setDraft({ ...draft, paths: draft.paths.filter((_, i) => i !== idx) })
        setMsg(M('已从列表移除，点「保存」才真正生效', 'Removed from the list — click Save to apply'))
      }

      if (!data || !draft) {
        return h('div', { className: 'cs-card', style: S.card },
          h('div', { style: S.cardTitle }, M('插件数据与额外路径', 'Plugin data & extra paths')),
          h('div', { style: S.hint }, err ? M(`读取失败：${err}`, `Read failed: ${err}`) : M('正在读取规则…', 'Loading rules…')))
      }

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.cardTitle }, M('插件数据与额外路径', 'Plugin data & extra paths')),
          h('div', { style: { ...S.hint, flex: 1, minWidth: '160px' } },
            M('新插件数据写在 <DshHome>\\<插件名>\\ 会自动纳入；写在其他位置可在 plugin-toggle-registry.json 声明 dataDirToken', 'New plugin data under <DshHome>\\<plugin>\\ is collected automatically; for other locations declare dataDirToken in plugin-toggle-registry.json')),
          editing
            ? [
              h('button', { key: 'save', type: 'button', style: S.btnPrimary, disabled: busy, onClick: save },
                busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
              h('button', { key: 'cancel', type: 'button', style: S.btn, disabled: busy, onClick: cancel }, M('取消', 'Cancel')),
            ]
            : [
              h('button', { key: 'edit', type: 'button', style: S.btn, disabled: busy, onClick: () => { setEditing(true); setMsg(''); setErr('') } }, M('修改', 'Edit')),
              h('button', { key: 'reload', type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
            ],
        ),
        h('div', { style: S.footnote },
          editing
            ? M('点「保存」写进 config-sync-extra.json，「取消」丢弃改动', 'Click Save to write config-sync-extra.json; Cancel drops the change')
            : M('只读：点右上「修改」才能改规则、加路径', 'Read-only: click Edit to change rules or add paths')),
        msg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary, #1a7f37)' } }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
        h('div', { style: S.footnote }, `${data.path}${data.exists ? '' : M('（尚未创建，保存后生成）', ' (created on first save)')}`),

        // 两个整组开关
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px', opacity: editing ? 1 : 0.85 } },
            h('input', { type: 'checkbox', disabled: !editing, checked: draft.pdEnabled, onChange: (e) => setDraft({ ...draft, pdEnabled: e.target.checked }) }),
            h('span', null, M('插件数据（自动枚举本机各插件目录）', 'Plugin data (auto-scan each plugin folder)'))),
          h('label', { style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px', opacity: editing ? 1 : 0.85 } },
            h('input', { type: 'checkbox', disabled: !editing, checked: draft.exEnabled, onChange: (e) => setDraft({ ...draft, exEnabled: e.target.checked }) }),
            h('span', null, M('额外路径（下面自己加的路径）', 'Extra paths (added below)'))),
        ),

        // 0.4.94：单文件上限与排除名单已收编进「高级开关 → 排除名单」（exclude.*），
        // 这里只保留整组开关与额外路径，避免两处编辑同一份规则。
        h('div', { style: { ...S.footnote, marginTop: '6px' } },
          M('单文件上限与插件数据排除名单已移到右上角「高级开关 → 排除名单」，随配置同步。',
            'Max file size and plugin-data exclusions moved to "Advanced switches → Exclusions" (top-right), synced across machines.')),

        // 额外路径
        h('div', { style: { fontSize: '12px', marginTop: '8px' } }, M('额外路径（绝对路径，目录或单个文件）', 'Extra paths (absolute, folder or single file)')),
        draft.paths.length === 0
          ? h('div', { style: S.footnote }, M('还没有加路径：只想同步插件目录就不用加', 'None yet — skip this if plugin folders are enough'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            draft.paths.map((p, i) => h('div', { key: `${p.id}-${i}`, style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px' } },
              h('span', { style: { minWidth: '90px' } }, p.label || p.id),
              h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-secondary)' } }, p.src),
              editing ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => removePath(i) }, M('移除', 'Remove')) : null,
            ))),
        editing
          ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginTop: '4px' } },
            h('input', {
              type: 'text', value: newLabel, placeholder: M('名字（可留空）', 'Name (optional)'),
              onChange: (e) => setNewLabel(e.target.value),
              style: { width: '140px', padding: '3px 6px', fontSize: '12px' },
            }),
            h('input', {
              type: 'text', value: newPath, placeholder: M('C:\\Users\\你\\某个目录 或某个文件', 'C:\\Users\\you\\some-folder'),
              onChange: (e) => setNewPath(e.target.value),
              style: { flex: 1, minWidth: '200px', padding: '3px 6px', fontSize: '12px' },
            }),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: addPath }, M('添加', 'Add')),
          )
          : h('div', { style: S.footnote }, M('点「修改」后这里会出现输入框，可直接加路径', 'Click Edit and an input appears here to add a path')),
      )
    }

    /**
     * 高级开关卡（0.4.28）
     * -------------------
     * 全部分类全部开关，由包根 toggles-schema.json 驱动：分类标题、每项标签、说明、后果都从 schema 读，
     * 这里只负责渲染与保存。每项右侧标「随同步」= 会写进仓库 settings\config-sync-toggles.json，
     * 另一台机器拉取后自动变成同一套策略；没标的项是本机策略（自检、阻断、越权、回退），不跨机。
     *
     * 只读态与其它卡片一致：点右上「修改」才能改，「取消」丢弃草稿。
     */
    /**
     * 高级开关弹窗（0.4.28）。
     *
     * 为什么从「页面里的第 09 个分区」改成弹窗：几十项开关铺在页面里会把整页拉长三倍，
     * 而它属于「一年改一次」的设置。改成页头右上角固定入口 + 弹窗后，滚动时入口始终在，
     * 点开才占屏幕。
     *
     * 两个按钮的分工：
     *   恢复默认 —— 填回 schema 的 default。默认值本身就是「两台机器完全一致」该取的
     *            值（0.4.28 起不再有单独的「推荐值」，出厂默认就是推荐）。
     *   保存 —— 写 <DshHome>\config-sync-toggles.json；标「随同步」的项同时写进仓库
     *            settings\config-sync-toggles.json，另一台机器下次拉取自动一致。
     */
    function TogglesCard(props) {
      const onClose = (props && props.onClose) || (() => { })
      const [data, setData] = react.useState(null)
      const [draft, setDraft] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      // 列表类开关的展开态（键名不用 open：那是弹窗自己的开合，两回事）
      const [openList, setOpenList] = react.useState({})
      // 分类锚点：点上面的分类胶囊跳到对应分组。
      // 不用 el.scrollIntoView：面板里套着「头部 / 胶囊条 / 滚动主体 / 底部」四层，
      // scrollIntoView 会挑最近的可滚动祖先（也可能是整页），跳完位置会偏；
      // 这里自己找那个真正在滚的容器，按 rect 差值算目标 scrollTop 再滚过去。
      const jumpTo = (cid) => {
        if (typeof document === 'undefined') return
        const el = document.getElementById('cs-toggle-cat-' + cid)
        if (!el) return
        const styleOf = (n) => (typeof getComputedStyle === 'function' ? getComputedStyle(n) : null)
        let box = el.parentElement
        while (box && box !== document.body) {
          const st = styleOf(box)
          const oy = st ? st.overflowY : ''
          if ((oy === 'auto' || oy === 'scroll') && box.scrollHeight > box.clientHeight + 2) break
          box = box.parentElement
        }
        if (box && box !== document.body && box.scrollTo) {
          const delta = el.getBoundingClientRect().top - box.getBoundingClientRect().top
          const top = Math.max(0, Math.round(box.scrollTop + delta - 8))
          box.scrollTo({ top, behavior: 'smooth' })
        } else if (el.scrollIntoView) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
      }

      const toDraft = (d) => {
        const v = {}
        for (const c of d.categories || []) for (const t of c.toggles || []) v[t.id] = t.type === 'list' ? [...t.value] : t.value
        return v
      }

      const load = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callToggles()
          applyBgStatusCacheFromToggles(r)
          setData(r)
          setDraft(toDraft(r))
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      // Esc 关弹窗。预览环境没有真 window（替身里没有 addEventListener），所以先探测再用。
      react.useEffect(() => {
        const w = typeof window !== 'undefined' && window && typeof window.addEventListener === 'function' ? window : null
        if (!w) return
        const onKey = (e) => { if (e && (e.key === 'Escape' || e.key === 'Esc')) onClose() }
        w.addEventListener('keydown', onKey)
        return () => { try { w.removeEventListener('keydown', onKey) } catch { } }
      }, [onClose])

      const save = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callToggles({ values: draft })
          const fresh = await callToggles()
          applyBgStatusCacheFromToggles(fresh)
          setData(fresh)
          setDraft(toDraft(fresh))
          setMsg(r.exported > 0
            ? M(`已保存 ${r.saved} 项，并把 ${r.exported} 项随同步写进仓库（另一台机器拉取后生效）`, `Saved ${r.saved}; ${r.exported} synced values written to the repo for the other machine`)
            : M(`已保存 ${r.saved} 项（随同步项与仓库一致，未重复写）`, `Saved ${r.saved} (synced values already match the repo)`))
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy(false) }
      }

      // 一次填回默认值
      const fillAll = (which) => {
        if (!data || !draft) return
        const next = { ...draft }
        let n = 0
        for (const c of data.categories || []) {
          for (const t of c.toggles || []) {
            const target = t.default
            const v = t.type === 'list' ? [...(target || [])] : target
            const same = t.type === 'list' ? (draft[t.id] || []).join('\u0000') === (v || []).join('\u0000') : draft[t.id] === v
            if (!same) { next[t.id] = v; n++ }
          }
        }
        setDraft(next)
        setErr('')
        setMsg(n === 0
          ? M('当前已是默认值，没有需要改的项', 'Already at the defaults')
          : M(`已填回默认值：${n} 项待保存（还要点「保存」才生效）`, `Restored ${n} value(s) — click Save to apply`))
      }

      const resetOne = (t) => {
        if (!draft) return
        setDraft({ ...draft, [t.id]: t.type === 'list' ? [...t.default] : t.default })
        setMsg(M('已填回默认值（还要点保存才生效）', 'Default restored in the form (click Save to apply)'))
      }

      const total = data ? (data.categories || []).reduce((n, c) => n + (c.toggles || []).length, 0) : 0
      const changed = (() => {
        if (!data || !draft) return 0
        let n = 0
        for (const c of data.categories || []) {
          for (const t of c.toggles || []) {
            const a = t.type === 'list' ? (draft[t.id] || []).join('\u0000') : draft[t.id]
            const b = t.type === 'list' ? (t.default || []).join('\u0000') : t.default
            if (a !== b) n++
          }
        }
        return n
      })()

      const renderToggle = (t) => {
        const val = draft ? draft[t.id] : t.value
        const isDefault = t.type === 'list'
          ? (val || []).join('\u0000') === (t.default || []).join('\u0000')
          : val === t.default
        const row = []        // 左：控件
        if (t.type === 'bool') {
          row.push(h('input', {
            key: 'c', type: 'checkbox', disabled: busy, checked: val === true,
            onChange: (e) => setDraft({ ...draft, [t.id]: e.target.checked }),
            style: { marginTop: '2px', flex: '0 0 auto' },
          }))
        } else if (t.type === 'number') {
          row.push(h('input', {
            key: 'n', type: 'number', disabled: busy, value: val,
            min: t.min === null ? undefined : t.min, max: t.max === null ? undefined : t.max,
            onChange: (e) => setDraft({ ...draft, [t.id]: e.target.value }),
            style: { width: '96px', padding: '2px 6px', fontSize: '12px', flex: '0 0 auto' },
          }))
        } else {
          row.push(h('button', {
            key: 'l', type: 'button', style: { ...S.btn, flex: '0 0 auto', padding: '1px 8px' },
            onClick: () => setOpenList({ ...openList, [t.id]: !openList[t.id] }),
          }, (openList[t.id] ? '▾ ' : '▸ ') + M(`${(val || []).length} 项`, `${(val || []).length} items`)))
        }
        // 中：标签 + 说明 + 后果
        const body = [
          h('div', { key: 'l', style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600 } }, t.label),
            t.sync
              ? h('span', { style: { fontSize: '10px', padding: '0 5px', borderRadius: '3px', background: 'var(--dsw-alias-bg-secondary, #f0f0f2)', color: 'var(--dsw-alias-label-secondary)' } },
                M('随同步', 'synced'))
              : h('span', { style: { fontSize: '10px', padding: '0 5px', borderRadius: '3px', background: 'var(--dsw-alias-bg-secondary, #f0f0f2)', color: 'var(--dsw-alias-label-secondary)' } },
                M('仅本机', 'local only')),
            !isDefault ? h('span', { key: 'd', style: { fontSize: '10px', color: 'var(--dsw-alias-state-warning-primary, #bf8700)' } }, M('已改', 'changed')) : null,
            t.source === 'plugin-toggle-registry.json'
              ? h('span', { key: 's', title: 'plugin-toggle-registry.json', style: { fontSize: '10px', padding: '0 5px', borderRadius: '3px', background: 'var(--dsw-alias-bg-secondary, #f0f0f2)', color: 'var(--dsw-alias-label-secondary)' } }, M('来自插件声明', 'plugin-declared'))
              : null,
            t.wired ? h('span', { key: 'w', style: { fontSize: '10px', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'var(--cs-font-mono)' } }, t.wired) : null,
          ),
          h('div', { key: 'd', style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '16px' } }, t.desc),
          t.risk ? h('div', { key: 'r', style: { fontSize: '11px', color: 'var(--dsw-alias-state-warning-primary, #bf8700)', lineHeight: '16px' } }, '⚠ ' + t.risk) : null,
        ]
        row.push(h('div', { key: 'b', style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' } }, body))
        // 右：恢复默认
        row.push(!isDefault
          ? h('button', { key: 'r', type: 'button', style: { ...S.btn, flex: '0 0 auto', padding: '1px 8px' }, onClick: () => resetOne(t) }, M('默认', 'Default'))
          : null)
        const box = h('div', { key: t.id, style: { display: 'flex', gap: '8px', alignItems: 'flex-start', padding: '6px 0', borderTop: '1px solid var(--dsw-alias-border-secondary, #ececee)' } }, row)
        if (t.type !== 'list' || !openList[t.id]) return box
        // 列表展开：一行一项
        return h('div', { key: t.id },
          box,
          h('textarea', {
            key: 'ta', value: (val || []).join('\n'), spellCheck: false, readOnly: busy,
            onChange: (e) => setDraft({ ...draft, [t.id]: e.target.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) }),
            style: {
              width: '100%', boxSizing: 'border-box', minHeight: '84px', marginBottom: '6px',
              fontFamily: 'var(--cs-font-mono)', fontSize: '12px', lineHeight: '16px',
            },
          }))
      }

      const body = (!data || !draft)
        ? h('div', { style: { ...S.hint, padding: '26px 2px' } },
          err ? M(`读取失败：${err}`, `Read failed: ${err}`) : M('正在读取开关…', 'Loading toggles…'))
        : [
          h('div', { key: 'p', style: S.footnote },
            `${data.path}${data.repoPath ? '  ·  ' + data.repoPath + (data.repoExists ? '' : M('（仓库里还没有，下次推送生成）', ' (not in the repo yet; created on next push)')) : ''}`),
          msg ? h('div', { key: 'm', style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary, #1a7f37)', marginTop: '6px' } }, msg) : null,
          err ? h('div', { key: 'e', style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)', marginTop: '6px' } }, err) : null,
          (data.categories || []).map((c) => h('div', { key: c.id, id: 'cs-toggle-cat-' + c.id, style: { marginTop: '14px', scrollMarginTop: '8px' } },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 700 } }, c.title),
              h('div', { style: { ...S.footnote, flex: 1, minWidth: '160px' } }, c.desc)),
            (c.toggles || []).map(renderToggle))),
        ]

      // 分类胶囊条单独占一层（在头部与滚动区之间），不随内容滚动：开关多往下翻时它一直钉在顶上
      const chips = (data && draft && (data.categories || []).length)
        ? h('div', { key: 'chips', style: S.modalChips },
          (data.categories || []).map((c) => h('button', {
            key: c.id, type: 'button',
            style: { ...S.btn, padding: '2px 10px', fontSize: '11.5px' },
            onClick: () => jumpTo(c.id),
          }, c.title + ' · ' + (c.toggles || []).length)))
        : null

      return h('div', {
        style: S.modalOverlay,
        // 点遮罩关闭：只在点到遮罩本身（不是面板内部）时生效
        onClick: (e) => { if (e && e.target === e.currentTarget) onClose() },
      },
        h('div', { style: S.modalPanel, role: 'dialog', 'aria-modal': 'true' },
          // 头部：标题 + 计数 + 关闭
          h('div', { style: S.modalHead },
            h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' } },
              h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' } },
                h('div', { style: { fontFamily: 'var(--cs-font-display)', fontSize: '17px', lineHeight: '24px', fontWeight: 700, letterSpacing: '-0.3px' } },
                  M('高级开关', 'Advanced toggles')),
                h('div', { style: { ...S.footnote, fontFamily: 'var(--cs-font-mono)' } },
                  M(`${total} 项 · ${data ? data.syncedCount : '?'} 项随同步 · ${data ? data.localCount : '?'} 项仅本机 · 已改 ${changed} 项`,
                    `${total} toggles · ${data ? data.syncedCount : '?'} synced · ${data ? data.localCount : '?'} local-only · ${changed} changed`)),
              ),
              h('div', { style: S.footnote },
                M('改完点「保存」：写本机 config-sync-toggles.json；标「随同步」的项同时写进仓库，另一台机器拉取后自动一致。默认值就是两机一致该取的取值。',
                  'Click Save: writes this machine\'s config-sync-toggles.json; "synced" items also go to the repo so the other machine matches on its next pull. The defaults are the values that keep both machines identical.')),
            ),
            h('button', {
              type: 'button',
              style: { ...S.btn, flex: '0 0 auto', padding: '4px 10px' },
              title: M('关闭（Esc）', 'Close (Esc)'),
              onClick: onClose,
            }, M('关闭', 'Close')),
          ),
          // 分类胶囊条：固定层，不随主体滚动
          chips,
          // 主体：内部滚动，开关再多不会把弹窗顶出屏幕
          h('div', { style: S.modalBody }, body),
          // 底部：恢复默认 / 取消 / 保存
          h('div', { style: S.modalFoot },
            h('button', { type: 'button', style: S.btn, disabled: busy || !data, onClick: () => fillAll('default') },
              M('恢复默认', 'Reset to defaults')),
            h('div', { style: { flex: 1 } }),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: onClose }, M('取消', 'Cancel')),
            h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !data || changed === 0, onClick: save },
              busy ? M('保存中…', 'Saving…') : M(`保存${changed ? `（${changed} 项）` : ''}`, `Save${changed ? ` (${changed})` : ''}`)),
          ),
        ),
      )
    }

    function WorkspaceViewCard() {
      const [data, setData] = react.useState(null)
      const [err, setErr] = react.useState('')
      const [busy, setBusy] = react.useState(false)
      const [msg, setMsg] = react.useState('')
      const [expanded, setExpanded] = react.useState({})
      // 整张卡片只有一个「修改」按钮：进入编辑态后所有工作区与会话一起可改，
      // 不再每行各带一个按钮（那样按钮多、和会话对不上）。
      const [editing, setEditing] = react.useState(false)
      // 默认折叠智能体（subagent）会话：一屏全是子会话时根本找不到自己的会话。
      const [showAgents, setShowAgents] = react.useState(false)
      // 默认折叠空会话：建了没聊过、或者只是 Mnemon 空闲审查的父容器，列出只会干扰。
      const [showBlank, setShowBlank] = react.useState(false)

      const load = react.useCallback(async () => {
        setBusy(true); setErr('')
        try { setData(await callWorkspaceView(null, { includeAgents: showAgents, includeBlank: showBlank })) }
        catch (e) { setErr(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }, [showAgents, showBlank])
      react.useEffect(() => { load() }, [load])

      const changeWorkspace = react.useCallback(async (wsId, state) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const d = await callWorkspaceView({ action: 'workspace', workspaceId: wsId, state, includeAgents: showAgents, includeBlank: showBlank }, { includeAgents: showAgents, includeBlank: showBlank })
          setData(d)
          setMsg(d.live === true
            ? M('已更新，会话列表已同步', 'Updated — the session list is in sync')
            : M('已更新；宿主服务暂不可用，已直接写入状态文件', 'Updated; host service unavailable, wrote the state file directly'))
        } catch (e) { setErr(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }, [showAgents, showBlank])

      const changeSession = react.useCallback(async (sid, hidden) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const d = await callWorkspaceView({ action: 'session', sessionId: sid, hidden, includeAgents: showAgents, includeBlank: showBlank }, { includeAgents: showAgents, includeBlank: showBlank })
          setData(d)
          setMsg(d.live === true
            ? M('已更新，会话列表已同步', 'Updated — the session list is in sync')
            : M('已更新；宿主服务暂不可用，已直接写入状态文件', 'Updated; host service unavailable, wrote the state file directly'))
        } catch (e) { setErr(String((e && e.message) || e)) }
        finally { setBusy(false) }
      }, [showAgents, showBlank])

      const stateLabel = (st) => st === 'archive' ? M('归档', 'Archived')
        : st === 'hide-sessions' ? M('隐藏会话', 'Sessions hidden')
          : st === 'partial' ? M('部分隐藏', 'Partly hidden')
            : M('显示', 'Visible')

      const opts = [
        ['normal', M('显示', 'Visible')],
        ['hide-sessions', M('隐藏会话', 'Sessions hidden')],
        ['archive', M('归档工作区', 'Archive workspace')],
      ]
      const stop = (e) => e.stopPropagation()

      if (!data || !data.available) {
        return h('div', { className: 'cs-card', style: S.card },
          h('div', { style: S.cardTitle }, M('工作区显示状态', 'Workspace visibility')),
          h('div', { style: S.hint }, err ? M('读取失败：' + err, 'Read failed: ' + err) : M('本机还没有工作区数据，DSH 初始化后可用。', 'No workspace data yet — available after DSH initializes.')))
      }

      const wss = data.workspaces || []
      const archived = wss.filter(w => w.state === 'archive').length
      const agentHidden = Number(data.agentHidden || 0)
      const blankHidden = Number(data.blankHidden || 0)
      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.cardTitle }, M('工作区显示状态', 'Workspace visibility')),
          h('div', { style: { ...S.hint, flex: 1, minWidth: '160px' } },
            editing
              ? M('点工作区展开会话；每条会话右侧的按钮就是它自己的显示/隐藏。改动即时生效。', 'Click a workspace to expand sessions; the button on each row toggles that session. Changes apply immediately.')
              : M('点工作区展开会话；要改状态先点右侧「修改」。改动即时生效，会话列表会跟着变。', 'Click a workspace to expand sessions; click Edit on the right to change states. Changes apply immediately and the session list follows.')),
          h('label', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
            title: M('默认隐藏空会话（没跑过对话的历史条目）与 Mnemon 空闲审查的父容器，勾选后一并列出', 'Blank sessions (never used) and Mnemon idle-review parents are hidden by default; tick to list them too'),
          },
            h('input', {
              type: 'checkbox',
              checked: showBlank,
              disabled: busy,
              onChange: (e) => setShowBlank(e.target.checked === true),
            }),
            h('span', null, M('显示空会话', 'Show blank')),
          ),
          h('label', {
            style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
            title: M('默认隐藏智能体（subagent）会话，勾选后一并列出', 'Agent (subagent) sessions are hidden by default; tick to list them too'),
          },
            h('input', {
              type: 'checkbox',
              checked: showAgents,
              disabled: busy,
              onChange: (e) => setShowAgents(e.target.checked === true),
            }),
            h('span', null, M('显示智能体', 'Show agents')),
          ),
          // 全卡片唯一的主操作按钮：编辑 / 完成切换（编辑态下高亮，位置不变）
          h('button', {
            type: 'button',
            style: editing ? { ...S.btnPrimary } : { ...S.btn },
            disabled: busy,
            onClick: () => setEditing(v => !v),
            title: editing ? M('退出编辑态', 'Leave edit mode') : M('进入编辑态，才能改状态', 'Enter edit mode to change states'),
          }, editing ? M('完成', 'Done') : M('修改', 'Edit')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        msg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary, #1a7f37)' } }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
        h('div', { style: S.footnote },
          M('共 ' + wss.length + ' 个工作区，' + archived + ' 个已归档；归档的工作区会从列表消失，会话仍保留。', wss.length + ' workspaces, ' + archived + ' archived; archived ones disappear from the list, sessions are kept.')
            + (agentHidden > 0 && !showAgents ? M('已隐藏 ' + agentHidden + ' 条智能体会话。', ' ' + agentHidden + ' agent sessions hidden.') : '')
            + (blankHidden > 0 && !showBlank ? M('已隐藏 ' + blankHidden + ' 条空会话（含空闲审查父容器）。', ' ' + blankHidden + ' blank sessions hidden (incl. idle-review parents).') : '')),
        wss.length === 0
          ? h('div', { style: S.footnote }, M('没有工作区。', 'No workspaces.'))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' } },
            wss.map(w => {
              const open = !!expanded[w.workspaceId]
              const wsTone = w.state === 'archive' ? 'warn' : w.state === 'normal' ? 'ok' : 'pull'
              return h('div', {
                key: w.workspaceId,
                style: {
                  border: '1px solid ' + (editing ? 'var(--dsw-alias-border-l2)' : 'var(--dsw-alias-border-l1)'),
                  borderRadius: '8px', padding: '8px 10px',
                },
              },
                // 整行可点展开 / 收起（需求3）
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', cursor: 'pointer' },
                  onClick: () => setExpanded(e => ({ ...e, [w.workspaceId]: !open })),
                  title: open ? M('点击收起会话', 'Click to collapse sessions') : M('点击展开会话', 'Click to expand sessions'),
                },
                  h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', width: '12px' } }, open ? '▾' : '▸'),
                  h('span', { style: { fontSize: '12px', fontWeight: 600, minWidth: '90px' } }, w.title || w.workspaceId.slice(0, 8)),
                  // 非编辑态：状态只作为徽标展示（只读）；
                  // 编辑态：徽标右侧直接给出三态下拉，改的是这个工作区本身 —— 不再需要行内「修改」按钮。
                  editing
                    ? h('select', {
                      value: w.state === 'partial' ? 'partial' : w.state,
                      disabled: busy,
                      onClick: stop,
                      onChange: (e) => { if (e.target.value !== 'partial') changeWorkspace(w.workspaceId, e.target.value) },
                      title: M('这个工作区的三态', 'State of this workspace'),
                      style: { fontSize: '12px', padding: '3px 6px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)' },
                    },
                      w.state === 'partial' ? h('option', { value: 'partial' }, stateLabel('partial')) : null,
                      opts.map(([v, label]) => h('option', { key: v, value: v }, label)),
                    )
                    : h('span', { className: 'cs-chip cs-chip-' + wsTone, style: chipStyle(wsTone) }, stateLabel(w.state)),
                  h('span', { style: { ...S.footnote, flex: 1 } }, M(w.sessionCount + ' 会话 · ' + w.hiddenCount + ' 隐藏', w.sessionCount + ' sessions · ' + w.hiddenCount + ' hidden')),
                ),
                // 展开的会话列表：每行是「会话名 + 它自己的开关」，按钮与会话同一行、紧跟其名，
                // 编辑态下用带词义的按钮文案（隐藏/显示，颜色区分），不再是一个孤零零的按钮。
                open
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '6px', paddingLeft: '18px' } },
                    (w.sessions || []).length === 0
                      ? h('div', { style: S.footnote }, M('这个工作区还没有会话。', 'No sessions in this workspace.'))
                      : w.sessions.map(s => h('div', {
                        key: s.id,
                        style: {
                          display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', lineHeight: '18px',
                          borderTop: '1px solid var(--dsw-alias-border-l1)',
                          // 编辑态给整行加底色，视线一眼能把「这一行会话」和「这一行的按钮」框在一起
                          padding: editing ? '3px 6px' : '3px 0',
                          borderRadius: editing ? '6px' : 0,
                          background: editing ? 'var(--dsw-alias-fill-l1, var(--dsw-alias-border-l1))' : 'transparent',
                        },
                      },
                        h('span', {
                          style: {
                            flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                            color: s.hidden ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-secondary)',
                            textDecoration: s.hidden ? 'line-through' : 'none',
                          },
                          title: (s.title || s.id) + '\n' + s.id,
                        }, s.title || s.id),
                        // 按钮与会话同行、等宽右对齐：换行也不会跑到别的会话旁边
                        editing
                          ? h('button', {
                            type: 'button',
                            style: s.hidden
                              ? { ...S.btn, minWidth: '56px', color: 'var(--dsw-alias-state-success-primary, #1a7f37)' }
                              : { ...S.btn, minWidth: '56px', color: 'var(--dsw-alias-state-error-primary)' },
                            disabled: busy,
                            title: (s.hidden ? M('让这条会话重新显示在列表里', 'Make this session visible again') : M('把这条会话从列表隐藏', 'Hide this session from the list')) + '\n' + (s.title || s.id),
                            onClick: () => changeSession(s.id, !s.hidden),
                          }, s.hidden ? M('显示', 'Show') : M('隐藏', 'Hide'))
                          : null,
                      )),
                  )
                  : null,
              )
            }),
          ),
        h('div', { style: S.footnote }, M('每条会话单独控制，不影响工作区三态；工作区三态会作用于整组会话。', 'Each session is controlled independently; workspace states affect the whole group.')),
      )
    }
    function ScopeCard() {
      const [state, setState] = react.useState(null)
      const [open, setOpen] = react.useState({})
      const [busy, setBusy] = react.useState(false)
      const [editing, setEditing] = react.useState(false)
      const [msg, setMsg] = react.useState('')
      const [err, setErr] = react.useState('')

      const load = async () => {
        setBusy(true)
        try {
          const r = await callScope()
          setState({ deleteCloud: r.deleteCloud === true, path: r.path || '', totalBytes: r.totalBytes, groups: r.groups || [] })
          setErr('')
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      // 0.4.63 提速：scope 走 robocopy 全盘统计（冷启动 4.2~4.6s），且是服务端同步阻塞，
      // 首屏立即拉会拖慢整页可见时间。改为浏览器空闲后再拉，让状态行/工具栏/开关先出现；
      // 用户若手动点卡片内的重新检测，仍走 load() 立即刷新。
      react.useEffect(() => {
        let alive = true
        const run = () => { if (alive) load() }
        const ric = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback : null
        const id = ric ? ric(run, { timeout: 2000 }) : setTimeout(run, 1200)
        return () => { alive = false; if (ric && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(id); else clearTimeout(id) }
      }, [])

      const save = async (next) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const groups = {}
          for (const g of next.groups || []) {
            const excluded = (g.items || []).filter((i) => i.enabled === false).map((i) => i.id)
            groups[g.id] = { enabled: g.enabled !== false, excluded }
          }
          await callScope({ deleteCloud: next.deleteCloud === true, groups })
          setState(next)
          setEditing(false)
          const offGroups = (next.groups || []).filter((g) => g.enabled === false).length
          const offItems = (next.groups || []).reduce((n, g) => n + (g.items || []).filter((i) => i.enabled === false).length, 0)
          setMsg(offGroups || offItems
            ? M(`已保存：整组不同步 ${offGroups} 组、组内排除 ${offItems} 项`, `Saved: ${offGroups} group(s) off, ${offItems} item(s) excluded`)
            : M('已保存：云端同步全部内容', 'Saved: everything is synced'))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      // 勾选只改本次编辑的草稿，不落盘；「保存」才发请求，「取消」直接 reload 丢弃
      const toggleGroup = (id) => {
        if (!state || !editing) return
        const g0 = state.groups.find((x) => x.id === id)
        if (g0 && g0.required === true) return   // 必需组钉死，点也点不动
        setState({ ...state, groups: state.groups.map((g) => (g.id === id ? { ...g, enabled: g.enabled === false } : g)) })
        setMsg('')
      }
      const toggleItem = (gid, iid) => {
        if (!state || !editing) return
        const g0 = state.groups.find((x) => x.id === gid)
        // 0.4.61（issue #6）：能不能排除单项，看宿主给的 item.excludable，不再看整组 required。
        // 必需组的语义是「整组不可关」——profile 单项仍锁死（package.json 缺了 apply 直接报错），
        // 但 workspace / conversations 允许排掉单个工作区：条目仍写进登记表、会话归属仍合并，
        // 只是不抓目录内容。否则注册一个 D:\Code 父目录工作区，一次 push 就把整棵项目树灌进仓库。
        const it0 = g0 && Array.isArray(g0.items) ? g0.items.find((i) => i.id === iid) : null
        if (it0 && it0.excludable === false) {
          setMsg(M('这一项始终同步，不能单独排除', 'This item is always synced and cannot be excluded'))
          return
        }
        setState({
          ...state,
          groups: state.groups.map((g) => (g.id === gid
            ? { ...g, items: g.items.map((i) => (i.id === iid ? { ...i, enabled: i.enabled === false } : i)) }
            : g)),
        })
        setMsg('')
      }
      const toggleDeleteCloud = () => {
        if (!state || !editing) return
        setState({ ...state, deleteCloud: state.deleteCloud !== true })
        setMsg('')
      }
      const cancelEdit = () => { setMsg(''); setErr(''); setEditing(false); load() }

      if (!state) {
        return h('div', { className: 'cs-card', style: S.card },
          h('div', { style: S.cardTitle }, M('同步内容', 'Sync content')),
          h('div', { style: S.hint }, err ? M(`读取失败：${err}`, `Read failed: ${err}`) : M('正在读取同步范围…', 'Loading sync scope…')),
        )
      }

      const fmtSize = (n) => {
        const v = Number(n) || 0
        if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GB`
        if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
        if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
        return `${v} B`
      }
      const total = state.groups.reduce((n, g) => n + (g.items || []).length, 0)
      const checked = state.groups.reduce((n, g) => (g.enabled === false ? n : n + (g.items || []).filter((i) => i.enabled !== false).length), 0)
      // 后端可能已给 totalBytes；兼容旧后端时前端自己 sum
      const totalBytes = typeof state.totalBytes === 'number'
        ? state.totalBytes
        : state.groups.reduce((n, g) => n + (g.bytes || 0), 0)

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('div', { style: S.cardTitle }, M('同步内容', 'Sync content')),
          totalBytes > 0
            ? h('span', { style: S.chip }, M(`共 ${fmtSize(totalBytes)}`, `Total ${fmtSize(totalBytes)}`))
            : null,
          h('div', { style: { ...S.hint, flex: 1, minWidth: '160px' } },
            editing
              ? M(`改完点「保存」才生效（当前 ${checked}/${total} 项参与同步）`, `Click Save to apply (${checked}/${total} items currently active)`)
              : M(`只读：点「修改」后才能取消勾选（当前 ${checked}/${total} 项参与同步）`, `Read-only: click Edit to change the selection (${checked}/${total} items currently active)`)),
          editing
            ? h('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: () => save(state) }, busy ? M('保存中…', 'Saving…') : M('保存', 'Save'))
            : null,
          editing
            ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel'))
            : null,
          editing
            ? null
            : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => { setMsg(''); setErr(''); setEditing(true) } }, M('修改', 'Edit')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        h('label', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: editing ? 'pointer' : 'default' } },
          h('input', {
            type: 'checkbox', checked: state.deleteCloud === true, disabled: busy || !editing,
            onChange: toggleDeleteCloud, style: { marginTop: '2px', flexShrink: 0 },
          }),
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' } },
              M('取消勾选时顺手删掉云端副本', 'Also delete the cloud copy when unchecked')),
            h('div', { style: S.footnote },
              M(
                '默认关闭：云端保留，重新勾上即继续同步；打开后删除不可恢复。',
                'Off by default: the cloud copy is kept and re-checking resumes it; when on, deletion is permanent.',
              )),
          ),
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', maxHeight: '340px', overflowY: 'auto' } },
          state.groups.map((g) => {
            const items = g.items || []
            const excluded = items.filter((i) => i.enabled === false).length
            const expanded = open[g.id] === true
            const groupOn = g.enabled !== false
            const canExpand = items.length > 0
            return h('div', {
              style: { borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: '6px', paddingBottom: '2px' },
            },
              // 整行可点：点一下展开明细，再点收起（不再单独放「明细」按钮）
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: '8px', cursor: canExpand ? 'pointer' : 'default' },
                onClick: canExpand ? () => setOpen({ ...open, [g.id]: !expanded }) : undefined,
              },
                canExpand
                  ? h('span', {
                    style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
                  }, expanded ? '▾' : '▸')
                  : h('span', { style: { flexShrink: 0, width: '10px' } }),
                h('input', {
                  type: 'checkbox', checked: groupOn, disabled: busy || !editing || g.required === true,
                  title: g.required === true
                    ? M('必需内容：取消会让另一台机器拉取时直接报错', 'Required: unchecking it makes the other machine fail on pull')
                    : (editing ? '' : M('只读：先点「修改」', 'Read-only: click Edit first')),
                  onClick: (e) => e.stopPropagation(),   // 勾选别当成"点行展开"
                  onChange: () => toggleGroup(g.id), style: { flexShrink: 0 },
                }),
                h('div', { style: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' } },
                  h('div', {
                    style: {
                      fontSize: '12.5px', lineHeight: '18px',
                      color: groupOn ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
                      textDecoration: groupOn ? 'none' : 'line-through',
                    },
                  }, g.required === true ? `${g.title} · ${M('必需', 'required')}` : g.title),
                  g.desc
                    ? h('div', { style: S.footnote },
                      g.required === true
                        ? `${g.desc} · ${M('必需内容：取消后拉取会直接报错', 'Required content: unchecking makes pull fail')}`
                        : g.desc)
                    : null,
                ),
                h('span', { style: { ...S.hint, flexShrink: 0, whiteSpace: 'nowrap' } },
                  (items.length ? `${items.length - excluded}/${items.length}` : M('无明细', 'no items'))
                  + ((g.bytes || 0) > 0 ? ` · ${fmtSize(g.bytes)}${g.capped ? '+' : ''}` : '')),
              ),
              expanded
                ? h('div', {
                  style: {
                    display: 'flex', flexDirection: 'column', gap: '2px',
                    marginLeft: '26px', marginTop: '4px', maxHeight: '180px', overflowY: 'auto',
                  },
                },
                  items.map((i) => h('label', {
                    style: {
                      display: 'flex', gap: '8px', alignItems: 'center', fontSize: '12px',
                      cursor: editing && i.excludable !== false ? 'pointer' : 'default', opacity: groupOn ? 1 : 0.6,
                    },
                  },
                    h('input', {
                      type: 'checkbox', checked: i.enabled !== false,
                      disabled: busy || !editing || i.excludable === false,
                      title: i.excludable === false
                        ? M('这一项始终同步，不能单独排除', 'This item is always synced and cannot be excluded')
                        : (editing ? '' : M('只读：先点「修改」', 'Read-only: click Edit first')),
                      onChange: () => toggleItem(g.id, i.id), style: { flexShrink: 0 },
                    }),
                    h('span', { style: { wordBreak: 'break-all', flex: 1, minWidth: 0 } }, i.label),
                    (i.bytes || 0) > 0
                      ? h('span', {
                        style: {
                          flexShrink: 0, whiteSpace: 'nowrap', marginLeft: 'auto',
                          fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)',
                        },
                        title: i.capped ? M('文件数过多，大小为估算值', 'Estimated: too many files') : undefined,
                      }, `${fmtSize(i.bytes)}${i.capped ? '+' : ''}`)
                      : null,
                  )),
                )
                : null,
            )
          }),
        ),
        msg ? h('div', { style: S.footnote }, msg) : null,
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`保存失败：${err}`, `Save failed: ${err}`)) : null,
        h('div', { style: S.footnote },
          M(
            `勾选记在本机 ${state.path || 'config-sync-scope.json'}（不进仓库），推送与拉取共用。`,
            `Choices live on this machine in ${state.path || 'config-sync-scope.json'} (never committed); push and pull share them.`,
          )),
      )
    }

    /**
     * 自动同步卡：两个开关（默认关）+ 云端一致性状态。
     * 打开后：启动延迟检查一次；云端更新 → 系统确认框 → 退出后拉取（按设置自动重启）；
     * 本机领先 → 排队等 DSH 退出后推送。插件不自己退进程后干活，原因见宿主注释。
     */
    // 0.4.54：跨机同步后「会话标记/工作区加载失败：Unexpected end of JSON input」兜底卡。
    // 一键诊断 profile 依赖层（link 目标 / node_modules / 版本 / bundle 解析），--fix 自动修 link + pnpm install。
    function RepairDepsCard(props) {
      const [out, setOut] = react.useState('')
      const [busy, setBusy] = react.useState('')
      const [err, setErr] = react.useState('')
      const [healthy, setHealthy] = react.useState(null)
      const [probe, setProbe] = react.useState(null)
      const [probing, setProbing] = react.useState(false)
      const run = async (fix) => {
        setBusy(fix ? 'fix' : 'diag'); setErr(''); setOut(''); setHealthy(null)
        try {
          const body = await callRepairDeps(fix ? { fix: true } : null)
          setOut(body.output || body.error || '')
          setHealthy(Boolean(body.healthy))
          if (body.code === -1) setErr(body.error || M('修复脚本无法启动', 'Repair script failed to start'))
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }
      const runProbe = async () => {
        setProbing(true); setProbe(null)
        try { setProbe(await probePluginApi()) }
        catch (e) { setProbe([{ name: 'probe', status: 0, kind: 'network', summary: '', detail: String((e && e.message) || e) }]) }
        finally { setProbing(false) }
      }
      const preStyle = {
        ...S.footnote, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        fontFamily: 'var(--cs-font-mono)', fontSize: '11px', lineHeight: '16px',
        maxHeight: '260px', overflow: 'auto', margin: 0,
        background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))', borderRadius: '8px', padding: '8px 10px',
      }
      const miniBtn = { ...S.btn, fontSize: '11px', lineHeight: '16px', padding: '3px 10px', borderRadius: '7px' }
      const rowProbe = { display: 'flex', flexDirection: 'column', gap: '4px', padding: '7px 10px', borderRadius: '8px', background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))' }
      return h('div', { style: { ...S.card, gap: '10px', padding: '14px 16px', className: 'cs-card' } },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('同步后加载失败修复', 'Post-sync load-failure repair')),
          healthy === true ? h('span', { style: { ...S.chip, background: 'var(--dsw-alias-state-success-tertiary)' } }, M('依赖正常', 'Deps OK')) : null,
          healthy === false ? h('span', { style: { ...S.chip, background: 'var(--dsw-alias-state-error-tertiary)' } }, M('发现问题', 'Issues found')) : null,
        ),
        h('div', { style: S.footnote }, M(
          '另一台机器同步后若出现「会话标记/工作区加载失败：Unexpected end of JSON input」，多为 profile 依赖未对齐（link 目标缺失、node_modules 缺失、版本脱节、插件 host 未加载）。先点「诊断依赖」，再按输出点「一键修复」；修复后请完全退出 DSH（含托盘）再启动。',
          'After syncing to another machine, "session markers / workspace load failed: Unexpected end of JSON input" usually means profile deps are misaligned (missing link target, missing node_modules, version drift, plugin host not loaded). Run Diagnose, then Fix; fully quit DSH (incl. tray) and restart afterwards.')),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: miniBtn, disabled: Boolean(busy), onClick: () => run(false) }, busy === 'diag' ? M('诊断中…', 'Diagnosing…') : M('诊断依赖', 'Diagnose deps')),
          h('button', { type: 'button', style: { ...miniBtn, borderColor: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-button-primary-fill)' }, disabled: Boolean(busy), onClick: () => run(true) }, busy === 'fix' ? M('修复中（可能较久）…', 'Fixing…') : M('一键修复（含 pnpm install）', 'Fix now (pnpm install)')),
          h('button', { type: 'button', style: miniBtn, disabled: Boolean(busy) || Boolean(probing), onClick: runProbe }, probing ? M('探测中…', 'Probing…') : M('探测会话管理接口', 'Probe session-manager API')),
        ),
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Action failed: ${err}`)) : null,
        out ? h('pre', { style: preStyle }, out) : null,
        probe ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: { ...S.footnote, fontWeight: 600 } }, M('插件接口运行时探测（只读，不修改插件）', 'Plugin API runtime probe (read-only)')),
          probe.map((r, i) => {
            const color = r.kind === 'ok' ? 'var(--dsw-alias-state-success-primary)'
              : r.kind === 'auth' ? 'var(--dsw-alias-state-warn-primary)'
              : (r.kind === 'missing' || r.kind === 'empty' || r.kind === 'server' || r.kind === 'network') ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-label-secondary)'
            const badge = r.kind === 'ok' ? M('正常', 'OK')
              : r.kind === 'auth' ? M('未授权', 'Auth')
              : r.kind === 'missing' ? M('路由缺失', 'No route')
              : r.kind === 'empty' ? M('空响应', 'Empty')
              : r.kind === 'server' ? M('服务错误', 'Server')
              : r.kind === 'network' ? M('断连/未代理', 'Network')
              : M('其他', 'Other')
            return h('div', { key: 'p' + i, style: { ...rowProbe, borderLeft: '3px solid ' + color } },
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { ...S.chip, background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))', color, fontSize: '10px' } }, badge),
                h('span', { style: { fontFamily: 'var(--cs-font-mono)', fontSize: '11px', color: 'var(--dsw-alias-label-primary)' } }, r.name),
                h('span', { style: { ...S.footnote, marginLeft: 'auto' } }, r.status ? ('HTTP ' + r.status) : '—'),
              ),
              r.summary ? h('div', { style: { ...S.footnote, color } }, r.summary) : null,
              h('div', { style: S.footnote }, r.detail),
            )
          }),
        ) : null,
      )
    }

    // 0.4.47：静态大目录分包卡 —— 加「主动探测」按钮，扫本机源目录列出可分包槽名。
    // status 里的 bundleCandidates 是仓库侧已分包展示（带 5 分钟缓存）；探测是无缓存的本机实时扫描。
    // 0.4.56：会话 ID 跨 segment 重复检测/备份隔离卡。
    // 根因：同一会话 id 出现在多个 project 目录 → dsh-workspace 启动失败 → 工作区/会话面板空响应。
    // 默认只读检测；修复=把非权威副本移动到 backups（可回滚，不删除），修完需完全退出并重启 DSH。
    function SessionHealthCard(props) {
      const [report, setReport] = react.useState(null)
      const [fixResult, setFixResult] = react.useState(null)
      const [busy, setBusy] = react.useState('')
      const [err, setErr] = react.useState('')
      const runDiag = async () => {
        setBusy('diag'); setErr('')
        try {
          const body = await callSessionHealth(null)
          setReport(body.report || null)
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }
      const runFix = async () => {
        const n = report && report.summary ? report.summary.redundantCopies : 0
        const ok = (typeof window.confirm === 'function')
          ? window.confirm(M(
            `将把 ${n} 份非权威会话副本移动到 backups 目录（只移动、不删除，可回滚）。\n\n建议先完全退出 DSH（含托盘）再执行；执行后也需要重启 DSH 让工作区服务重建索引。\n\n确定继续？`,
            `Move ${n} non-authoritative session copy/copies to the backups folder (move only, never delete; reversible).\n\nFully quit DSH (incl. tray) first if possible; restart DSH afterwards so the workspace service rebuilds its index.\n\nContinue?`))
          : true
        if (!ok) return
        setBusy('fix'); setErr('')
        try {
          const body = await callSessionHealth({ fix: true })
          setFixResult(body.report || null)
          try { const fresh = await callSessionHealth(null); setReport(fresh.report || null) } catch { /* 刷新失败不影响修复结果展示 */ }
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }
      const miniBtn = { ...S.btn, fontSize: '11px', lineHeight: '16px', padding: '3px 10px', borderRadius: '7px' }
      const row = { display: 'flex', flexDirection: 'column', gap: '5px', padding: '8px 10px', borderRadius: '8px', background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))' }
      const mono = { fontFamily: 'var(--cs-font-mono)', fontSize: '11px', wordBreak: 'break-all' }
      const groups = report && Array.isArray(report.groups) ? report.groups : []
      const dupGroups = groups.length
      const redundant = report && report.summary ? report.summary.redundantCopies : 0
      const ambiguous = report && report.summary ? report.summary.ambiguous : 0
      const healthy = report && dupGroups === 0
      const movedCount = fixResult && fixResult.movedCount != null ? fixResult.movedCount : 0
      return h('div', { style: { ...S.card, gap: '10px', padding: '14px 16px', className: 'cs-card' } },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('会话重复与工作区健康', 'Session duplicates & workspace health')),
          healthy === true ? h('span', { style: { ...S.chip, background: 'var(--dsw-alias-state-success-tertiary)' } }, M('会话健康', 'Healthy')) : null,
          dupGroups > 0 ? h('span', { style: { ...S.chip, background: 'var(--dsw-alias-state-error-tertiary)' } }, M(`${dupGroups} 组重复`, `${dupGroups} duplicate group(s)`)) : null,
          fixResult && movedCount > 0 ? h('span', { style: { ...S.chip, background: 'var(--dsw-alias-state-success-tertiary)' } }, M(`已隔离 ${movedCount} 份`, `Isolated ${movedCount}`)) : null,
        ),
        h('div', { style: S.footnote }, M(
          '同一 session id 出现在多个工作区目录（常见于工作区路径迁移、跨机同步后旧目录残留）会让 DSH 的工作区服务启动失败，连带会话管理插件不加载，表现为「会话标记/工作区加载失败：Unexpected end of JSON input」、左下角工作区与会话为空。先点「检测会话重复」（只读）；确认权威副本后再「一键备份隔离」，副本会移动到 backups（不删除、可回滚），完成后完全退出并重启 DSH。',
          'When the same session id exists in multiple workspace folders (common after a workspace path migration or cross-machine sync leaving old folders behind), DSH\'s workspace service fails to start and the session-manager plugin never loads, showing "session markers / workspace load failed: Unexpected end of JSON input" with an empty workspace/session panel. Run Detect (read-only), then Isolate to move non-authoritative copies to backups (never deleted, reversible); fully quit and restart DSH afterwards.')),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: miniBtn, disabled: Boolean(busy), onClick: runDiag }, busy === 'diag' ? M('检测中…', 'Detecting…') : M('检测会话重复', 'Detect session duplicates')),
          h('button', { type: 'button', style: { ...miniBtn, borderColor: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-button-primary-fill)' }, disabled: Boolean(busy) || redundant === 0, onClick: runFix }, busy === 'fix' ? M('隔离中…', 'Isolating…') : M('一键备份隔离非权威副本', 'Isolate non-authoritative copies')),
        ),
        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Action failed: ${err}`)) : null,
        report ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: S.footnote },
            M(`扫描 ${report.scannedSegments} 个会话目录、${report.scannedSessions} 个会话副本；`, `Scanned ${report.scannedSegments} segment(s), ${report.scannedSessions} session copy/copies; `) +
            (dupGroups === 0 ? M('未发现跨目录重复。', 'no cross-folder duplicates found.')
              : M(`发现 ${dupGroups} 组重复、${redundant} 份可隔离副本${ambiguous ? `、${ambiguous} 组无法自动判定（已跳过）` : ''}。`, `${dupGroups} duplicate group(s), ${redundant} isolatable copy/copies${ambiguous ? `, ${ambiguous} ambiguous group(s) skipped` : ''}.`))),
          groups.map((g, i) => {
            const color = g.ambiguous ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-error-primary)'
            return h('div', { key: 'g' + i, style: { ...row, borderLeft: '3px solid ' + color } },
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { ...S.chip, background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))', color, fontSize: '10px' } }, g.ambiguous ? M('需人工确认', 'Ambiguous') : M('重复组', 'Duplicate')),
                h('span', { style: mono }, g.sid),
                h('span', { style: { ...S.footnote, marginLeft: 'auto' } }, M(`${g.duplicateCount} 份副本`, `${g.duplicateCount} copies`)),
              ),
              g.authority ? h('div', { style: S.footnote },
                M('权威：', 'Authority: '),
                h('span', { style: mono }, g.authority.segment + ' / ' + g.authority.sidDir),
                g.authority.cwd ? h('div', { style: mono }, g.authority.cwd) : null) : null,
              g.ambiguous ? h('div', { style: { ...S.footnote, color } }, g.reason || M('无法自动判定权威副本，已跳过；请人工确认后在命令行处理。', 'Cannot determine authority automatically; skipped. Handle manually on the command line.')) : null,
              !g.ambiguous && g.redundant && g.redundant.length ? h('div', { style: S.footnote },
                M('将隔离：', 'Will isolate: '),
                h('span', { style: mono }, g.redundant.map((r) => r.segment + ' / ' + r.sidDir).join('；'))) : null,
            )
          }),
        ) : null,
        fixResult && fixResult.backupRoot ? h('div', { style: { ...row, borderLeft: '3px solid var(--dsw-alias-state-success-primary)' } },
          h('div', { style: { ...S.footnote, fontWeight: 600, color: 'var(--dsw-alias-state-success-primary)' } }, M('已备份隔离到：', 'Isolated to: ')),
          h('div', { style: mono }, fixResult.backupRoot),
          h('div', { style: S.footnote }, M(`移动 ${fixResult.movedCount || 0} 份；请完全退出 DSH（含托盘）后重新启动，让工作区服务重建索引。如需回滚，把 backups 下对应 segment 目录移回 sessions 即可。`, `Moved ${fixResult.movedCount || 0} copy/copies. Fully quit DSH (incl. tray) and restart so the workspace service rebuilds its index. To roll back, move the segment folders under backups back into sessions.`)),
          fixResult.errors && fixResult.errors.length ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } },
            M('部分移动失败：', 'Some moves failed: '),
            h('span', { style: mono }, fixResult.errors.map((e) => e.sid + ': ' + e.error).join('；'))) : null,
        ) : null,
      )
    }

    function BundleCard(props) {
      const [probe, setProbe] = react.useState(null)
      const [busy, setBusy] = react.useState('')
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      // 0.4.50：已决定明细默认收起，点标题行才展开（候选/已决定为空时整块不渲染）
      const [decidedOpen, setDecidedOpen] = react.useState(false)

      const probeEnabled = props.data && props.data.bundleProbeEnabled !== false
      // 0.4.89 审查修复：徽标跟随 bundle.enabled 实际值，默认 false 显示「未启用」。
      const bundleEnabled = props.data && props.data.bundleEnabled === true
      const refresh = () => { if (typeof props.onTogglesChanged === 'function') props.onTogglesChanged() }

      const runProbe = async () => {
        setBusy('probe'); setErr(''); setMsg('')
        try { setProbe(await callBundleProbe()) }
        catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }
      // 走/不走/撤销：写进高级开关 include/exclude；后端回传重扫结果 → setProbe + refresh 让已分包候选同步过滤
      const decide = async (key, decision) => {
        setBusy(key); setErr(''); setMsg('')
        try {
          const body = await callBundleProbe({ key, decision })
          setProbe(body)
          const label = decision === 'include' ? M('走分包', 'bundle it') : decision === 'exclude' ? M('不走分包', 'skip it') : M('撤销决定', 'cleared')
          setMsg(M(`已决定「${label}」，写入高级开关（同步到另一台机器）`, `Decision "${label}" saved to advanced toggles (syncs to the other machine)`))
          refresh()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }

      const PARTITION_LABEL = { workspace: M('工作区', 'Workspace'), 'plugin-data': M('插件数据', 'Plugin data'), extra: M('额外路径', 'Extra paths') }
      const REASON_LABEL = { structure: M('结构特征', 'structure'), 'many-static': M('大目录', 'many files'), included: M('强制分包', 'force-included') }

      // 0.4.49 样式：分区标题 + 徽标 + 行内操作，统一圆角/间距；按钮右对齐
      const subHead = { display: 'flex', alignItems: 'center', gap: '7px', fontSize: '11.5px', lineHeight: '18px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', marginTop: '2px' }
      const dot = (bg) => ({ width: '7px', height: '7px', borderRadius: '50%', background: bg, flexShrink: 0 })
      const row = { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', padding: '6px 9px', borderRadius: '8px', background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-bg-layer-2))' }
      const slotName = { fontFamily: 'var(--cs-font-mono)', fontSize: '12px', color: 'var(--dsw-alias-label-primary)', fontWeight: 500, overflowWrap: 'break-word' }
      const metaText = { ...S.footnote, marginLeft: 'auto' }
      const miniBtn = { ...S.btn, fontSize: '11px', lineHeight: '16px', padding: '3px 10px', borderRadius: '7px' }
      const btnBundle = { ...miniBtn, borderColor: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-button-primary-fill)' }
      const btnSkip = miniBtn
      const group = { display: 'flex', flexDirection: 'column', gap: '5px' }
      const decideBtns = (key) => [
        h('button', { key: 'i', type: 'button', style: btnBundle, disabled: Boolean(busy), onClick: () => decide(key, 'include') }, M('走分包', 'Bundle')),
        h('button', { key: 's', type: 'button', style: btnSkip, disabled: Boolean(busy), onClick: () => decide(key, 'exclude') }, M('不走分包', 'Skip')),
      ]

      const candidates = (props.data && Array.isArray(props.data.bundleCandidates)) ? props.data.bundleCandidates : []
      const decided = probe && Array.isArray(probe.decided) ? probe.decided : []
      return h('div', { style: { ...S.card, gap: '10px', padding: '14px 16px', className: 'cs-card' } },
        // 卡片头
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('静态大目录分包', 'Static big-dir bundles')),
          h('span', { style: { ...S.chip, background: bundleEnabled ? 'var(--dsw-alias-state-success-tertiary)' : 'var(--dsw-alias-bg-base)' } }, bundleEnabled ? M('已启用', 'Enabled') : M('未启用', 'Disabled')),
          probeEnabled
            ? h('button', {
                key: 'probe', type: 'button', style: { ...S.btn, marginLeft: 'auto' }, disabled: Boolean(busy),
                onClick: runProbe,
                title: M('扫描本机源目录，列出可分包槽名', 'Scan local source dirs for bundlable slots'),
              }, busy === 'probe' ? M('探测中…', 'Scanning…') : M('主动探测', 'Probe now'))
            : null,
        ),
        h('div', { style: S.footnote }, M('长期不变的超多小文件目录走缓存索引 + 内容寻址包，推送只比一次目录指纹。可对任意目录决定走/不走分包，决定写入高级开关并同步到另一台机器。', 'Rarely-changing big trees use a cache index + content-addressed bundles: one fingerprint per push. Decide bundle/skip for any slot — saved to advanced toggles and synced to the other machine.')),

        err ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`操作失败：${err}`, `Action failed: ${err}`)) : null,
        msg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, msg) : null,

        // 已分包候选（仓库侧，已过滤已决策槽）——也能决策。
        // 0.4.50：没有候选时整块不渲染（不再显示「暂无候选」占位文字）。
        candidates.length
          ? h('div', { style: group },
              h('div', { style: subHead }, h('span', { style: dot('hsl(var(--cs-brand))') }), M('已分包候选', 'Bundled candidates'),
                h('span', { style: S.footnote, fontWeight: 400 }, `(${candidates.length})`)),
              candidates.map((c, i) =>
                h('div', { key: 'b' + i, style: row },
                  h('span', { style: slotName }, c.slot),
                  h('span', { style: { ...S.chip, background: 'var(--dsw-alias-bg-base)', fontSize: '10px' } }, PARTITION_LABEL[c.partition] || c.partition),
                  h('span', { style: metaText }, `${c.files} 文件 · ${c.mb} MB · ${c.reason === 'structure' ? M('结构特征', 'structure') : M('大目录', 'many files')}`),
                  ...decideBtns(c.slot),
                )
              )
            )
          : null,

        // 主动探测结果（本机侧）
        probe ? h('div', { style: group },
          h('div', { style: subHead }, h('span', { style: dot('var(--dsw-alias-state-warn-primary)') }), M('本机探测结果', 'Local probe'),
            h('span', { style: S.footnote, fontWeight: 400 },
              probe.enabled
                ? M(`（${probe.candidates.length} 个待决策 · 扫描 ${probe.scannedCount} 目录）`, `(${probe.candidates.length} undecided · ${probe.scannedCount} dirs)`)
                : M('（分包已关闭，候选不生效）', '(bundling off — candidates inactive)'))),
          probe.candidates.length
            ? probe.candidates.map((c, i) =>
                h('div', { key: 'p' + i, style: row },
                  h('span', { style: slotName }, c.slot),
                  h('span', { style: { ...S.chip, background: 'var(--dsw-alias-bg-base)', fontSize: '10px' } }, PARTITION_LABEL[c.partition] || c.partition),
                  h('span', { style: metaText }, `${c.files} 文件 · ${REASON_LABEL[c.reason] || c.reason}`),
                  ...decideBtns(c.key),
                )
              )
            : h('div', { style: S.footnote }, M('本机没有待决策的大目录。', 'No undecided big dirs on this machine.')),

          // 0.4.50：已决定（含撤销）默认收起，点标题行才展开；无内容时整块不渲染。
          decided.length
            ? h('div', { style: { ...group, marginTop: '4px' } },
                h('div', {
                  style: { ...subHead, cursor: 'pointer' },
                  title: decidedOpen ? M('点击收起已决定明细', 'Click to collapse decided list') : M('点击展开已决定明细', 'Click to expand decided list'),
                  onClick: () => setDecidedOpen((v) => !v),
                },
                  h('span', {
                    style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
                  }, decidedOpen ? '▾' : '▸'),
                  h('span', { style: dot('var(--dsw-alias-label-tertiary)') }), M('已决定', 'Decided'),
                  h('span', { style: S.footnote, fontWeight: 400 }, `(${decided.length})`),
                  h('span', { style: { ...S.footnote, fontWeight: 400, marginLeft: 'auto' } }, M('（不再参与探测）', '(excluded from probe)')),
                ),
                decidedOpen
                  ? decided.map((c, i) =>
                      h('div', { key: 'd' + i, style: row },
                        h('span', { style: slotName }, c.slot),
                        h('span', { style: { ...S.chip, fontSize: '10px', background: c.decision === 'include' ? 'var(--dsw-alias-state-success-tertiary)' : 'var(--dsw-alias-bg-base)' } }, c.decision === 'include' ? M('走分包', 'Bundle') : M('不走分包', 'Skip')),
                        h('button', { key: 'u', type: 'button', style: { ...miniBtn, marginLeft: 'auto' }, disabled: Boolean(busy), onClick: () => decide(c.key, 'remove') }, M('撤销', 'Undo')),
                      )
                    )
                  : null,
              )
            : null,
        ) : null,
      )
    }

    function AutoCard(props) {
      const auto = (props.data && props.data.auto) || {}
      const repo = (props.data && props.data.repo) || {}
      // 门禁由后端算（repo.pushAllowed / pullAllowed）；这里只管有没有路径、按钮要不要强调
      const pushAllowed = repo.pushAllowed === true
      const canPullNow = repo.pullAllowed === true
      // 两边都空：这次推送就是「初始化推送」，按钮换个说法，别让人以为在推一个已有仓库
      const initMode = repo.mode === 'await-init'
      const drift = auto.drift || null
      const [busy, setBusy] = react.useState('')
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')

      const save = async (patch) => {
        setBusy('save'); setErr(''); setMsg('')
        try {
          await callSettings(patch)
          setMsg(M('已保存', 'Saved'))
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }

      const act = async (action, extra) => {
        setBusy(action); setErr(''); setMsg('')
        try {
          // 0.4.19：统一走 callAuto（带 JSON 解析守卫），旧裸 fetch 遇坏响应把 SyntaxError 原样抛进 UI
          const body = await callAuto({ action, ...(extra || {}) })
          if (action === 'check') {
            const d = body.drift
            setMsg(d
              ? M(`云端：落后 ${d.behind} 个提交，领先 ${d.ahead} 个提交`, `Cloud: ${d.behind} commit(s) behind, ${d.ahead} ahead`)
              : (body.error || M('读不到远端', 'Cannot read the remote')))
          } else {
            setMsg(body.closeRequested
              ? M('已排队：客户端马上关闭，退出后执行；拉取完成后按设置自动重开', 'Queued: the client closes now and the sync runs after exit; it relaunches per your settings when pulling finishes')
              : M('已排队：退出 DSH 后自动执行', 'Queued: runs automatically after DSH exits'))
          }
          if (typeof props.onSaved === 'function') props.onSaved()
        } catch (e) { setErr(String((e && e.message) || e)) } finally { setBusy('') }
      }

      const sw = (patchKey, stateKey, label, hintText) => {
        // 设置接口的字段名是 autoPull / autoPush，体检返回的是 auto.pull / auto.push，别拿混。
        const on = auto[stateKey] === true
        return h('div', {
          style: {
            display: 'flex', flexDirection: 'column', gap: '2px', padding: '7px 0',
            borderTop: '1px solid var(--dsw-alias-border-l1)',
          },
        },
        h('label', {
          style: {
            display: 'flex', alignItems: 'center', gap: '8px', cursor: busy ? 'default' : 'pointer',
            fontSize: '12.5px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)',
          },
        },
        h('input', {
          type: 'checkbox', checked: on, disabled: Boolean(busy),
          onChange: (e) => save({ [patchKey]: e.target.checked }),
        }),
        h('span', null, label),
        h('span', {
          style: {
            ...S.footnote, marginLeft: 'auto',
            color: on ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)',
          },
        }, on ? M('已开启', 'On') : M('已关闭', 'Off')),
        ),
        h('div', { style: { ...S.footnote, paddingLeft: '22px' } }, hintText),
        )
      }

      const pending = auto.pending
      // 后台调度拿不到请求语言，宿主把原因中英各存一份，这里按当前界面语言挑
      const pendingReason = pending ? (langIsZh() ? (pending.reasonZh || pending.reason) : (pending.reasonEn || pending.reason)) : ''
      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('自动同步', 'Auto sync')),
          h('div', { style: { ...S.footnote, flex: 1 } }, M('默认关闭；不开就是纯手动', 'Off by default — leaving them off keeps it manual')),
        ),
        sw('autoPull', 'pull', M('启动时自动拉取', 'Pull on startup'),
          M('云端有新提交 → 弹确认 → 退出后拉取，失败自动还原',
            'New commits upstream → confirm → pull after exit; failures roll back to the previous config')),
        sw('autoPush', 'push', M('退出时自动推送', 'Push on exit'),
          M('有改动 / 新资料 / 未推送提交 → 每 2 分钟复查，退出后推送',
            'Changes / new data / unpushed commits → re-checked every 2 min, pushed after exit')),
        pending
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            M(
              `已排队：退出后${pending.mode === 'pull' ? '拉取' + (pending.restart ? '并重启客户端' : '') : '推送'}`
              + `（${new Date(pending.at).toLocaleTimeString(localeNow(), { hour12: false })}`
              + `${pendingReason ? M(`，原因：${pendingReason}`, `, reason: ${pendingReason}`) : ''}）`,
              `Queued: ${pending.mode === 'pull' ? 'pull' + (pending.restart ? ' and relaunch the client' : '') : 'push'} after exit `
              + `(${new Date(pending.at).toLocaleTimeString(localeNow(), { hour12: false })}`
              + `${pendingReason ? `, reason: ${pendingReason}` : ''})`,
            ))
          : null,
        !auto.script
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            M('找不到 post-exit.ps1：自动同步排不了队，重装插件即可',
              'post-exit.ps1 is missing from both the plugin and the repo, so auto sync cannot queue — reinstall the plugin (the current package ships runtime/)'))
          : null,
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            style: canPullNow ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
            disabled: Boolean(busy) || !canPullNow,
            // 文案分叉是刻意的，与设置页摘要行不同：本卡的推送按钮在 initMode 下会切成「初始化推送」，
            // 所以这里指引写「先初始化推送」与按钮实际标签一致；摘要行按钮固定「立即推送」，两处场景不同，保留各自口径。
            title: canPullNow ? '' : M('云端还是空的：没有内容可拉，先「初始化推送」', 'The cloud is still empty — nothing to pull, initialize push first'),
            onClick: () => act('pull-now'),
          }, M('立即拉取（会关闭 DSH）', 'Pull now (closes DSH)')),
          h('button', {
            type: 'button',
            style: pushAllowed ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
            disabled: Boolean(busy) || !pushAllowed,
            title: pushAllowed ? '' : M('云端已有内容：本机还是空的，先拉取', 'The cloud already has content — pull first'),
            onClick: () => act('push-now'),
          }, initMode
            ? M('初始化推送（会关闭 DSH）', 'Initialize push (closes DSH)')
            : M('立即推送（会关闭 DSH）', 'Push now (closes DSH)')),
          pending ? h('button', { type: 'button', style: S.btn, disabled: Boolean(busy), onClick: () => act('cancel') }, M('取消排队', 'Cancel queue')) : null,
        ),
        initMode
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            M(
              '本机仓库和云端仓库都还是空的：点「初始化推送」会把本机配置当作仓库的初始内容推上去（自动 git init + 写仓库骨架 + capture + 提交 + 推送）。这时没有东西可拉，拉取按钮是灰的。',
              'Both the local repo and the cloud are empty: Initialize push uploads this machine\'s config as the repo\'s initial content (git init + repo skeleton + capture + commit + push). There is nothing to pull yet, so Pull stays disabled.',
            ))
          : null,
        (!pushAllowed || !canPullNow)
          ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
            !pushAllowed && !initMode
              ? (repo.empty || repo.remoteEmpty === false
                ? M(
                  '本机仓库还是空目录、云端已有内容：先「立即拉取」把云端仓库拉下来，之后才能推送。',
                  'The local repo is empty while the cloud has content: run Pull first; push unlocks after that.',
                )
                : M(
                  '本机仓库不可用：先在「本机仓库」卡里设好路径，才能推送。',
                  'The local repo is unusable: set the path in the Local repo card before pushing.',
                ))
              : null)
          : null,
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, err) : null,
        noticesBlock(auto.lastResult && auto.lastResult.notices),
      )
    }

    /**
     * 未同步文件常驻区块：只在上次同步确实有文件没同步成时出现。
     * 用常驻而不是 toast，是因为「跳过一个大文件」不会造成失败提示，
     * 只弹一次 5 秒等于没告诉人；面板这块一直挂着，直到下一次同步清掉。
     */
    function noticesBlock(notices) {
      if (!notices || !notices.total) return null
      const kindLabel = (k) => ({
        'plugin-missing': M('插件没装', 'Plugin missing'),
        'context-state': M('缺压缩状态', 'No compaction state'),
        'too-large': M('超过单文件上限', 'Over size cap'),
        history: M('历史里的超限文件', 'Oversized in history'),
        failed: M('失败', 'Failed'),
        skipped: M('跳过', 'Skipped'),
        landing: M('落地检查', 'Landing check'),
        'in-app-root': M('在安装目录里（升级会清空）', 'Inside install dir (wiped on upgrade)'),
        'outside-roots': M('不在数据根下', 'Outside data root'),
        'workspace-unavailable': M('工作区落点不可用', 'Workspace path unavailable'),
      }[k] || k)
      const rows = (notices.items || []).map((it, i) => h('div', {
        key: `notice-${i}`,
        style: { display: 'flex', gap: '6px', alignItems: 'baseline', fontSize: '11.5px', lineHeight: '18px' },
      },
      h('span', { style: { color: 'var(--dsw-alias-state-warn-primary)', whiteSpace: 'nowrap' } }, `[${kindLabel(it.kind)}]`),
      h('span', { style: { wordBreak: 'break-all', color: 'var(--dsw-alias-label-primary)' } }, it.path),
      it.bytes ? h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' } }, `${(it.bytes / 1048576).toFixed(1)} MB`) : null,
      ))
      const parts = []
      if (notices.byKind) {
        if (notices.byKind['too-large']) parts.push(M(`${notices.byKind['too-large']} 个超过单文件上限`, `${notices.byKind['too-large']} over the size cap`))
        if (notices.byKind.history) parts.push(M(`${notices.byKind.history} 个在历史提交里`, `${notices.byKind.history} already in history`))
        if (notices.byKind.failed) parts.push(M(`${notices.byKind.failed} 个失败`, `${notices.byKind.failed} failed`))
        if (notices.byKind.skipped) parts.push(M(`${notices.byKind.skipped} 个被跳过`, `${notices.byKind.skipped} skipped`))
        if (notices.byKind['plugin-missing']) parts.push(M(`${notices.byKind['plugin-missing']} 个插件没装`, `${notices.byKind['plugin-missing']} plugin(s) missing`))
        if (notices.byKind['context-state']) parts.push(M(`${notices.byKind['context-state']} 个会话缺压缩状态`, `${notices.byKind['context-state']} session(s) without compaction state`))
        // 0.4.27：landing（落地自检）也要进括注，否则标题只显示「上次同步有 1 项没处理完」，
        // 读者不知道是哪一类，明细里的「[落地检查]」标签显得凭空出现。
        if (notices.byKind.landing) parts.push(M(`${notices.byKind.landing} 项落地自检未通过`, `${notices.byKind.landing} landing check(s) failed`))
        // 0.5.03：存储类提示（安装目录内/不在数据根/落点不可用）也要进括注
        if (notices.byKind['in-app-root']) parts.push(M(`${notices.byKind['in-app-root']} 项在安装目录内`, `${notices.byKind['in-app-root']} inside install dir`))
        if (notices.byKind['outside-roots']) parts.push(M(`${notices.byKind['outside-roots']} 项不在数据根下`, `${notices.byKind['outside-roots']} outside data root`))
        if (notices.byKind['workspace-unavailable']) parts.push(M(`${notices.byKind['workspace-unavailable']} 项工作区落点不可用`, `${notices.byKind['workspace-unavailable']} unavailable workspace path(s)`))
      }
      return h('div', {
        style: {
          marginTop: '6px', padding: '8px 10px', borderRadius: '6px',
          border: '1px solid var(--dsw-alias-state-warn-primary)',
          background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent)',
        },
      },
      // 标题按「实际是哪类问题」说人话：插件没装/缺压缩状态不是「文件没同步」，
      // 混在一起会让人以为磁盘上少了东西。
      (() => {
        const fileish = (notices.byKind && (notices.byKind['too-large'] || notices.byKind.history || notices.byKind.failed || notices.byKind.skipped)) || 0
        const pluginN = (notices.byKind && notices.byKind['plugin-missing']) || 0
        const stateN = (notices.byKind && notices.byKind['context-state']) || 0
        // 0.4.27：落地自检单独计一类，标题据此说人话（别把「cwd 占位符残留」说成「文件没进仓库」）
        const landingN = (notices.byKind && notices.byKind.landing) || 0
        const headline = fileish
          ? M(`上次同步有 ${notices.total} 项没处理完${parts.length ? `（${parts.join('、')}）` : ''}`,
              `Last sync left ${notices.total} item(s) unresolved${parts.length ? ` (${parts.join(', ')})` : ''}`)
          : (pluginN || stateN || landingN)
            ? M(`上次同步后有 ${notices.total} 项需要处理${parts.length ? `（${parts.join('、')}）` : ''}`,
                `After the last sync ${notices.total} item(s) need attention${parts.length ? ` (${parts.join(', ')})` : ''}`)
            : M(`上次同步有 ${notices.total} 项没处理完`, `Last sync left ${notices.total} item(s) unresolved`)
        return h('div', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary)' } }, headline)
      })(),
      h('div', { style: { ...S.footnote, marginTop: '3px' } },
        M('文件类的仍在本机磁盘上，只是没进仓库；插件类要先装好再拉一次。',
          'File items are still on this machine, just not in the repo; the next sync re-checks them. Plugin items need an install here first, then pull again.')),
      (notices.byKind && notices.byKind['plugin-missing'])
        ? h('div', { style: { ...S.footnote, marginTop: '3px', color: 'var(--dsw-alias-state-warn-primary)' } },
          M('插件没装：拉取不装依赖。先在 profile 目录执行 pnpm install（或去掉 -SkipInstall 重跑 apply.ps1），装好后再拉一次。',
            'Missing plugins: pulling only restores config, it does not install dependencies. Run pnpm install in the profile dir first (or re-run apply.ps1 without -SkipInstall), then pull again.'))
        : null,
      (notices.byKind && notices.byKind['context-state'])
        ? h('div', { style: { ...S.footnote, marginTop: '3px', color: 'var(--dsw-alias-state-warn-primary)' } },
          M('会话缺压缩状态：这些会话在本机可能报上下文超长。在主力机重新推送一次（会带上压缩状态），或设 BILLION_CONTEXT_PLUGIN=0 让原生压缩兜底。',
            'Missing compaction state: billion-context blocks were not synced, so those sessions may hit a context-overflow error here. Push again from the main machine, or set BILLION_CONTEXT_PLUGIN=0 here to fall back to DSH native compaction.'))
        : null,
      h('div', { style: { marginTop: '4px' } }, rows),
      notices.truncated
        ? h('div', { style: { ...S.footnote, marginTop: '3px' } },
          M(`只列前 ${rows.length} 个，完整清单：~/.dsh/sync-notices.json`,
            `Showing the first ${rows.length}; full list: ~/.dsh/sync-notices.json`))
        : null,
      notices.byKind && notices.byKind.history
        ? h('div', { style: { ...S.footnote, marginTop: '4px', color: 'var(--dsw-alias-state-warn-primary)' } },
          M('历史里的超限文件会让整次推送被拒收：换一份新仓库（本卡「初始化推送」），或用 git filter-repo 清史。',
            'Oversized files already in history make the whole push get rejected: point at a fresh empty repo (Initialize push here), or rewrite history with git filter-repo.'))
        : null,
      )
    }

    /**
     * 版本回退首次展示条数：保证弹窗一屏放得下、首次加载不出纵向滚动条。
     * 弹窗 max-height = 85vh、overflow:auto；宽度固定 min(620, 视口-48)，内边距各 18。
     * 弹窗里的固定开销（页头 51 + 内边距 36 + 更新卡 ~230 + 分隔标题 ~49 + 回退区说明/按钮/备注 ~200）
     * 约 560px 与版本条数无关，必须先扣掉；剩下的高度才能放卡片网格。
     * 卡片高 78 + 间距 8 = 86px/行，列宽 190 + 8 = 198px/列。
     * 取 列数 × 能放下的行数，夹在 2–12；拿不到 window（SSR/自检）时退回 4。
     * 宁可少显示一两张——「加载更多」随时能补，一进来就出滚动条才是问题。
     */
    function rbInitialCount() {
      try {
        const w = Number(window.innerWidth) || 1200
        const ht = Number(window.innerHeight) || 800
        const modalW = Math.min(620, w - 48) - 36
        const cols = Math.max(1, Math.floor((modalW + 8) / (190 + 8)))
        const avail = Math.max(0, ht * 0.85 - 575)
        const rows = Math.max(1, Math.floor(avail / 86))
        return Math.max(2, Math.min(12, cols * rows))
      } catch { return 4 }
    }

    /**
     * 版本说明字典（取自 GitHub Releases，随插件内置，中英双语）。
     * npm packument 的 description 每版相同、market-index 只有版本号，真正能解释
     * "这版改了什么"的只有发布说明。未收录的版本统一显示"历史版本"，不会误导。
     * 升级说明与版本回退共用这一份，保证两处口径一致。
     */
    const VERSION_NOTES = {
      '0.4.84': ['静态大目录分包默认关闭（显式 opt-in），runtime 白名单退役', 'Bundle packing now opt-in; legacy runtime whitelist retired'],
      '0.4.83': ['修复推送被拒时面板没有任何选择展示', 'Fix: no resolution options shown when push is rejected'],
      '0.4.67': ['修复路径归一化正则吞掉 JSON 合法转义反斜杠', 'Fix path regex eating valid JSON escapes'],
      '0.4.66': ['同步冲突卡：分支分叉一键 rebase / reset', 'Conflict card: one-click rebase / reset on divergence'],
      '0.4.65': ['快照提示改为固定浮层并显示缓存时刻', 'Snapshot toast becomes fixed overlay with cache time'],
      '0.4.64': ['面板加载提速：localStorage 快照秒显', 'Faster panel: instant localStorage snapshot'],
      '0.4.63': ['修复推送徽标误报 + 推送失败后清史开关 + 内容大小显示', 'Fix push badge false alarm + cleanup-on-failure toggle + size display'],
      '0.4.62': ['修复被独占文件导致 tar 中断', 'Fix tar abort on exclusively locked files'],
      '0.4.61': ['修复四个 GitHub issue', 'Fix four GitHub issues'],
      '0.4.60': ['会话语义指纹修复推送后徽标误报', 'Session semantic fingerprint fixes badge false alarm'],
      '0.4.59': ['低频修复卡收进「修复与健康」弹窗', 'Low-frequency repair cards into one dialog'],
      '0.4.58': ['技能进化「原文件缺失」黄条自动降级', 'Skill evolution missing-source warning auto-degrade'],
      '0.4.57': ['记忆台账防扩散 + 后台会话隐藏跨机同步', 'Memory ledger guard + background session hide sync'],
      '0.4.56': ['会话 ID 重复检测/备份隔离 + 采集去重', 'Session ID duplicate detection & capture dedup'],
      '0.4.55': ['pull 落地核对提速 + 插件 API 运行时探测', 'Faster pull verification + plugin API probing'],
      '0.4.54': ['修复跨机构建/工作区 JSON 加载失败', 'Fix cross-machine config JSON load failure'],
      '0.4.53': ['restore 校验上限 + 骨架自检', 'Restore verify cap + skeleton check'],
      '0.4.52': ['会话日志护栏备份落点移出仓库', 'Session-log guard backup moved out of repo'],
      '0.4.51': ['连接器账号凭据跨机同步', 'Connector account credentials sync'],
      '0.4.50': ['分包卡片信息降噪', 'Bundle card decluttering'],
      '0.4.49': ['分包卡片优化 + 主动探测加开关', 'Bundle card UX + probe toggle'],
      '0.4.48': ['分包目录用户自选并与高级开关联动', 'User-picked bundle dirs + toggle linkage'],
      '0.4.47': ['分包卡片新增主动探测', 'Bundle card active probing'],
      '0.4.46': ['静态大目录分包泛化到所有分区', 'Large-dir bundling across all partitions'],
      '0.4.45': ['修复 bundle 重打包字符串格式化崩溃', 'Fix bundle repack format-string crash'],
      '0.4.44': ['中文路径打包修复重发', 'Chinese-path packaging fix re-release'],
      '0.4.43': ['修复中文路径导致推送失败', 'Fix push failure on Chinese paths'],
      '0.4.42': ['面板状态加载提速', 'Faster panel status loading'],
      '0.4.41': ['修复跨机会话隐藏状态不一致', 'Fix cross-machine session-hide mismatch'],
      '0.4.40': ['静态大目录分包 + 推送哈希提速', 'Large-dir bundling + faster push hashing'],
      '0.4.39': ['页头工具栏纵向三块布局', 'Header toolbar three-row layout'],
      '0.4.38': ['更新说明增加跨版本展示', 'Cross-version update notes'],
      '0.4.37': ['本机路径弹窗化 + 弹窗去掉卡片特效', 'Local paths dialog + card effects removed'],
      '0.4.36': ['插件更新说明排版（列表分行）', 'Readable update notes (list layout)'],
      '0.4.35': ['顶部一体化工具栏 + 版本回退交互重做', 'Header toolbar + version rollback rework'],
      '0.4.34': ['修复拉取后 runtime memories.json 损坏、技能管理空白', 'Fix corrupted runtime memories.json & blank skills after pull'],
      '0.4.33': ['修复拉取 0.4.32 后 apply 崩溃自动回滚', 'Fix apply crash & auto-rollback after pulling 0.4.32'],
      '0.4.32': ['移除路径提示清单 + 大文件快筛提速', 'Drop path-hint list, faster large-file screening'],
      '0.4.31': ['通用插件开关 + dataDir 发现 + 防爆破', 'Generic plugin toggles, dataDir discovery & guard'],
      '0.4.30': ['mnemon 同步防爆破 + 4 个细粒度开关', 'mnemon sync hardening + 4 fine-grained toggles'],
      '0.4.29': ['新增插件版本回退 + 分类跳转条固定', 'Version rollback + sticky section tabs'],
      '0.4.28': ['长路径不再打死整轮同步', 'Long paths no longer abort the whole sync'],
      '0.4.27': ['修复跨机同步三处缺陷（版本回退/明细/落地误报）', 'Fix three cross-machine sync defects'],
      '0.4.26': ['面板视觉重构，纯样式零功能改动', 'Panel visual redesign, style only'],
      '0.4.25': ['移除 prepare，统一退出后执行', 'Drop prepare, unify post-exit execution'],
      '0.4.24': ['Windows-MCP 版本状态 + MCP 连接器补全', 'Windows-MCP version state & MCP connectors'],
      '0.4.23': ['修复多出 MnemonSkills/未命名会话', 'Fix stray MnemonSkills / unnamed sessions'],
      '0.4.22': ['修复幽灵 default-workspace 条目', 'Fix ghost default-workspace entries'],
      '0.4.21': ['修复更新安装失败（兼容两种包结构）', 'Fix update install (two package layouts)'],
      '0.4.20': ['拉取崩溃修复', 'Fix pull crash'],
      '0.4.19': ['契约单向采纳 + 落地链路加固', 'One-way contract adoption & landing hardening'],
      '0.4.18': ['修复拉取前置检查过严', 'Relax over-strict pull precheck'],
      '0.4.17': ['拉取落地加固，工作区/会话纳入必需组', 'Pull landing hardening'],
      '0.4.16': ['修复跨机拉取后 bundle 解析失败', 'Fix bundle resolution after cross-machine pull'],
      '0.4.15': ['MCP 连接器同步修复', 'MCP connector sync fix'],
    }
    const noteOf = (ver, cloudNote, full) => {
      const pair = VERSION_NOTES[String(ver || '')]
      // full=true 时返回未截断全文（悬浮层用）；默认返回短摘要（列表/跨版本行用）。
      // 云端 note 现在带 fullZh/fullEn（GitHub release 正文全文），短摘要仍是 40 字概括。
      if (full) {
        if (langIsZh()) {
          const f = cloudNote && cloudNote.fullZh
          if (f && f !== '历史版本') return f
          return noteOf(ver, cloudNote, false)
        }
        const f = cloudNote && cloudNote.fullEn
        if (f && !/^See release notes/i.test(f)) return f
        return noteOf(ver, cloudNote, false)
      }
      // 中文优先用云端实时概括（更详细），英文云端多为占位符则回退本地字典
      if (langIsZh()) {
        if (cloudNote && cloudNote.zh && cloudNote.zh !== '历史版本') return cloudNote.zh
        return pair ? pair[0] : M('历史版本', 'Historical version')
      }
      if (cloudNote && cloudNote.en && !/^See release notes/i.test(cloudNote.en)) return cloudNote.en
      return pair ? pair[1] : M('Historical version', '历史版本')
    }
    // 版本说明悬浮全文：原生 title 在 overflow:auto 弹窗里显示不全，改挂独立 fixed 层到 body。
    let noteTipEl = null
    let noteTipTimer = null
    const hideNoteTipNow = () => {
      if (noteTipEl && noteTipEl.parentNode) noteTipEl.parentNode.removeChild(noteTipEl)
      noteTipEl = null
    }
    const hideNoteTip = () => {
      // 延迟隐藏：给鼠标从卡片移到浮层留出时间，浮层 mouseenter 会取消定时
      if (noteTipTimer) clearTimeout(noteTipTimer)
      noteTipTimer = setTimeout(() => { noteTipTimer = null; hideNoteTipNow() }, 180)
    }
    const keepNoteTip = () => { if (noteTipTimer) { clearTimeout(noteTipTimer); noteTipTimer = null } }
    const showNoteTip = (text, target) => {
      keepNoteTip(); hideNoteTipNow()
      if (!text || !target || typeof document === 'undefined') return
      const tip = document.createElement('div')
      tip.className = 'cs-tb-rb-note-tip'
      tip.textContent = text
      // 原生 DOM 元素必须用小写事件名 + addEventListener；驼峰 onMouseEnter 只是普通属性，浏览器不识别。
      tip.addEventListener('mouseenter', keepNoteTip)
      tip.addEventListener('mouseleave', hideNoteTip)
      document.body.appendChild(tip)
      const r = target.getBoundingClientRect()
      const w = tip.offsetWidth, hh = tip.offsetHeight
      let left = r.left, top = r.bottom + 6
      if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8
      if (left < 8) left = 8
      if (top + hh > window.innerHeight - 8) top = Math.max(8, r.top - hh - 6)
      tip.style.left = left + 'px'
      tip.style.top = top + 'px'
      noteTipEl = tip
    }
    // 版本号比较：按数字段逐位比，返回 1 / 0 / -1。用于列出 (current, target] 区间的版本。
    function verCmp(a, b) {
      const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0)
      const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0)
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0, y = pb[i] || 0
        if (x !== y) return x > y ? 1 : -1
      }
      return 0
    }

    function ConfigSyncPanel() {
      const [checking, setChecking] = react.useState(false)
      const [toast, setToast] = react.useState('')
      const [upd, setUpd] = react.useState(null)
      const [updBusy, setUpdBusy] = react.useState(false)
      // 「插件更新」卡里的配置编辑态：清单地址 + 只读令牌都放这一张卡，不散到云端仓库那去
      const [updEdit, setUpdEdit] = react.useState(false)
      const [updManifest, setUpdManifest] = react.useState('')
      const [updToken, setUpdToken] = react.useState('')
      const [updMsg, setUpdMsg] = react.useState('')
      const [updErr, setUpdErr] = react.useState('')
      // 0.4.29 版本回退：可回退版本列表按需拉（点「版本回退」才去读 npm 清单，
      // 面板每次打开都拉一遍会白等一次网络），选中项与确认框各自一份状态。
      const [rbOpen, setRbOpen] = react.useState(false)
      const [rbList, setRbList] = react.useState(null)
      const [rbPick, setRbPick] = react.useState('')
      const [rbVisible, setRbVisible] = react.useState(rbInitialCount)
      const [rbBusy, setRbBusy] = react.useState(false)
      const [rbMsg, setRbMsg] = react.useState('')
      const [rbErr, setRbErr] = react.useState('')
      // 「本机路径」改成弹窗展示：入口是页头工具栏的文件夹图标，点开才渲染 RootsCard。
      // 告警（根外路径 / 被覆盖的配置）仍让图标变橙提醒；待确认路径不算告警。
      const [showRoots, setShowRoots] = react.useState(false)
      // 高级开关改成弹窗：入口固定在页头右上角，滚动时始终在；点开才占屏幕。
      // 几十项开关铺在页面里会把整页拉长三倍，而它属于「一年改一次」的设置。
      const [showToggles, setShowToggles] = react.useState(false)
      // 页头一体化工具栏：自动同步开关/按钮的忙碌态；插件更新弹窗的展开态
      const [tbBusy, setTbBusy] = react.useState('')
      const [showUpdate, setShowUpdate] = react.useState(false)
      // 0.4.59：「同步后加载失败修复」「会话重复与工作区健康」收进页头扳手弹窗，不再平铺概览。
      const [showRepair, setShowRepair] = react.useState(false)
      // 待办明细展开态：按分组 id 记，点分组标题即展开/收起该组的具体名称（会话记录名 / 本机 profile 文件）
      const [pendingOpen, setPendingOpen] = react.useState({})
      // 待办卡总开关：默认展开，让具体会话记录名 / 本机 profile 一进来就可见
      const [pendingDetailOpen, setPendingDetailOpen] = react.useState(true)
      // 顶部跳转按钮的当前位置高亮：跟随滚动区里最靠上的可见分区
      const [activeSection, setActiveSection] = react.useState('overview')
      const bodyRef = react.useRef(null)
      // 定时器放 ref 里：数据每刷新一次 effect 就会重跑，若在 effect 里 return 清理函数，
      // 会把还没到点的"5 秒后消失"定时器一起清掉，提示就一直挂在屏幕上。
      const toastTimer = react.useRef(null)
      const { data, err, busy, stale, snapTime, refresh } = useSync()
      const summary = summarize(data)

      // 版本说明浮层挂在 document.body，生命周期独立于本组件；面板卸载/弹窗关闭时兜底清理，避免残留。
      react.useEffect(() => () => {
        if (noteTipTimer) { clearTimeout(noteTipTimer); noteTipTimer = null }
        hideNoteTipNow()
      }, [])

      // 插件版本：打开面板查一次，之后每 30 分钟复查（服务端自己也缓存，网络开销≈0）。
      // 老版本机器就是靠这一条知道云端发了新版本。
      react.useEffect(() => {
        let alive = true
        const run = async () => {
          try {
            const u = await callUpdate()
            if (alive) setUpd(u)
          } catch (e) {
            if (alive) setUpd({ ok: false, error: String((e && e.message) || e), checkedAt: Date.now() })
          }
        }
        run()
        const timer = setInterval(run, 30 * 60 * 1000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      // 滚动时找出最靠近滚动区顶部的分区，作为顶部跳转按钮的高亮目标。
      // 分区是动态的（冲突/本机路径卡可能不渲染），所以直接查 DOM 而不是维护一份 id 表。
      react.useEffect(() => {
        const body = bodyRef.current
        if (!body) return
        let raf = 0
        const update = () => {
          raf = 0
          const top = body.getBoundingClientRect().top
          const nodes = body.querySelectorAll('[id^="sync-section-"]')
          let current = ''
          for (const el of nodes) {
            if (el.getBoundingClientRect().top - top <= 28) current = el.id.slice('sync-section-'.length)
            else break
          }
          if (current) setActiveSection((prev) => (prev === current ? prev : current))
        }
        const onScroll = () => { if (!raf) raf = requestAnimationFrame(update) }
        body.addEventListener('scroll', onScroll, { passive: true })
        const t = setTimeout(update, 0) // 数据变化、DOM 重排后再算一次
        return () => { body.removeEventListener('scroll', onScroll); if (raf) cancelAnimationFrame(raf); clearTimeout(t) }
      }, [data])

      const showToast = (text) => {
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 5000)
      }
      // ===== 页头一体化工具栏：接真实 API，不是演示用假按钮 =======
      const tbSvg = {
        paths: h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, style: { width: '18px', height: '18px', flexShrink: 0, display: 'block' } }, h('path', { d: 'M21 10V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V10z' }), h('path', { d: 'M3 10h18' })),
        refresh: h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, style: { width: '18px', height: '18px', flexShrink: 0, display: 'block' } }, h('path', { d: 'M23 4v6h-6' }), h('path', { d: 'M1 20v-6h6' }), h('path', { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' })),
        gear: h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, style: { width: '18px', height: '18px', flexShrink: 0, display: 'block' } }, h('circle', { cx: 12, cy: 12, r: 3 }), h('path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 1 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z' })),
        down: h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, style: { width: '18px', height: '18px', flexShrink: 0, display: 'block' } }, h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }), h('polyline', { points: '7 10 12 15 17 10' }), h('line', { x1: 12, y1: 15, x2: 12, y2: 3 })),
        up: h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, style: { width: '18px', height: '18px', flexShrink: 0, display: 'block' } }, h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }), h('polyline', { points: '17 8 12 3 7 8' }), h('line', { x1: 12, y1: 3, x2: 12, y2: 15 })),
        // 0.4.59：扳手——收纳「同步后加载失败修复」「会话重复与工作区健康」两张低频修复卡。
        wrench: h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', style: { width: '18px', height: '18px', flexShrink: 0, display: 'block' } }, h('path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' })),
      }
      const tbAuto = (data && data.auto) || {}
      const tbRepo = (data && data.repo) || {}
      // 插件更新按钮状态：与 updCard 用的是同一份 upd 数据，保持口径一致。
      //   update  = 有新版本（品牌高亮 + 橙色呼吸点）
      //   pending = 已下载待安装 / 已安装待重启（蓝色点 + 蓝色描边）
      //   ok      = 已是最新（普通图标 + 绿点）
      //   error   = 检查失败（红点）
      //   idle    = 检查中/未检查（灰点，不加 class）
      const updState = !upd ? 'idle'
        : ((upd.restartRequired || (upd.prepared && upd.prepared.ready)) ? 'pending'
          : (upd.hasUpdate === true ? 'update'
            : (upd.ok === false ? 'error' : (upd.checkedAt ? 'ok' : 'idle'))))
      const updRemoteVer = (upd && upd.remote && upd.remote.version) || ''
      const updTip = updState === 'update' ? M('有新版本 ' + updRemoteVer, 'New version ' + updRemoteVer)
        : (updState === 'pending' ? M('已下载/安装，待重启生效', 'Downloaded/installed, restart to apply')
          : (updState === 'ok' ? M('已是最新版本', 'Up to date')
            : (updState === 'error' ? M('检查更新失败', 'Update check failed') : M('插件更新', 'Plugin update'))))
      const tbSave = async (key, val) => {
        setTbBusy(key)
        try {
          await callSettings({ [key]: val })
          showToast(val ? M('已开启', 'On') : M('已关闭', 'Off'))
          if (typeof refresh === 'function') refresh()
        } catch (e) { showToast(M('保存失败：', 'Save failed: ') + String((e && e.message) || e)) }
        finally { setTbBusy('') }
      }
      const tbAct = async (action) => {
        setTbBusy(action)
        try {
          const r = await callAuto({ action })
          showToast(action === 'cancel' ? M('已取消排队', 'Queue cancelled') : ((r && r.closeRequested) ? M('已排队：退出后执行', 'Queued: runs after exit') : M('已排队', 'Queued')))
          if (typeof refresh === 'function') refresh()
        } catch (e) { showToast(M('失败：', 'Failed: ') + String((e && e.message) || e)) }
        finally { setTbBusy('') }
      }

      // 「重新检测」按钮：必须给明确反馈。状态本就是最新时数据不会变，按钮只是闪一下
      // 「检测中…」就恢复，用户会以为点了没反应；这里成功/失败都弹一条 toast。
      const doRefresh = () => refresh((failure) => {
        if (failure) {
          showToast(M(`重新检测失败：${failure}`, `Re-check failed: ${failure}`))
        } else {
          // 时间格式三处不统一是刻意保留：toast 只需当前「时分秒」即时反馈，短格式更轻；
          // 概览指标用固定 M/D HH:mm 省版面，待办卡用 toLocaleString 出完整日期。三者可见格式不同，
          // 统一会改变用户看到的文案，按功能不变优先保持原样。
          const t = new Date().toLocaleTimeString()
          showToast(M(`已重新检测，数据已是最新（${t}）`, `Re-checked, data is up to date (${t})`))
        }
      })

      // 「下载更新」= 只下载，不动插件目录（宿主 action: prepare）：
      // 下到 <DshHome>\update-staging\ 并校验 sha256。插件文件一个字节都没改，
      // 所以宿主不会重建插件树，当前这个页面不会跳走。
      const downloadUpdate = async () => {
        setUpdBusy(true)
        setUpdMsg(M('正在下载更新包（不改动插件目录，页面不会跳走）…', 'Downloading the package (the plugin directory stays untouched)…'))
        try {
          const r = await callUpdate({ action: 'prepare' })
          setUpd(r)
          const v = (r && r.prepared && r.prepared.version) || (r && r.remote && r.remote.version) || ''
          const kb = Math.round(((r && r.prepared && r.prepared.size) || 0) / 1024)
          setUpdMsg(M(`已下载 ${v}${kb ? `（${kb} KB）` : ''}，点「重启并安装」生效`, `Downloaded ${v}${kb ? ` (${kb} KB)` : ''} — click "Restart & install" to apply`))
          showToast(M(`更新包已下载（${v}），点「重启并安装」生效`, `Update package downloaded (${v}) — click "Restart & install" to apply`))
        } catch (e) {
          const msg = String((e && e.message) || e)
          setUpdMsg(M('下载失败：', 'Download failed: ') + msg)
          showToast(M('下载失败：', 'Download failed: ') + msg)
        } finally {
          setUpdBusy(false)
        }
      }

      // 「重启并安装」= 退出 DSH，退出后的脚本用已下好的本地包覆盖安装，然后自动拉起新版本。
      // 覆盖发生在 DSH 退出之后，所以不会打断你正在看的页面；全程只需这一次重启。
      const restartAndInstall = async () => {
        setUpdBusy(true)
        setUpdMsg(M('DSH 即将退出，退出后安装并自动重启…', 'DSH will exit; the package is installed afterwards and DSH relaunches…'))
        try {
          await callUpdate({ action: 'install-restart' })
          showToast(M('DSH 即将退出并自动安装、重启…', 'DSH will exit, install, and relaunch…'))
        } catch (e) {
          const msg = String((e && e.message) || e)
          setUpdMsg(M('安装失败：', 'Install failed: ') + msg)
          showToast(M('安装失败：', 'Install failed: ') + msg)
          setUpdBusy(false)
        }
      }

      // 老路径遗留（install-live 装好了但没重启）：只重启，不装东西。
      // 这里保留 restartDsh：restartRequired 场景下包已经覆盖进插件目录，只缺一次重启；
      // 主路径 restartAndInstall 走 install-restart，会先检查 prepared 包并再次安装，和这个场景不等价。
      const restartDsh = async () => {
        setUpdBusy(true)
        try {
          await callUpdate({ action: 'restart' })
          showToast(M('DSH 即将退出并自动重启…', 'DSH will exit and relaunch…'))
        } catch (e) {
          showToast(M('重启失败：', 'Restart failed: ') + String((e && e.message) || e))
        } finally {
          setUpdBusy(false)
        }
      }

      const checkUpdateNow = async () => {
        setUpdBusy(true)
        try {
          setUpd(await callUpdate({ action: 'check' }))
        } catch (e) {
          setUpd({ ok: false, error: String((e && e.message) || e), checkedAt: Date.now() })
        } finally {
          setUpdBusy(false)
        }
      }

      /**
       * 版本回退（0.4.29）：
       *   第一步 loadRollback —— 读 npm 版本清单，只留「比当前旧 + 带 integrity」的版本；
       *   第二步 doRollback  —— 按选中的版本号下载（校验 integrity）→ 排队退出后降级安装 → 自动重启。
       *
       * 为什么不能直接复用「还原备份」里的插件快照：那份只能退到「本机曾经备份过的目录」，
       * 换台机器就没有历史；而 npm 上每个历史版本都带 tarball + integrity，按版本号退才通用。
       * 为什么下载在运行期做、安装留给退出后：和更新同一条理由 —— 运行中覆盖插件目录会让宿主
       * 重建插件树，用户正在看的这个面板会自己跳走。
       */
      const loadRollback = async () => {
        setRbBusy(true); setRbErr(''); setRbMsg('')
        try {
          const r = await callUpdate({ action: 'rollback-list' })
          setRbList(r || null)
          setRbVisible(rbInitialCount())
          if (r && r.ok) {
            const first = (r.versions && r.versions[0] && r.versions[0].version) || ''
            setRbPick((prev) => (prev && (r.versions || []).some((x) => x.version === prev) ? prev : first))
            if (!(r.versions || []).length) setRbErr(M('npm 上没有比当前更旧的可用版本', 'No older installable version exists on npm'))
          } else {
            setRbErr(String((r && r.error) || M('读不到版本清单', 'Cannot read the version list')))
          }
        } catch (e) {
          setRbErr(String((e && e.message) || e))
        } finally { setRbBusy(false) }
      }

      const toggleRollback = () => {
        const next = !rbOpen
        setRbOpen(next)
        if (next && !rbList) loadRollback()
      }

      const doRollback = async () => {
        if (!rbPick) return
        setRbBusy(true); setRbErr(''); setRbMsg('')
        try {
          // 第一步：只下载 + 校验（宿主 action: rollback-prepare）。插件目录一个字节都不动，
          // 所以这一步失败时页面还在、还能换个版本重试；把下载和退出绑在一起就没有第二次机会。
          setRbMsg(M(`正在下载 ${rbPick} 并校验 integrity…`, `Downloading ${rbPick} and verifying integrity…`))
          const prep = await callUpdate({ action: 'rollback-prepare', version: rbPick })
          const kb = Math.round(((prep && prep.prepared && prep.prepared.size) || 0) / 1024)
          setRbMsg(M(`已下载并校验 ${rbPick}${kb ? `（${kb} KB）` : ''}，正在排队退出后安装…`, `Downloaded and verified ${rbPick}${kb ? ` (${kb} KB)` : ''}; queueing the install after exit…`))
          // 第二步：排队「退出后安装」并请求关闭（宿主 action: rollback 会复用刚下好的包，不再重复下载）
          await callUpdate({ action: 'rollback', version: rbPick })
          setRbMsg(M(`已排队：退出后回退到 ${rbPick} 并自动重启`, `Queued: rolls back to ${rbPick} after exit, then relaunches`))
          showToast(M(`DSH 即将退出，退出后回退到 ${rbPick} 并重启…`, `DSH will exit, roll back to ${rbPick}, and relaunch…`))
        } catch (e) {
          const msg = String((e && e.message) || e)
          setRbErr(M('回退失败：', 'Rollback failed: ') + msg)
          showToast(M('回退失败：', 'Rollback failed: ') + msg)
          setRbBusy(false)
        }
      }

      const startEditUpd = () => {
        const cfg = (upd && upd.config) || {}
        setUpdManifest(cfg.manifestUrlIsDefault ? '' : (cfg.manifestUrl || ''))
        setUpdToken('')
        setUpdErr('')
        setUpdMsg('')
        setUpdEdit(true)
      }
      const cancelEditUpd = () => { setUpdEdit(false); setUpdErr(''); setUpdToken('') }
      const saveUpdConfig = async () => {
        setUpdBusy(true); setUpdErr(''); setUpdMsg('')
        try {
          const payload = { updateManifestUrl: updManifest.trim() }
          if (updToken.trim()) payload.updateToken = updToken.trim()
          await callSettings(payload)
          setUpdEdit(false)
          setUpdToken('')
          setUpdMsg(M('已保存', 'Saved'))
          setUpd(await callUpdate({ action: 'check' }))
        } catch (e) {
          setUpdErr(String((e && e.message) || e))
        } finally { setUpdBusy(false) }
      }
      const clearUpdToken = async () => {
        setUpdBusy(true); setUpdErr(''); setUpdMsg('')
        try {
          await callSettings({ clearUpdateToken: true })
          setUpdMsg(M('已清除本机保存的更新令牌', 'Cleared the update token stored on this machine'))
          setUpd(await callUpdate({ action: 'check' }))
        } catch (e) {
          setUpdErr(String((e && e.message) || e))
        } finally { setUpdBusy(false) }
      }

      // 打开面板就自动检查一次云端，之后每 2 分钟复查一次（只读，不改仓库、不动 profile）
      // 0.4.69 提速：挂载时 useSync() 已经拉过一次 status（statusOnce 落 5s 短缓存 + localStorage 快照），
      // 这里首调 check 后不再多拉一次 status（run(true) 跳过 refresh）。真要刷新的场景：
      // 2 分钟 interval 的 run(false) 仍走 refresh(force=true) 覆盖外部 git 改动；点刷新按钮也走 force 路径。
      react.useEffect(() => {
        let alive = true
        const run = async (skipRefresh) => {
          if (alive) setChecking(true)
          try {
            const r = await callAuto({ action: 'check' })
            // 字段级 merge：首调 check 的 drift 若比快照新，只补 drift，不整体替换 data.auto。
            // 0.4.70 __0470_badge__：check 接口返回成功即代表本轮检查结束，必须同步清掉
            // data.auto.checking（实时 status 或旧快照都可能残留 true），否则 run(true) 跳过
            // refresh 时 cloudLine 读 auto.checking 会永久返回"云端检查中"。
            if (alive) {
              setData((prev) => {
                if (!prev || !prev.auto) return prev
                const drift = (r && typeof r === 'object' && 'drift' in r) ? r.drift : prev.auto.drift
                const patch = { ...prev.auto, checking: false }
                if (drift !== undefined) patch.drift = drift
                if (prev.auto.checking === false && prev.auto.drift === patch.drift) return prev
                return { ...prev, auto: patch }
              })
            }
          } catch {
            // __0470_badge__：检查失败也要清掉 data.auto.checking 的残留，绝不让徽标停在"检查中"。
            if (alive) setData((prev) => (prev && prev.auto && prev.auto.checking ? { ...prev, auto: { ...prev.auto, checking: false } } : prev))
          }
          if (alive) setChecking(false)
          if (!skipRefresh && alive && typeof refresh === 'function') refresh()
        }
        run(true)
        const timer = setInterval(() => run(false), 2 * 60 * 1000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      // 上次「退出后自动同步」的结果：15 分钟内、且没弹过，就弹 5 秒提示。
      // 判据与「启动即弹」共用 takeFreshResult（同一个 localStorage 键，不会弹两次）。
      react.useEffect(() => {
        const text = takeFreshResult(data && data.auto && data.auto.lastResult)
        if (!text) return
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 5000)
      }, [data])

      // 云端一致性：和「一致 / 仓库与本机一致」同一个徽标样式，绿=一致、红=不一致，
      // 后面跟一句具体状态；全自动检查（挂载即查 + 每 2 分钟复查），不给手动按钮。
      const cloudLine = (() => {
        const auto = (data && data.auto) || {}
        const repo = (data && data.repo) || {}
        // 本机还没内容时后端会把 check 短路掉（不算错误），这里也先判一次，
        // 免得落到下面「lastCheckAt 有值但 lastCheckError 为空」的分支，被误显示成检查失败
        if (repo.empty || repo.phase === 'missing') {
          return repo.mode === 'await-init'
            ? { kind: 'init', text: M('本机与云端都还没有内容：初始化推送一次就能和云端比对', 'Local repo and cloud are both empty — initialize push once to compare') }
            : { kind: 'pull', text: M('本机仓库还没有内容：拉取一次就能和云端比对', 'Local repo has no content yet — pull once to compare') }
        }
        // 0.4.70 __0470_badge__ 纵深防御：drift 存在即说明检查成功完成过，任何 checking 残留
        // （旧快照 / 实时 status 瞬时字段）都不该再盖住它、把徽标打回"检查中"。
        const drift = auto.drift
        if (!drift && (auto.checking || checking)) return { kind: 'idle', text: M('云端检查中…', 'Checking the cloud…') }
        if (drift) {
          const same = drift.behind === 0 && drift.ahead === 0
          if (same) return { kind: 'ok', text: M('云端已同步到最新，无需拉取', 'Cloud is up to date — nothing to pull') }
          const parts = []
          if (drift.behind > 0) parts.push(M(`落后 ${drift.behind} 个提交`, `${drift.behind} commit(s) behind`))
          if (drift.ahead > 0) parts.push(M(`领先 ${drift.ahead} 个提交`, `${drift.ahead} ahead`))
          // 0.4.61（issue #7）：云端领先/落后是正常状态，不是故障。以前这里返回 error，
          // 徽标就变成红底「检查失败」，用户以为同步坏了。
          return { kind: 'drift', text: M(`云端与本机不一致：${parts.join(' · ')}`, `Cloud differs from this machine: ${parts.join(' · ')}`) }
        }
        // 真正读不到远端才算失败：drift 存在说明刚探测成功过，lastCheckError 可能是上一轮的残留。
        if (auto.lastCheckAt && auto.lastCheckError) {
          return { kind: 'error', text: M(`云端检查失败：${auto.lastCheckError || '读不到远端'}`, `Cloud check failed: ${auto.lastCheckError || 'cannot read the remote'}`) }
        }
        return { kind: 'idle', text: M('云端检查中…', 'Checking the cloud…') }
      })()

      // cloudLine 实际可能返回 ok / error / pull / init / idle；原先 init 落到默认「检查中」，
      // error 也只写「不一致」，这里按 chipLabel 的同款口径补全每一种 kind 的短标签。
      const cloudLabel = cloudLine.kind === 'ok' ? M('一致', 'In sync')
        : (cloudLine.kind === 'error' ? M('检查失败', 'Check failed')
          : (cloudLine.kind === 'drift' ? M('有更新', 'Update available')
            : (cloudLine.kind === 'pull' ? M('待拉取', 'To pull')
              : (cloudLine.kind === 'init' ? M('待初始化', 'To initialize') : M('检查中', 'Checking')))))

      // 插件更新卡：老版本机器进来第一眼就能看到"有新版本 x.y.z"和更新按钮；
      // 更新相关的配置（清单地址、只读令牌）也收在这张卡里，别散到「云端仓库」去。
      const updCard = (() => {
        const u = upd || {}
        const cfg = u.config || {}
        const local = (u.local && u.local.version) || '…'
        const remote = (u.remote && u.remote.version) || ''
        const has = u.hasUpdate === true
        const installed = u.installed || null
        const restartRequired = u.restartRequired === true
        // 0.3.7 主路径：包已经下到暂存目录（插件目录没动），等一次「重启并安装」
        const prepared = u.prepared || null
        const preparedReady = !!(prepared && prepared.ready)
        const preparedKb = Math.round((prepared && prepared.size ? prepared.size : 0) / 1024)
        const failed = !has && u.ok === false && !restartRequired
        const kind = (restartRequired || preparedReady || has) ? 'warn' : (failed ? 'error' : 'ok')
        const notesText = (u.remote && (langIsZh() ? (u.remote.notes || u.remote.notesEn) : (u.remote.notesEn || u.remote.notes))) || ''
        // 更新说明排版：notes 是带换行/「1)」「-」列表的多段文本，逐行拆开渲染，
        // 别再拼进一行（那样 \n 和列表全挤成一团，看不出层次）。
        const noteLines = notesText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        // 中间跨越版本：把 (当前版本, 目标版本) 之间每个版本都列出来，让人知道这次升级
        // 一共跨了几版、中间都改了什么，而不只看到目标版本一条。目标版本本身有完整
        // 发布说明（notesText），这里只列严格在中间的版本，按新→旧排。
        const curVer = (u.local && u.local.version) || ''
        const tgtVer = (u.remote && u.remote.version) || ''
        const rbNotes = (rbList && rbList.ok && Array.isArray(rbList.versions))
          ? Object.fromEntries(rbList.versions
            .filter((x) => x && x.version && x.notes)
            .map((x) => [x.version, x.notes]))
          : {}
        const crossVersionKeys = new Set([...Object.keys(VERSION_NOTES), ...Object.keys(rbNotes)])
        const crossVersions = Array.from(crossVersionKeys)
          .filter((v) => verCmp(v, curVer) > 0 && verCmp(v, tgtVer) < 0)
          .sort((a, b) => verCmp(b, a))
        const renderCross = crossVersions.length
          ? h('div', { className: 'cs-tb-cross' },
            h('div', { className: 'cs-tb-cross-title' }, M(
              `本次跨越 ${crossVersions.length} 个版本`,
              `${crossVersions.length} version(s) in between`)),
            crossVersions.map((v) => h('div', { key: v, className: 'cs-tb-cross-row' },
              h('span', { className: 'cs-tb-cross-ver' }, v),
              h('span', { className: 'cs-tb-cross-note' }, noteOf(v, rbNotes[v])))))
          : null
        const renderNotes = (renderCross || noteLines.length)
          ? h('div', { className: 'cs-tb-notes' },
            h('div', { className: 'cs-tb-notes-title' }, M('更新内容', "What's new")),
            renderCross,
            noteLines.length
              ? h('div', { className: 'cs-tb-notes-body' }, noteLines.map((line, i) => {
                if (/^##\s+/.test(line)) {
                  return h('div', { key: i, className: 'cs-tb-notes-h' }, line.replace(/^##\s+/, ''))
                }
                const bullet = line.match(/^([-*•]|\d+[.)])\s+(.*)$/)
                if (bullet) {
                  return h('div', { key: i, className: 'cs-tb-notes-li' },
                    h('span', { className: 'cs-tb-notes-mark' }, /^\d/.test(bullet[1]) ? bullet[1] : '•'),
                    h('span', null, bullet[2]))
                }
                return h('div', { key: i, className: 'cs-tb-notes-p' }, line)
              }))
              : null)
          : null
        // 检查失败时把每个源的失败原因摆出来，别只给一句 aborted
        const badSources = (Array.isArray(u.sources) ? u.sources : []).filter((x) => x && x.ok === false)
        const sourceNote = badSources.length
          ? M(
            `（${badSources.map((x) => `${x.host || x.url}: ${x.error || '失败'}`).join('；')}）`,
            ` (${badSources.map((x) => `${x.host || x.url}: ${x.error || 'failed'}`).join('; ')})`,
          )
          : ''
        const label = restartRequired
          ? M('已安装，待重启', 'Installed, restart pending')
          : (preparedReady
            ? M('已下载，待安装', 'Downloaded, install pending')
            : (has
              ? M(`有新版本 ${remote}`, `New version ${remote}`)
              : (failed ? M('检查失败', 'Check failed') : (u.checkedAt ? M('已是最新', 'Up to date') : M('检查中', 'Checking')))))
        const text = restartRequired
          ? M(
            `已装好 ${(installed && installed.version) || remote}，当前进程还是 ${local}；点「重启 DSH」后生效`,
            `Installed ${(installed && installed.version) || remote}; this process still runs ${local} — click "Restart DSH" to apply`,
          )
          : (preparedReady
            ? M(
              `已下载 ${prepared.version}${preparedKb ? `（${preparedKb} KB）` : ''} · 点「重启并安装」退出后装好并自动重开`,
              `Downloaded ${prepared.version}${preparedKb ? ` (${preparedKb} KB)` : ''} — "Restart & install" exits, installs and relaunches`,
            )
            : (has
              ? M(
                `当前 ${local} → 可更新到 ${remote}`,
                `Current ${local} → can update to ${remote}`,
              )
              : (failed
                ? M(`读不到更新清单：${u.error || '未知原因'}${sourceNote}`, `Cannot read the manifest: ${u.error || 'unknown reason'}${sourceNote}`)
                : (u.checkedAt ? M(`当前 ${local}，云端没有更新的版本`, `Current ${local}; no newer version upstream`) : M('正在读云端版本清单…', 'Reading the cloud manifest…')))))
        return h('div', { className: 'cs-card', style: S.card },
          h('div', { style: S.cardHead },
            h('div', { style: S.cardTitle }, M('插件更新', 'Plugin update')),
            h('span', { className: 'cs-chip cs-chip-' + kind, style: chipStyle(kind) }, label),
            h('div', { style: { flex: 1, minWidth: '8px' } }, null),
            h('div', { style: S.actions },
              restartRequired
                ? h('button', {
                  type: 'button', style: S.btnPrimary, disabled: updBusy,
                  onClick: restartDsh,
                }, updBusy ? M('重启中…', 'Restarting…') : M('重启 DSH', 'Restart DSH'))
                : (preparedReady
                  ? h('button', {
                    type: 'button', style: S.btnPrimary, disabled: updBusy,
                    onClick: restartAndInstall,
                  }, updBusy ? M('安装中…', 'Installing…') : M('重启并安装', 'Restart & install'))
                  : (has ? h('button', {
                    type: 'button', style: S.btnPrimary, disabled: updBusy || !u.remote,
                    onClick: downloadUpdate,
                  }, updBusy ? M('下载中…', 'Downloading…') : M(`下载更新 ${remote}`, `Download ${remote}`)) : null)),
              h('button', { type: 'button', style: S.btn, disabled: updBusy, onClick: checkUpdateNow }, M('检查更新', 'Check for updates')),
              updEdit
                ? null
                : h('button', { type: 'button', style: S.btn, disabled: !u.local, onClick: startEditUpd }, M('修改配置', 'Edit config')),
            ),
          ),
          h('div', { style: S.hint }, text),
          has ? renderNotes : null,
          updEdit
            ? h('div', null,
              h('div', { style: S.kvRow },
                h('div', { style: S.kvKey }, M('更新清单', 'Manifest')),
                h('input', {
                  type: 'text', style: S.input, value: updManifest, spellCheck: false,
                  placeholder: cfg.manifestUrlIsDefault
                    ? M(`留空 = 用内置默认（${cfg.manifestUrl || ''}）`, `Leave empty = built-in default (${cfg.manifestUrl || ''})`)
                    : 'https://…/version.json',
                  onChange: (e) => setUpdManifest(e.target.value),
                }),
              ),
              h('div', { style: S.kvRow },
                h('div', { style: S.kvKey }, M('更新令牌', 'Token')),
                h('input', {
                  type: 'text', style: S.input, value: updToken, spellCheck: false,
                  placeholder: cfg.tokenSet
                    ? M('已配置；留空表示不改', 'Already set; leave empty to keep it')
                    : M('Gitee 私人令牌（私有库必填）', 'Gitee personal token (required for private repos)'),
                  onChange: (e) => setUpdToken(e.target.value),
                }),
              ),
              h('div', { style: S.actions },
                h('button', { type: 'button', style: S.btnPrimary, disabled: updBusy, onClick: saveUpdConfig }, updBusy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                h('button', { type: 'button', style: S.btn, disabled: updBusy, onClick: cancelEditUpd }, M('取消', 'Cancel')),
                cfg.tokenSet
                  ? h('button', { type: 'button', style: S.btn, disabled: updBusy, onClick: clearUpdToken }, M('清除已存令牌', 'Clear stored token'))
                  : null,
              ),
            )
            : h('div', null,
              h(Kv, {
                k: M('更新清单', 'Manifest'),
                v: cfg.manifestUrlIsDefault
                  ? M('内置默认（jsDelivr → GitHub raw 依次尝试）', 'Built-in default (jsDelivr → GitHub raw in order)')
                  : (cfg.manifestUrl || '…'),
              }),
              h(Kv, {
                k: M('更新源', 'Source'),
                v: u.sourceUsed
                  ? u.sourceUsed
                  : M('本次检查还没读到清单', 'No source reached yet'),
              }),
              h(Kv, {
                k: M('更新令牌', 'Token'),
                v: cfg.tokenSet
                  ? M('已配置（只存本机）', 'Set (stored on this machine only)')
                  : M('未配置（私有库会读不到清单）', 'Not set (private repos cannot be read)'),
              }),
              u.remote && u.remote.npmTgzUrls && u.remote.npmTgzUrls.length
                ? h(Kv, {
                    k: M('npm 下载路径', 'npm download URL'),
                    v: h('span', { style: { display: 'inline-flex', flexDirection: 'column', gap: '2px' } },
                      u.remote.npmTgzUrls.map((url, i) =>
                        h('span', { key: i, title: url }, url)
                      )
                    ),
                  })
                : u.remote && u.remote.npmTgz
                  ? h(Kv, {
                      k: M('npm 下载路径', 'npm download URL'),
                      v: u.remote.npmTgz,
                    })
                  : null,
            ),
          h('div', { style: S.footnote },
            M(
              '下载只写 update-staging 并校验 sha256，插件目录不动；「重启并安装」在退出后覆盖安装并自动重开，失败自动回滚。令牌只存本机。',
              'Download only writes to update-staging and verifies sha256; "Restart & install" overwrites after exit and relaunches, rolling back on failure. The token stays local.',
            )),
          updErr ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-error-primary)' } }, M(`保存失败：${updErr}`, `Save failed: ${updErr}`)) : null,
          updMsg ? h('div', { style: { ...S.footnote, color: 'var(--dsw-alias-state-success-primary)' } }, updMsg) : null,
        )
      })()
      // 版本回退单独拎成一块：在「插件更新」弹窗里占一个独立位置，跟升级信息分区展示。
      // 状态与 loadRollback / toggleRollback / doRollback 仍共用同一套，功能一件不少。
      const rollbackCard = (() => {
        const u = upd || {}
        const local = (u.local && u.local.version) || '…'
        const versions = (rbList && rbList.ok && rbList.versions) || []
        const shown = versions.slice(0, rbVisible)
        const more = versions.length - shown.length
        // 版本说明字典与 noteOf() 已提到组件共享作用域（升级说明与回退复用同一份）。
        // 回退按钮 + 反馈放到说明下方、网格上方；版本默认列 5 条，其余滚动加载。
        return h('div', { className: 'cs-tb-rb' },
          h('div', { className: 'cs-tb-rb-desc' }, M(
            `从 npm 挑一个比当前 ${local} 更旧的版本回退；下载校验 integrity，安装与重启在退出后进行。`,
            `Pick an older version than ${local} from npm; verified against integrity, installed after exit.`,
          )),
          h('div', { className: 'cs-tb-rb-actions' },
            h('button', {
              type: 'button', className: 'cs-tb-btn primary',
              disabled: rbBusy || !rbPick || !(rbList && rbList.ok),
              onClick: doRollback,
            }, rbBusy ? M('处理中…', 'Working…') : M(`回退到 ${rbPick || '…'}`, `Roll back to ${rbPick || '…'}`)),
            h('button', { type: 'button', className: 'cs-tb-btn', disabled: rbBusy, onClick: loadRollback }, M('重新读取清单', 'Reload list')),
          ),
          rbErr ? h('div', { className: 'cs-tb-rb-err' }, rbErr) : null,
          rbMsg ? h('div', { className: 'cs-tb-rb-msg' }, rbMsg) : null,
          (() => {
            const rbp = u.rollback
            if (!rbp || !rbp.ready || rbp.version === rbPick) return null
            return h('div', { className: 'cs-tb-rb-note' }, M(
              `已下载待安装：${rbp.version}（${Math.round((rbp.size || 0) / 1024)} KB，来自 ${rbp.from || '?'}）`,
              `Downloaded, install pending: ${rbp.version} (${Math.round((rbp.size || 0) / 1024)} KB, from ${rbp.from || '?'})`,
            ))
          })(),
          rbBusy && !rbList
            ? h('div', { className: 'cs-tb-rb-empty' }, M('正在读取版本清单…', 'Loading version list…'))
            : shown.length
              ? h('div', { className: 'cs-tb-rb-grid' }, shown.map((v) =>
                h('button', {
                  type: 'button', key: v.version,
                  className: 'cs-tb-rb-card' + (rbPick === v.version ? ' sel' : ''),
                  disabled: rbBusy,
                  onClick: () => setRbPick(v.version),
                },
                  h('span', { className: 'cs-tb-rb-ver' }, v.version),
                  (() => {
                    const shortNote = noteOf(v.version, v.notes)
                    const fullNote = noteOf(v.version, v.notes, true)
                    return h('span', {
                      className: 'cs-tb-rb-note-text',
                      onMouseEnter: (e) => showNoteTip(fullNote, e.currentTarget),
                      onMouseLeave: hideNoteTip,
                      onMouseMove: (e) => { if (noteTipEl) { const r = e.currentTarget.getBoundingClientRect(); const w = noteTipEl.offsetWidth, hh = noteTipEl.offsetHeight; let left = r.left, top = r.bottom + 6; if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8; if (left < 8) left = 8; if (top + hh > window.innerHeight - 8) top = Math.max(8, r.top - hh - 6); noteTipEl.style.left = left + 'px'; noteTipEl.style.top = top + 'px' } },
                    }, shortNote)
                  })(),
                  h('span', { className: 'cs-tb-rb-meta' }, [
                    v.at ? String(v.at).slice(0, 10) : null,
                    v.unpackedSize ? (v.unpackedSize / 1048576).toFixed(1) + ' MB' : null,
                  ].filter(Boolean).join(' · '))
                )
              ))
              : h('div', { className: 'cs-tb-rb-empty' }, rbErr || M('没有可回退的更旧版本', 'No older version available')),
          more > 0
            ? h('button', {
              type: 'button', className: 'cs-tb-rb-more', disabled: rbBusy,
              onClick: () => setRbVisible((n) => n + 4),
            }, M(`加载更多（还有 ${more} 个）`, `Load more (${more} left)`))
            : null,
          h('div', { className: 'cs-tb-rb-note' }, M(
            '回退前整份备份当前插件到 backups\\plugin-<版本>-<时间戳>，退错可从「还原备份」撤回；profile 依赖版本一并写回，避免下次拉取又装成新版。',
            'Backs up the current plugin before rollback; reversible via Restore backup. The profile dependency is rewritten too, so the next pull will not reinstall the newer build.',
          )),
        )
      })()

      // 概览不再用两张 Kv 卡：压成一行指标条（5 格）+ 只在有事时才出现的「待办」。
      // 明细（Electron 版本、未解析项名字）挪到标题下的元信息行，避免正文堆字。
      const metric = (label, value, kind) => h('div', { style: S.metric },
        h('div', { style: S.metricLabel }, label),
        h('div', {
          style: {
            ...S.metricValue,
            color: kind === 'error' ? 'var(--dsw-alias-state-error-primary)'
              : (kind === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-primary)'),
          },
        }, value),
      )
      const versionText = !data ? '…'
        : `${data.version.local || '?'} / ${data.version.contract || '?'}`
      // 0.4.10 起：版本不一致不再标红/标黄（拉取已不因版本差异阻断），信息条仅作展示。
      const metrics = h('div', { style: S.strip },
        metric(M('本机 / 契约', 'App / contract'), versionText, 'ok'),
        metric('bundle',
          !data ? '…' : (data.bundles.unresolved.length
            ? M(`缺 ${data.bundles.unresolved.length} / ${data.bundles.total}`, `${data.bundles.unresolved.length} missing / ${data.bundles.total}`)
            : M(`全部可解析 ${data.bundles.total}`, `all ${data.bundles.total} resolvable`)),
          data && data.bundles.unresolved.length ? 'error' : 'ok'),
        metric(M('依赖', 'Dependencies'),
          !data ? '…' : (data.deps.missing.length
            ? M(`缺 ${data.deps.missing.length} / ${data.deps.total}`, `${data.deps.missing.length} missing / ${data.deps.total}`)
            : M(`齐全 ${data.deps.total}`, `all ${data.deps.total} present`)),
          data && data.deps.missing.length ? 'error' : 'ok'),
        metric(M('备份快照', 'Snapshots'),
          !data ? '…' : (data.backup && data.backup.count ? M(`${data.backup.count} 份`, `${data.backup.count}`) : M('还没有', 'none')),
          data && data.backup && data.backup.count ? 'ok' : 'warn'),
        metric(M('上次同步', 'Last sync'), (() => {
          const local = data && data.local
          if (!local || !local.known) return M('从未', 'never')
          const when = local.lastSyncAt ? new Date(local.lastSyncAt) : null
          const base = when
            ? `${when.getMonth() + 1}/${when.getDate()} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
            : '?'
          return local.pending > 0 ? M(`${base}（+${local.pending}）`, `${base} (+${local.pending})`) : base
        })(), data && data.local && data.local.pending > 0 ? 'warn' : 'ok'),
      )
      // 待办：按「同步内容」分组列出待推送项，点分组展开看具体名称（会话记录名 / 本机 profile 文件）
      // 方案A：partial 阶段 local 是占位（pending=0、groups 空），不渲染这一区，
      // 免得先闪一句「没有新写入」再被 full 数据打脸。
      const localBlock = data && data.local && data.local.known && !data.partial ? (() => {
        const local = data.local
        const when = local.lastSyncAt ? new Date(local.lastSyncAt).toLocaleString(localeNow(), { hour12: false }) : '?'
        const groups = Array.isArray(local.groups) ? local.groups : []
        const meta = h('div', { style: S.footnote }, M(
          `上次同步 ${when} · ${local.pending > 0 ? `有 ${local.pending} 个文件待推送` : '没有新写入'}${local.mode ? `（${local.mode}）` : ''}`,
          `Last sync ${when} · ${local.pending > 0 ? `${local.pending} file(s) to push` : 'nothing new'}${local.mode ? ` (${local.mode})` : ''}`,
        ))
        // 每组一行：分组名 + 数量 + 展开箭头；展开后列出该组的具体名称
        const groupRows = groups.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, groups.map((g, i) => {
            const open = pendingOpen[g.id] === true
            const items = Array.isArray(g.items) ? g.items : []
            const canExpand = items.length > 0
            return h('div', { key: g.id || i, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('div', {
                style: { display: 'flex', alignItems: 'center', gap: '6px', cursor: canExpand ? 'pointer' : 'default', borderRadius: '6px', padding: '2px 4px' },
                title: canExpand ? (open ? M('点击收起明细', 'Click to collapse') : M('点击展开明细', 'Click to expand')) : undefined,
                onClick: canExpand ? () => setPendingOpen((prev) => ({ ...prev, [g.id]: !open })) : undefined,
              },
                h('span', { style: { flexShrink: 0, width: '10px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, canExpand ? (open ? '▾' : '▸') : ''),
                h('span', { style: { ...S.chip, background: 'var(--dsw-alias-fill-l1, var(--dsw-alias-border-l1))' } }, langIsZh() ? g.zh : g.en),
                h('span', { style: { ...S.footnote, color: 'var(--dsw-alias-label-tertiary)' } }, `×${g.count}`),
              ),
              open && canExpand
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '2px 0 2px 20px' } },
                  items.map((name, j) => h('div', {
                    key: j,
                    style: { ...S.footnote, fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' },
                  }, name)),
                  g.count > items.length
                    ? h('div', { style: { ...S.footnote, opacity: 0.7 } }, M(`还有 ${g.count - items.length} 项未列出`, `${g.count - items.length} more not listed`))
                    : null,
                )
                : null,
            )
          }))
          : null
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, meta, groupRows)
      })() : null

      // 0.4.40：静态大目录分包提示卡；0.4.47 可交互；0.4.49 决策后 refresh 让已分包候选过滤生效。
      const bundleBlock = data ? h(BundleCard, { data, onTogglesChanged: refresh }) : null
      // 0.4.54：跨机同步后 JSON 空响应兜底诊断/修复卡（不依赖 status，始终可点）
      const repairBlock = data ? h(RepairDepsCard, {}) : null
      // 0.4.56：会话 ID 跨 segment 重复检测/备份隔离卡（dsh-workspace failed → 面板空响应根因之一）
      const sessionHealthBlock = data ? h(SessionHealthCard, {}) : null

      const overview = h('div', { style: { gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: '8px' } },
        metrics,
        bundleBlock,
        // 0.4.59：repairBlock / sessionHealthBlock 移到页头扳手弹窗（repairModal），概览不再平铺。
        (localBlock || (data && Array.isArray(data.advice) && data.advice.length))
          ? h('div', { style: { ...S.card, gap: '6px', padding: '10px 13px', className: 'cs-card' } },
            h('div', { style: S.cardHead },
              h('div', { style: S.cardTitle }, M('待办', 'To-do')),
              localBlock
                ? h('button', {
                  type: 'button',
                  style: { marginLeft: 'auto', fontSize: '11px', lineHeight: '16px', padding: '1px 8px', borderRadius: '6px', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-secondary)' },
                  title: pendingDetailOpen ? M('收起待办明细', 'Collapse details') : M('展开待办明细', 'Expand details'),
                  onClick: () => setPendingDetailOpen((v) => !v),
                }, pendingDetailOpen ? M('收起', 'Collapse') : M('展开', 'Expand'))
                : null,
            ),
            pendingDetailOpen ? localBlock : (localBlock ? h('div', { style: S.footnote }, M(
              `${data.local.pending > 0 ? `有 ${data.local.pending} 个文件待推送` : '没有新写入'} · 点「展开」看具体会话记录与本机 profile`,
              `${data.local.pending > 0 ? `${data.local.pending} file(s) to push` : 'nothing new'} · click Expand for session names and local profile`,
            )) : null),
            data && Array.isArray(data.advice) && data.advice.length ? h(Advice, { items: data.advice }) : null)
          : null,
      )

      // 仓库路径可配：默认只读展示，点「修改」才编辑；没配过就强制停在编辑态（见 RepoCard）
      const repoCard = data ? h(RepoCard, { data, onSaved: refresh }) : h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardTitle }, M('本机仓库', 'Local repo')),
        h(Kv, { k: M('仓库路径', 'Repo path'), v: '…' }),
      )


      const workspaceViewCard = h(WorkspaceViewCard, {})
      const remoteCard = data ? h(RemoteCard, { data, onSaved: refresh }) : null
      const autoCard = data ? h(AutoCard, { data, onSaved: refresh }) : null
      // 「还原备份」自己拿 status 里的 backup 段（快照列表），改动后让父层 refresh 重新读
      const restoreCard = data ? h(RestoreCard, { data, onSaved: refresh }) : null
      // 「同步内容」卡自己拉 /config-sync/scope，不依赖 status（status 读的是仓库与本机，跟勾选无关）
      const scopeCard = h(ScopeCard, {})
      const extraCard = h(ExtraCard, {})
      // 「高级开关」改成页头右上角的固定入口 + 弹窗（0.4.28）：不再占页面分区，
      // 只有 showToggles 为真时才挂载弹窗（未打开就不发 /config-sync/toggles 请求）。
      const togglesModal = showToggles ? h(TogglesCard, { onClose: () => setShowToggles(false) }) : null
      // 插件更新弹窗：原「自动化与插件更新」区里的 updCard 整块搬进来，功能一件不少
      const updateModal = showUpdate
        ? h('div', { className: 'cs-tb-modal', onClick: (e) => { if (e.target.classList && e.target.classList.contains('cs-tb-modal')) setShowUpdate(false) } },
            h('div', { className: 'cs-tb-modal-panel' },
              h('div', { className: 'cs-tb-modal-head' },
                h('span', null, M('插件更新', 'Plugin update')),
                h('button', { type: 'button', className: 'cs-tb-modal-x', onClick: () => setShowUpdate(false) }, '×')),
              h('div', { className: 'cs-tb-modal-body cs-tb-update-body' },
                updCard,
                h('div', { className: 'cs-tb-rb-sep' }, M('版本回退', 'Version rollback')),
                rollbackCard)))
        : null
      // 「本机路径」改成弹窗：入口是页头工具栏文件夹图标，点开才渲染 RootsCard（未打开不发请求）。
      // 两类告警（待确认路径 / 被覆盖的配置）让图标变橙提醒；根外绝对路径清单 0.4.32 起移除。
      const lpAlert = (data && data.localPaths && data.localPaths.alert) || 0
      const rootsModal = showRoots
        ? h('div', { className: 'cs-tb-modal', onClick: (e) => { if (e.target.classList && e.target.classList.contains('cs-tb-modal')) setShowRoots(false) } },
            h('div', { className: 'cs-tb-modal-panel' },
              h('div', { className: 'cs-tb-modal-head' },
                h('span', null, M('本机路径', 'Local paths')),
                h('button', { type: 'button', className: 'cs-tb-modal-x', onClick: () => setShowRoots(false) }, '×')),
              h('div', { className: 'cs-tb-modal-body cs-tb-roots-body' }, h(RootsCard, { onRootsSaved: refresh }))))
        : null
      // 0.4.59：扳手弹窗——把「同步后加载失败修复」与「会话重复与工作区健康」两张低频修复卡收进工具栏。
      // 仅打开时挂载：repairBlock/sessionHealthBlock 虽是 element，但组件函数在挂载渲染时才执行，未打开不发请求。
      const repairModal = showRepair
        ? h('div', { className: 'cs-tb-modal', onClick: (e) => { if (e.target.classList && e.target.classList.contains('cs-tb-modal')) setShowRepair(false) } },
            h('div', { className: 'cs-tb-modal-panel' },
              h('div', { className: 'cs-tb-modal-head' },
                h('span', null, M('修复与健康', 'Repair & health')),
                h('button', { type: 'button', className: 'cs-tb-modal-x', onClick: () => setShowRepair(false) }, '×')),
              h('div', { className: 'cs-tb-modal-body' },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                  repairBlock,
                  sessionHealthBlock))))
        : null
      const feedbackCard = h(FeedbackCard, {})
      // 冲突卡只在真有清单时才出现：没冲突就不占版面
      const conflictCard = data && data.conflicts && data.conflicts.exists
        ? h(ConflictCard, { data, onSaved: refresh })
        : null

      return h('div', { className: 'cs-scope cs-root', style: S.page },
        // 页头在滚动区之外：内容滚不到它上面，区标签跳转后的标题也只出现在它下面
        h('div', { style: S.pageHeaderWrap },
          h('div', { style: S.pageHeaderInner },
            h('div', { style: S.pageHeader },
              h('div', { style: S.eyebrow },
                h('span', { style: S.eyebrowText }, M('DSH 插件 · 配置同步', 'DSH PLUGIN · CONFIG SYNC')),
                h('span', { style: S.eyebrowRule }, null),
                data && data.version && data.version.prerelease
                  ? h('span', {
                    title: M('该版本为测试版（Beta），建议先在测试环境验证后再用于生产配置。', 'This is a test release (Beta). Verify in a test environment before using it for production configs.'),
                    style: {
                      fontFamily: 'var(--cs-font-mono)', fontSize: '10.5px', lineHeight: '16px', flexShrink: 0,
                      letterSpacing: '0.6px', fontWeight: 700, padding: '0 7px', borderRadius: '4px',
                      color: 'var(--dsw-alias-label-primary)',
                      background: 'var(--dsw-alias-state-warn-tertiary, rgba(217,119,6,.16))',
                      border: '1px solid var(--dsw-alias-state-warn-primary, rgba(217,119,6,.5))',
                    },
                  }, M('测试版 BETA', 'BETA'))
                  : null,
                h('span', { style: S.eyebrowTag }, 'v' + ((data && data.version && data.version.local) || '?')),
              ),
              h('div', { style: S.pageHeaderMain },
                h('div', { style: S.pageTitleRow },
                  h('div', { style: S.pageTitle }, M('配置同步', 'Config Sync')),
                  data && data.version && data.version.prerelease
                    ? h('span', {
                      title: M('该版本为测试版（Beta），建议先在测试环境验证后再用于生产配置。', 'This is a test release (Beta). Verify in a test environment before using it for production configs.'),
                      style: Object.assign({}, chipStyle('warn'), {
                        fontWeight: 700, letterSpacing: '0.5px',
                        border: '1px solid var(--dsw-alias-state-warn-primary, rgba(217,119,6,.5))',
                      }),
                    }, M('测试版', 'Beta release'))
                    : null,
                  h('div', { style: S.badgeGroup },
                  h('span', { style: S.badgeKey }, M('本机', 'local')),
                  h('span', { className: 'cs-chip cs-chip-' + summary.kind, style: chipStyle(summary.kind) }, chipLabel(summary.kind)),
                ),
                // 云端状态：跟左边同一个徽标样式（绿=一致、红=不一致），挂载即查 + 每 2 分钟复查
                h('div', { style: S.badgeGroup },
                  h('span', { style: S.badgeKey }, M('云端', 'cloud')),
                  h('span', { className: 'cs-chip cs-chip-' + cloudLine.kind, style: chipStyle(cloudLine.kind) }, cloudLabel),
                ),
              ),
              // 一行元信息：版本与仓库位置。状态说明交给上面的徽标和下面的指标条，这里不再重复。
              h('div', { style: S.meta },
                data ? [
                  h('span', { key: 'app' }, `app ${data.version.local || '?'} / Electron ${data.version.electron || '?'}`),
                  data.repo && data.repo.exists
                    ? [
                      h('span', { key: 's2', style: S.metaSep }, '·'),
                      h('span', { key: 'repo' }, `${data.repo.branch || '?'} @ ${(data.repo.head || '').split(' ')[0] || '?'}`),
                    ]
                    : null,
                ] : h('span', null, summary.text),
              ),
              h('div', { style: S.pageLead },
                M('配置在本机、仓库、云端之间流转。改完立即生效；写回与还原在退出客户端后执行。',
                  'Configs flow between this machine, the repo and the cloud. Edits apply at once; write-back and restore run after the client quits.')),
            ),
            h('div', { style: S.tbWrap },
              h('div', { className: 'cs-tb-bar cs-tb-bar-stack' },
                // 第一行：四个图标按钮
                h('div', { className: 'cs-tb-icons' },
                  h('button', { type: 'button', className: 'cs-tb-icon' + ((!showRoots && lpAlert > 0) ? ' alert' : ''),
                    title: lpAlert > 0 ? M(`本机路径 · ${lpAlert} 项告警（根外路径 / 被覆盖的配置）`, `Local paths · ${lpAlert} alert(s) (outside-root / overwritten)`) : M('查看本机路径与占位符的对照', 'Show local paths and their placeholders'),
                    onClick: () => setShowRoots(true) }, tbSvg.paths),
                  h('button', { type: 'button', className: 'cs-tb-icon', disabled: busy,
                    title: M('重新检测', 'Re-check'), onClick: doRefresh }, tbSvg.refresh),
                  h('button', { type: 'button', className: 'cs-tb-icon',
                    title: M('打开高级开关（按场景可配重启，随同步到另一台机器）', 'Open advanced toggles (per-scenario restart, syncable to the other machine)'),
                    onClick: () => setShowToggles(true) }, tbSvg.gear),
                  h('button', { type: 'button', className: 'cs-tb-icon',
                    title: M('修复与健康：同步后加载失败修复、会话重复与工作区健康', 'Repair & health: post-sync load-failure repair, session duplicates & workspace health'),
                    onClick: () => setShowRepair(true) }, tbSvg.wrench),
                  h('button', {
                    type: 'button',
                    className: 'cs-tb-icon' + (updState === 'update' ? ' update' : (updState === 'pending' || updState === 'error') ? ' ' + updState : ''),
                    title: updTip, onClick: () => { setShowUpdate(true); if (!rbList) loadRollback() } },
                    (updState === 'ok' || updState === 'idle') ? null : h('span', { className: 'cs-tb-dot ' + updState }), tbSvg.down,
                    h('span', { className: 'cs-tb-tip' }, updTip)),
                ),
                // 第二行：两个开关
                h('div', { className: 'cs-tb-switches' },
                  h('label', { className: 'cs-tb-switch' + ((tbAuto.pull === true) ? ' on' : ''), title: M('启动时自动拉取', 'Pull on startup') },
                    h('input', { type: 'checkbox', checked: tbAuto.pull === true, disabled: Boolean(tbBusy), onChange: (e) => tbSave('autoPull', e.target.checked) }),
                    h('span', { className: 'cs-tb-label' }, M('自动拉取', 'Auto pull')),
                    h('span', { className: 'cs-tb-track' })),
                  h('label', { className: 'cs-tb-switch' + ((tbAuto.push === true) ? ' on' : ''), title: M('退出时自动推送', 'Push on exit') },
                    h('input', { type: 'checkbox', checked: tbAuto.push === true, disabled: Boolean(tbBusy), onChange: (e) => tbSave('autoPush', e.target.checked) }),
                    h('span', { className: 'cs-tb-label' }, M('自动推送', 'Auto push')),
                    h('span', { className: 'cs-tb-track' })),
                ),
                // 第三行：两个动作按钮（+ 有排队时的取消）
                h('div', { className: 'cs-tb-actions' },
                  h('button', { type: 'button', className: 'cs-tb-btn primary', disabled: Boolean(tbBusy) || tbRepo.pullAllowed !== true,
                    title: tbRepo.pullAllowed === true ? '' : M('云端还是空的：没有内容可拉，先初始化推送', 'The cloud is still empty — initialize push first'),
                    onClick: () => tbAct('pull-now') }, tbSvg.down, M('拉取', 'Pull')),
                  h('button', { type: 'button', className: 'cs-tb-btn primary', disabled: Boolean(tbBusy) || tbRepo.pushAllowed !== true,
                    title: tbRepo.pushAllowed === true ? '' : M('云端已有内容：本机还是空的，先拉取', 'The cloud already has content — pull first'),
                    onClick: () => tbAct('push-now') }, tbSvg.up, M('推送', 'Push')),
                  tbAuto.pending ? h('button', { type: 'button', className: 'cs-tb-btn danger', disabled: Boolean(tbBusy), onClick: () => tbAct('cancel') }, M('取消排队', 'Cancel queue')) : null,
                ),
              ),
            ),
            h('div', {
              // 0.5.6-test.7：顶部分类导航改成胶囊式分段控件（浅灰底槽 + 选中项白底浮起）
              style: {
                display: 'inline-flex', gap: '2px', flexWrap: 'wrap', alignItems: 'center', maxWidth: '100%',
                padding: '4px', marginTop: '6px', borderRadius: '13px',
                background: 'var(--dsw-alias-fill-l1, rgba(120,130,145,0.10))',
              },
            },
              [
                ['overview', M('概览', 'Overview')],
                ...(conflictCard ? [['conflict', M('同步冲突', 'Sync conflicts')]] : []),
                ['targets', M('同步目标', 'Targets')],

                ['restore', M('还原备份', 'Restore backup')],
                ['scope', M('同步内容', 'Sync content')],
                ['storage', M('工作区存储', 'Workspace storage')],
                ['extra', M('插件数据与额外路径', 'Plugin data & extra paths')],
                ['workspace', M('工作区显示', 'Workspace visibility')],
                ['feedback', M('问题反馈', 'Feedback')],
              ].map((pair) => {
                const sid = pair[0], label = pair[1]
                // 当前所处的分区：主色底 + 主色字，和概览区标题竖条同一套视觉锚点
                const active = activeSection === sid
                return h('button', {
                  key: sid, type: 'button',
                  className: 'cs-tab' + (active ? ' cs-tab-active' : ''),
                  style: {
                    fontSize: '12.5px', lineHeight: '18px', letterSpacing: '0.2px',
                    padding: '6px 13px', borderRadius: '10px', cursor: 'pointer',
                    border: 'none',
                    background: active ? 'var(--dsw-alias-settings-card-fill, #fff)' : 'transparent',
                    boxShadow: active ? '0 1px 3px rgba(16,24,40,0.10)' : 'none',
                    color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
                    fontWeight: active ? 650 : 500,
                    transition: 'background .15s ease, color .15s ease',
                  },
                  title: active ? M('当前所在区', 'Current section') : M('跳转到此区', 'Jump to section'),
                  onClick: () => {
                    setActiveSection(sid)
                    const el = document.getElementById('sync-section-' + sid)
                    if (!el || !el.scrollIntoView) return
                    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  },
                }, label)
              }),
            ),
          ),
        ),
        ),
        h('div', { ref: bodyRef, style: S.pageBody },
          h('div', { style: S.pageInner },
          toast
            ? h('div', {
              className: 'cs-toast',
              style: {
                position: 'fixed', left: '50%', top: '24px', transform: 'translateX(-50%)', zIndex: 9999,
                padding: '10px 16px', borderRadius: '8px', fontSize: '13px', lineHeight: 1.5,
                maxWidth: '70vw', wordBreak: 'break-all',
                background: 'var(--dsw-alias-settings-card-fill)',
                color: 'var(--dsw-alias-label-primary)',
                border: '1px solid var(--dsw-alias-border-l2)',
                boxShadow: '0 6px 18px var(--dsw-alias-border-l2)',
              },
            }, toast)
            : null,
          err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`读取失败：${err}`, `Read failed: ${err}`)) : null,
          // 按内容分区：状态在上、配置居中、动作在下；每区内部网格并排（宽屏两列）
          Section(M('概览', 'Overview'), M('版本、依赖、快照与待办一眼看完', 'Versions, dependencies, snapshots and to-do at a glance'), [overview], 'overview'),
          conflictCard
            ? Section(M('同步冲突', 'Sync conflicts'), M('这些文件挡住了拉取：逐项选完保存，再点「立即拉取」', 'These files block the pull: pick per file, save, then pull'), [conflictCard], 'conflict')
            : null,
          Section(M('同步目标', 'Sync targets'), M('仓库与远端都是本机设置，改完即生效', 'Repo and remote are local settings, applied at once'), [repoCard, remoteCard].filter(Boolean), 'targets'),
          Section(M('还原备份', 'Restore backup'), M('点快照 → 确认差异 → 排队还原（退出客户端后执行）', 'Pick a snapshot → confirm the diff → queued restore (runs after the client quits)'), [restoreCard].filter(Boolean), 'restore'),
          Section(M('同步内容', 'Sync content'), M('全部同步组默认全勾；必需组锁定', 'All sync groups are checked by default; required groups are locked'), [scopeCard], 'scope'),
          // 0.5.02：工作区存储（数据根 / 记忆目录 / 落点迁移）。放在「同步内容」之后：
          // 先看同步什么，再看这些东西落在哪、会不会被升级清掉。
          Section(M('工作区存储', 'Workspace storage'), M('工作区与记忆落在哪、会不会被覆盖升级清掉；一键迁到数据根（不删源）', 'Where workspaces and memory live, whether an in-place upgrade wipes them, and a one-click move into the data root (source kept)'), [h(WorkspaceStorageCard, {})], 'storage'),
          Section(M('插件数据与额外路径', 'Plugin data & extra paths'), M('插件自己的配置与数据：默认自动收，可改排除名单与体积上限', 'A plugin\'s own config and data: collected automatically, with editable exclusions and a size cap'), [extraCard], 'extra'),
          // 高级开关不再是页面分区：入口固定在页头右上角，点开是弹窗（见 togglesModal）
          // 需求4：工作区显示卡片移到「问题反馈」前
          Section(M('工作区显示', 'Workspace visibility'), M('点工作区展开会话，点「修改」后才可切换状态；工作区与会话独立操作', 'Click a workspace to expand; click Edit to change states; workspaces and sections are independent'), [workspaceViewCard], 'workspace'),
          // 反馈放在最后一区
          Section(M('问题反馈', 'Feedback'), M('提交即建 GitHub Issue，跨机器共用；离线先排队', 'Each report becomes a GitHub Issue, shared across machines; offline reports queue locally'), [feedbackCard], 'feedback'),
          ),
        ),
        // 弹窗挂在滚动区之外（position: fixed 铺满可视区），这样滚动页面时它不会跟着动
        togglesModal,
        updateModal,
        rootsModal,
        repairModal,
        // 0.4.65：快照秒显提示挂在滚动区外、相对视口 fixed，页面滚动时位置不变。
        // 顶部 48px 居中，与顶部操作 toast（top:24px）上下错开；stale=false 即消失。
        stale && !err
          ? h('div', {
            className: 'cs-toast',
            style: {
              position: 'fixed', left: '50%', top: '78px', transform: 'translateX(-50%)', zIndex: 9998,
              display: 'inline-flex', alignItems: 'center', gap: '7px',
              padding: '5px 14px', borderRadius: '999px', fontSize: '11px', lineHeight: 1.5,
              whiteSpace: 'nowrap', pointerEvents: 'none',
              color: 'var(--dsw-alias-label-secondary)',
              background: 'var(--dsw-alias-settings-card-fill)',
              border: '1px solid var(--dsw-alias-border-l1)',
              boxShadow: '0 2px 8px var(--dsw-alias-border-l2)',
            },
          },
            h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: 'var(--dsw-alias-state-warning-primary)', flex: '0 0 auto', animation: 'cs-breathe 1.4s ease-in-out infinite' } }),
            // 方案A：stale 现在有两种来源——①本地快照首帧（下方确是缓存）；②fast 部分数据（下方是
            // 实时快数据，只是本机文件还没扫）。文案要分开说，否则会误称「下方为缓存」。
            data && data.partial
              ? M('正在检查本机文件改动…（下方仓库信息已是实时）', 'Scanning local files… (repo info below is live)')
              : (snapTime
                ? M(`正在获取实时状态…（下方为 ${snapTime} 的缓存数据）`, `Fetching live status… (cached at ${snapTime})`)
                : M('正在获取实时状态…（下方为上次缓存）', 'Fetching live status… (cached below)')))
          : null,
      )
    }

    /**
     * 本机路径确认卡。
     * 仓库里存的配置不写死盘符：{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:<key>}}，
     * 落地前要换成这台机器的真实路径。以前只靠脚本自动探测，换机器就猜；现在探测值先填好给你改，
     * 确认过的存进 <dshHome>\config-sync-roots.json，下次不再问。
     */
    function RootsCard(props) {
      const [data, setData] = react.useState(null)
      const [busy, setBusy] = react.useState(false)
      const [err, setErr] = react.useState('')
      const [msg, setMsg] = react.useState('')
      const [editing, setEditing] = react.useState(false)
      const [draft, setDraft] = react.useState(null)
      const [newKey, setNewKey] = react.useState('')
      const [newPath, setNewPath] = react.useState('')

      const snap = (r) => ({
        appRoot: (r && r.roots && r.roots.appRoot) || '',
        dshHome: (r && r.roots && r.roots.dshHome) || '',
        workspaceHome: (r && r.roots && r.roots.workspaceHome) || '',
        // 0.5.02：数据根（工作区/记忆的落脚地）。空 = 用默认值（安装目录的父级\DSH-Workspaces）
        dataRoot: (r && r.storage && r.storage.dataRoot) || '',
        defaultWsPolicy: (r && r.storage && r.storage.defaultWsPolicy) || 'keep',
        custom: { ...((r && r.roots && r.roots.custom) || {}) },
      })

      const load = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callRoots()
          setData(r)
          if (editing) setDraft(snap(r))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      react.useEffect(() => { load() }, [])

      // 只读优先：进卡先只看不改，点「修改」才解锁；没探测到任何根时强制停在编辑态
      const detected = snap(data)
      const forced = !!data && !(detected.appRoot || detected.dshHome || detected.workspaceHome)
      const isEditing = editing || forced

      const startEdit = () => { setDraft(snap(data)); setErr(''); setMsg(''); setEditing(true) }
      const cancelEdit = () => { setEditing(false); setDraft(null); setNewKey(''); setNewPath(''); setErr(''); setMsg('') }
      const setField = (k, v) => setDraft((f) => ({ ...(f || {}), [k]: v }))
      const setCustom = (k, v) => setDraft((f) => ({ ...(f || {}), custom: { ...((f && f.custom) || {}), [k]: v } }))
      const delCustom = (k) => setDraft((f) => {
        const c = { ...((f && f.custom) || {}) }
        delete c[k]
        return { ...(f || {}), custom: c }
      })
      const addCustom = () => {
        const k = newKey.trim()
        const p = newPath.trim()
        if (!k || !p) return
        setDraft((f) => ({ ...(f || {}), custom: { ...((f && f.custom) || {}), [k]: p } }))
        setNewKey(''); setNewPath('')
      }
      const save = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callRoots({ roots: draft })
          setMsg([r.note, ...((r.warns || []).map((w) => `⚠ ${w}`))].filter(Boolean).join(' '))
          setEditing(false)
          setDraft(null)
          await load()
          if (props && typeof props.onRootsSaved === 'function') props.onRootsSaved()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      // 这一区显不显示由父层决定（标题行那个按钮），组件自己不吞自己：
      // 以前在这里 return null，Section 收到的仍是 React 元素、照样渲染分区标题，
      // 页面上就留下一个空标题——那正是 0.3.37 要修掉的显示问题。
      const missing = (data && data.missing) || []
      const rootRows = [
        { key: 'appRoot', label: M('客户端安装目录', 'Client install root'), token: '{{APP_ROOT}}', ph: 'D:\\DeepSeekHarness' },
        { key: 'dshHome', label: M('.dsh 目录', '.dsh folder'), token: '{{DSH_HOME}}', ph: 'C:\\Users\\<user>\\.dsh' },
        { key: 'workspaceHome', label: M('工作区根', 'Workspace root'), token: '{{WORKSPACE_HOME}}', ph: 'D:\\DeepSeekHarness\\workspace' },
      ]
      const shown = isEditing ? draft : detected
      const customKeys = shown ? Object.keys(shown.custom || {}) : []
      const mono = { fontFamily: 'var(--cs-font-mono)', wordBreak: 'break-all' }

      const rootRow = (row) => h('div', { key: row.key, style: S.kvRow },
        h('div', { style: S.kvKey }, row.label),
        isEditing
          ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flex: 1 } },
            h('input', {
              type: 'text', style: S.input, value: ((shown && shown[row.key]) || ''), spellCheck: false,
              placeholder: row.ph,
              onChange: (e) => setField(row.key, e.target.value),
            }),
            // 填错想退回自动探测值：一键填回，免得手抄（appRoot 尤其不该手改）
            (data && data.detected && data.detected[row.key] && data.detected[row.key] !== ((shown && shown[row.key]) || ''))
              ? h('button', {
                type: 'button', style: S.btn, disabled: busy,
                title: M('填回自动探测到的目录', 'Fill in the auto-detected folder'),
                onClick: () => setField(row.key, data.detected[row.key]),
              }, M('用探测值', 'Detected'))
              : null)
          : h('div', { style: S.kvVal },
            h('div', { style: { ...mono, color: (shown && shown[row.key]) ? 'inherit' : 'var(--dsw-alias-text-tertiary, #888)' } },
              (shown && shown[row.key]) || M('（没探测到，点「修改」填一个）', '(not detected - click Edit and fill one in)')),
            h('div', { style: S.footnote }, row.token)),
      )


      // 0.5.6-test.6：落点摘要条 —— 一行说清「本次拉取把东西落到哪、有没有出问题」，
      // 数据来自 apply 写出的 sync-landing-report.json（经 /config-sync/roots 的 landing 字段带回）。
      const land = (data && data.landing) || null
      const landTone = !land || !land.total
        ? null
        : (land.blocked || land.hard || land.outside)
          ? { fg: 'var(--dsw-alias-state-danger-primary, #c0392b)', bg: 'var(--dsw-alias-state-danger-surface, #fdeceb)', bd: '#f6cfcb', label: M('落点受阻', 'Landing blocked') }
          : land.soft
            ? { fg: 'var(--dsw-alias-state-warn-primary)', bg: 'var(--dsw-alias-state-warn-surface, #fdf4e3)', bd: '#f6e3c4', label: M('待确认', 'Needs confirm') }
            : { fg: 'var(--dsw-alias-state-success-primary, #2e7d32)', bg: 'var(--dsw-alias-state-success-surface, #eef8f1)', bd: '#cde9d8', label: M('全部就绪', 'All good') }
      const landParts = land && land.total
        ? [
          M(`本次落点 ${land.total} 项`, `${land.total} landing(s)`),
          land.outside ? M(`${land.outside} 项不在本机根内`, `${land.outside} outside local roots`) : M('全部在本机根内', 'all inside local roots'),
          land.soft ? M(`${land.soft} 项只有推导值（拉取前先确认）`, `${land.soft} derived-only (confirm before pulling)`) : '',
          land.missing ? M(`${land.missing} 个占位符没展开`, `${land.missing} unresolved token(s)`) : '',
          land.written ? M(`已写入/纠正 ${land.written} 项`, `${land.written} written`) : '',
          land.at ? M(`${String(land.at).replace('T', ' ').slice(11, 16)} 生成`, `at ${String(land.at).slice(11, 16)}`) : '',
        ].filter(Boolean)
        : []
      const landingStrip = landTone
        ? h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
            margin: '10px 0 4px', padding: '9px 12px', borderRadius: '11px',
            background: landTone.bg, border: `1px solid ${landTone.bd}`,
          },
        },
          h('span', {
            style: {
              display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', fontWeight: 700,
              letterSpacing: '0.3px', color: landTone.fg, whiteSpace: 'nowrap',
            },
          },
            h('span', { style: { width: '6px', height: '6px', borderRadius: '50%', background: landTone.fg } }),
            landTone.label),
          h('span', { style: { fontSize: '12.5px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)', minWidth: 0 } },
            landParts.map((t, i) => h(react.Fragment, { key: i },
              i ? h('span', { style: { color: 'var(--dsw-alias-label-quaternary, #c8cfdb)', margin: '0 7px' } }, '|') : null,
              t))),
          land.kind
            ? h('span', { style: { ...S.chip, marginLeft: 'auto', color: 'var(--dsw-alias-label-tertiary)' } },
              land.kind === 'pull' ? M('拉取', 'pull') : land.kind === 'preflight' ? M('预检', 'preflight') : land.kind)
            : null,
        )
        : null

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('本机路径', 'Local paths')),
          h('div', { style: { flex: 1 } }, null),
          // 待确认也算告警：chip 用橙色
          missing.length
            ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`待确认 ${missing.length} 项`, `${missing.length} to confirm`))
            : (data
              ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-success-primary, #2e7d32)' } }, M('已确认', 'Confirmed'))
              : null),
          isEditing && forced
            ? h('div', { style: { ...S.hint, flex: 1 } }, M('没探测到路径，先填好再保存', 'Nothing detected - fill these in first'))
            : null,
          h('div', { style: S.actions },
            isEditing
              ? h(react.Fragment, null,
                h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !draft, onClick: save },
                  busy ? M('保存中…', 'Saving…') : M('保存', 'Save')),
                forced ? null : h('button', { type: 'button', style: S.btn, disabled: busy, onClick: cancelEdit }, M('取消', 'Cancel')),
              )
              : h('button', { type: 'button', style: S.btn, disabled: !data || busy, onClick: startEdit }, M('修改', 'Edit')),
            h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load },
              busy ? M('读取中…', 'Loading…') : M('重新读取', 'Reload')),
          ),
        ),
        landingStrip,
        // 待确认路径也算告警，块标题随徽标一起用橙色（明细列表照旧）
        missing.length
          ? h('div', { style: { ...S.panel, gap: '4px' } },
            h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`上次拉取有 ${missing.length} 项配置没写进去（它们引用的目录这台机器还没确认）：填好下面的路径再保存，之后重新拉取一次即可。`,
                `${missing.length} config(s) were skipped during the last pull (the folders they reference are not confirmed on this machine): fill in the paths below, save, then pull again.`)),
            missing.slice(0, 20).map((m, i) => h('div', { key: i, style: S.hint },
              `· ${m.token || '?'} — ${m.label || m.file || ''}${m.hint ? `：${m.hint}` : ''}`)))
          : null,
        shown
          ? rootRows.map(rootRow)
          : h('div', { style: S.hint }, M('读取中…', 'Loading…')),
        // 0.5.02：数据根 —— 工作区与记忆的落脚地。默认「安装目录的父级\DSH-Workspaces」，
        // 放进安装目录里会在覆盖升级时被整目录替换（这次丢数据就是这么来的）。
        data
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('数据根', 'Data root')),
            isEditing
              ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flex: 1 } },
                h('input', {
                  type: 'text', style: S.input, value: (shown && shown.dataRoot) || '', spellCheck: false,
                  placeholder: (data.storage && data.storage.defaultDataRoot) || 'G:\\DSH-Workspaces',
                  onChange: (e) => setField('dataRoot', e.target.value),
                }),
                h('button', {
                  type: 'button', style: S.btn, disabled: busy,
                  title: M('填回默认值（安装目录的父级\\DSH-Workspaces）', 'Fill in the default (parent of the install folder + \\DSH-Workspaces)'),
                  onClick: () => setField('dataRoot', (data.storage && data.storage.defaultDataRoot) || ''),
                }, M('用默认值', 'Default')))
              : h('div', { style: S.kvVal },
                h('div', { style: mono }, (shown && shown.dataRoot) || M('（未设置，用默认值）', '(not set - default is used)')),
                h('div', { style: S.footnote },
                  M(
                    `来源：${(data.storage && data.storage.dataRootSource) || 'derived'} · 默认 ${(data.storage && data.storage.defaultDataRoot) || '（安装目录父级\\DSH-Workspaces）'}`,
                    `Source: ${(data.storage && data.storage.dataRootSource) || 'derived'} · default ${(data.storage && data.storage.defaultDataRoot) || '(parent of the install folder + \\DSH-Workspaces)'}`))))
          : null,
        // 记忆（mnemon）目录：跟着数据走，换机器由插件按本机实际位置对齐
        data && data.storage
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('记忆目录', 'Memory folder')),
            h('div', { style: S.kvVal },
              h('div', { style: mono }, data.storage.mnemonDir || M('（没解析到）', '(not resolved)')),
              h('div', { style: S.footnote },
                M(
                  `来源：${({ env: '环境变量 MNEMON_DATA_DIR', config: '本机 cordis.patch.yml', derived: '默认（安装目录\\mnemon）' })[data.storage.mnemonSource] || data.storage.mnemonSource || '?'} · 拉取时自动对齐到本机`,
                  `Source: ${({ env: 'MNEMON_DATA_DIR', config: 'local cordis.patch.yml', derived: 'default (install folder\\mnemon)' })[data.storage.mnemonSource] || data.storage.mnemonSource || '?'} · realigned on every pull`))))
          : null,
        shown && customKeys.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            h('div', { style: S.footnote }, M('自选目录（插件装在别处时要指定）', 'Custom folders (needed when plugins live elsewhere)')),
            customKeys.map((k) => h('div', { key: `c-${k}`, style: S.kvRow },
              h('div', { style: S.kvKey }, `ROOT:${k}`),
              isEditing
                ? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start' } },
                  h('input', {
                    type: 'text', style: S.input, value: (shown.custom && shown.custom[k]) || '', spellCheck: false,
                    placeholder: M('这台机器上对应的绝对路径', 'Absolute path on this machine'),
                    onChange: (e) => setCustom(k, e.target.value),
                  }),
                  h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => delCustom(k) }, M('删除', 'Remove')),
                )
                : h('div', { style: S.kvVal },
                  h('div', { style: mono }, (shown.custom && shown.custom[k]) || M('（空）', '(empty)')),
                  h('div', { style: S.footnote }, `{{ROOT:${k}}}`)),
            )))
          : null,
        isEditing
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('新增目录', 'Add folder')),
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('input', {
                type: 'text', style: { ...S.input, maxWidth: '160px' }, value: newKey, spellCheck: false,
                placeholder: M('键名，如 comfyui', 'key, e.g. comfyui'),
                onChange: (e) => setNewKey(e.target.value.replace(/[^A-Za-z0-9_.-]/g, '')),
              }),
              h('input', {
                type: 'text', style: { ...S.input, maxWidth: '320px' }, value: newPath, spellCheck: false,
                placeholder: M('这台机器上的绝对路径', 'Absolute path on this machine'),
                onChange: (e) => setNewPath(e.target.value),
              }),
              h('button', { type: 'button', style: S.btn, disabled: !newKey.trim() || !newPath.trim(), onClick: addCustom }, M('添加', 'Add')),
            ))
          : null,
        data && data.detected && !isEditing
          ? h('div', { style: S.footnote },
            M(
              `自动探测：安装目录 ${data.detected.appRoot || '（没找到）'}；.dsh ${data.detected.dshHome || '?'}；工作区根 ${data.detected.workspaceHome || '（从工作区登记表推不出来）'}`,
              `Detected: app root ${data.detected.appRoot || '(not found)'}; .dsh ${data.detected.dshHome || '?'}; workspace root ${data.detected.workspaceHome || '(could not infer from the workspace registry)'}`,
            ))
          : null,
        data && data.overwrite && data.overwrite.total
          ? h('div', { style: { ...S.panel, gap: '4px' } },
            h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-warn-primary)' } },
              M(`上次拉取覆盖了 ${data.overwrite.total} 份本机配置（覆盖前的版本已备份）。如果那些是你刚改的路径，得先「推送」再「拉取」才能保住。`,
                `The last pull overwrote ${data.overwrite.total} local config file(s) (previous versions are backed up). If those were your own edits, push first and pull after, or they are lost.`)),
            data.overwrite.items.slice(0, 6).map((it, i) => h('div', { key: `ov-${i}`, style: S.hint },
              `· ${it.label || it.repo}${it.backup ? `（备份 ${it.backup}）` : ''}`)))
          : null,
        data && data.file
          ? h('div', { style: S.footnote }, M(`存在：${data.file}（本机私有，不进仓库）`, `Stored at: ${data.file} (local only, never committed)`))
          : null,
        data
          ? h('div', { style: S.footnote }, M(
            '改动只影响之后的推送/拉取：已经落到本机的配置，要再拉取一次才会用上新路径。',
            'Changes apply to the next push/pull: configs already applied on this machine pick up the new paths only on the next pull.'))
          : null,
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`失败：${err}`, `Failed: ${err}`)) : null,
      )
    }

    /**
     * 问题反馈卡：写进仓库的 feedback\ 目录并推到云端，另一台机器拉取后同样能看到。
     * 推送失败不算失败：文件已经留在本机仓库里，下次推送会一起上去。
     */
    /** 问题反馈：提交即建 GitHub Issue（label feedback），列表读 Issue，点「已解决」就关单。 */
    function FeedbackCard() {
      const empty = { connected: false, repo: '', label: 'feedback', items: [], counts: { open: 0, closed: 0, total: 0 }, outbox: [], error: '', ghFile: '', version: '', owner: '', login: '', canClose: false, readAnon: false, note: '' }
      const [st, setSt] = react.useState(empty)
      const [title, setTitle] = react.useState('')
      const [text, setText] = react.useState('')
      const [token, setToken] = react.useState('')
      const [askToken, setAskToken] = react.useState(false)
      const [busy, setBusy] = react.useState(false)
      const [msg, setMsg] = react.useState('')
      const [err, setErr] = react.useState('')
      // 筛选：状态走本地过滤（一次拉全量、计数才准），关键词也本地过，输入即筛，不打接口
      const [filter, setFilter] = react.useState('open')
      const [kw, setKw] = react.useState('')

      const load = async () => {
        setBusy(true)
        try {
          const r = await callFeedback(null)
          setSt({ ...empty, ...r })
          setErr(String(r.error || ''))
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      // 0.4.63 提速：问题反馈首屏就打 GitHub API（实测冷 1.4~3.7s），卡片在页面最底部，
      // 改为浏览器空闲后再拉，让首屏状态/开关先出来；用户手动操作仍走 load() 立即刷新。
      react.useEffect(() => {
        let alive = true
        const run = () => { if (alive) load() }
        const ric = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback : null
        const id = ric ? ric(run, { timeout: 3000 }) : setTimeout(run, 1800)
        return () => { alive = false; if (ric && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(id); else clearTimeout(id) }
      }, [])

      const submit = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callFeedback({ title, body: text })
          if (r && r.needToken && r.fallbackUrl) {
            // 没有令牌：把这单交给浏览器——预填好标题/正文/环境块，登录状态下点一下就建好了
            try { window.open(r.fallbackUrl, '_blank', 'noopener') } catch { }
            setMsg(M('没有令牌，已打开浏览器里的新建 issue 页面（标题和正文都填好了），点一下提交即可。', 'No token: opened the prefilled new-issue page in the browser - press submit there.'))
          } else if (r && r.number) {
            setMsg(M(`已建 Issue #${r.number}，列表里能看到，网页上也点得开。`, `Issue #${r.number} created; it shows in the list and opens in the browser.`))
            setTitle('')
            setText('')
          } else {
            setMsg(M(`没连上 GitHub（${(r && r.error) || '网络不通'}），已存进本机待发队列（${r ? r.remaining : 0} 条），联网后点「补发」。`,
              `Could not reach GitHub (${(r && r.error) || 'network'}). Saved to the local queue (${r ? r.remaining : 0} item(s)); press Flush when online.`))
          }
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const saveToken = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          await callFeedback({ token }, { query: { action: 'token' } })
          setToken('')
          setAskToken(false)
          setMsg(M('令牌已存到本机（不进仓库），连接正常。', 'Token saved locally (never committed); connection works.'))
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const flush = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await callFeedback({}, { query: { action: 'flush' } })
          setMsg(M(`补发 ${(r.sent || []).length} 条，还剩 ${r.remaining || 0} 条。`, `Flushed ${(r.sent || []).length}, ${r.remaining || 0} left.`))
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const setState = async (number, next) => {
        setBusy(true); setErr('')
        try {
          await callFeedback({ state: next }, { query: { number }, method: 'PATCH' })
          await load()
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally { setBusy(false) }
      }

      const fmt = (s) => {
        if (!s) return '?'
        try { return new Date(s).toLocaleString(localeNow(), { hour12: false }) } catch { return s }
      }

      const dot = (color) => h('span', {
        style: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', background: color, marginRight: '6px', verticalAlign: 'middle' },
      }, null)

      const open = st.counts.open
      const closed = st.counts.closed
      const total = st.counts.total || st.items.length

      // 关键词：编号、标题、作者、正文都算（正文是 Issue 的 body，含环境块）
      const shown = st.items.filter((it) => {
        if (filter === 'open' && it.state !== 'open') return false
        if (filter === 'closed' && it.state !== 'closed') return false
        const q = kw.trim().toLowerCase()
        if (!q) return true
        const hay = `${it.number} ${it.title || ''} ${it.user || ''} ${it.body || ''}`.toLowerCase()
        return hay.includes(q)
      })

      const seg = (key, label) => h('button', {
        key,
        type: 'button',
        style: filter === key ? S.btnPrimary : S.btn,
        onClick: () => setFilter(key),
      }, label)

      return h('div', { className: 'cs-card', style: S.card },
        h('div', { style: S.cardHead },
          h('div', { style: S.cardTitle }, M('问题反馈', 'Feedback')),
          h('div', { style: { flex: 1 } }, null),
          h('span', { style: S.chip }, M(`${open} 待处理 / 共 ${total}`, `${open} open / ${total} total`)),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: load }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('连接', 'Connect')),
          h('div', { style: S.kvVal },
            h('div', null,
              dot(st.canClose ? 'var(--dsw-alias-state-success-primary, #35a854)' : (st.items.length ? 'var(--dsw-alias-state-warning-primary, #d97706)' : 'var(--dsw-alias-state-error-primary)')),
              st.canClose
                ? M(`GitHub ${st.repo} · 已用 ${st.login} 登录（可提交、可关单）`, `GitHub ${st.repo} · signed in as ${st.login} (can submit and close)`)
                : st.connected
                  ? M(`GitHub ${st.repo} · 令牌属于 ${st.login || '?'}，不是仓库所有者，只能读和提交`, `GitHub ${st.repo} · token belongs to ${st.login || '?'}, not the repo owner: read and submit only`)
                  : st.readAnon
                    ? M(`GitHub ${st.repo} · 匿名读取（公开仓库，不需要令牌；提交走浏览器）`, `GitHub ${st.repo} · anonymous read (public repo, no token; submit via browser)`)
                    : M('还没连上 GitHub（令牌没取到或网络不通）', 'Not connected to GitHub (no token or no network)'),
            ),
            h('div', { style: S.footnote },
              st.note || (st.ghFile ? M(`令牌/仓库记在 ${st.ghFile}（本机私有，不进仓库）`, `Token and repo live in ${st.ghFile} (local only, never committed)`) : null)),
          ),
        ),
        (askToken || !st.connected)
          ? h('div', { style: S.kvRow },
            h('div', { style: S.kvKey }, M('令牌', 'Token')),
            h('div', { style: { ...S.kvVal, display: 'flex', gap: '8px' } },
              h('input', {
                type: 'password', style: S.input, value: token, spellCheck: false, autoComplete: 'off',
                placeholder: M('粘贴 GitHub 令牌（一次即可；留空则读本机 git 凭据）', 'Paste a GitHub token (once); leave empty to reuse the local git credential'),
                onChange: (e) => setToken(e.target.value),
              }),
              h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !token.trim(), onClick: saveToken }, M('保存', 'Save')),
            ),
          )
          : null,
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('标题', 'Title')),
          h('input', {
            type: 'text', style: S.input, value: title, spellCheck: false,
            placeholder: M('一句话说清是什么问题（例如：拉取后桌宠配置没跟着过来）', 'One line about the problem (e.g. pet config did not come over after a pull)'),
            onChange: (e) => setTitle(e.target.value),
          }),
        ),
        h('div', { style: S.kvRow },
          h('div', { style: S.kvKey }, M('详情', 'Details')),
          h('textarea', {
            style: { ...S.input, minHeight: '64px', resize: 'vertical', fontFamily: 'inherit' },
            value: text, spellCheck: false, rows: 3,
            placeholder: M('现象、期望、怎么复现（版本、机器、时间会自动附在末尾）', 'What happened, what you expected, how to reproduce (version, machine and time are appended automatically)'),
            onChange: (e) => setText(e.target.value),
          }),
        ),
        h('div', { style: S.actions },
          h('button', { type: 'button', style: S.btnPrimary, disabled: busy || !title.trim(), onClick: submit },
            busy ? M('提交中…', 'Submitting…') : M('提交到 GitHub', 'Submit to GitHub')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: () => setAskToken(!askToken) },
            M(askToken ? '收起令牌' : '换令牌', askToken ? 'Hide token' : 'Change token')),
          st.outbox.length
            ? h('button', { type: 'button', style: S.btn, disabled: busy, onClick: flush }, M(`补发 ${st.outbox.length} 条`, `Flush ${st.outbox.length}`))
            : null,
          h('div', { style: S.footnote }, M('反馈是 GitHub Issue，另一台机器打开面板看到的是同一份', 'Each report is a GitHub Issue; the other machine sees the same list')),
        ),
        msg ? h('div', { style: S.hint }, msg) : null,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`失败：${err}`, `Failed: ${err}`)) : null,
        st.outbox.length
          ? h('div', { style: S.hint }, M(`本机还有 ${st.outbox.length} 条没发出去（网络恢复后点「补发」）`, `${st.outbox.length} item(s) still queued locally (press Flush when the network is back)`))
          : null,
        st.items.length
          ? h('div', { style: { ...S.panel, gap: '8px' } },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              seg('open', M(`未解决 ${open}`, `Open ${open}`)),
              seg('closed', M(`已解决 ${closed}`, `Closed ${closed}`)),
              seg('all', M(`全部 ${total}`, `All ${total}`)),
              h('div', { style: { flex: 1 } }, null),
              h('input', {
                type: 'text', style: { ...S.input, maxWidth: '260px' }, value: kw, spellCheck: false,
                placeholder: M('搜索：编号 / 标题 / 内容', 'Search: number / title / body'),
                onChange: (e) => setKw(e.target.value),
              }),
              kw ? h('button', { type: 'button', style: S.btn, onClick: () => setKw('') }, M('清空', 'Clear')) : null,
            ),
            h('div', { style: S.footnote },
              M(`显示 ${shown.length} / ${filter === 'all' ? total : (filter === 'open' ? open : closed)} 条${kw ? `（关键词「${kw}」）` : ''}；列表最多读 150 条，更早的请点 GitHub 页`,
                `${shown.length} of ${filter === 'all' ? total : (filter === 'open' ? open : closed)} shown${kw ? ` (keyword "${kw}")` : ''}; at most 150 read, older ones on the GitHub page`)),
            shown.length
              ? shown.slice(0, 30).map((it) => h('div', { key: it.number, style: S.kvRow },
                h('div', { style: { ...S.kvKey, width: '42px', minWidth: '42px' } }, `#${it.number}`),
                h('div', { style: S.kvVal },
                  h('a', {
                    href: it.url, target: '_blank', rel: 'noreferrer',
                    style: { color: 'inherit', textDecoration: 'none', cursor: 'pointer' },
                  }, it.title || '(无标题)'),
                  h('div', { style: S.footnote },
                    `${it.state} · ${fmt(it.createdAt)}${it.user ? ` · ${it.user}` : ''}${it.comments ? ` · ${it.comments} 条评论` : ''}`,
                    // 0.4.28：标出这条是插件提交的还是网页直接开的。
                    // 之前列表只查带 feedback 标签的 issue，网页直提的（issue #3）根本不会出现在这里。
                    it.viaPlugin
                      ? h('span', { style: { marginLeft: '6px', fontSize: '10px', padding: '0 5px', borderRadius: '3px', background: 'var(--dsw-alias-bg-secondary, #f0f0f2)', color: 'var(--dsw-alias-label-secondary)' } }, M('面板提交', 'from panel'))
                      : h('span', { style: { marginLeft: '6px', fontSize: '10px', padding: '0 5px', borderRadius: '3px', background: 'var(--dsw-alias-state-warn-tertiary, #fef3c7)', color: 'var(--dsw-alias-state-warning-primary, #bf8700)' } }, M('GitHub 网页', 'opened on GitHub')))),
                h('button', {
                  type: 'button',
                  style: S.btn,
                  disabled: busy || !st.canClose,
                  title: st.canClose ? '' : M('只有仓库所有者能关单', 'Only the repo owner can close issues'),
                  onClick: () => setState(it.number, it.state === 'closed' ? 'open' : 'closed'),
                }, !st.canClose ? M('仅所有者', 'Owner only') : (it.state === 'closed' ? M('重开', 'Reopen') : M('已解决', 'Resolve'))),
              ))
              : h('div', { style: S.footnote }, kw ? M('没有匹配的反馈，换个关键词或清空搜索。', 'Nothing matches; try another keyword or clear the search.') : M('这个状态下没有反馈。', 'No feedback in this state.')),
          )
          : h('div', { style: S.footnote }, M('还没有反馈记录。', 'No feedback yet.')),
        h('div', { style: S.footnote },
          M('读列表不用令牌；提交和关单要令牌，且只有仓库所有者能关单。没令牌时提交会打开浏览器里预填好的页面。',
            'Reading needs no token (public repo, 60 anonymous requests/hour); submitting and closing do, and only the repo owner can close. Without a token, submitting opens a prefilled new-issue page in the browser.')),
      )
    }

    /** 侧栏行的图标：两条反向箭头（同步）。宿主会按 id 处理点击与选中态。 */
    function SidebarIcon(owner) {
      const size = (owner && owner.size) || 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M3 5.5h8.5' }),
        h('path', { d: 'M9.2 3.2 11.5 5.5 9.2 7.8' }),
        h('path', { d: 'M13 10.5H4.5' }),
        h('path', { d: 'M6.8 8.2 4.5 10.5 6.8 12.8' }),
      )
    }

    /** 设置 → 通用 里的一行摘要（保留入口，不重复大面板）。 */
    function ConfigSyncRow() {
      const { data, err, busy, refresh } = useSync()
      const [open, setOpen] = react.useState(false)
      const [actBusy, setActBusy] = react.useState('')
      const [actMsg, setActMsg] = react.useState('')
      const [actErr, setActErr] = react.useState('')
      const summary = summarize(data)
      const repo = (data && data.repo) || {}
      const canPull = repo.pullAllowed === true
      const canPush = repo.pushAllowed === true

      // 远端数字不刷新的根因有两层：
      // 1) 落后/领先来自 git tracking ref，必须 fetch 才更新 —— check 动作会 fetch；
      // 2) 用户说的「没更新」还包括本机还没 capture 进仓库的待同步数据 —— 后端已并进 repo.uncommitted/pending。
      // 「刷新」按钮与展开时的自动刷新都走这条链：先 check（fetch），再 refresh 拉新快照。
      const refreshRemoteNow = react.useCallback(async () => {
        try { await callAuto({ action: 'check' }) } catch { /* 离线就按本机缓存显示，不打扰 */ }
        refresh()
      }, [refresh])
      react.useEffect(() => {
        if (!open) return
        refreshRemoteNow()
        const timer = setInterval(refreshRemoteNow, 30000)
        return () => { clearInterval(timer) }
      }, [open, refreshRemoteNow])

      // 立即拉取 / 立即推送：和大面板「自动同步」卡同一条 /config-sync/auto 队列，
      // 点完排队、关掉 DSH 后由 post-exit.ps1 真正执行（本进程不自己动手）。
      const actNow = async (action) => {
        setActBusy(action); setActErr(''); setActMsg('')
        try {
          const res = await callAuto({ action })
          setActMsg(res.closeRequested
            ? M('已排队：客户端马上关闭，退出后执行；拉取完成后按设置自动重开', 'Queued: the client closes now and the sync runs after exit; it relaunches per your settings when pulling finishes')
            : M('已排队：退出 DSH 后自动执行', 'Queued: runs automatically after DSH exits'))
          refresh()
        } catch (e) { setActErr(String((e && e.message) || e)) } finally { setActBusy('') }
      }

      const head = h('div', { style: S.head },
        h('div', { style: S.headText },
          h('div', { style: S.title }, M('配置同步', 'Config Sync')),
          h('div', { style: S.sub }, busy ? M('检测中…', 'Checking…') : summary.text),
          data ? h('div', { style: S.sub }, `app ${data.version.local || '?'} / ${M('契约', 'contract')} ${data.version.contract || '?'}`) : null,
        ),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 } },
          h('span', { className: 'cs-chip cs-chip-' + summary.kind, style: chipStyle(summary.kind) }, chipLabel(summary.kind)),
          h('button', { type: 'button', style: S.btn, onClick: () => setOpen((v) => !v) }, open ? M('收起', 'Collapse') : M('查看', 'View')),
          h('button', { type: 'button', style: S.btn, disabled: busy, onClick: refreshRemoteNow }, busy ? M('刷新中…', 'Refreshing…') : M('刷新', 'Refresh')),
        ),
      )

      if (!open) {
        return h('div', { className: 'cs-scope', style: S.row }, head,
          err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`读取失败：${err}`, `Read failed: ${err}`)) : null)
      }

      return h('div', { className: 'cs-scope', style: S.row },
        head,
        err ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, M(`读取失败：${err}`, `Read failed: ${err}`)) : null,
        h('div', { style: S.panel },
          data ? h(Kv, {
            k: M('仓库', 'Repo'),
            v: data.repo.exists
              ? `${data.repo.path} (${data.repo.branch || '?'} @ ${data.repo.head || '?'})`
              : M('还没配置（请到面板里设置）', 'Not configured (set it in the panel)'),
          }) : null,
          data ? h(Kv, {
            k: M('远端', 'Remote'),
            v: data.repo.behind === null
              ? M('读不到', 'Unavailable')
              : M(
                `落后 ${data.repo.behind} · 领先 ${data.repo.ahead} · 未提交 ${uncommittedOf(data.repo)}` + (data.repo.pending ? `（本机待同步 ${data.repo.pending}）` : ''),
                `behind ${data.repo.behind} · ahead ${data.repo.ahead} · uncommitted ${uncommittedOf(data.repo)}` + (data.repo.pending ? ` (${data.repo.pending} pending on this machine)` : ''),
              ),
          }) : null,
          data ? h(Kv, {
            k: 'bundle',
            v: M(
              `${data.bundles.total} 项，解析不到 ${data.bundles.unresolved.length} 项` + (data.bundles.unresolved.length ? `：${data.bundles.unresolved.join(', ')}` : ''),
              `${data.bundles.total} total, ${data.bundles.unresolved.length} unresolved` + (data.bundles.unresolved.length ? `: ${data.bundles.unresolved.join(', ')}` : ''),
            ),
          }) : null,
          data && data.remote ? h(Kv, { k: M('远端地址', 'Remote URL'), v: data.remote.url || M('（未配置）', '(not set)') }) : null,
          data && data.remote ? h(Kv, { k: M('SSH 私钥', 'SSH key'), v: data.remote.sshKey || M('（未配置）', '(not set)') }) : null,
          data ? h(Advice, { items: data.advice }) : null,
          h('div', { style: S.actions },
            h('button', {
              type: 'button',
              style: canPull ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
              disabled: Boolean(actBusy) || !canPull,
              // 文案分叉是刻意的，与「自动同步」卡不同：本摘要行的推送按钮固定显示「立即推送」，
              // 两边都空时那次推送即初始化推送；自动同步卡在 initMode 会把按钮切成「初始化推送」。
              // 两处场景不同，各自指引与旁边按钮标签一致，保留原口径。
              title: canPull ? '' : M('云端还是空的：没有内容可拉，先「立即推送」', 'The cloud is still empty — nothing to pull, push first'),
              onClick: () => actNow('pull-now'),
            }, actBusy === 'pull-now' ? M('排队中…', 'Queueing…') : M('立即拉取（会关闭 DSH）', 'Pull now (closes DSH)')),
            h('button', {
              type: 'button',
              style: canPush ? S.btnPrimary : { ...S.btnPrimary, opacity: 0.5, cursor: 'not-allowed' },
              disabled: Boolean(actBusy) || !canPush,
              title: canPush ? '' : M('本机还是空的、云端已有内容：先「立即拉取」', 'The local repo is empty while the cloud has content — pull first'),
              onClick: () => actNow('push-now'),
            }, actBusy === 'push-now' ? M('排队中…', 'Queueing…') : M('立即推送（会关闭 DSH）', 'Push now (closes DSH)')),
          ),
          actErr ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } }, actErr) : null,
          actMsg ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-success-primary)' } }, actMsg) : null,
        ),
      )
    }

    /**
     * 上次自动同步的结果是否该弹：15 分钟内 + 这次进程没弹过。
     * 返回提示文案，不该弹就返回空串；命中后立刻记进 localStorage（同一条只弹一次）。
     */
    function takeFreshResult(last) {
      if (!last || !last.at) return ''
      const age = Date.now() - last.at
      if (age < 0 || age > 15 * 60 * 1000) return ''
      let seen = ''
      try { seen = window.localStorage.getItem('dsh-config-sync:lastResultAt') || '' } catch { }
      if (seen === String(last.at)) return ''
      try { window.localStorage.setItem('dsh-config-sync:lastResultAt', String(last.at)) } catch { }
      const who = last.mode === 'pull' ? M('自动拉取', 'Auto pull') : M('自动推送', 'Auto push')
      return last.ok
        ? M(`${who}完成：${last.message}`, `${who} finished: ${last.message}`)
        : M(
          `${who}失败：${last.message}${last.log ? '（日志：' + last.log + '）' : ''}`,
          `${who} failed: ${last.message}${last.log ? ' (log: ' + last.log + ')' : ''}`,
        )
    }

    /**
     * 客户端一打开就弹上次同步结果 —— 以前只在「配置同步」面板里弹，
     * 用户关掉 DSH 让它推送完、再打开 DSH 看到的却是毫无提示的主界面，必须自己点进面板才知道。
     * 这里不依赖面板挂载：直接查一次 status，自己 append 一个浮层，5 秒后收回。
     */
    function showResultToast(text) {
      try {
        const box = document.createElement('div')
        box.textContent = text
        box.style.cssText = [
          'position:fixed', 'left:50%', 'top:24px', 'transform:translateX(-50%)',
          'z-index:2147483000', 'padding:10px 16px', 'border-radius:8px',
          'font-size:13px', 'line-height:1.5', 'max-width:70vw', 'word-break:break-all',
          'box-shadow:0 6px 18px var(--dsw-alias-border-l2)',
          'background:var(--dsw-alias-settings-card-fill)',
          'border:1px solid var(--dsw-alias-border-l2)',
          'color:var(--dsw-alias-label-primary)', 'pointer-events:none',
        ].join('; ')
        document.body.appendChild(box)
        setTimeout(() => { try { box.remove() } catch { } }, 5000)
      } catch (error) {
        try { console.warn('[dsh-config-sync] startup toast failed:', error) } catch { }
      }
    }

    async function announceLastResult() {
      try {
        // 0.4.63：面板首帧已拉过 status 并写进 5 秒缓存，直接复用，省一次约 1.1s 往返；
        // 只有缓存不新鲜（面板没挂载/路由刚起）时才自己拉一次。
        let data = null
        if (statusSnap.data && Date.now() - statusSnap.at < 5000) data = statusSnap.data
        else {
          const res = await fetch('/config-sync/status', { cache: 'no-store', credentials: 'same-origin' })
          if (!res.ok) return
          data = await res.json()
        }
        const text = takeFreshResult(data && data.auto && data.auto.lastResult)
        if (text) showResultToast(text)
      } catch { /* 插件路由还没起好就静默跳过，面板里仍会显示同一结果 */ }
    }

    // ==================== 0.4.73：待拉取常驻提示（shell.overlay） ====================
    // 需求：自动推送和自动拉取都开、且本机有待推送又云端有待拉取时，用户不能只看到「待推送」就把
    // 待拉取忽略了。这里在画面右下角常驻一个浮窗，只要 drift.behind > 0 就提示「云端有 N 个提交待拉取」，
    // 给「关闭本次」和「立即拉取」两个按钮。它是告知层，不改 pull-priority 排队逻辑。
    //   - 触发：B 策略 —— 启动 1.5s 后先 check-fast（本地 tracking ref，毫秒级）秒显，异步再发一次
    //     原 check（git fetch 真校正），之后每 2 分钟 check-fast 复查；behind=0 自动收起。
    //   - 关闭：A 策略 —— 内存指纹式 dismiss，记下 `${branch}:${head}:${behind}`，同一批不再弹，
    //     远端 head 变化（又来新提交）指纹变了就重新提示；只存内存，重启进程会重新提示。
    //   - 降级：优先注册 shell.overlay 槽位（宿主统一浮层，不 append body）；老宿主没有该槽位时
    //     静默跳过，面板里的原有信息不受影响。
    const PN_FAST_DELAY_MS = 1500
    const PN_RECHECK_MS = 2 * 60 * 1000
    let pnState = { visible: false, drift: null, busy: false, msg: '' }
    let pnListeners = new Set()
    let pnInFlight = false
    let pnAccurateInFlight = false
    let pnRecheckTimer = null
    let pnDismissedFingerprint = ''

    function pnSubscribe(fn) {
      pnListeners.add(fn)
      return () => { try { pnListeners.delete(fn) } catch { } }
    }
    function pnSet(patch) {
      pnState = Object.assign({}, pnState, patch)
      for (const fn of Array.from(pnListeners)) { try { fn(pnState) } catch { } }
    }
    function pnFingerprint(drift) {
      if (!drift) return ''
      return `${drift.branch || ''}:${drift.head || ''}:${Number(drift.behind) || 0}`
    }
    /** 把一次 drift 观测落到浮窗状态：behind>0 且不是已 dismiss 的同一批 → 显示。 */
    function pnApplyDrift(drift) {
      const behind = Number(drift && drift.behind) || 0
      const fp = pnFingerprint(drift)
      if (behind > 0 && fp !== pnDismissedFingerprint) {
        pnSet({ visible: true, drift, busy: false, msg: '' })
      } else {
        pnSet({ visible: false, drift, busy: false, msg: '' })
      }
    }
    /** 毫秒级快查：本地 tracking ref，不发 fetch。 */
    async function pnCheckFast() {
      const res = await fetch('/config-sync/auto', {
        method: 'POST', cache: 'no-store', credentials: 'same-origin',
        headers: jsonHeaders(), body: JSON.stringify({ action: 'check-fast' }),
      })
      const text = await res.text()
      let body = null
      try { body = text ? JSON.parse(text) : null } catch { return null }
      if (!res.ok || !body || body.ok !== true) return null
      return body.drift || null
    }
    /** 首显后的真校正：原 check（git fetch），结果走同一 pnApplyDrift。 */
    async function pnAccurateOnce() {
      if (pnAccurateInFlight) return
      pnAccurateInFlight = true
      try {
        const body = await callAuto({ action: 'check' })
        pnApplyDrift(body && body.drift)
      } catch { /* 静默：校正失败就保留快显结果 */ }
      finally { pnAccurateInFlight = false }
    }
    async function pnTick() {
      if (pnInFlight) return
      pnInFlight = true
      try {
        const drift = await pnCheckFast()
        pnApplyDrift(drift)
      } catch { /* 静默：插件路由没起来就下次复查 */ }
      finally { pnInFlight = false }
      // 快显之后再发一次真校正（不 await，避免拖住定时循环）
      try { pnAccurateOnce() } catch { }
    }
    function pnDismiss() {
      pnDismissedFingerprint = pnFingerprint(pnState.drift)
      pnSet({ visible: false, msg: '' })
    }
    async function pnPullNow() {
      try {
        pnSet({ busy: true, msg: M('已排队，DSH 退出后自动拉取。', 'Queued — pull runs when DSH exits.') })
        await callAuto({ action: 'pull-now' })
        pnDismiss()
      } catch (error) {
        pnSet({ busy: false, msg: M('排队失败：', 'Queue failed: ') + String((error && error.message) || error) })
      }
    }

    /** 浮窗组件：订阅内存 store；宿主 shell.overlay 槽位负责定位，组件只画卡片。 */
    function PullNoticeOverlay() {
      const [state, setState] = react.useState(pnState)
      react.useEffect(() => pnSubscribe(setState), [])
      if (!state.visible) return null
      const behind = Number(state.drift && state.drift.behind) || 0
      return h('div', { className: 'cs-pn-wrap cs-scope' },
        h('div', { className: 'cs-pn-card' },
          h('div', { className: 'cs-pn-head' },
            h('span', { className: 'cs-pn-dot' }),
            h('span', { className: 'cs-pn-title' }, M('云端有更新待拉取', 'Cloud updates available')),
          ),
          h('div', { className: 'cs-pn-body' },
            M(`云端比本机多 ${behind} 个提交。本机领先的提交不会被这次拉取覆盖，可稍后单独推送。`,
              `The cloud is ${behind} commit(s) ahead. Your local commits won't be overwritten by this pull — push them separately later.`),
            state.msg ? h('div', { style: { marginTop: '6px', color: 'hsl(var(--cs-accent))' } }, state.msg) : null,
          ),
          h('div', { className: 'cs-pn-actions' },
            h('button', { type: 'button', style: S.btn, onClick: pnDismiss }, M('关闭本次', 'Dismiss')),
            h('button', {
              type: 'button', style: S.btnPrimary, disabled: !!state.busy,
              onClick: () => { try { pnPullNow() } catch { } },
            }, state.busy ? M('排队中…', 'Queuing…') : M('立即拉取', 'Pull now')),
          ),
        ),
      )
    }

    /** apply 时装：注入 shell.overlay、起 1.5s 首查 + 2min 复查；返回回收函数。 */
    function installPullNotice(ctx) {
      let offReg = null
      try {
        offReg = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'config-sync:pull-notice',
          order: 80,
          label: () => M('配置同步 · 待拉取', 'Config Sync · Pull notice'),
        }, PullNoticeOverlay))
      } catch (error) {
        // 老宿主没有 shell.overlay：静默降级，面板与自动同步逻辑不受影响
        try { console.warn('[dsh-config-sync] shell.overlay unavailable, pull notice skipped:', error) } catch { }
        return function () { }
      }
      const start = () => {
        try { pnTick() } catch { }
        try { if (pnRecheckTimer) clearInterval(pnRecheckTimer) } catch { }
        try {
          pnRecheckTimer = setInterval(pnTick, PN_RECHECK_MS)
          // 自检/无 UI 环境里别让这个定时器钉住进程
          if (pnRecheckTimer && typeof pnRecheckTimer.unref === 'function') pnRecheckTimer.unref()
        } catch { }
      }
      try {
        const t = setTimeout(start, PN_FAST_DELAY_MS)
        if (t && typeof t.unref === 'function') t.unref()
      } catch { start() }
      return function () {
        try { if (pnRecheckTimer) clearInterval(pnRecheckTimer) } catch { }
        pnRecheckTimer = null
        try { if (typeof offReg === 'function') offReg() } catch { }
      }
    }

    // ==================== 0.3.76：会话缓存守卫（客户端半身） ====================
    // 宿主侧没法拦 agent-busy（它是 sessionController 内部抛的 RemoteError），
    // 所以在这里包一层 sessions.create：撞上就上报、清缓存、去掉旧 sessionId 重试一次。
    const BUSY_RE = /session\/agent-busy|is owned by subagent routing/i

    /** 从错误里抠出撞车的 sessionId；不是 agent-busy 就返回空串。 */
    function busySessionId(error) {
      const text = String((error && (error.message || error)) || '')
      if (!BUSY_RE.test(text)) return ''
      const quoted = text.match(/session\s+"([^"]+)"/i) || text.match(/session\s+'([^']+)'/i)
      return quoted ? String(quoted[1] || '') : ''
    }

    /** 告诉宿主半身「这条会话撞了 agent-busy」，让它清缓存。失败也不影响新建会话。 */
    async function reportAgentBusy(sessionId) {
      try {
        const res = await fetch('/config-sync/cache-guard', {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: jsonHeaders(),
          body: JSON.stringify({ action: 'busy', sessionId: sessionId || '' }),
        })
        if (!res.ok) return false
        const body = await res.json()
        return Boolean(body && body.ok)
      } catch { return false }
    }

    /**
     * 包一层 sessions.create：
     * 正常路径零开销；只有抛 agent-busy 时才清缓存、把可复用的旧 sessionId 去掉重试一次。
     * 返回还原函数，插件卸载时把 create 换回去（宿主热重载不残留）。
     */
    function guardSessionCreate(sessions) {
      if (!sessions || typeof sessions.create !== 'function') return () => { }
      const original = sessions.create
      let installed = true
      sessions.create = async function patchedCreate(opts) {
        try {
          return await original.call(this, opts)
        } catch (error) {
          const sessionId = busySessionId(error)
          if (sessionId === '') throw error
          try { console.warn('[dsh-config-sync] new session hit agent-busy:', sessionId, '→ 清投影缓存后重试') } catch { }
          const reported = await reportAgentBusy(sessionId)
          // 只有宿主确实动了缓存才重试，否则原错误照抛，免得反复撞同一堵墙。
          if (!reported) throw error
          const retry = { ...(opts || {}) }
          delete retry.sessionId
          return await original.call(this, retry)
        }
      }
      return () => {
        try {
          if (installed) sessions.create = original
        } catch { }
        installed = false
      }
    }

    /**
     * 0.3.96：页面卸载信标——绕开 Electron 关窗钩子死结。
     * 插件跑在 host 子进程里拿不到 electron.app，browser-window-created 事件也在插件 apply 前就错过了，
     * 所以「点 × 立即判一次」这条链从 0.3.93 起从未真正触发过。改为在前端页面卸载时发一个
     * navigator.sendBeacon 到 /config-sync/auto-exit，后端 fast 判一次并排 watcher；watcher 独立存活，
     * DSH 进程全消失后由 post-exit.ps1 真正执行 pull/push。
     * sendBeacon 是 fire-and-forget，浏览器会在页面卸载时把请求发出去且不等响应。
     * 全程 typeof 守卫：clientcheck 用 new Function('window','fetch') 加载，没有 document/navigator。
     */
    // [local] DSH 更新中抑制自动同步：订阅 window.dshDesktop.updates 的 phase，installing 时
    // 写后端标志并记内存态；退出信标见内存态就跳过 sendBeacon，后端两条自动链也会读该标志早退。
    var dshUpdateInstalling = false
    function postUpdateGuard(installing) {
      try {
        if (typeof fetch !== 'function') return
        fetch('/config-sync/update-guard', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ installing: !!installing }),
          keepalive: true,
        }).catch(function () { })
      } catch (e) { }
    }
    function installUpdateGuard() {
      var noop = function () { }
      try {
        if (typeof window === 'undefined') return noop
        var desk = window.dshDesktop
        var updates = desk && desk.updates
        var onState = function (s) {
          var phase = s && s.phase
          if (typeof phase !== 'string') return
          var installing = phase === 'installing'
          dshUpdateInstalling = installing
          postUpdateGuard(installing)
        }
        var offSub = null
        if (updates && typeof updates.subscribe === 'function') {
          try { offSub = updates.subscribe(onState) } catch (e) { offSub = null }
        }
        // 启动时兜底拉一次当前 phase（250ms 竞速，绝不等）——更新若已在进行中也能及时标记；
        // 更新完成后重启回来 phase 不再是 installing，这里顺手把残留标志清掉。
        if (updates && typeof updates.status === 'function') {
          try {
            Promise.race([
              Promise.resolve(updates.status()).then(onState).catch(function () { }),
              new Promise(function (r) { setTimeout(r, 250) }),
            ]).catch(function () { })
          } catch (e) { }
        }
        return function () {
          try { if (typeof offSub === 'function') offSub() } catch (e) { }
        }
      } catch (e) { return noop }
    }
    function installExitBeacon() {
      var noop = function () { }
      try {
        if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return noop
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return noop
        var fired = false
        var fire = function () {
          if (fired) return
          // [local] DSH 更新中：更新流程自己会关 DSH，此刻别排自动 pull/push
          if (dshUpdateInstalling) {
            try { console.info('[dsh-config-sync] DSH updating — skip exit beacon') } catch (e) { }
            return
          }
          fired = true
          try {
            // text/plain 避免任何预检；后端不 care body，只看 settings 与本地 drift。
            var blob = new Blob(['{"action":"exit"}'], { type: 'text/plain;charset=UTF-8' })
            navigator.sendBeacon('/config-sync/auto-exit', blob)
          } catch (e) {
            try { console.warn('[dsh-config-sync] exit beacon failed:', e) } catch { }
          }
        }
        // pagehide 覆盖「× 关闭 / 页面导航 / 进程退出」；beforeunload 兜底老内核。
        window.addEventListener('pagehide', fire)
        window.addEventListener('beforeunload', fire)
        return function () {
          try { window.removeEventListener('pagehide', fire) } catch { }
          try { window.removeEventListener('beforeunload', fire) } catch { }
        }
      } catch (e) {
        return noop
      }
    }

    /** __bg_status_cache__：后台定时查验并缓存状态（高级开关 notices.backgroundStatusCache，默认关闭）。
     *  面板没打开时没人调 callStatus，localStorage 快照过期后就一直是空的，下次冷启动首帧又变骨架。
     *  开关值镜像到 localStorage：apply 时只读镜像（同步、零请求）决定装不装定时器——
     *  默认镜像不存在 → 不装定时器、不发任何请求、清缓存也不受影响。
     *  面板 load/save 高级开关时把 server 值写回镜像并动态装卸（无需重启），
     *  只有开启且快照已过期时才静默 callStatus() 回写快照。任何失败都静默，绝不打扰用户。 */
    const BG_STATUS_CACHE_KEY = 'dsh-config-sync:bg-status-cache-enabled'
    function readBgStatusCacheEnabled() {
      try { return typeof localStorage !== 'undefined' && localStorage.getItem(BG_STATUS_CACHE_KEY) === '1' } catch { return false }
    }
    function writeBgStatusCacheEnabled(v) {
      try {
        if (typeof localStorage === 'undefined') return
        if (v) localStorage.setItem(BG_STATUS_CACHE_KEY, '1')
        else localStorage.removeItem(BG_STATUS_CACHE_KEY)
      } catch { }
    }
    let bgStatusCacheTimer = null
    let bgStatusCacheEnabled = false
    function installBackgroundStatusCache(enabled) {
      // 可重复调用（面板保存时动态装卸）：先卸载上一次的定时器
      try { if (bgStatusCacheTimer) clearInterval(bgStatusCacheTimer) } catch { }
      bgStatusCacheTimer = null
      bgStatusCacheEnabled = !!enabled
      if (!bgStatusCacheEnabled) return function () { }
      let inFlight = false
      const tick = async () => {
        if (inFlight || !bgStatusCacheEnabled) return
        inFlight = true
        try {
          // 只读闭包开关值，不再发 callToggles —— 避免默认关闭时每 60s 请求并清服务端缓存
          if (readStatusSnapInfo()) return
          await callStatus()
        } catch { /* 后台任务：静默 */ }
        finally { inFlight = false }
      }
      try {
        bgStatusCacheTimer = setInterval(tick, 60 * 1000)
      } catch { return function () { } }
      return function () {
        try { if (bgStatusCacheTimer) clearInterval(bgStatusCacheTimer) } catch { }
        bgStatusCacheTimer = null
      }
    }
    // 面板 load/save 拿到 server 的 toggles 后调用：把开关值镜像到 localStorage 并动态装卸定时器
    function applyBgStatusCacheFromToggles(data) {
      try {
        let enabled = false
        for (const c of (data && data.categories) || []) {
          let hit = false
          for (const t of (c && c.toggles) || []) {
            if (t && t.id === 'notices.backgroundStatusCache') { enabled = t.value === true; hit = true; break }
          }
          if (hit) break
        }
        writeBgStatusCacheEnabled(enabled)
        installBackgroundStatusCache(enabled)
      } catch { }
    }

    function apply(ctx) {
      // 设计系统先落地：样式只插一次，卸载时不回收（重新挂载复用同一份）。
      injectTheme()

      // 侧栏行 + 配对面板：两个 slot 必须各自 inject（嵌套），再在作用域里成对 register。
      // 只 inject('main') 就向 sidebar.panellist 注册是无效的——区域还没被注入，注册落不下去。
      try {
        ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const offPanel = ctx.slots.register({ name: 'main', key: PANEL_ID }, ConfigSyncPanel)
          const offRow = ctx.slots.register({
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 35,
            label: () => M('配置同步', 'Config Sync'),
            locale: 'config-sync',
          }, SidebarIcon)
          return () => {
            if (typeof offRow === 'function') offRow()
            if (typeof offPanel === 'function') offPanel()
          }
        }))
      } catch (error) {
        // 老版本宿主没有 sidebar.panellist 就静默降级到设置页；但要把原因留在控制台
        try { console.warn('[dsh-config-sync] sidebar entry registration failed:', error) } catch { }
      }

      try {
        ctx.slots.inject('settings.general.item', () => ctx.slots.register({
          name: 'settings.general.item',
          id: 'config-sync',
          order: 20,
        }, ConfigSyncRow))
      } catch (error) {
        try { console.warn('[dsh-config-sync] settings entry registration failed:', error) } catch { }
      }

      // 界面还没完全起来时 fetch 可能扑空，所以稍等一会儿再查；只查一次，不轮询。
      try { setTimeout(announceLastResult, 1500) } catch { }

      // 0.3.96：页面卸载信标（点 × / 关标签页 / 进程退出时判一次自动拉取/推送）。
      // 不依赖 Electron closed 钩子——那条路在 host 子进程里拿不到 app，从未真正装成功过。
      try {
        var offBeacon = installExitBeacon()
        if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { try { offBeacon() } catch { } } })
      } catch (error) {
        try { console.warn('[dsh-config-sync] exit beacon install failed:', error) } catch { }
      }

      // [local] DSH 更新中抑制自动同步：订阅 updates.phase，installing 时写后端标志 + 信标跳过。
      try {
        var offUpdateGuard = installUpdateGuard()
        if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { try { offUpdateGuard() } catch { } } })
      } catch (error) {
        try { console.warn('[dsh-config-sync] update guard install failed:', error) } catch { }
      }

      // __bg_status_cache__：后台定时查验并缓存。apply 时只读 localStorage 镜像决定装不装：
      // 镜像缺失（默认）→ 不装定时器、零请求、不影响现有行为；面板 load/save 会动态装卸。
      try {
        var offBgStatusCache = installBackgroundStatusCache(readBgStatusCacheEnabled())
        if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { try { offBgStatusCache() } catch { } } })
      } catch (error) {
        try { console.warn('[dsh-config-sync] background status cache install failed:', error) } catch { }
      }

      // 0.4.73：待拉取常驻浮窗（shell.overlay），装定时器做 B 策略检查 + A 策略 dismiss。
      try {
        var offPullNotice = installPullNotice(ctx)
        if (typeof ctx.effect === 'function') ctx.effect(function () { return function () { try { offPullNotice() } catch { } } })
      } catch (error) {
        try { console.warn('[dsh-config-sync] pull notice install failed:', error) } catch { }
      }

      // 0.3.76：给客户端的 sessions 服务套上 agent-busy 自愈钩子。
      // 拿不到 sessions（老版本宿主 / 服务还没起来）就静默跳过，面板功能不受影响。
      try {
        if (typeof ctx.get === 'function') {
          const sessions = ctx.get('sessions')
          if (sessions) {
            const off = guardSessionCreate(sessions)
            if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { off() } catch { } })
          }
        } else if (typeof ctx.inject === 'function') {
          ctx.inject(['sessions'], (scoped) => {
            const off = guardSessionCreate(scoped.sessions || scoped.get('sessions'))
            return () => { try { off() } catch { } }
          })
        }
      } catch (error) {
        try { console.warn('[dsh-config-sync] session cache guard install failed:', error) } catch { }
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
