import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const G1_SVG = (color, size = 24) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${color}" xmlns="http://www.w3.org/2000/svg">
<rect x="5" y="4.3" width="7" height="1.4"/><rect x="5" y="11.3" width="15.7" height="1.4"/><rect x="5" y="18.3" width="14" height="1.4"/>
<rect x="4.3" y="5" width="1.4" height="14"/><rect x="11.3" y="5" width="1.4" height="14"/><rect x="18.3" y="12" width="1.4" height="7"/><rect x="19.3" y="4" width="1.4" height="8.7"/>
<rect x="3.4" y="3.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="3.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="3.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="10.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="17.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="3.4" y="17.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="10.4" y="17.4" width="3.2" height="3.2" rx="0.3"/><rect x="17.4" y="17.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="18.4" y="2.4" width="3.2" height="3.2" rx="0.3"/></svg>`;

const ICO = {
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  min: '<path d="M5 12h14"/>',
  pin: '<path d="M9 4h6l-1 6 3 2v2H7v-2l3-2zM12 14v7"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5L20 20"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 12l9 5 9-5M3 16l9 5 9-5"/>',
  key: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9M17 12v3M20 12v2"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M10 3v3M14 3v3M10 18v3M14 18v3M3 10h3M3 14h3M18 10h3M18 14h3"/>',
  plugin: '<rect x="4" y="5" width="12" height="14"/><path d="M16 9h4v6h-4"/>',
  bolt: '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>',
  send: '<path d="M4 12h14M13 6l6 6-6 6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  chev: '<path d="M8 5l7 7-7 7"/>'
};
const ic = (n, s = 15) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICO[n] || ICO.layers}</svg>`;

function petSVG(uid, state = 'idle', scale = 1, variant = 'PB') {
  // PB (warm apricot nose pad) default for clear pig identity; PA available
  const body = '#F6F3EE', shade = '#E4DFD5', border = '#D2CCC0';
  let eyes = `<rect x="46.8" y="50" width="4.4" height="6.6" rx="2.2" fill="#1E232B"/><rect x="68.8" y="50" width="4.4" height="6.6" rx="2.2" fill="#1E232B"/>`;
  if (state === 'hang') eyes = `<rect x="45.5" y="53" width="7" height="2.2" rx="1.1" fill="#1E232B"/><rect x="67.5" y="53" width="7" height="2.2" rx="1.1" fill="#1E232B"/>`;
  const nose = variant === 'PB'
    ? `<ellipse cx="60" cy="68" rx="10.5" ry="6.6" fill="#E5BCAE"/><rect x="55.2" y="65.6" width="2.4" height="4.6" rx="1.2" fill="#6A473B"/><rect x="62.4" y="65.6" width="2.4" height="4.6" rx="1.2" fill="#6A473B"/>`
    : `<rect x="54.1" y="66" width="3" height="5" rx="1.5" fill="#57544D"/><rect x="62.9" y="66" width="3" height="5" rx="1.5" fill="#57544D"/>`;
  const ring = state === 'listen' ? `<circle cx="60" cy="56" r="53" fill="none" stroke="var(--accent)" stroke-width="2.4"/>` : '';
  return `<svg width="100%" height="100%" viewBox="0 0 120 122" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="60" cy="112" rx="31" ry="4.2" fill="rgba(20,30,50,0.13)"/>
  <path d="M27.3 26.5 L28.1 8.7 L44.9 14.6 Z" fill="${body}" stroke="${border}" stroke-width="2.4" stroke-linejoin="round"/>
  <path d="M75.1 14.6 L91.9 8.7 L92.7 26.5 Z" fill="${body}" stroke="${border}" stroke-width="2.4" stroke-linejoin="round"/>
  <defs><clipPath id="bc-${uid}"><circle cx="60" cy="56" r="46"/></clipPath></defs>
  <circle cx="60" cy="56" r="46" fill="${body}"/>
  <g clip-path="url(#bc-${uid})"><circle cx="60" cy="14.6" r="69" fill="${shade}"/></g>
  <circle cx="60" cy="56" r="45.5" fill="none" stroke="${border}" stroke-width="1.1"/>
  <ellipse cx="31" cy="20" rx="5" ry="3.2" transform="rotate(-30 31 20)" fill="${variant === 'PB' ? '#E5BCAE' : '#D5CFC2'}"/>
  <ellipse cx="89" cy="20" rx="5" ry="3.2" transform="rotate(30 89 20)" fill="${variant === 'PB' ? '#E5BCAE' : '#D5CFC2'}"/>
  ${eyes}${nose}${ring}
  </svg>`;
}

const styles = [
  {
    key: 'A', slug: 'v2-A-vscode-light-float', name: 'A · VS Code Light Modern 秩序 × Primer 柔和色阶',
    lineage: '参考：VS Code 2015–2022 Light+ 面板/状态栏体系 + GitHub Primer 2020 柔和功能底色',
    wallpaper: 'linear-gradient(130deg, #C8D8EC 0%, #DCE8F3 32%, #E4EFEA 66%, #D3E3EF 100%)',
    logoColor: '#24292F',
    statusBg: '#007ACC',
    vars: {
      '--win-bg': '#FFFFFF', '--panel-bg': '#FFFFFF', '--rail-bg': '#F3F3F3', '--sub-bg': '#F6F8FA', '--chip-bg': '#EBEEF2',
      '--line': '#E2E6EB', '--line-soft': '#ECEFF3', '--line-strong': '#CFD6DF',
      '--ink': '#24292F', '--ink2': '#4E5866', '--muted': '#6E7781',
      '--accent': '#0969DA', '--accent-soft': '#DDF4FF', '--accent-ink': '#0550AE',
      '--btn-bg': '#0969DA', '--btn-fg': '#FFFFFF',
      '--b-blue-bg': '#DDF4FF', '--b-blue-fg': '#0550AE',
      '--b-green-bg': '#DAFBE1', '--b-green-fg': '#116329',
      '--b-amber-bg': '#FFF3D6', '--b-amber-fg': '#8A5300',
      '--b-purple-bg': '#F5EBFF', '--b-purple-fg': '#6639BA',
      '--b-teal-bg': '#D3F4F0', '--b-teal-fg': '#0A6E66',
      '--b-coral-bg': '#FFE9E6', '--b-coral-fg': '#B42318',
      '--input-bg': '#F6F8FA',
      '--shadow-win': '0 22px 50px -14px rgba(28,45,78,0.22), 0 4px 14px -4px rgba(28,45,78,0.08)',
      '--shadow-float': '0 14px 30px -8px rgba(28,45,78,0.20), 0 2px 8px rgba(28,45,78,0.07)',
      '--r-win': '4px', '--r-card': '4px', '--r-ctrl': '3px'
    },
    css: `
      .perm-box { background: linear-gradient(135deg, #FFFBF2 0%, #FFF8EB 100%); border: 1px solid #F3E3BD; }
      .energy-card { background: #F5FAFF; border: 1px solid #E1EEFB; }
      .ctx-strip { background: #F2F7FD; color: #3D5A80; }
      .ai-block { background: #FAFBFD; border: 1px solid #EEF1F5; }
      .toggle-track.on { background: #0969DA; }
    `
  },
  {
    key: 'B', slug: 'v2-B-vscode-dark-float', name: 'B · VS Code Dark+ 经典夜色 × 语法柔色',
    lineage: '参考：VS Code Dark+ 默认主题（#1E1E1E/#252526/#007ACC）与其蓝/青/紫/黄柔和语法配色比例',
    wallpaper: 'linear-gradient(135deg, #151B28 0%, #1F2938 48%, #1A2E33 100%)',
    logoColor: '#D4D4D4',
    statusBg: '#007ACC',
    vars: {
      '--win-bg': '#1E1E1E', '--panel-bg': '#252526', '--rail-bg': '#252526', '--sub-bg': '#2D2D2D', '--chip-bg': '#36383D',
      '--line': '#34353B', '--line-soft': '#2B2C31', '--line-strong': '#484B53',
      '--ink': '#D4D4D4', '--ink2': '#B4B7BF', '--muted': '#8B8F98',
      '--accent': '#4FC1FF', '--accent-soft': '#15364D', '--accent-ink': '#75BEFF',
      '--btn-bg': '#0E639C', '--btn-fg': '#FFFFFF',
      '--b-blue-bg': '#143247', '--b-blue-fg': '#75BEFF',
      '--b-green-bg': '#1D3529', '--b-green-fg': '#89D185',
      '--b-amber-bg': '#3A3020', '--b-amber-fg': '#E8C07D',
      '--b-purple-bg': '#322A3D', '--b-purple-fg': '#C586C0',
      '--b-teal-bg': '#183536', '--b-teal-fg': '#4EC9B0',
      '--b-coral-bg': '#3E2426', '--b-coral-fg': '#F28B82',
      '--input-bg': '#2A2B30',
      '--shadow-win': '0 26px 60px -16px rgba(0,0,0,0.65), 0 4px 16px rgba(0,0,0,0.35)',
      '--shadow-float': '0 18px 40px -10px rgba(0,0,0,0.6), 0 2px 10px rgba(0,0,0,0.35)',
      '--r-win': '4px', '--r-card': '4px', '--r-ctrl': '3px'
    },
    css: `
      .win, .float-card { border-color: rgba(255,255,255,0.08); }
      .perm-box { background: linear-gradient(135deg, #2F2920 0%, #2A2620 100%); border: 1px solid #4B3F29; }
      .energy-card { background: #22303C; border: 1px solid #2E4458; }
      .ctx-strip { background: #262D38; color: #9CC7EC; }
      .ai-block { background: #242528; border: 1px solid #303138; }
      .win-input { background: #2A2B30 !important; }
      .node-row { background: #2A2B30 !important; border-color: #383A42 !important; }
      .toggle-track.on { background: #0E639C; }
      .rail-label { color: #9DA0A8; }
    `
  },
  {
    key: 'C', slug: 'v2-C-web-flow-float', name: 'C · 前 AI 网站流韵 · 靛蓝分层与轻盈柔影',
    lineage: '参考：Stripe（2017–2021）柔和色带与分层阴影 + Linear（2019–2021）靛蓝调性 + 微倒角流线面板',
    wallpaper: 'linear-gradient(125deg, #CFE0F7 0%, #E1ECF7 34%, #E6F2EE 64%, #F3E8DE 100%)',
    logoColor: '#1E2B45',
    statusBg: '#5457D6',
    vars: {
      '--win-bg': '#FFFFFF', '--panel-bg': '#FFFFFF', '--rail-bg': '#F6F8FC', '--sub-bg': '#F2F5FA', '--chip-bg': '#EAEFF7',
      '--line': '#E7EBF3', '--line-soft': '#EEF1F7', '--line-strong': '#D3DCEC',
      '--ink': '#1E2B45', '--ink2': '#4A5875', '--muted': '#74809B',
      '--accent': '#5457D6', '--accent-soft': '#EEEDFF', '--accent-ink': '#4447C2',
      '--btn-bg': 'linear-gradient(180deg, #6164DE 0%, #4F51C9 100%)', '--btn-fg': '#FFFFFF',
      '--b-blue-bg': '#E9F3FE', '--b-blue-fg': '#2468C4',
      '--b-green-bg': '#E3F7F1', '--b-green-fg': '#0E7C63',
      '--b-amber-bg': '#FFF1E4', '--b-amber-fg': '#B75A1B',
      '--b-purple-bg': '#F0ECFF', '--b-purple-fg': '#5B47C4',
      '--b-teal-bg': '#E2F5F3', '--b-teal-fg': '#0C7C74',
      '--b-coral-bg': '#FDEBE7', '--b-coral-fg': '#BE4B2F',
      '--input-bg': '#F4F6FB',
      '--shadow-win': '0 28px 56px -16px rgba(54,76,132,0.26), 0 6px 20px -6px rgba(54,76,132,0.10)',
      '--shadow-float': '0 18px 38px -10px rgba(54,76,132,0.24), 0 3px 10px rgba(54,76,132,0.08)',
      '--r-win': '5px', '--r-card': '5px', '--r-ctrl': '4px'
    },
    css: `
      .win-head { background: linear-gradient(180deg, #F9FAFE 0%, #F4F6FC 100%); }
      .perm-box { background: linear-gradient(135deg, #FFF9F2 0%, #FFF4EA 100%); border: 1px solid #F5DFC9; }
      .energy-card { background: linear-gradient(180deg, #F6FAFF 0%, #F2F7FF 100%); border: 1px solid #E1ECFC; }
      .ctx-strip { background: #EEF3FD; color: #3F5D9B; }
      .ai-block { background: #F8FAFF; border: 1px solid #EDF1FA; }
      .btn-primary { box-shadow: 0 4px 12px -3px rgba(84,87,214,0.42), inset 0 1px 0 rgba(255,255,255,0.22); }
      .toggle-track.on { background: #5457D6; }
    `
  }
];

function buildPage(s) {
  const principles = [
    ['1', '安全与权限硬红线', '过热/越权不可绕过', '--b-coral-bg', '--b-coral-fg'],
    ['2', '手边活跃设备保护', '默认不派后台重活给你正在用的设备', '--b-blue-bg', '--b-blue-fg'],
    ['3', '必要时联系用户保底', '卡住才问，顺畅不打扰', '--b-purple-bg', '--b-purple-fg'],
    ['4', '核心交互与保电', '最低保留电量默认 20%', '--b-teal-bg', '--b-teal-fg'],
    ['5', '闲置插电节点优先', '排除慢充与边充边掉设备', '--b-green-bg', '--b-green-fg'],
    ['6', '临近截止优先完成', '重要任务允许临时放宽省电偏好', '--b-amber-bg', '--b-amber-fg']
  ];
  const nodes = [
    ['Node-PC（本机）', '你正在使用 · 外网断开但局域网互通', '78%', 78, '--b-blue-bg', '--b-blue-fg', '手边保护中'],
    ['Node-Server', '闲置 · 市电供电 · 已装 ASR 与模型端点', '市电', 100, '--b-green-bg', '--b-green-fg', '后台首选'],
    ['Node-Pad', '正在充电但功率偏小（limited）', '64%', 64, '--b-amber-bg', '--b-amber-fg', '慢充修正'],
    ['Node-Laptop', '心跳暂不可达 · 保留本地离线副本', '—', 0, '--b-purple-bg', '--b-purple-fg', '暂不可达']
  ];
  const railItems = [
    ['gear', '常规与启动', false],
    ['layers', '模型与服务', false],
    ['cpu', '算力与能源', true],
    ['key', '权限与安全', false],
    ['bolt', '记忆与上下文', false],
    ['plugin', '插件与沙箱', false]
  ];

  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${s.name}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{
${Object.entries(s.vars).map(([k, v]) => `${k}: ${v};`).join('\n')}
}
html,body{width:1600px;height:1120px;overflow:hidden;-webkit-font-smoothing:antialiased;font-family:"Segoe UI","Inter","Microsoft YaHei",sans-serif;font-size:13.5px;line-height:1.5;color:var(--ink);background:${s.wallpaper};position:relative}
.mono{font-family:"Cascadia Code","Consolas",monospace}
.wall-decor{position:absolute;inset:0;pointer-events:none;opacity:.5}

/* Desktop tiny label */
.demo-tag{position:absolute;left:48px;top:18px;display:flex;align-items:center;gap:10px;background:rgba(255,255,255,0.86);color:#1F2937;padding:5px 12px;border-radius:4px;font-size:12px;font-weight:600;box-shadow:0 2px 10px rgba(20,30,60,0.08)}
.demo-tag .src{font-weight:400;color:#5B6578;font-size:11.5px}

/* Shared window chrome */
.win{background:var(--win-bg);border:1px solid var(--line);border-radius:var(--r-win);box-shadow:var(--shadow-win);overflow:hidden;display:flex;flex-direction:column;position:absolute}
.float-card{background:var(--win-bg);border:1px solid var(--line);border-radius:var(--r-win);box-shadow:var(--shadow-float);overflow:hidden;position:absolute}
.win-head{height:40px;background:var(--panel-bg);border-bottom:1px solid var(--line-soft);display:flex;align-items:center;padding:0 14px;gap:9px;flex-shrink:0}
.win-title{font-weight:600;font-size:13px}
.win-sub{font-size:11.5px;color:var(--muted);font-weight:400}
.win-ctrls{margin-left:auto;display:flex;align-items:center;gap:4px;color:var(--muted)}
.wbtn{width:28px;height:26px;display:flex;align-items:center;justify-content:center;border-radius:var(--r-ctrl)}

/* Left main assistant float */
.main-float{left:48px;top:92px;width:584px;height:830px}
.ctx-strip{height:30px;display:flex;align-items:center;padding:0 16px;font-size:11.5px;gap:7px;flex-shrink:0;border-bottom:1px solid var(--line-soft)}
.ctx-dot{width:7px;height:7px;border-radius:2px;background:var(--accent)}
.chat-body{padding:16px 18px 12px;display:flex;flex-direction:column;gap:11px;flex:1;min-height:0}
.msg-user{background:var(--sub-bg);border-radius:var(--r-card);padding:10px 13px;font-size:13px;color:var(--ink);line-height:1.55}
.msg-user .m{font-size:11px;color:var(--muted);margin-bottom:3px}
.ai-block{background:var(--panel-bg);border-radius:var(--r-card);padding:11px 13px}
.ai-h{display:flex;align-items:center;gap:7px;font-size:11.5px;font-weight:600;color:var(--ink2);margin-bottom:5px}
.ai-mark{width:12px;height:12px;background:var(--accent);border-radius:2px;display:inline-block;opacity:.85}
.ai-block p{font-size:13px;line-height:1.65;color:var(--ink)}
.prov{display:inline-block;font-size:10.5px;font-weight:600;color:var(--b-amber-fg);background:var(--b-amber-bg);padding:0 5px;border-radius:3px;margin:0 2px}
.u-prov{border-bottom:1.5px dotted var(--b-amber-fg)}
.cite{color:var(--accent-ink);font-weight:600;font-size:11px}
.tool-line{display:flex;align-items:center;gap:7px;font-size:11.5px;color:var(--muted);padding:0 2px}
.tool-line b{color:var(--b-green-fg);font-weight:600}

.perm-box{border-radius:var(--r-card);padding:12px 13px;margin-top:2px}
.perm-t{font-size:13px;font-weight:600;line-height:1.45;margin-bottom:5px}
.perm-meta{display:flex;gap:6px;align-items:center;margin-bottom:10px}
.badge{display:inline-flex;align-items:center;font-size:10.5px;font-weight:600;padding:2px 7px;border-radius:3px}
.b-amber{background:var(--b-amber-bg);color:var(--b-amber-fg)}
.b-blue{background:var(--b-blue-bg);color:var(--b-blue-fg)}
.b-green{background:var(--b-green-bg);color:var(--b-green-fg)}
.b-purple{background:var(--b-purple-bg);color:var(--b-purple-fg)}
.b-teal{background:var(--b-teal-bg);color:var(--b-teal-fg)}
.b-coral{background:var(--b-coral-bg);color:var(--b-coral-fg)}
.perm-btns{display:flex;align-items:center;gap:8px}
.btn-primary{background:var(--btn-bg);color:var(--btn-fg);font-size:12.5px;font-weight:600;padding:7px 14px;border-radius:var(--r-ctrl)}
.btn-sec{background:var(--panel-bg);color:var(--ink);border:1px solid var(--line-strong);font-size:12.5px;font-weight:600;padding:6px 14px;border-radius:var(--r-ctrl)}
.btn-text{color:var(--muted);font-size:12px;padding:6px 6px}
.perm-hint{margin-left:auto;font-size:11px;color:var(--muted)}

.energy-card{border-radius:var(--r-card);padding:10px 13px}
.en-head{display:flex;justify-content:space-between;font-size:11.5px;font-weight:600;margin-bottom:7px}
.en-head span:last-child{color:var(--muted);font-weight:400}
.en-note{font-size:11px;color:var(--muted);margin-top:5px}
.live-tasks{background:var(--sub-bg);border-radius:var(--r-card);padding:9px 12px;border:1px solid var(--line-soft)}
.lt-h{display:flex;justify-content:space-between;font-size:11.5px;font-weight:600;color:var(--ink2);margin-bottom:5px}
.lt-h span:last-child{font-weight:400;color:var(--muted)}
.lt-r{display:flex;align-items:center;gap:8px;font-size:12px;padding:3px 0}
.lt-m{margin-left:auto;font-size:11px;color:var(--muted)}
.lt-dot{width:8px;height:8px;border-radius:50%;display:inline-block}
.lt-dot.run{background:var(--accent)}
.lt-dot.wait{background:transparent;border:1.5px solid var(--muted)}
.miss-note{font-size:11px;color:var(--muted);padding:2px 3px 0}
.mode-seg{display:grid;grid-template-columns:repeat(5,1fr);gap:6px}
.ms{text-align:center;padding:7px 4px;border-radius:var(--r-ctrl);background:var(--sub-bg);border:1px solid var(--line);font-size:11.5px;color:var(--ink2)}
.ms.on{background:var(--accent-soft);color:var(--accent-ink);border-color:var(--accent);font-weight:600}
.pre-note{font-size:11px;color:var(--muted);margin-top:7px}

.comp-wrap{padding:10px 16px 0}
.composer{background:var(--input-bg);border:1px solid var(--line);border-radius:var(--r-ctrl);padding:7px 9px 7px 12px;display:flex;align-items:center;gap:8px}
.comp-ph{color:var(--muted);font-size:12.5px;flex:1}
.model-tag{font-size:11px;color:var(--ink2);background:var(--chip-bg);padding:3px 7px;border-radius:3px}
.send-btn{width:28px;height:26px;border-radius:var(--r-ctrl);background:var(--accent);color:#fff;display:flex;align-items:center;justify-content:center}

.statusbar{height:25px;background:${s.statusBg};color:#fff;display:flex;align-items:center;padding:0 12px;font-size:11px;gap:14px;flex-shrink:0;margin-top:10px}
.statusbar .right{margin-left:auto;display:flex;gap:12px}

/* Right separate Settings & Scheduling window */
.settings-win{left:668px;top:52px;width:884px;height:870px}
.sw-body{flex:1;display:grid;grid-template-columns:192px 1fr;min-height:0}
.sw-rail{background:var(--rail-bg);border-right:1px solid var(--line-soft);padding:14px 10px}
.rail-label{font-size:11px;color:var(--muted);padding:0 10px 10px;font-weight:600}
.srail{height:34px;display:flex;align-items:center;gap:9px;padding:0 10px;border-radius:var(--r-ctrl);color:var(--ink2);font-size:12.5px;margin-bottom:2px}
.srail.active{background:var(--accent-soft);color:var(--accent-ink);font-weight:600}
.sw-main{padding:18px 24px 14px;overflow:hidden}
.sw-h{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:14px}
.sw-h h2{font-size:20px;font-weight:600;letter-spacing:-0.01em}
.sw-h p{font-size:12px;color:var(--muted);margin-top:3px}
.autosave{font-size:11.5px;color:var(--b-green-fg);background:var(--b-green-bg);padding:3px 8px;border-radius:3px;display:flex;align-items:center;gap:4px}

.sec-title{font-size:12px;font-weight:600;color:var(--ink2);margin:12px 0 7px;display:flex;justify-content:space-between;align-items:center}
.sec-title span:last-child{font-weight:400;color:var(--muted);font-size:11px}
.group{background:var(--panel-bg);border:1px solid var(--line);border-radius:var(--r-card);overflow:hidden}
.p-row{display:flex;align-items:center;gap:10px;padding:6.5px 12px;border-bottom:1px solid var(--line-soft);font-size:12.5px}
.p-row:last-child{border-bottom:none}
.p-idx{width:21px;height:21px;border-radius:4px;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}
.p-name{font-weight:600;min-width:136px}
.p-desc{font-size:11.5px;color:var(--muted)}
.p-sw{margin-left:auto}

.node-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}
.node-row{background:var(--sub-bg);border:1px solid var(--line-soft);border-radius:var(--r-card);padding:9px 12px}
.nr-top{display:flex;justify-content:space-between;align-items:center;font-size:12.5px;font-weight:600}
.nr-sub{font-size:11px;color:var(--muted);margin-top:3px;display:flex;justify-content:space-between}
.meter{height:4px;background:var(--chip-bg);border-radius:2px;margin-top:7px;overflow:hidden}
.meter > div{height:100%;background:var(--accent);border-radius:2px}

.pref-row{padding:8px 12px;border-bottom:1px solid var(--line-soft);display:flex;align-items:center;justify-content:space-between;gap:12px}
.pref-row:last-child{border-bottom:none}
.pref-txt .pt{font-size:12.5px;font-weight:500}
.pref-txt .pd{font-size:11px;color:var(--muted);margin-top:1px}
.toggle-track{width:30px;height:17px;border-radius:9px;background:var(--chip-bg);position:relative;flex-shrink:0;border:1px solid var(--line-strong)}
.toggle-track::after{content:"";position:absolute;width:11px;height:11px;border-radius:50%;background:var(--panel-bg);top:2px;left:3px;box-shadow:0 1px 2px rgba(0,0,0,0.2)}
.toggle-track.on::after{left:14px}
.select-mini{background:var(--sub-bg);border:1px solid var(--line-strong);padding:4px 10px;border-radius:var(--r-ctrl);font-size:12px;min-width:128px;display:flex;justify-content:space-between}

/* Bottom desktop strip */
.bottom-bar{position:absolute;left:0;right:0;top:944px;height:150px}
.pet-cluster{position:absolute;left:56px;top:2px;display:flex;align-items:center;gap:12px}
.pet-ball{width:104px;height:106px;filter:drop-shadow(0 10px 16px rgba(20,30,60,0.16))}
.pet-lbl{background:var(--panel-bg);color:var(--ink);padding:7px 11px;border-radius:var(--r-card);font-size:11.5px;box-shadow:var(--shadow-float);border:1px solid var(--line)}
.pet-lbl b{display:block;font-size:12px;margin-bottom:2px}
.pet-lbl span{color:var(--muted);font-size:11px}

.quick-input{left:316px;top:26px;width:496px;height:66px;padding:11px 12px 11px 16px;display:flex;align-items:center;gap:11px}
.kbd{font-family:"Segoe UI",sans-serif;font-size:10.5px;color:var(--muted);background:var(--sub-bg);border:1px solid var(--line);border-bottom-width:2px;border-radius:3px;padding:1px 5px}

.notif-float{left:842px;top:6px;width:688px;padding:13px 16px 12px}
.nf-head{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:600;color:var(--ink2);margin-bottom:8px}
.nf-head .right{margin-left:auto;font-size:11px;color:var(--muted);font-weight:400}
.nf-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.nf-item{background:var(--sub-bg);border-radius:var(--r-card);padding:9px 11px}
.nf-item .t{font-size:12.5px;font-weight:600;margin:4px 0 3px}
.nf-item .m{font-size:11px;color:var(--muted)}

${s.css}
</style></head>
<body>
<svg class="wall-decor" width="1600" height="1120" xmlns="http://www.w3.org/2000/svg">
  <path d="M-50 920 Q 380 740 820 890 T 1700 800 L 1700 1160 L -50 1160 Z" fill="rgba(255,255,255,0.10)"/>
  <path d="M-50 980 Q 450 830 900 960 T 1700 890" stroke="rgba(255,255,255,0.18)" stroke-width="2" fill="none"/>
</svg>
<div class="demo-tag"><span>${s.name}</span><span class="src">${s.lineage}</span></div>

<!-- 左侧：主助手浮窗 -->
<section class="win main-float">
  <div class="win-head">
    ${G1_SVG(s.logoColor, 21)}
    <span class="win-title">PIG</span><span class="win-sub">助手浮窗</span>
    <div class="win-ctrls"><span class="wbtn">${ic('pin', 14)}</span><span class="wbtn">${ic('min', 14)}</span><span class="wbtn">${ic('close', 14)}</span></div>
  </div>
  <div class="ctx-strip"><span class="ctx-dot"></span>当前情境：冷原子讲义.pdf · 第 14 页选区（328 字）<span style="margin-left:auto;color:var(--muted)">可解除</span></div>
  <div class="chat-body">
    <div class="msg-user"><div class="m">14:20 · 你</div>这一段的能级分裂和冷原子里的塞曼分裂是不是一回事？帮我算一下 10 mG 磁场下的量级。</div>
    <div class="ai-block">
      <div class="ai-h"><span class="ai-mark"></span>已查讲义原文与本地笔记 · 模型走局域网自有端点</div>
      <p>二者同源，但只有在无外场极限下才退化成讲义里的形式<span class="cite">[1]</span>。按你之前偏好的单位制<span class="prov">未确认假设</span>估算，分裂量级约 <span class="mono">ΔE ≈ 14 MHz</span><span class="cite">[2]</span>。细部参数扫描我已在本机排好队。</p>
    </div>
    <div class="tool-line"><span class="b-green" style="color:var(--b-green-fg);display:flex">${ic('check', 13)}</span><b>本地检索与数值计算已完成</b><span>· 未消耗外部 Token · 222 ms</span></div>

    <div class="perm-box">
      <div class="perm-t">“物理助手”想在外网恢复后，把讲座摘要存到外部邮箱草稿</div>
      <div class="perm-meta"><span class="badge b-amber">外部副作用 · 需确认</span><span class="badge b-blue">外网断开 · 已存本地队列</span></div>
      <div class="perm-btns">
        <div class="btn-primary">允许这一次</div>
        <div class="btn-sec">拒绝</div>
        <div class="btn-text">仅保留在本地</div>
        <div class="perm-hint">默认仅本次有效</div>
      </div>
    </div>

    <div class="energy-card">
      <div class="en-head"><span>本机电量与离线任务预算</span><span>市电充电 78% · 20% 保留线不动</span></div>
      <svg width="100%" height="16" viewBox="0 0 480 16" preserveAspectRatio="none">
        <defs><pattern id="h${s.key}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--panel-bg)"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--line-strong)" stroke-width="1.3"/></pattern></defs>
        <rect x="0" y="1" width="480" height="14" fill="var(--panel-bg)" stroke="var(--line)"/>
        <rect x="1" y="1" width="96" height="14" fill="url(#h${s.key})"/>
        <rect x="97" y="1" width="58" height="14" fill="var(--accent-soft)"/>
        <line x1="374" y1="0" x2="374" y2="16" stroke="var(--accent)" stroke-width="2.5"/>
      </svg>
      <div class="en-note">预计能耗 9–15 Wh（区间估算） · 斜纹区为 20% 最低保留电量</div>
    </div>

    <div class="live-tasks">
      <div class="lt-h"><span>正在本机与局域网后台继续</span><span>外网断开不阻塞</span></div>
      <div class="lt-r"><span class="lt-dot run"></span><span>磁场参数扫描（本机脚本）</span><span class="lt-m">3/8 步 · 已运行 01:42</span></div>
      <div class="lt-r"><span class="lt-dot wait"></span><span>冷原子笔记向量化（垂类 Embedding）</span><span class="lt-m">已派往闲置 Node-Server</span></div>
    </div>
    <div class="miss-note">未纳入本次上下文：远端 Node-Pad 的 3 条记忆（设备离线未同步，已如实告知模型）</div>
    </div>
  </div>
  <div class="comp-wrap">
    <div class="composer">
      <span class="model-tag">局域网端点 ▾</span>
      <span class="comp-ph">接着问，或输入 / 调用本地能力…</span>
      <div class="send-btn">${ic('send', 14)}</div>
    </div>
  </div>
  <div class="statusbar">
    <span>≡ 局域网 3 节点可达</span><span>外网断开 · 本地与局域网模式</span>
    <div class="right"><span>保电红线 20%</span><span>急停入口常驻</span></div>
  </div>
</section>

<!-- 右侧：独立「设置与调度中心」窗口 -->
<section class="win settings-win">
  <div class="win-head">
    ${ic('gear', 15)}
    <span class="win-title">设置与调度中心</span><span class="win-sub">— 独立管理窗口（按需打开，平时不占桌面）</span>
    <div class="win-ctrls"><span class="wbtn">${ic('min', 14)}</span><span class="wbtn">${ic('close', 14)}</span></div>
  </div>
  <div class="sw-body">
    <aside class="sw-rail">
      <div class="rail-label">PIG 控制台</div>
      ${railItems.map(r => `<div class="srail ${r[2] ? 'active' : ''}">${ic(r[0], 15)}<span>${r[1]}</span></div>`).join('')}
    </aside>
    <div class="sw-main">
      <div class="sw-h">
        <div><h2>算力与能源调度</h2><p>Calc 决定任务去哪台设备算，Energy 给出电量、温度与保电底线约束。</p></div>
        <span class="autosave">${ic('check', 12)}更改自动保存</span>
      </div>

      <div class="sec-title"><span>调度优先级（你的六层原则）</span><span>从上到下依次让步</span></div>
      <div class="group">
        ${principles.map(p => `<div class="p-row">
          <span class="p-idx" style="background:var(${p[3]});color:var(${p[4]})">${p[0]}</span>
          <span class="p-name">${p[1]}</span><span class="p-desc">${p[2]}</span>
          <span class="p-sw badge ${p[0] === '1' ? 'b-coral' : 'b-blue'}" style="${p[0] !== '1' ? `background:var(${p[3]});color:var(${p[4]})` : ''}">${p[0] === '1' ? '不可突破' : (p[0] === '6' ? '条件触发' : '始终生效')}</span>
        </div>`).join('')}
      </div>

      <div class="sec-title"><span>Grid 节点实时状态与能源账本</span><span>刚刚更新 · 外网断开不影响局域网</span></div>
      <div class="node-grid">
        ${nodes.map(n => `<div class="node-row">
          <div class="nr-top"><span>${n[0]}</span><span class="badge" style="background:var(${n[4]});color:var(${n[5]})">${n[6]}</span></div>
          <div class="nr-sub"><span>${n[1]}</span><span class="mono">${n[2]}</span></div>
          <div class="meter"><div style="width:${n[3]}%"></div></div>
        </div>`).join('')}
      </div>

      <div class="sec-title"><span>自动调度边界</span><span>策略引擎硬约束</span></div>
      <div class="group">
        <div class="pref-row">
          <div class="pref-txt"><div class="pt">后台重活默认避让我正在用的设备</div><div class="pd">2 分钟内有键鼠输入即视为手边活跃（截止时间红线例外）</div></div>
          <div class="toggle-track on"></div>
        </div>
        <div class="pref-row">
          <div class="pref-txt"><div class="pt">兜底未完成的能源行为</div><div class="pd">任务快跌破保电线时，先保存检查点并通知你</div></div>
          <div class="select-mini"><span>保存现场并提醒我</span><span>▾</span></div>
        </div>
      </div>

      <div class="sec-title"><span>当前能源策略模式</span><span>可按时段或场景自动切换</span></div>
      <div class="mode-seg">
        <div class="ms on">均衡 Balanced</div><div class="ms">性能</div><div class="ms">节电</div><div class="ms">应急保电</div><div class="ms">离线完成</div>
      </div>
      <div class="pre-note">上次离线预检 14:18：9 项检查全部通过 · 报告 5 分钟内有效，开跑前自动复核</div>
    </div>
  </div>
</section>

<!-- 底部桌面层：Pet、悬浮输入条、通知摘要浮窗 -->
<div class="bottom-bar">
  <div class="pet-cluster">
    <div class="pet-ball">${petSVG('mainpet-' + s.key, 'idle', 1, 'PB')}</div>
    <div class="pet-lbl"><b>机械猪球 Pet</b><span>正在本机待命 · 点击唤醒</span></div>
  </div>

  <div class="float-card quick-input">
    ${G1_SVG('var(--accent)', 20)}
    <span style="color:var(--muted);font-size:13px;flex:1">快速问一句，或输入 / 执行本地命令…</span>
    <span class="kbd">Alt Space</span>
  </div>

  <div class="float-card notif-float">
    <div class="nf-head"><span style="width:8px;height:8px;border-radius:2px;background:var(--accent);display:inline-block"></span>主动推荐 · 讲座与消息摘要<span class="right">投送到当前活跃屏幕 · 可一键收起</span></div>
    <div class="nf-grid">
      <div class="nf-item"><span class="badge b-teal">冷原子 · 兴趣命中</span><div class="t">周四 16:00｜超冷原子量子简并讲座</div><div class="m">PKUKnow 缓存可读 · 推荐理由引用你的兴趣标签 [查看]</div></div>
      <div class="nf-item"><span class="badge b-purple">微信通知摘要</span><div class="t">物理竞赛群：本周讨论时间改到周日</div><div class="m">本地规则摘要 · 仅含通知栏可见文本 [打开微信]</div></div>
    </div>
  </div>
</div>
</body></html>`;
}

for (const s of styles) {
  fs.writeFileSync(path.join(__dirname, `${s.slug}.html`), buildPage(s), 'utf8');
}

const btns = styles.map((s, i) => `<button data-f="${s.slug}.html" class="${i === 0 ? 'on' : ''}">${s.name}</button>`).join('');
const info = styles.map(s => `<div class="ic"><b>${s.name}</b><p>${s.lineage}</p><a href="${s.slug}.html" target="_blank">全屏打开 ${s.key} →</a></div>`).join('');
fs.writeFileSync(path.join(__dirname, 'v2-index.html'), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>PIG 浮窗视觉 Demo V2</title>
<style>body{margin:0;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#ECEEF2;color:#17191E}
header{position:sticky;top:0;background:#fff;padding:10px 16px;border-bottom:1px solid #D6DAE1;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
header strong{margin-right:10px}button{padding:7px 12px;border:1px solid #C8CDD5;background:#F7F8FA;border-radius:4px;font-weight:600;font-size:12.5px;cursor:pointer}button.on{background:#1F2937;color:#fff;border-color:#1F2937}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;padding:10px 16px 0}.ic{background:#fff;border:1px solid #D6DAE1;border-radius:5px;padding:10px 12px;font-size:12px}.ic p{color:#555F6E;margin:4px 0}.ic a{color:#0969DA;text-decoration:none;font-weight:600}
.stage{margin:12px 16px;height:78vh;border:1px solid #C8CDD5;border-radius:6px;position:relative;overflow:hidden;background:#DDE6F2}iframe{border:0;position:absolute;left:0;top:0;transform-origin:0 0}</style></head>
<body><header><strong>PIG 浮窗视觉 Demo V2</strong>${btns}</header><div class="grid">${info}</div><div class="stage"><iframe id="fr" src="${styles[0].slug}.html" scrolling="no"></iframe></div>
<script>const btns=[...document.querySelectorAll('header button')],fr=document.getElementById('fr');btns.forEach(b=>b.onclick=()=>{btns.forEach(x=>x.classList.remove('on'));b.classList.add('on');fr.src=b.dataset.f;});function fit(){const box=fr.parentElement,w=box.clientWidth,h=box.clientHeight,W=1600,H=1120,s=Math.min(w/W,h/H);fr.style.width=W+'px';fr.style.height=H+'px';fr.style.transform='scale('+s+')';fr.style.left=Math.max(0,(w-W*s)/2)+'px';fr.style.top=Math.max(0,(h-H*s)/2)+'px';}window.onresize=fit;fr.onload=fit;fit();</script></body></html>`, 'utf8');

const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
for (const s of styles) {
  const out = path.join(__dirname, `demo-${s.slug}.png`);
  const prof = path.join(__dirname, `.tmp-v2-${s.key}`);
  spawnSync(browser, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1', `--user-data-dir=${prof}`,
    '--window-size=1600,1120', `--screenshot=${out}`,
    'file:///' + path.join(__dirname, `${s.slug}.html`).replace(/\\/g, '/')
  ], { timeout: 60000, stdio: 'pipe' });
  fs.rmSync(prof, { recursive: true, force: true });
  console.log(path.basename(out), fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL');
}
