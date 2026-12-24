import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const G1_SVG = (color, size = 28) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${color}" xmlns="http://www.w3.org/2000/svg">
<rect x="5" y="4.3" width="7" height="1.4"/><rect x="5" y="11.3" width="15.7" height="1.4"/><rect x="5" y="18.3" width="14" height="1.4"/>
<rect x="4.3" y="5" width="1.4" height="14"/><rect x="11.3" y="5" width="1.4" height="14"/><rect x="18.3" y="12" width="1.4" height="7"/><rect x="19.3" y="4" width="1.4" height="8.7"/>
<rect x="3.4" y="3.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="3.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="3.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="10.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="17.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="3.4" y="17.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="10.4" y="17.4" width="3.2" height="3.2" rx="0.3"/><rect x="17.4" y="17.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="18.4" y="2.4" width="3.2" height="3.2" rx="0.3"/></svg>`;

const ICONS = {
  chat: '<path d="M4 4.5h16v12H10l-4 3.5v-3.5H4z"/><path d="M8 9h8M8 12.5h5"/>',
  context: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><rect x="10" y="10" width="4" height="4"/>',
  memory: '<rect x="6" y="4" width="14" height="13"/><path d="M4 7v12h13M10 9h6M10 12.5h4"/>',
  display: '<rect x="3" y="4" width="16" height="11"/><path d="M8 19h6M11 15v4M16 8h5m0 0l-2-2m2 2l-2 2"/>',
  calc: '<path d="M4 6h16M4 12h16M4 18h16"/><rect x="14" y="4.5" width="3" height="3" fill="currentColor"/><rect x="7" y="10.5" width="3" height="3" fill="currentColor"/><rect x="16" y="16.5" width="3" height="3" fill="currentColor"/>',
  plugin: '<rect x="4" y="5" width="13" height="14"/><path d="M17 9h3v6h-3"/>',
  policy: '<path d="M12 2.5L21 12l-9 9.5L3 12z"/><path d="M12 7v10"/>',
  octagon: '<path d="M8 3h8l5 5v8l-5 5H8l-5-5V8z"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
  battery: '<rect x="2.5" y="6" width="18" height="12" rx="1.5"/><path d="M22 10v4M6 9.5h7v5H6z" fill="currentColor" stroke="none"/>',
  chevron: '<path d="M8 5l7 7-7 7"/>'
};
const icon = (name, size = 19) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.context}</svg>`;

function petSVG(uid, state = 'idle', variant = 'PA', body = '#F2F0EB', shade = '#DFDAD0', border = '#CFC9BD', dark = false) {
  const eyeCol = dark ? '#171715' : '#171715';
  const noseCol = '#57544D';
  let eyes = '';
  if (state === 'hang' || state === 'off') {
    eyes = `<rect x="45.5" y="53" width="7" height="2.2" rx="1.1" fill="${eyeCol}"/><rect x="67.5" y="53" width="7" height="2.2" rx="1.1" fill="${eyeCol}"/>`;
  } else if (state === 'happy') {
    eyes = `<path d="M44.5 55.5 Q49 50 53.5 55.5" stroke="${eyeCol}" stroke-width="2.2" fill="none" stroke-linecap="round"/><path d="M66.5 55.5 Q71 50 75.5 55.5" stroke="${eyeCol}" stroke-width="2.2" fill="none" stroke-linecap="round"/>`;
  } else {
    eyes = `<rect x="46.8" y="50" width="4.4" height="6.6" rx="2.2" fill="${eyeCol}"/><rect x="68.8" y="50" width="4.4" height="6.6" rx="2.2" fill="${eyeCol}"/>`;
  }
  let nose = `<rect x="54.1" y="66" width="3.0" height="5.0" rx="1.5" fill="${noseCol}"/><rect x="62.9" y="66" width="3.0" height="5.0" rx="1.5" fill="${noseCol}"/>`;
  let faceLine = `<circle cx="60" cy="61" r="26.5" fill="none" stroke="${border}" stroke-width="1.1"/>`;
  let innerEars = `<path d="M31 23.5 L30.5 13.5 L40 18 Z" fill="#D5D0C4"/><path d="M80 18 L89.5 13.5 L89 23.5 Z" fill="#D5D0C4"/>`;
  if (variant === 'PB') {
    faceLine = '';
    nose = `<ellipse cx="60" cy="68" rx="11" ry="6.8" fill="#DFB7A8"/><rect x="54.8" y="65.5" width="2.6" height="4.8" rx="1.3" fill="#5A3D33"/><rect x="62.6" y="65.5" width="2.6" height="4.8" rx="1.3" fill="#5A3D33"/>`;
    innerEars = `<path d="M31 23.5 L30.5 13.5 L40 18 Z" fill="#DFB7A8"/><path d="M80 18 L89.5 13.5 L89 23.5 Z" fill="#DFB7A8"/>`;
  } else if (variant === 'PC') {
    faceLine = '';
    nose = '';
  }
  const ring = state === 'listen'
    ? `<circle cx="60" cy="56" r="52.5" fill="none" stroke="var(--pet-ring, #2563EB)" stroke-width="2.4"/>`
    : state === 'panic'
      ? `<circle cx="60" cy="56" r="52.5" fill="none" stroke="#C92A2A" stroke-width="2.4"/>`
      : '';
  return `<svg width="100%" height="100%" viewBox="0 0 120 122" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="60" cy="111" rx="31" ry="4.2" fill="rgba(20,20,20,0.11)"/>
    <path d="M27.3 26.5 L28.1 8.7 L44.9 14.6 Z" fill="${body}" stroke="${border}" stroke-width="2.4" stroke-linejoin="round"/>
    <path d="M75.1 14.6 L91.9 8.7 L92.7 26.5 Z" fill="${body}" stroke="${border}" stroke-width="2.4" stroke-linejoin="round"/>
    <defs><clipPath id="ballclip-${uid}"><circle cx="60" cy="56" r="46"/></clipPath></defs>
    <circle cx="60" cy="56" r="46" fill="${body}"/>
    <g clip-path="url(#ballclip-${uid})"><circle cx="60" cy="14.6" r="69" fill="${shade}"/></g>
    <circle cx="60" cy="56" r="45.5" fill="none" stroke="${border}" stroke-width="1.2"/>
    ${innerEars}
    ${faceLine}
    ${eyes}
    ${nose}
    ${ring}
  </svg>`;
}

const themes = [
  {
    key: 'A', slug: 'A-swiss-instrument', name: '瑞士仪器 · 中性浅灰软件',
    lineage: '参照：Linear（2020–2021 中性灰键盘流界面）+ Braun 仪器面板 + Müller-Brockmann 网格',
    blurb: '最像一台精密桌面软件：浅冷灰工作区、白面板、细灰线、墨黑主按钮，钴蓝只给焦点与链接。',
    vars: {
      '--app-bg': '#EEF0F3', '--panel-bg': '#FFFFFF', '--sub-bg': '#F6F7F9', '--rail-bg': '#F8F9FB',
      '--line': '#E0E3E8', '--line-strong': '#B9BFC9', '--ink': '#17191E', '--ink2': '#4B525D', '--muted': '#6E7581',
      '--accent': '#2563EB', '--accent-soft': '#EAF1FE', '--accent-ink': '#1D4ED8',
      '--warn-fg': '#8F4E00', '--warn-bg': '#FDF2DF', '--ok-fg': '#176B3F', '--ok-bg': '#E7F5EC',
      '--danger': '#C42828', '--danger-soft': '#FCEBEB', '--neutral-badge': '#E7EAEF', '--neutral-fg': '#3B424D',
      '--btn-primary-bg': '#17191E', '--btn-primary-fg': '#FFFFFF', '--btn-primary-border': '#17191E',
      '--pet-ring': '#2563EB', '--slot-base': '23,25,30'
    },
    css: `
      :root { --r-panel: 6px; --r-ctrl: 5px; --r-tag: 3px; }
      body { font-family: "Inter", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
      .nav-item.active { background: #E7EAF0; color: var(--ink); font-weight: 600; box-shadow: inset 3px 0 0 #17191E; }
      .approval { border: 1.5px solid #17191E; }
      .tag-slot { background: #F0F2F5; color: var(--ink2); border: 1px solid var(--line); }
      .domain-strip { display: none; }
    `
  },
  {
    key: 'B', slug: 'B-precision-tool', name: '精密工具 · 白灰面板蓝选',
    lineage: '参照：Figma UI2 设计系统（2020–2021 公开版）+ 经典桌面设计工具画布/工具栏分离',
    blurb: '主画布纯白、侧栏冷灰、小圆角紧凑控件，用软件用户熟悉的亮蓝做选中与主操作色。',
    vars: {
      '--app-bg': '#FFFFFF', '--panel-bg': '#FFFFFF', '--sub-bg': '#EBEBEB', '--rail-bg': '#F4F4F4',
      '--line': '#E2E2E2', '--line-strong': '#B8B8B8', '--ink': '#1D1D1D', '--ink2': '#4D4D4D', '--muted': '#6B6B6B',
      '--accent': '#0D99FF', '--accent-soft': '#E3F3FF', '--accent-ink': '#0068B5',
      '--warn-fg': '#8A4B00', '--warn-bg': '#FFF2DA', '--ok-fg': '#167341', '--ok-bg': '#E7F6ED',
      '--danger': '#D92D20', '--danger-soft': '#FEECEB', '--neutral-badge': '#EBEBEB', '--neutral-fg': '#383838',
      '--btn-primary-bg': '#0D99FF', '--btn-primary-fg': '#FFFFFF', '--btn-primary-border': '#0D99FF',
      '--pet-ring': '#0D99FF', '--slot-base': '29,29,29'
    },
    css: `
      :root { --r-panel: 4px; --r-ctrl: 3px; --r-tag: 3px; }
      body { font-family: "Inter", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; font-size: 13.5px; }
      .center-pane { background: #FFFFFF; }
      .nav-item.active { background: #E3F3FF; color: #0B73B5; font-weight: 600; }
      .nav-item.active svg { color: #0D99FF; }
      .approval { border: 1.5px solid #0D99FF; box-shadow: 0 4px 18px rgba(13,153,255,0.07); }
      .tool-row:hover, .mini-row:hover { background: #F5F5F5; }
      .tag-slot { background: #F2F2F2; color: #444; }
      .domain-strip { display: none; }
    `
  },
  {
    key: 'C', slug: 'C-dark-instrument', name: '暗室专业台 · 深灰琥珀仪器',
    lineage: '参照：Ableton Live 11（2020–2021）扁平功能面板 + Braun 深色仪器（琥珀键色而非霓虹蓝）',
    blurb: '深石墨灰分层、琥珀色功能键高亮，适合终端旁挂和夜间值守；无发光霓虹、无纯黑刺眼反差。',
    vars: {
      '--app-bg': '#1D1F23', '--panel-bg': '#282B30', '--sub-bg': '#33373E', '--rail-bg': '#23252A',
      '--line': '#3A3E46', '--line-strong': '#565B66', '--ink': '#EEEFF3', '--ink2': '#C2C5CE', '--muted': '#989CA7',
      '--accent': '#E5A93C', '--accent-soft': '#3A311E', '--accent-ink': '#F2C15A',
      '--warn-fg': '#F2C15A', '--warn-bg': '#3B311D', '--ok-fg': '#7ED39E', '--ok-bg': '#213A2B',
      '--danger': '#E86054', '--danger-soft': '#3E2322', '--neutral-badge': '#343840', '--neutral-fg': '#D4D7DF',
      '--btn-primary-bg': '#E5A93C', '--btn-primary-fg': '#1D1F23', '--btn-primary-border': '#E5A93C',
      '--pet-ring': '#E5A93C', '--slot-base': '230,169,60'
    },
    css: `
      :root { --r-panel: 5px; --r-ctrl: 4px; --r-tag: 3px; }
      body { font-family: "Inter", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
      .nav-item.active { background: #383322; color: #F5C96A; font-weight: 600; box-shadow: inset 3px 0 0 #E5A93C; }
      .nav-item.active svg { color: #E5A93C; }
      .approval { border: 1.5px solid #E5A93C; background: #2B2D32; }
      .btn-secondary { background: #32353C; color: var(--ink); border-color: var(--line-strong); }
      .tag-slot { background: #353942; color: #D7DAE2; }
      .item-card { background: #2E3137 !important; border-color: #3E424B !important; }
      .msg-user { background: #30343B !important; border-left-color: #E5A93C !important; }
      .domain-strip { display: none; }
      .slot-bar { background: #1D1F23; }
    `
  },
  {
    key: 'D', slug: 'D-modular-colorkey', name: '工业色标 · OP-1 功能色键',
    lineage: '参照：Teenage Engineering OP-1（2011–2012）固定功能色编码 + 工业模块面板（色随功能走，不做装饰彩虹）',
    blurb: '机器灰外壳感面板 + 白模块，给四个固定领域绑定专属色签（蓝=上下文、绿=能源、橙=权限、墨黑=执行）。',
    vars: {
      '--app-bg': '#E8EAED', '--panel-bg': '#FFFFFF', '--sub-bg': '#F0F2F4', '--rail-bg': '#F5F6F7',
      '--line': '#D3D7DD', '--line-strong': '#ABB2BC', '--ink': '#202327', '--ink2': '#4C525A', '--muted': '#6B727C',
      '--accent': '#2B6DEF', '--accent-soft': '#E7EFFE', '--accent-ink': '#1F5BD6',
      '--warn-fg': '#C4530D', '--warn-bg': '#FDEBDD', '--ok-fg': '#11835B', '--ok-bg': '#E0F5EC',
      '--danger': '#CF342B', '--danger-soft': '#FCE8E6', '--neutral-badge': '#E3E6EA', '--neutral-fg': '#343A43',
      '--btn-primary-bg': '#202327', '--btn-primary-fg': '#FFFFFF', '--btn-primary-border': '#202327',
      '--pet-ring': '#2B6DEF', '--slot-base': '43,109,239'
    },
    css: `
      :root { --r-panel: 6px; --r-ctrl: 5px; --r-tag: 4px; }
      body { font-family: "Inter", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; font-weight: 450; }
      .panel, .approval { border-color: #C8CDD4; box-shadow: 0 2px 0 rgba(32,35,39,0.05); }
      .nav-item { font-weight: 600; }
      .nav-item.active { background: #FFFFFF; color: #202327; box-shadow: 0 1px 0 #C8CDD4, inset 0 0 0 1px #C8CDD4; }
      .nav-item:nth-child(2) svg { color: #2B6DEF; }
      .nav-item:nth-child(6) svg { color: #11835B; }
      .btn-secondary, .btn-primary { box-shadow: 0 2px 0 rgba(32,35,39,0.16); font-weight: 600; }
      .approval { border: 1.5px solid #E66E1E; border-top: 5px solid #E66E1E; }
      .domain-strip { display: flex; }
      .tag-slot { background: #E9F0FE; color: #1F5BD6; }
      .slot-bars > div:nth-child(1) { background: #2B6DEF !important; }
      .slot-bars > div:nth-child(2) { background: #63A2FF !important; }
      .slot-bars > div:nth-child(3) { background: #14966F !important; }
      .slot-bars > div:nth-child(4) { background: #63C7A4 !important; }
      .slot-bars > div:nth-child(5) { background: #E66E1E !important; }
      .slot-bars > div:nth-child(6) { background: #F4A365 !important; }
      .slot-bars > div:nth-child(7) { background: #9BA3AE !important; }
    `
  }
];

function sharedBody(t) {
  const nav = [
    ['chat', '对话与任务', ''],
    ['context', '当前情境', 'LAN'],
    ['memory', '记忆与假设', '3'],
    ['display', '阅读与投送', ''],
    ['calc', '设备与算力', '4'],
    ['plugin', '插件与演进', ''],
    ['policy', '权限与审计', '']
  ];
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><title>${t.name}</title>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  ${Object.entries(t.vars).map(([k, v]) => `${k}: ${v};`).join('\n  ')}
}
html, body { width: 1600px; height: 1000px; overflow: hidden; background: var(--app-bg); color: var(--ink); -webkit-font-smoothing: antialiased; }
body { font-size: 14px; line-height: 1.5; font-family: "Inter", "Segoe UI", "Microsoft YaHei", sans-serif; }
.mono { font-family: "Cascadia Mono", "Consolas", monospace; }
button { font-family: inherit; cursor: default; border: none; background: none; color: inherit; }
svg { flex-shrink: 0; }

.app { display: flex; flex-direction: column; width: 1600px; height: 1000px; }
.topbar { height: 54px; background: var(--panel-bg); border-bottom: 1px solid var(--line); display: flex; align-items: center; padding: 0 18px; gap: 18px; flex-shrink: 0; }
.brand { display: flex; align-items: center; gap: 9px; padding-right: 8px; }
.wordmark { font-weight: 700; font-size: 21px; letter-spacing: 0.02em; color: var(--ink); }
.node-select { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 600; background: var(--sub-bg); padding: 5px 10px; border-radius: var(--r-ctrl); color: var(--ink); }
.net-badge { display: flex; align-items: center; gap: 7px; background: var(--neutral-badge); color: var(--neutral-fg); padding: 5px 10px; border-radius: var(--r-tag); font-size: 12.5px; font-weight: 600; }
.net-dot { width: 9px; height: 9px; border: 1.6px solid currentColor; border-radius: 1px; display: inline-block; }
.top-right { margin-left: auto; display: flex; align-items: center; gap: 10px; }
.energy-pill { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--ink2); padding: 5px 9px; border: 1px solid var(--line); border-radius: var(--r-ctrl); background: var(--panel-bg); }
.ksearch { width: 156px; height: 32px; border: 1px solid var(--line); background: var(--sub-bg); border-radius: var(--r-ctrl); display: flex; align-items: center; justify-content: space-between; padding: 0 10px; color: var(--muted); font-size: 12px; }
.panic-btn { height: 32px; padding: 0 12px; border: 1.5px solid var(--danger); color: var(--danger); border-radius: var(--r-ctrl); background: var(--panel-bg); display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: 13px; }

.workspace { flex: 1; display: grid; grid-template-columns: 224px 1fr 330px; min-height: 0; }
.sidebar { background: var(--rail-bg); border-right: 1px solid var(--line); padding: 14px 10px; display: flex; flex-direction: column; }
.side-label { font-size: 11px; color: var(--muted); font-weight: 600; letter-spacing: 0.08em; padding: 4px 10px 8px; }
.nav-list { display: flex; flex-direction: column; gap: 3px; }
.nav-item { height: 38px; display: flex; align-items: center; gap: 10px; padding: 0 10px; border-radius: var(--r-ctrl); color: var(--ink2); font-size: 13.5px; position: relative; }
.nav-item svg { color: var(--muted); }
.nav-item .cnt { margin-left: auto; font-size: 11.5px; color: var(--muted); background: var(--sub-bg); padding: 1px 6px; border-radius: 3px; }
.side-bottom { margin-top: auto; background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 12px; }
.side-bottom .t { font-size: 11.5px; color: var(--muted); margin-bottom: 4px; }
.side-bottom .v { font-weight: 600; font-size: 13px; display: flex; justify-content: space-between; align-items: center; }
.domain-strip { gap: 5px; margin-top: 10px; }
.domain-strip span { flex: 1; text-align: center; font-size: 10.5px; padding: 4px 0; border-radius: 3px; font-weight: 600; }

.center-pane { background: var(--app-bg); padding: 20px 26px 18px; display: flex; flex-direction: column; gap: 12px; min-height: 0; position: relative; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; margin-bottom: 2px; }
.page-head h1 { font-size: 24px; line-height: 1.25; font-weight: 700; letter-spacing: -0.01em; }
.page-head .sub { font-size: 12.5px; color: var(--muted); margin-top: 4px; }
.head-tags { display: flex; gap: 6px; }

.msg-user { background: var(--panel-bg); border: 1px solid var(--line); border-left: 3px solid var(--ink); border-radius: var(--r-panel); padding: 11px 15px; }
.msg-user .meta, .msg-ai .meta { font-size: 11.5px; color: var(--muted); margin-bottom: 3px; }
.msg-user .txt { font-size: 14px; color: var(--ink); font-weight: 500; }
.msg-ai { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 12px 16px 11px; }
.ai-top { display: flex; align-items: center; gap: 7px; margin-bottom: 6px; font-size: 12px; font-weight: 600; color: var(--ink2); }
.ai-dot { width: 10px; height: 10px; background: var(--ink); border-radius: 1px; display: inline-block; }
.msg-ai p { font-size: 13.5px; line-height: 1.65; color: var(--ink); }
.prov-tag { display: inline-block; font-size: 11px; font-weight: 600; color: var(--warn-fg); background: var(--warn-bg); padding: 0 5px; border-radius: 2px; margin: 0 3px; vertical-align: 1px; }
.u-prov { border-bottom: 2px dotted #B97915; }
.ref { color: var(--accent-ink); font-size: 11.5px; font-weight: 600; }

.ledger { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); overflow: hidden; }
.tool-row { height: 33px; display: flex; align-items: center; gap: 8px; padding: 0 12px; border-bottom: 1px solid var(--line); font-size: 12.5px; }
.tool-row:last-child { border-bottom: none; }
.tool-name { font-family: "Cascadia Mono", Consolas, monospace; font-size: 12px; font-weight: 600; }
.tool-meta { margin-left: auto; color: var(--muted); font-size: 11.5px; display: flex; gap: 12px; align-items: center; }
.ok-txt { color: var(--ok-fg); font-weight: 600; }

.energy-card { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 10px 14px; display: grid; grid-template-columns: 1.25fr 1fr; gap: 20px; align-items: center; }
.en-title { font-size: 12px; font-weight: 700; display: flex; justify-content: space-between; margin-bottom: 6px; }
.en-title span:last-child { font-weight: 500; color: var(--muted); font-size: 11.5px; }
.en-note { font-size: 11px; color: var(--muted); margin-top: 4px; }

.approval { background: var(--panel-bg); border-radius: var(--r-panel); padding: 13px 16px 13px; }
.ap-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.ap-head h2 { font-size: 16px; font-weight: 700; line-height: 1.35; }
.ap-risk { font-size: 11.5px; font-weight: 700; color: var(--warn-fg); background: var(--warn-bg); padding: 3px 8px; border-radius: var(--r-tag); white-space: nowrap; }
.ap-tags { display: flex; gap: 6px; margin: 7px 0 9px; }
.tag-warn { font-size: 11px; color: var(--warn-fg); background: var(--warn-bg); padding: 2px 7px; border-radius: var(--r-tag); font-weight: 600; }
.tag-slot { font-size: 11px; padding: 2px 7px; border-radius: var(--r-tag); }
.flow-row { display: flex; align-items: center; gap: 8px; background: var(--sub-bg); border-radius: var(--r-ctrl); padding: 7px 10px; font-size: 11.5px; margin-bottom: 10px; border: 1px solid var(--line); }
.flow-box { background: var(--panel-bg); border: 1px solid var(--line-strong); padding: 3px 8px; border-radius: 3px; font-weight: 600; }
.flow-gate { color: var(--accent-ink); font-weight: 700; display: flex; align-items: center; gap: 4px; }
.flow-arrow { color: var(--muted); font-weight: 700; }
.flow-meta { margin-left: auto; color: var(--muted); font-size: 11px; }

.radios { display: grid; grid-template-columns: repeat(4, 1fr); gap: 7px; margin-bottom: 11px; }
.radio-card { border: 1px solid var(--line); background: var(--sub-bg); border-radius: var(--r-ctrl); padding: 6px 8px; display: flex; align-items: flex-start; gap: 7px; }
.radio-card.sel { border-color: var(--accent); background: var(--accent-soft); }
.r-dot { width: 13px; height: 13px; border: 1.5px solid var(--line-strong); border-radius: 50%; margin-top: 3px; flex-shrink: 0; position: relative; }
.sel .r-dot { border-color: var(--accent); }
.sel .r-dot::after { content: ""; position: absolute; inset: 2px; background: var(--accent); border-radius: 50%; }
.radio-card .rt { font-size: 12px; font-weight: 600; }
.radio-card .rs { font-size: 10.5px; color: var(--muted); line-height: 1.3; margin-top: 1px; }

.ap-actions { display: flex; align-items: center; gap: 9px; }
.btn-primary { height: 36px; padding: 0 18px; background: var(--btn-primary-bg); color: var(--btn-primary-fg); border: 1px solid var(--btn-primary-border); border-radius: var(--r-ctrl); font-weight: 600; font-size: 13px; display: flex; align-items: center; }
.btn-secondary { height: 36px; padding: 0 20px; background: var(--panel-bg); color: var(--ink); border: 1px solid var(--line-strong); border-radius: var(--r-ctrl); font-weight: 600; font-size: 13px; display: flex; align-items: center; }
.btn-ghost { font-size: 12px; color: var(--muted); padding: 6px 6px; }
.ap-permit { margin-left: auto; font-size: 11px; color: var(--muted); }

.task-mini { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 9px 14px 5px; }
.task-mini .tm-head { display: flex; justify-content: space-between; font-size: 12px; font-weight: 700; margin-bottom: 4px; }
.task-mini .tm-head span:last-child { font-weight: 500; color: var(--muted); }
.tm-row { display: flex; align-items: center; gap: 9px; height: 28px; border-top: 1px solid var(--line); font-size: 12px; }
.tm-row .st-ic { width: 13px; height: 13px; display: inline-block; flex-shrink: 0; }
.tm-row .meta { margin-left: auto; font-size: 11px; color: var(--muted); }
.composer { margin-top: auto; background: var(--panel-bg); border: 1px solid var(--line-strong); border-radius: var(--r-panel); padding: 8px 10px 8px 14px; display: flex; align-items: center; gap: 12px; min-height: 50px; }
.model-chip { font-size: 11.5px; background: var(--sub-bg); color: var(--ink2); padding: 4px 8px; border-radius: var(--r-tag); border: 1px solid var(--line); white-space: nowrap; }
.comp-ph { color: var(--muted); font-size: 13px; flex: 1; }
.comp-btn { height: 34px; padding: 0 16px; font-size: 13px; }

.inspector { background: var(--rail-bg); border-left: 1px solid var(--line); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; min-height: 0; }
.ins-head { display: flex; align-items: center; justify-content: space-between; }
.ins-head h3 { font-size: 14px; font-weight: 700; }
.snap-id { font-size: 11px; color: var(--muted); }
.target-card { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 10px 11px; }
.target-top { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; font-weight: 700; }
.dep-tag { font-size: 10.5px; font-weight: 600; color: var(--accent-ink); background: var(--accent-soft); padding: 2px 6px; border-radius: var(--r-tag); }
.budget-track { height: 5px; background: var(--sub-bg); border-radius: 2px; margin: 8px 0 5px; overflow: hidden; }
.budget-fill { height: 100%; width: 34%; background: var(--accent); }
.target-sub { font-size: 11px; color: var(--muted); }

.slot-wrap { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 10px 11px; }
.slot-bars { display: flex; height: 11px; border-radius: 2px; overflow: hidden; gap: 1px; margin-bottom: 8px; }
.slot-bars > div { height: 100%; }
.slot-grid { display: grid; grid-template-columns: 1fr 1fr; row-gap: 4px; column-gap: 8px; font-size: 11px; color: var(--ink2); }
.slot-grid b { font-weight: 600; color: var(--ink); }

.sub-sec-title { font-size: 11.5px; font-weight: 700; color: var(--muted); padding-top: 2px; display: flex; justify-content: space-between; }
.item-card { background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 9px 11px; }
.item-card.prov { border-left: 2px dotted #C27810; }
.it-top { display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 600; margin-bottom: 4px; }
.render-tag { font-size: 10.5px; font-weight: 600; color: var(--ink2); background: var(--sub-bg); padding: 1px 5px; border-radius: 2px; }
.it-ref { font-size: 10.5px; color: var(--muted); font-family: Consolas, monospace; }

.unavail { border: 1.5px dashed var(--line-strong); border-radius: var(--r-panel); padding: 8px 11px; background: transparent; }
.unavail .ut { font-size: 11.5px; font-weight: 700; color: var(--ink2); }
.unavail .ur { font-size: 11px; color: var(--muted); margin-top: 2px; }

.pet-box { margin-top: auto; background: var(--panel-bg); border: 1px solid var(--line); border-radius: var(--r-panel); padding: 9px 10px 8px; }
.pet-title { font-size: 11.5px; font-weight: 700; display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
.pet-title span:last-child { font-size: 10.5px; font-weight: 500; color: var(--muted); }
.pet-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; text-align: center; }
.pet-cell { display: flex; flex-direction: column; align-items: center; }
.pet-art { width: 56px; height: 58px; }
.pet-cell span { font-size: 10.5px; color: var(--ink2); margin-top: 2px; }
${t.css}
</style></head>
<body>
<div class="app">
  <div class="topbar">
    <div class="brand">${G1_SVG('var(--ink)', 26)}<span class="wordmark">PIG</span></div>
    <div class="node-select">Node-PC（本机） <span style="color:var(--muted)">▾</span></div>
    <div class="net-badge"><span class="net-dot"></span>外网断开 · 局域网可用</div>
    <div class="top-right">
      <div class="energy-pill">${icon('battery', 16)}<span>78% 充电中</span></div>
      <div class="ksearch"><span>搜索 / 命令</span><span class="mono">Ctrl K</span></div>
      <div class="panic-btn">${icon('octagon', 16)}急停</div>
    </div>
  </div>

  <div class="workspace">
    <aside class="sidebar">
      <div class="side-label">工作空间</div>
      <div class="nav-list">
        ${nav.map((n, i) => `<div class="nav-item ${i === 0 ? 'active' : ''}">${icon(n[0])}<span>${n[1]}</span>${n[2] ? `<span class="cnt">${n[2]}</span>` : ''}</div>`).join('')}
      </div>
      <div class="side-bottom">
        <div class="t">当前能源策略</div>
        <div class="v"><span>Balanced · 均衡</span><span style="color:var(--muted)">▾</span></div>
        <div style="font-size:11px;color:var(--muted);margin-top:4px">LAN 内 3 台节点可达</div>
        <div class="domain-strip">
          <span style="background:#E7EFFE;color:#2B6DEF">上下文</span>
          <span style="background:#E0F5EC;color:#11835B">能源</span>
          <span style="background:#FDEBDD;color:#C4530D">权限</span>
        </div>
      </div>
    </aside>

    <main class="center-pane">
      <div class="page-head">
        <div>
          <h1>能级分裂讨论与仿真任务</h1>
          <div class="sub">会话 #42 · 关联当前选区《冷原子讲义》第 3 章</div>
        </div>
        <div class="head-tags"><span class="tag-slot">内网模式 · 非模型本地功能正常</span></div>
      </div>

      <div class="msg-user">
        <div class="meta">你 · 14:20 · 选区 328 字已随上下文附带</div>
        <div class="txt">这一段的能级分裂条件和冷原子里的塞曼分裂是不是一回事？顺便算一下在 10 mG 磁场下的分裂量级。</div>
      </div>

      <div class="msg-ai">
        <div class="ai-top"><span class="ai-dot"></span>PIG · 已结合本地讲义与记忆回答</div>
        <p>两者物理机制相关，但这里的<span class="u-prov">[1]</span>精细结构修正项只有在无外场极限下才退化为你笔记里写的形式。另外根据你上次提到的偏好<span class="prov-tag">未确认假设</span>，我先按高斯单位制给了量级估算：<span class="mono">ΔE ≈ 14 MHz</span><span class="ref">[2]</span>。内网算力节点空闲，可以把参数扫描交给脚本跑。</p>
      </div>

      <div class="ledger">
        <div class="tool-row"><span style="color:var(--muted)">▸</span><span class="tool-name">data.search_knowledge</span><span>检索讲义第 3 章相关段落</span><div class="tool-meta"><span class="ok-txt">授权内自动放行</span><span>本地索引 · 38 ms</span></div></div>
        <div class="tool-row"><span style="color:var(--muted)">▸</span><span class="tool-name">code.run_python</span><span>磁场塞曼分裂量级估算</span><div class="tool-meta"><span class="ok-txt">策略自动执行</span><span>Node-PC 本地 · 184 ms</span></div></div>
      </div>

      <div class="energy-card">
        <div>
          <div class="en-title"><span>本机电量预算账本</span><span>78% 充电中 · 市电充足</span></div>
          <svg width="100%" height="18" viewBox="0 0 360 18" preserveAspectRatio="none">
            <defs><pattern id="hatch-${t.key}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--sub-bg)"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--line-strong)" stroke-width="1.5"/></pattern></defs>
            <rect x="0.5" y="1" width="359" height="16" fill="var(--panel-bg)" stroke="var(--line-strong)"/>
            <rect x="1" y="1" width="72" height="16" fill="url(#hatch-${t.key})"/>
            <rect x="73" y="1" width="43" height="16" fill="var(--line-strong)" opacity="0.55"/>
            <line x1="281" y1="0" x2="281" y2="18" stroke="var(--ink)" stroke-width="2"/>
            <line x1="72" y1="0" x2="72" y2="18" stroke="var(--ink2)" stroke-width="1.5"/>
          </svg>
          <div class="en-note">左 20% 斜纹为保留电量（平时不动用），当前市电充足不限制后台算力</div>
        </div>
        <div>
          <div class="en-title"><span>扫描任务预计能耗区间</span><span class="mono">9–15 Wh</span></div>
          <svg width="100%" height="16" viewBox="0 0 280 16" preserveAspectRatio="none">
            <rect x="0" y="5" width="280" height="6" fill="var(--sub-bg)" rx="2"/>
            <rect x="48" y="3" width="112" height="10" fill="var(--accent-soft)" rx="2"/>
            <line x1="104" y1="1" x2="104" y2="15" stroke="var(--accent)" stroke-width="2.5"/>
          </svg>
          <div class="en-note">预计 8–14 分钟（按保守 15 Wh 预留，未动用本地 LLM 假设）</div>
        </div>
      </div>

      <div class="approval">
        <div class="ap-head">
          <h2>“物理助手”想在外网恢复后把讨论摘要发给外部邮箱</h2>
          <span class="ap-risk">中风险 · 需你确认</span>
        </div>
        <div class="ap-tags"><span class="tag-warn">发往外部第三方</span><span class="tag-warn">当前外网断开（已存为待发草稿）</span><span class="tag-slot">含你标注的私人笔记片段</span></div>
        <div class="flow-row">
          <span class="flow-box">本机 personal 笔记片段</span><span class="flow-arrow">→</span>
          <span class="flow-gate">◇ Policy 门闸（DataFlow 检查）</span><span class="flow-arrow">→</span>
          <span class="flow-box">外部邮箱 SMTP</span>
          <span class="flow-meta">提示：外网恢复前不会自动发送</span>
        </div>
        <div class="radios">
          <div class="radio-card sel"><div class="r-dot"></div><div><div class="rt">仅这一次</div><div class="rs">绑定本次参数，只执行 1 次</div></div></div>
          <div class="radio-card"><div class="r-dot"></div><div><div class="rt">本任务内</div><div class="rs">本任务结束后失效</div></div></div>
          <div class="radio-card"><div class="r-dot"></div><div><div class="rt">本次会话</div><div class="rs">对话结束时失效</div></div></div>
          <div class="radio-card"><div class="r-dot"></div><div><div class="rt">长期授权…</div><div class="rs">需另设范围与限额</div></div></div>
        </div>
        <div class="ap-actions">
          <div class="btn-primary">允许这一次（恢复联网后发送）</div>
          <div class="btn-secondary">拒 绝</div>
          <div class="btn-ghost">查看完整草稿与技术参数</div>
          <div class="ap-permit mono">Once Permit · 参数哈希绑定</div>
        </div>
      </div>

      <div class="task-mini">
        <div class="tm-head"><span>当前会话关联任务（3）</span><span>本地队列已持久化 · 断网继续</span></div>
        <div class="tm-row">
          <svg class="st-ic" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.2" fill="none" stroke="var(--ink)" stroke-width="1.6"/><path d="M7 2 A5 5 0 0 0 7 12 Z" fill="var(--ink)"/></svg>
          <span>磁场参数扫描（Python 沙箱）</span><span style="color:var(--muted);font-size:11px">步骤 3/8</span><span class="meta">运行中 · 已运行 01:42</span>
        </div>
        <div class="tm-row">
          <svg class="st-ic" viewBox="0 0 14 14"><rect x="2" y="2" width="10" height="10" rx="2" fill="none" stroke="var(--warn-fg)" stroke-width="1.6"/><path d="M7 4.2v3.6M7 9.6h.01" stroke="var(--warn-fg)" stroke-width="1.6" stroke-linecap="round"/></svg>
          <span>讲座总结发送邮件</span><span class="meta" style="color:var(--warn-fg)">等待你的确认（上方卡片）</span>
        </div>
        <div class="tm-row">
          <svg class="st-ic" viewBox="0 0 14 14"><rect x="2" y="2" width="10" height="10" rx="2" fill="none" stroke="var(--muted)" stroke-width="1.6"/></svg>
          <span>Node-Pad 远端记忆同步</span><span class="meta">等待分区/外网恢复 · 不占本机 CPU</span>
        </div>
      </div>

      <div class="composer">
        <span class="model-chip">模型：局域网自有端点 ▾</span>
        <span class="comp-ph">输入问题，或 @ 引用本地文档与对象…</span>
        <div class="btn-primary comp-btn">发送</div>
      </div>
    </main>

    <aside class="inspector">
      <div class="ins-head"><h3>上下文依据</h3><span class="snap-id mono">Snapshot #8f2a</span></div>
      <div class="target-card">
        <div class="target-top"><span>局域网自有模型端点</span><span class="dep-tag">owned_nodes_only</span></div>
        <div class="budget-track"><div class="budget-fill"></div></div>
        <div class="target-sub mono">18,420 / 128k tokens · 14.4%（估算）</div>
      </div>

      <div class="slot-wrap">
        <div class="slot-bars">
          ${[18, 25, 12, 14, 10, 13, 8].map((w, i) => `<div style="width:${w}%;background:rgba(var(--slot-base),${1 - i * 0.115})"></div>`).join('')}
        </div>
        <div class="slot-grid">
          <div><b>S1</b> 固定 Pin · 12%</div><div><b>S2</b> 环境选区 · 25%</div>
          <div><b>S3</b> 任务状态 · 12%</div><div><b>S4</b> 核心记忆 · 14%</div>
          <div><b>S5</b> 检索记忆 · 10%</div><div><b>S6</b> 知识资料 · 13%</div>
          <div><b>S7</b> 技能卡片 · 8%</div><div style="color:var(--muted)">余量 6%</div>
        </div>
      </div>

      <div class="sub-sec-title"><span>本次注入的来源（节选）</span><span>查看全部 9 条</span></div>
      <div class="item-card">
        <div class="it-top"><span>《冷原子讲义》第 3 章</span><span class="render-tag">全文</span></div>
        <div class="it-ref">pig://research/notes-03@b41e… · 本地数据</div>
      </div>
      <div class="item-card prov">
        <div class="it-top"><span>偏好：惯用高斯单位制</span><span class="prov-tag" style="margin:0">未确认假设</span></div>
        <div style="font-size:11px;color:var(--warn-fg);margin-bottom:3px">模型根据 12-21 对话推测 · 置信度 0.62</div>
        <div class="it-ref">mem_01JQ…@rev2 · policy_88c1</div>
      </div>

      <div class="unavail">
        <div class="ut">未包含的来源（1）</div>
        <div class="ur">远端记忆库 · Node-Pad 当前离线未同步（已如实告知模型）</div>
      </div>

      <div class="pet-box">
        <div class="pet-title"><span>Pet · 机械猪球</span><span>点击唤醒语音</span></div>
        <div class="pet-grid">
          <div class="pet-cell"><div class="pet-art">${petSVG('p1-' + t.key, 'idle')}</div><span>待机</span></div>
          <div class="pet-cell"><div class="pet-art">${petSVG('p2-' + t.key, 'listen')}</div><span>聆听中</span></div>
          <div class="pet-cell"><div class="pet-art">${petSVG('p3-' + t.key, 'hang')}</div><span>无模型挂起</span></div>
          <div class="pet-cell"><div class="pet-art">${petSVG('p4-' + t.key, 'happy')}</div><span>有结果</span></div>
        </div>
      </div>
    </aside>
  </div>
</div>
</body></html>`;
}

// Brand + Pet close-up board (1400x800)
function brandBoard() {
  const g2Svg = (size = 64) => `<svg width="${size}" height="${size * 1.4}" viewBox="0 0 5 7" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg">
  <path d="M0 0h4v1H0zM0 1h1v3H0zM3 1h1v3H3zM0 4h5v1H0zM0 5h1v2H0z" fill="#17191E"/></svg>`;
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:1440px;height:900px;overflow:hidden;background:#F2F3F5;font-family:"Segoe UI","Microsoft YaHei",sans-serif;color:#17191E;padding:30px 44px 24px}
  .head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #17191E;padding-bottom:16px;margin-bottom:24px}
  .head h1{font-size:28px;letter-spacing:-0.01em}.head p{font-size:13px;color:#5B626D;margin-top:4px}
  .badge{font-size:12px;background:#E7EAEF;padding:5px 10px;border-radius:4px;font-weight:600;color:#3B424D}
  .row{display:grid;grid-template-columns:1.05fr 1.4fr;gap:24px;margin-bottom:20px}
  .card{background:#fff;border:1px solid #DDE1E7;border-radius:8px;padding:22px 24px}
  .card h3{font-size:15px;margin-bottom:6px}.card .desc{font-size:12px;color:#646B77;margin-bottom:16px}
  .marks{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
  .mark{border:1px solid #E5E8ED;border-radius:6px;padding:16px 12px;text-align:center;background:#FAFBFC}
  .mark .art{height:84px;display:flex;align-items:center;justify-content:center}
  .mark .name{font-weight:700;font-size:13.5px;margin-top:10px}.mark .st{font-size:11px;color:#6E7581;margin-top:3px}
  .chosen{border:2px solid #2563EB!important;background:#F5F9FF!important}
  .lockups{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  .lk{border-radius:8px;padding:28px 24px;display:flex;flex-direction:column;justify-content:center;min-height:180px}
  .lk.light{background:#fff;border:1px solid #DDE1E7}
  .lk.dark{background:#17191E;color:#fff}
  .lk .top{display:flex;align-items:center;gap:16px}
  .lk .big{font-size:52px;font-weight:800;letter-spacing:0.03em;line-height:1}
  .lk .sub{font-size:15px;margin-top:12px;letter-spacing:0.01em;font-weight:500}
  .pets{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
  .petc{border:1px solid #E2E5EB;border-radius:8px;padding:16px;text-align:center;background:#FAFBFC}
  .petc .pa{height:150px;display:flex;justify-content:center;align-items:center}
  .petc h4{font-size:14px;margin-top:8px}.petc p{font-size:11.5px;color:#646B77;margin-top:5px;line-height:1.5}
  .foot{display:flex;justify-content:space-between;font-size:12px;color:#646B77;margin-top:14px}
  </style></head><body>
  <div class="head">
    <div><h1>PIG 标志 G1 锁定组合 &amp; 机械猪球造型路线</h1><p>配合 4 套界面 Demo 使用的放大近看板（G1 为已选定方向）</p></div>
    <span class="badge">VQ-02 已定：G1 外扩节点方阵</span>
  </div>
  <div class="row">
    <div class="card">
      <h3>图形标志三候选（回顾对比）</h3>
      <div class="desc">G1 已选定；G2、G3 放这里方便你确认“没选错”。</div>
      <div class="marks">
        <div class="mark chosen"><div class="art">${G1_SVG('#17191E', 76)}</div><div class="name">G1 外扩节点方阵</div><div class="st">已选定 · 9 枚方节点</div></div>
        <div class="mark"><div class="art">${g2Svg(52)}</div><div class="name">G2 模数卡扣 P</div><div class="st">未选 · 备选存档</div></div>
        <div class="mark"><div class="art"><span style="font-weight:800;font-size:64px;letter-spacing:2px;line-height:1">PIG</span></div><div class="name">G3 纯几何字标</div><div class="st">未选 · 备选存档</div></div>
      </div>
    </div>
    <div class="card">
      <h3>G1 与字标锁定组合（深色 / 浅色两用）</h3>
      <div class="desc">左对齐上下锁定，副标 Personal Intelligence Grid 不随意改词。</div>
      <div class="lockups">
        <div class="lk light">
          <div class="top">${G1_SVG('#17191E', 46)}<span class="big" style="font-size:46px">PIG</span></div>
          <div class="sub" style="color:#17191E">Personal Intelligence Grid</div>
        </div>
        <div class="lk dark">
          <div class="top">${G1_SVG('#FFFFFF', 46)}<span class="big" style="font-size:46px;color:#fff">PIG</span></div>
          <div class="sub" style="color:#D8DBE2">Personal Intelligence Grid</div>
        </div>
      </div>
    </div>
  </div>
  <div class="card">
    <h3>机械猪球（Pet）三条造型路线放大对比（D 比例一致，差别在鼻子和耳朵细节）</h3>
    <div class="desc">四宫格小状态图已放在每张界面 Demo 右下角；这里让你单独看清“像猪的程度”。</div>
    <div class="pets">
      <div class="petc"><div class="pa">${petSVG('bpA', 'idle', 'PA')}</div><h4>P-A 克制几何微猪</h4><p>细脸盘圆线 + 两粒窄距靠下的小鼻孔，远看是干净白球，近看才发现是猪。</p></div>
      <div class="petc"><div class="pa">${petSVG('bpB', 'idle', 'PB')}</div><h4>P-B 明确猪球符号</h4><p>带低饱和暖陶粉椭圆鼻盘和同色耳内，一眼是可爱的猪，陪伴 IP 感更强。</p></div>
      <div class="petc"><div class="pa">${petSVG('bpC', 'idle', 'PC')}</div><h4>P-C 抽象伴侣球</h4><p>去掉鼻孔与脸盘线，只留双耳与两点眼，最像极简工业小仪器。</p></div>
    </div>
  </div>
  <div class="foot"><span>所有造型均为内联矢量绘制，非 AI 生图，边缘可任意放大。</span><span>界面 Demo 中的猪球目前默认用 P-A 展示。</span></div>
  </body></html>`;
}

for (const t of themes) {
  fs.writeFileSync(path.join(__dirname, `${t.slug}.html`), sharedBody(t), 'utf8');
}
fs.writeFileSync(path.join(__dirname, 'brand-pet-board.html'), brandBoard(), 'utf8');

// Interactive viewer index.html
const navBtns = themes.map((t, i) => `<button data-f="${t.slug}.html" class="${i === 0 ? 'on' : ''}">${t.key} · ${t.name}</button>`).join('') + `<button data-f="brand-pet-board.html">标志与猪球近看板</button>`;
const cardsInfo = themes.map(t => `<div class="info-card"><b>${t.key} · ${t.name}</b><p>${t.lineage}</p><p class="b">${t.blurb}</p><a href="${t.slug}.html" target="_blank">单独全屏打开 ${t.key} →</a></div>`).join('');
const indexHtml = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>PIG 界面视觉 Demo 对比台</title>
<style>
body{margin:0;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#ECEEF1;color:#17191E}
header{position:sticky;top:0;z-index:10;background:#fff;border-bottom:1px solid #D6DAE1;padding:12px 20px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
header strong{font-size:16px;margin-right:12px}
button{padding:8px 14px;border:1px solid #C8CDD5;background:#F7F8FA;border-radius:5px;font-size:13px;font-weight:600;cursor:pointer;color:#23272F}
button.on{background:#17191E;color:#fff;border-color:#17191E}
.wrap{padding:16px 20px}
.info-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:14px}
.info-card{background:#fff;border:1px solid #D6DAE1;border-radius:6px;padding:12px;font-size:12px;line-height:1.5}
.info-card p{margin:5px 0;color:#555D69}.info-card p.b{color:#23272F}
.info-card a{color:#1D4ED8;text-decoration:none;font-weight:600}
.stage{width:100%;height:82vh;min-height:680px;border:1px solid #C8CDD5;border-radius:8px;background:#fff;overflow:hidden}
iframe{width:100%;height:100%;border:0;transform-origin:0 0;}
</style></head><body>
<header><strong>PIG 视觉 Demo 对比台</strong>${navBtns}</header>
<div class="wrap">
  <div class="info-grid">${cardsInfo}</div>
  <div class="stage"><iframe id="fr" src="${themes[0].slug}.html" scrolling="no"></iframe></div>
</div>
<script>
const btns=[...document.querySelectorAll('header button')], fr=document.getElementById('fr');
btns.forEach(b=>b.onclick=()=>{btns.forEach(x=>x.classList.remove('on'));b.classList.add('on');fr.src=b.dataset.f;});
function fit(){const w=fr.parentElement.clientWidth, h=fr.parentElement.clientHeight;const isBrand=fr.src.includes('brand-pet');const W=isBrand?1440:1600,H=isBrand?900:1000;const s=Math.min(w/W,h/H);fr.style.width=W+'px';fr.style.height=H+'px';fr.style.transform='scale('+s+')';fr.style.position='absolute';fr.style.left=Math.max(0,(w-W*s)/2)+'px';fr.style.top=Math.max(0,(h-H*s)/2)+'px';}
window.addEventListener('resize',fit);fr.onload=fit;fit();
</script></body></html>`;
fs.writeFileSync(path.join(__dirname, 'index.html'), indexHtml, 'utf8');

// Render PNGs via headless Chrome (fallback Edge)
const chromeCandidates = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];
const browser = chromeCandidates.find(p => fs.existsSync(p));
if (!browser) throw new Error('No headless browser found');

const jobs = [
  ...themes.map(t => ({ file: `${t.slug}.html`, out: `demo-${t.slug}.png`, w: 1600, h: 1000 })),
  { file: 'brand-pet-board.html', out: 'demo-brand-pet-board.png', w: 1440, h: 900 }
];
for (const j of jobs) {
  const outPath = path.join(__dirname, j.out);
  const profile = path.join(__dirname, `.tmp-profile-${j.out}`);
  const r = spawnSync(browser, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1', `--user-data-dir=${profile}`,
    `--window-size=${j.w},${j.h}`, `--screenshot=${outPath}`,
    'file:///' + path.join(__dirname, j.file).replace(/\\/g, '/')
  ], { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(profile, { recursive: true, force: true });
  const ok = fs.existsSync(outPath) && fs.statSync(outPath).size > 10000;
  console.log(`${j.out}: ${ok ? 'OK ' + Math.round(fs.statSync(outPath).size / 1024) + 'KB' : 'FAIL ' + r.stderr?.slice(0, 300)}`);
}
