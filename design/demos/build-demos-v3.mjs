import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const G1_SVG = (color, size = 22) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${color}" xmlns="http://www.w3.org/2000/svg">
<rect x="5" y="4.3" width="7" height="1.4"/><rect x="5" y="11.3" width="15.7" height="1.4"/><rect x="5" y="18.3" width="14" height="1.4"/>
<rect x="4.3" y="5" width="1.4" height="14"/><rect x="11.3" y="5" width="1.4" height="14"/><rect x="18.3" y="12" width="1.4" height="7"/><rect x="19.3" y="4" width="1.4" height="8.7"/>
<rect x="3.4" y="3.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="3.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="3.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="10.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="17.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="3.4" y="17.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="10.4" y="17.4" width="3.2" height="3.2" rx="0.3"/><rect x="17.4" y="17.4" width="3.2" height="3.2" rx="0.3"/>
<rect x="18.4" y="2.4" width="3.2" height="3.2" rx="0.3"/></svg>`;

const P = {
  play: '<path d="M8 5l11 7-11 7z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1"/>',
  topo: '<rect x="3" y="4" width="5" height="5"/><rect x="16" y="4" width="5" height="5"/><rect x="9.5" y="15" width="5" height="5"/><path d="M8 6.5h8M5.5 9v7h4M18.5 9v7h-4"/>',
  chart: '<path d="M4 19h16M4 15l4-5 4 3 7-8"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 12l9 5 9-5M3 16l9 5 9-5"/>',
  chat: '<rect x="3" y="4" width="18" height="14"/><path d="M8 21h8M12 18v3"/>',
  plugin: '<rect x="4" y="4" width="13" height="16"/><path d="M17 8h3v8h-3"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>',
  shield: '<path d="M12 2.5L21 12l-9 9.5L3 12z"/><path d="M12 7.5v5"/>',
  bolt: '<path d="M13 3L5 13h6l-1 8 8-10h-6z"/>',
  cpu: '<rect x="6" y="6" width="12" height="12"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  cast: '<rect x="3" y="5" width="18" height="12"/><path d="M3 19c2 0 3-1 3-3"/>',
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5"/>',
  code: '<path d="M8 6l-5 6 5 6M16 6l5 6-5 6M13 4l-2 16"/>',
  mail: '<rect x="3" y="5" width="18" height="14"/><path d="M3 6l9 7 9-7"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  cross: '<path d="M6 6l12 12M18 6L6 18"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  min: '<path d="M5 12h14"/>',
  server: '<rect x="4" y="3" width="16" height="7"/><rect x="4" y="14" width="16" height="7"/><path d="M8 6.5h.01M8 17.5h.01"/>',
  monitor: '<rect x="3" y="4" width="18" height="13"/><path d="M8 21h8M12 17v4"/>',
  pad: '<rect x="5" y="2.5" width="14" height="19" rx="1.5"/><path d="M10 19h4"/>',
  cloud: '<path d="M7 18a4 4 0 0 1-.5-7.9A6 6 0 0 1 18 8.5 4.8 4.8 0 0 1 17.5 18z"/>',
  pin: '<path d="M9 3h6l-1 6 3 2v2H7v-2l3-2zM12 13v8"/>'
};
const ic = (n, s = 19, col = 'currentColor') => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="${col}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${P[n] || P.layers}</svg>`;

function petSVG(uid, size = 90) {
  return `<svg width="${size}" height="${Math.round(size * 1.02)}" viewBox="0 0 120 122" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="60" cy="112" rx="31" ry="4.2" fill="rgba(20,30,50,0.12)"/>
  <path d="M27.3 26.5 L28.1 8.7 L44.9 14.6 Z" fill="#F7F4EF" stroke="#D2CCC0" stroke-width="2.4" stroke-linejoin="round"/>
  <path d="M75.1 14.6 L91.9 8.7 L92.7 26.5 Z" fill="#F7F4EF" stroke="#D2CCC0" stroke-width="2.4" stroke-linejoin="round"/>
  <defs><clipPath id="pc-${uid}"><circle cx="60" cy="56" r="46"/></clipPath></defs>
  <circle cx="60" cy="56" r="46" fill="#F7F4EF"/>
  <g clip-path="url(#pc-${uid})"><circle cx="60" cy="14.6" r="69" fill="#E5E0D6"/></g>
  <circle cx="60" cy="56" r="45.5" fill="none" stroke="#D2CCC0" stroke-width="1.1"/>
  <ellipse cx="31" cy="20" rx="5" ry="3.2" transform="rotate(-30 31 20)" fill="#E5BCAE"/>
  <ellipse cx="89" cy="20" rx="5" ry="3.2" transform="rotate(30 89 20)" fill="#E5BCAE"/>
  <rect x="46.8" y="50" width="4.4" height="6.6" rx="2.2" fill="#1E232B"/><rect x="68.8" y="50" width="4.4" height="6.6" rx="2.2" fill="#1E232B"/>
  <ellipse cx="60" cy="68" rx="10.5" ry="6.6" fill="#E5BCAE"/><rect x="55.2" y="65.6" width="2.4" height="4.6" rx="1.2" fill="#6A473B"/><rect x="62.4" y="65.6" width="2.4" height="4.6" rx="1.2" fill="#6A473B"/>
  </svg>`;
}

// Geometry helpers for gauges & donuts (deg measured clockwise from top)
const polar = (cx, cy, r, deg) => { const a = (deg - 90) * Math.PI / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
const arc = (cx, cy, r, d1, d2) => { const [x1, y1] = polar(cx, cy, r, d1); const [x2, y2] = polar(cx, cy, r, d2); const lg = (d2 - d1) % 360 > 180 ? 1 : 0; return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${lg} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`; };

function halfGauge(uid, pct, color, labelTop, labelBot, unknown = false, size = 136) {
  // -120 to +120 deg semicircle-ish gauge
  const cx = 70, cy = 76, r = 50;
  if (unknown) {
    return `<svg width="${size}" height="${Math.round(size * 0.88)}" viewBox="0 0 140 122">
      <path d="${arc(cx, cy, r, -115, 115)}" stroke="#E5E9F0" stroke-width="11" fill="none" stroke-dasharray="5 4" stroke-linecap="round"/>
      <text x="70" y="76" text-anchor="middle" font-size="26" font-weight="700" fill="#8A93A2">—</text>
      <text x="70" y="95" text-anchor="middle" font-size="10.5" fill="#8A93A2">电量未知</text>
      <text x="70" y="113" text-anchor="middle" font-size="11" font-weight="600" fill="#4B5565">${labelBot}</text>
    </svg>`;
  }
  const reserveEnd = -115 + 230 * 0.2;
  const valEnd = -115 + 230 * (pct / 100);
  return `<svg width="${size}" height="${Math.round(size * 0.88)}" viewBox="0 0 140 122">
    <path d="${arc(cx, cy, r, -115, 115)}" stroke="#EDF0F5" stroke-width="11" fill="none" stroke-linecap="round"/>
    <path d="${arc(cx, cy, r, -115, reserveEnd)}" stroke="#C9D2DF" stroke-width="11" fill="none"/>
    <path d="${arc(cx, cy, r, reserveEnd, valEnd)}" stroke="${color}" stroke-width="11" fill="none" stroke-linecap="round"/>
    ${(() => { const [x1, y1] = polar(cx, cy, r - 8, reserveEnd); const [x2, y2] = polar(cx, cy, r + 9, reserveEnd); return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="#5D6678" stroke-width="1.5"/>`; })()}
    <text x="70" y="74" text-anchor="middle" font-size="26" font-weight="700" fill="#222B3B">${pct}%</text>
    <text x="70" y="93" text-anchor="middle" font-size="10.5" fill="#77808F">${labelTop}</text>
    <text x="70" y="114" text-anchor="middle" font-size="11" font-weight="600" fill="#3E4A5C">${labelBot}</text>
  </svg>`;
}

function donutChart() {
  // segments: env_live 25% blue, memory 22% teal, knowledge 20% violet, task 18% amber, rest 15% grey
  const segs = [
    [0, 86, '#3B78E7'], [89, 163, '#22A07A'], [166, 235, '#7B61D1'], [238, 300, '#E59A2B'], [303, 357, '#CBD3DF']
  ];
  return `<svg width="132" height="132" viewBox="0 0 140 140">
    ${segs.map(s => `<path d="${arc(70, 70, 50, s[0], s[1])}" stroke="${s[2]}" stroke-width="15" fill="none"/>`).join('')}
    <text x="70" y="68" text-anchor="middle" font-size="21" font-weight="700" fill="#222B3B">18.4k</text>
    <text x="70" y="86" text-anchor="middle" font-size="10.5" fill="#7A8494">tokens</text>
  </svg>`;
}

// Fine striped patterns definitions (Platinum horizontal pinstripe + micro grid)
const PINSTRIPE_LIGHT = 'repeating-linear-gradient(0deg, #F4F6F9 0px, #F4F6F9 1px, #E9EDF2 1px, #E9EDF2 2px)';
const PINSTRIPE_CANVAS = 'repeating-linear-gradient(0deg, #FBFCFE 0px, #FBFCFE 3px, #F1F4F9 3px, #F1F4F9 4px)';

const BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1600px;height:1000px;overflow:hidden;-webkit-font-smoothing:antialiased;font-family:"Segoe UI","Inter","Microsoft YaHei",sans-serif;color:#2B3445;font-size:13px}
.mono{font-family:"Cascadia Mono","Consolas",monospace}
svg{display:inline-block;vertical-align:middle}
.desktop{width:1600px;height:1000px;padding:22px;background:${PINSTRIPE_LIGHT};background-color:#EDF0F5;position:relative}
.appwin{width:1556px;height:956px;background:#F6F8FB;border:1px solid #D3DAE6;box-shadow:0 18px 40px -16px rgba(30,45,80,0.20);display:flex;flex-direction:column;overflow:hidden;border-radius:4px}
.titlebar{height:34px;background:${PINSTRIPE_LIGHT};border-bottom:1px solid #DCE2EC;display:flex;align-items:center;padding:0 12px;gap:14px;flex-shrink:0}
.menu{display:flex;gap:16px;font-size:12px;color:#4A5568;font-weight:500}
.t-right{margin-left:auto;display:flex;align-items:center;gap:10px}
.pill-status{background:#E7ECF4;color:#334155;padding:2px 8px;border-radius:3px;font-size:11px;font-weight:600;display:flex;align-items:center;gap:5px}
.sq{width:7px;height:7px;border:1.4px solid #475569;border-radius:1px}
.iconbar{height:42px;background:#F8FAFC;border-bottom:1px solid #E1E6EF;display:flex;align-items:center;padding:0 12px;gap:4px;flex-shrink:0}
.ibtn{height:32px;min-width:32px;padding:0 7px;border-radius:3px;display:flex;align-items:center;justify-content:center;gap:5px;color:#4C586B;font-size:11.5px}
.ibtn.on{background:#E3EEFF;color:#2563EB}
.ibtn.danger{color:#D14343;background:#FDECEC;border:1px solid #F5C8C8}
.ibtn.primary{background:#2F6BDE;color:#fff}
.vsep{width:1px;height:22px;background:#DFE5EE;margin:0 5px}
.spacer{flex:1}
.seg{display:flex;background:#E9EEF6;padding:2px;border-radius:4px;gap:2px}
.seg div{padding:4px 11px;font-size:11.5px;border-radius:3px;color:#556073;font-weight:600}
.seg div.on{background:#fff;color:#1F5BC4;box-shadow:0 1px 3px rgba(0,0,0,0.08)}

.body{flex:1;display:grid;min-height:0}
.actrail{background:${PINSTRIPE_LIGHT};border-right:1px solid #DCE2EC;display:flex;flex-direction:column;align-items:center;padding-top:10px;gap:10px}
.aic{width:40px;height:40px;border-radius:4px;display:flex;align-items:center;justify-content:center;color:#6A7485;position:relative}
.aic.on{color:#2563EB;background:#E4EEFF}
.aic.on::before{content:"";position:absolute;left:-6px;top:8px;bottom:8px;width:3px;background:#2F6BDE;border-radius:0 2px 2px 0}
.aic.bot{margin-top:auto;margin-bottom:12px}
.card{background:#fff;border:1px solid #E2E7F0;border-radius:4px;box-shadow:0 2px 6px rgba(30,45,80,0.03)}
.sec-h{height:34px;padding:0 12px;border-bottom:1px solid #EDF0F5;display:flex;align-items:center;font-size:12.5px;font-weight:600;color:#3B475A;gap:7px}
.sec-h span.r{margin-left:auto;font-size:11px;font-weight:500;color:#8490A2}
canvas-grid{}
`;

// Build topology SVG (width, height, theme = 'light')
function topologySVG(W, H, uid) {
  // Coordinates in a 900x380 viewBox scaled via preserveAspectRatio
  return `<svg width="100%" height="100%" viewBox="0 0 920 370" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <marker id="arrB-${uid}" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0l8 4-8 4z" fill="#3B78E7"/></marker>
    <marker id="arrT-${uid}" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0l8 4-8 4z" fill="#22A07A"/></marker>
    <pattern id="hatchR-${uid}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#F4F6FA"/><line x1="0" y1="0" x2="0" y2="6" stroke="#CBD4E2" stroke-width="2"/></pattern>
  </defs>
  <!-- External zone -->
  <rect x="8" y="10" width="214" height="118" rx="4" fill="#F3F5F9" stroke="#D8DFE9" stroke-dasharray="5 4"/>
  <text x="18" y="28" font-size="10.5" fill="#8A94A6" font-weight="600">外部网络（不可达）</text>
  ${G1_SVG('#CBD5E1', 1)}
  <g transform="translate(22,38)">${ic('cloud', 28, '#9AA4B5')}</g>
  <text x="62" y="57" font-size="13" font-weight="600" fill="#7B8596">公网云 API</text>
  <text x="62" y="75" font-size="11" fill="#98A2B2">已断开</text>
  <!-- Gateway -->
  <rect x="250" y="44" width="76" height="46" rx="4" fill="#fff" stroke="#C7D0DE"/>
  <text x="288" y="65" text-anchor="middle" font-size="11.5" font-weight="600" fill="#4A5568">网关</text>
  <text x="288" y="81" text-anchor="middle" font-size="10" fill="#D9534F" font-weight="700">WAN ×</text>
  <line x1="222" y1="67" x2="248" y2="67" stroke="#B8C2D1" stroke-width="1.8" stroke-dasharray="4 3"/>
  <line x1="326" y1="67" x2="366" y2="67" stroke="#D9534F" stroke-width="2" stroke-dasharray="4 3"/>
  <path d="M344 59l10 16M354 59l-10 16" stroke="#D9534F" stroke-width="2.2"/>

  <!-- Partition boundary hint on right -->
  <rect x="716" y="10" width="194" height="340" rx="4" fill="#F7F8FB" stroke="#D6DDE9" stroke-dasharray="6 4"/>
  <text x="730" y="30" font-size="10.5" font-weight="600" fill="#8B95A5">暂不可达视图（3 节点）</text>

  <!-- LAN Links -->
  <path d="M326 88 L366 88 L366 168 L440 168" stroke="#22A07A" stroke-width="2.5" fill="none" marker-end="url(#arrT-${uid})"/>
  <path d="M548 168 L636 168 L636 100 L690 100" stroke="#3B78E7" stroke-width="2.5" fill="none" marker-end="url(#arrB-${uid})"/>
  <path d="M548 182 L636 182 L636 278 L690 278" stroke="#22A07A" stroke-width="2.5" fill="none" marker-end="url(#arrT-${uid})"/>
  <line x1="690" y1="106" x2="718" y2="106" stroke="#C4CCD9" stroke-width="1.8" stroke-dasharray="4 3"/>

  <!-- Flow packet labels -->
  <rect x="556" y="143" width="86" height="20" rx="3" fill="#E7F0FF"/>
  <text x="599" y="157" text-anchor="middle" font-size="10.5" font-weight="700" fill="#2563EB">任务派发 4/8</text>
  <rect x="556" y="252" width="74" height="20" rx="3" fill="#E2F7F0"/>
  <text x="593" y="266" text-anchor="middle" font-size="10.5" font-weight="700" fill="#15805E">模型端点</text>

  <!-- Node-PC (center, user active) -->
  <rect x="440" y="132" width="108" height="88" rx="6" fill="#fff" stroke="#3B78E7" stroke-width="2.5"/>
  <rect x="444" y="126" width="76" height="18" rx="3" fill="#3B78E7"/>
  <text x="482" y="139" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">你正在使用</text>
  <g transform="translate(450,148)">${ic('monitor', 24, '#3B78E7')}</g>
  <text x="482" y="164" font-size="12.5" font-weight="700" fill="#222B3B">Node-PC</text>
  <text x="450" y="188" font-size="11" fill="#5B6678">电量 78%</text>
  <rect x="450" y="196" width="88" height="7" rx="2" fill="#EDF1F7"/>
  <rect x="450" y="196" width="68" height="7" rx="2" fill="#22A07A"/>
  <rect x="450" y="196" width="18" height="7" fill="url(#hatchR-${uid})"/>

  <!-- Node-Server (top right LAN) -->
  <rect x="692" y="52" width="0" height="0"/>
  <rect x="628" y="52" width="0" height="0"/>
  <!-- Position server cleanly at x=610? Adjust: draw Node-Server at right edge inside LAN (x=604,y=48) would overlap links; place at x=604? Let's place two nodes on right before boundary: x=594..694 is 90w -->
  </svg>`;
}

// Pixel-exact client-rendered topology (no viewBox scaling => font sizes match HTML px 1:1)
function topoClean(uid) {
  return '<svg class="topo-svg" data-uid="' + uid + '" style="width:100%;height:100%;display:block"></svg>';
}
const BROWSER_DRAW_SCRIPT = "\nfunction drawTopos() {\n  const iconMon = '<svg width=\"20\" height=\"20\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#3B78E7\" stroke-width=\"1.7\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"13\"/><path d=\"M8 21h8M12 17v4\"/></svg>';\n  document.querySelectorAll('.topo-svg').forEach(svg => {\n    const W = Math.round(svg.parentElement.clientWidth);\n    const H = Math.round(svg.parentElement.clientHeight);\n    svg.setAttribute('width', W); svg.setAttribute('height', H);\n    const uid = svg.dataset.uid;\n    const blue = '#3B78E7', teal = '#22A07A';\n    const xPC = Math.round(W * 0.24), wPC = 146, hPC = 102, yPC = Math.round(H * 0.5 - 51);\n    const xR = W - 178, wR = 166, hR = 84;\n    const yS = 20, yP = Math.round(H * 0.5 - 42), yN = H - 104;\n    const card = (x, y, w, h, border, dash, bg) => '<rect x=\"' + x + '\" y=\"' + y + '\" width=\"' + w + '\" height=\"' + h + '\" rx=\"5\" fill=\"' + bg + '\" stroke=\"' + border + '\" stroke-width=\"1.5\"' + (dash ? ' stroke-dasharray=\"4 3\"' : '') + '/>';\n    const txt = (x, y, s, size, col, weight, anchor) => '<text x=\"' + x + '\" y=\"' + y + '\" font-size=\"' + size + '\" fill=\"' + col + '\" font-weight=\"' + (weight || 400) + '\"' + (anchor ? ' text-anchor=\"' + anchor + '\"' : '') + '>' + s + '</text>';\n    svg.innerHTML = '<defs>' +\n      '<marker id=\"mb-' + uid + '\" markerWidth=\"8\" markerHeight=\"8\" refX=\"6.5\" refY=\"4\" orient=\"auto\"><path d=\"M0 0l8 4-8 4z\" fill=\"' + blue + '\"/></marker>' +\n      '<marker id=\"mt-' + uid + '\" markerWidth=\"8\" markerHeight=\"8\" refX=\"6.5\" refY=\"4\" orient=\"auto\"><path d=\"M0 0l8 4-8 4z\" fill=\"' + teal + '\"/></marker>' +\n      '<pattern id=\"hr-' + uid + '\" width=\"5\" height=\"5\" patternUnits=\"userSpaceOnUse\" patternTransform=\"rotate(45)\"><rect width=\"5\" height=\"5\" fill=\"#FFFFFF\"/><line x1=\"0\" y1=\"0\" x2=\"0\" y2=\"5\" stroke=\"#D0D8E4\" stroke-width=\"1.5\"/></pattern>' +\n      '</defs>' +\n      txt(14, H - 12, '蓝色=算力派发   青绿=模型端点   短划线=不可达', 11, '#7B8698') +\n      card(14, 28, 110, 74, '#D5DCE8', true, '#F2F5F9') +\n      txt(69, 53, '云 API', 12.5, '#6E798B', 600, 'middle') +\n      txt(69, 76, '公网不可达', 11, '#D9534F', 600, 'middle') +\n      '<line x1=\"69\" y1=\"102\" x2=\"69\" y2=\"136\" stroke=\"#B8C3D3\" stroke-width=\"1.6\" stroke-dasharray=\"4 3\"/>' +\n      card(14, 136, 110, 44, '#C9D2E0', false, '#FFFFFF') +\n      txt(69, 164, '网关 WAN ×', 11.5, '#475569', 600, 'middle') +\n      '<path d=\"M 124 158 H ' + Math.round((124 + xPC) / 2) + ' V ' + (yPC + 34) + ' H ' + (xPC - 4) + '\" stroke=\"#C3CBD8\" stroke-width=\"1.8\" fill=\"none\" stroke-dasharray=\"5 4\"/>' +\n      txt(Math.round((124 + xPC) / 2), yPC + 20, '断开', 11, '#D9534F', 600, 'middle') +\n      '<path d=\"M ' + (xPC + wPC) + ' ' + (yPC + 28) + ' H ' + (xPC + wPC + 34) + ' V ' + (yS + 42) + ' H ' + (xR - 4) + '\" stroke=\"' + blue + '\" stroke-width=\"2.2\" fill=\"none\" marker-end=\"url(#mb-' + uid + ')\"/>' +\n      '<path d=\"M ' + (xPC + wPC) + ' ' + (yPC + 52) + ' H ' + (xPC + wPC + 54) + ' V ' + (yP + 42) + ' H ' + (xR - 4) + '\" stroke=\"' + teal + '\" stroke-width=\"2.2\" fill=\"none\" marker-end=\"url(#mt-' + uid + ')\"/>' +\n      '<path d=\"M ' + (xPC + wPC) + ' ' + (yPC + 76) + ' H ' + (xPC + wPC + 74) + ' V ' + (yN + 42) + ' H ' + (xR - 4) + '\" stroke=\"#B6C0D0\" stroke-width=\"1.7\" stroke-dasharray=\"4 3\" fill=\"none\"/>' +\n      ((xR - (xPC + wPC)) > 170 ? (\n        '<rect x=\"' + (xR - 150) + '\" y=\"' + (yS + 32) + '\" width=\"60\" height=\"20\" rx=\"3\" fill=\"#E4EEFF\"/>' + txt(xR - 120, yS + 46, '算力派发', 10.5, '#2563EB', 600, 'middle') +\n        '<rect x=\"' + (xR - 150) + '\" y=\"' + (yP + 32) + '\" width=\"60\" height=\"20\" rx=\"3\" fill=\"#E3F6EE\"/>' + txt(xR - 120, yP + 46, '模型端点', 10.5, '#15805E', 600, 'middle')\n      ) : '') +\n      card(xPC, yPC, wPC, hPC, blue, false, '#FFFFFF').replace('stroke-width=\"1.5\"', 'stroke-width=\"2.2\"') +\n      '<rect x=\"' + (xPC + 12) + '\" y=\"' + (yPC - 11) + '\" width=\"62\" height=\"19\" rx=\"3\" fill=\"' + blue + '\"/>' +\n      txt(xPC + 43, yPC + 2, '手边使用', 10, '#FFFFFF', 600, 'middle') +\n      txt(xPC + 14, yPC + 30, 'Node-PC', 12.5, '#222B3B', 700) +\n      txt(xPC + 14, yPC + 52, '电量 78% · 市电', 11, '#5D6678') +\n      '<rect x=\"' + (xPC + 14) + '\" y=\"' + (yPC + 63) + '\" width=\"' + (wPC - 28) + '\" height=\"7\" rx=\"2\" fill=\"#EDF1F7\"/>' +\n      '<rect x=\"' + (xPC + 14) + '\" y=\"' + (yPC + 63) + '\" width=\"' + Math.round((wPC - 28) * 0.78) + '\" height=\"7\" rx=\"2\" fill=\"' + teal + '\"/>' +\n      '<rect x=\"' + (xPC + 14) + '\" y=\"' + (yPC + 63) + '\" width=\"24\" height=\"7\" fill=\"url(#hr-' + uid + ')\"/>' +\n      txt(xPC + 14, yPC + 92, '本机负载 42%', 11, '#7A8596') +\n      card(xR, yS, wR, hR, '#D5DEEA', false, '#FFFFFF') +\n      txt(xR + 14, yS + 24, 'Node-Server', 12.5, '#222B3B', 700) +\n      txt(xR + 14, yS + 45, '市电 · 闲置最优', 11, '#15805E', 600) +\n      '<rect x=\"' + (xR + 14) + '\" y=\"' + (yS + 57)\" + '\" width=\"' + (wR - 28) + '\" height=\"7\" rx=\"2\" fill=\"#E6F4EE\"/>' +\n      '<rect x=\"' + (xR + 14) + '\" y=\"' + (yS + 57) + '\" width=\"84\" height=\"7\" rx=\"2\" fill=\"' + blue + '\"/>' +\n      txt(xR + 14, yS + 78, 'ASR / 向量模型就绪', 10.5, '#7A8596') +\n      card(xR, yP, wR, hR, '#D5DEEA', false, '#FFFFFF') +\n      txt(xR + 14, yP + 24, 'Node-Pad', 12.5, '#222B3B', 700) +\n      txt(xR + 14, yP + 45, '64% · 慢充修正', 11, '#A86A00', 600) +\n      '<rect x=\"' + (xR + 14) + '\" y=\"' + (yP + 57) + '\" width=\"' + (wR - 28) + '\" height=\"7\" rx=\"2\" fill=\"#FDF4E3\"/>' +\n      '<rect x=\"' + (xR + 14) + '\" y=\"' + (yP + 57) + '\" width=\"88\" height=\"7\" rx=\"2\" fill=\"#E59A2B\"/>' +\n      txt(xR + 14, yP + 78, '供电受限 limited', 10.5, '#7A8596') +\n      card(xR, yN, wR, hR, '#C9D2DF', true, '#F7F9FC') +\n      txt(xR + 14, yN + 26, 'Node-NB', 12.5, '#6E798B', 700) +\n      txt(xR + 14, yN + 48, '离线 · 电量未知', 11, '#8B95A6') +\n      txt(xR + 14, yN + 70, '不派限时保障任务', 10.5, '#A16A6A');\n  });\n}\nwindow.addEventListener('load', drawTopos);\n";

// Xcode Instruments-style Track timeline SVG
function trackTimelineSVG(idSuffix) {
  // Left labels handled in HTML table-like grid; SVG is 100% width x 180 height tracks aligned by percentages of 60s
  const rows = [
    { top: 26, color: '#3B78E7', bg: '#E3EEFF' },
    { top: 66, color: '#22A07A', bg: '#E2F6EE' },
    { top: 106, color: '#7B61D1', bg: '#EEEAFE' },
    { top: 146, color: '#E59A2B', bg: '#FDF3DF' }
  ];
  return `<svg width="100%" height="192" viewBox="0 0 1000 192" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
    <defs><pattern id="ht-${idSuffix}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#FFF8E8"/><line x1="0" y1="0" x2="0" y2="6" stroke="#E6B95C" stroke-width="2"/></pattern></defs>
    <!-- vertical grid stripes -->
    ${[0, 10, 20, 30, 40, 50, 60].map(s => `<line x1="${s * 16}" y1="22" x2="${s * 16}" y2="182" stroke="#EEF1F6" stroke-width="1.5"/><line x1="${s * 16 + 80}" y1="22" x2="${s * 16 + 80}" y2="182" stroke="#F6F8FB" stroke-width="1"/>`).join('')}
    <!-- ruler -->
    ${[0, 10, 20, 30, 40, 50].map(s => `<text x="${s * 16 + 4}" y="14" font-size="10.5" fill="#8590A2">${s}s</text>`).join('')}
    <text x="964" y="14" font-size="10.5" fill="#8590A2">60s</text>

    <!-- Track 1: Python scan -->
    <rect x="4" y="26" width="640" height="28" rx="3" fill="${rows[0].bg}" stroke="${rows[0].color}" stroke-width="1.2"/>
    <rect x="4" y="26" width="640" height="28" rx="3" fill="${rows[0].color}" opacity="0.88"/>
    <rect x="384" y="26" width="64" height="28" fill="#9DC0F7"/>
    <text x="16" y="44" font-size="11.5" font-weight="600" fill="#FFFFFF">参数扫描 · 步骤 3/8 · Node-PC</text>
    <!-- checkpoint diamonds -->
    ${[192, 384, 576].map(x => `<polygon points="${x},22 ${x+6},28 ${x},34 ${x-6},28" fill="#1E4FA3" stroke="#fff" stroke-width="1"/>`).join('')}

    <!-- Track 2: ASR -->
    <rect x="4" y="66" width="280" height="26" rx="3" fill="${rows[1].color}" opacity="0.9"/>
    <text x="16" y="83" font-size="11" font-weight="600" fill="#FFFFFF">本地 ASR 完成 18s</text>
    <rect x="720" y="66" width="160" height="26" rx="3" fill="${rows[1].bg}" stroke="${rows[1].color}" stroke-dasharray="4 3"/>
    <text x="732" y="83" font-size="11" font-weight="600" fill="#15805E">排队 · 等供电窗口</text>

    <!-- Track 3: Embedding on server -->
    <rect x="224" y="106" width="560" height="26" rx="3" fill="${rows[2].color}" opacity="0.86"/>
    <text x="236" y="123" font-size="11" font-weight="600" fill="#FFFFFF">向量索引（bge-m3）· Node-Server</text>

    <!-- Track 4: mail blocked -->
    <rect x="480" y="146" width="480" height="26" rx="3" fill="url(#ht-${idSuffix})" stroke="#E59A2B" stroke-width="1.3"/>
    <text x="492" y="163" font-size="11" font-weight="700" fill="#9A6200">‖ 邮件外发暂停（外网断开 + 待授权）</text>

    <!-- NOW playhead at t=38s (x=608) -->
    <line x1="608" y1="18" x2="608" y2="184" stroke="#E04848" stroke-width="2"/>
    <polygon points="600,18 616,18 608,26" fill="#E04848"/>
  </svg>`;
}

function sparkline(points, color, w = 220, h = 64) {
  const max = Math.max(...points), min = Math.min(...points);
  const coords = points.map((v, i) => `${(i / (points.length - 1) * (w - 8) + 4).toFixed(1)},${(h - 8 - ((v - min) / ((max - min) || 1)) * (h - 18)).toFixed(1)}`).join(' ');
  const axis = h > 60 ? `<text x="4" y="${h-2}" font-size="9.5" fill="#93A0B3">0s</text><text x="${Math.round(w/2)}" y="${h-2}" font-size="9.5" fill="#93A0B3">30s</text><text x="${w-22}" y="${h-2}" font-size="9.5" fill="#93A0B3">60s</text>` : '';
  return `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><line x1="0" y1="24" x2="${w}" y2="24" stroke="#E7ECF4"/><line x1="0" y1="${Math.round(h*0.55)}" x2="${w}" y2="${Math.round(h*0.55)}" stroke="#EEF2F8"/><polyline points="${coords}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round"/>${axis}</svg>`;
}

/* ================= DEMO A: 主窗口（图标活动栏 + 拓扑 + 轨道时间线） ================= */
function buildA() {
  const railIcons = ['chat', 'topo', 'clock', 'bolt', 'layers', 'memory', 'plugin', 'shield'];
  const icMap = { memory: P.layers, shield: P.shield };
  const aic = (name, i) => `<div class="aic ${i === 1 ? 'on' : ''}">${ic(name, 21)}${i === 4 ? '<span style="position:absolute;right:4px;top:4px;width:6px;height:6px;background:#E59A2B;border-radius:1px"></span>' : ''}</div>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${BASE_CSS}
  .body{grid-template-columns:56px 1fr 286px}
  .main{padding:14px 16px 12px;background:${PINSTRIPE_CANVAS};display:flex;flex-direction:column;gap:12px;min-height:0}
  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:11px;height:104px}
  .kpi{background:#fff;border:1px solid #E2E7F0;border-radius:4px;padding:10px 12px;display:flex;align-items:center;gap:12px;box-shadow:0 2px 5px rgba(30,45,80,0.03)}
  .kpi .kt{font-size:11.5px;font-weight:600;color:#5E697B}.kpi .kv{font-size:24px;font-weight:700;color:#222B3B;margin:2px 0;line-height:1.15}.kpi .ks{font-size:11px;color:#8590A3}
  .topo-box{flex:1;background:${PINSTRIPE_CANVAS};border:1px solid #E1E7F0;border-radius:4px;overflow:hidden;display:flex;flex-direction:column;min-height:300px}
  .topo-body{flex:1;padding:4px 8px}
  .tl-box{height:248px;background:#fff;border:1px solid #E2E7F0;border-radius:4px;overflow:hidden;display:grid;grid-template-columns:164px 1fr;grid-template-rows:34px 1fr}
  .tl-left{border-right:1px solid #E6EBF3;padding-top:4px;background:#FAFBFD}
  .tl-row{height:40px;display:flex;align-items:center;gap:7px;padding:0 10px;font-size:12.5px;font-weight:600;color:#3B475A;border-bottom:1px solid #F1F4F8}
  .tl-right{padding:0 10px 0 4px}
  .insp{background:#F8FAFD;border-left:1px solid #E0E6F0;padding:12px;display:flex;flex-direction:column;gap:11px}
  .leg{display:grid;grid-template-columns:1fr 1fr;gap:6px 8px;font-size:11px;color:#4C586B}
  .leg div{display:flex;align-items:center;gap:5px}.sw{width:9px;height:9px;border-radius:2px;display:inline-block}
  .cap-row{display:flex;align-items:center;gap:9px;padding:7px 9px;border-bottom:1px solid #F0F3F8;font-size:12px;font-weight:600}
  .cap-row:last-child{border-bottom:none}
  .st-dot{margin-left:auto;width:8px;height:8px;border-radius:50%}
  .risk-bars{display:flex;gap:5px;margin:8px 0}
  .risk-bars div{flex:1;height:5px;border-radius:2px}
  </style></head><body>
  <div class="desktop"><div class="appwin">
    <div class="titlebar">
      ${G1_SVG('#222B3B', 19)}<strong style="font-size:13px">PIG</strong>
      <div class="menu"><span>文件</span><span>视图</span><span>节点</span><span>任务</span><span>窗口</span><span>帮助</span></div>
      <div class="t-right"><span class="pill-status"><span class="sq"></span>外网断开 · LAN 3 节点</span><span style="color:#7A8595">${ic('min', 14)}</span><span style="color:#7A8595">${ic('close', 14)}</span></div>
    </div>
    <div class="iconbar">
      <div class="ibtn primary">${ic('play', 15)}运行</div>
      <div class="ibtn">${ic('pause', 15)}暂停</div>
      <div class="ibtn danger" title="急停">${ic('shield', 16)}急停</div>
      <div class="vsep"></div>
      <div class="ibtn on">${ic('topo', 16)}拓扑</div>
      <div class="ibtn">${ic('clock', 16)}时间线</div>
      <div class="ibtn">${ic('chart', 16)}曲线</div>
      <div class="vsep"></div>
      <div class="seg"><div class="on">均衡</div><div>性能</div><div>节电</div><div>保电</div></div>
      <div class="spacer"></div>
      <div class="ibtn">${ic('search', 16)}</div><div class="ibtn">${ic('gear', 16)}</div>
    </div>
    <div class="body">
      <div class="actrail">
        ${['chat','topo','clock','bolt','layers','plugin','shield'].map((n, i) => aic(n, i)).join('')}
        <div class="aic bot">${ic('gear', 20)}</div>
      </div>

      <main class="main">
        <div class="kpis">
          <div class="kpi">
            <svg width="78" height="70" viewBox="0 0 90 80"><circle cx="42" cy="40" r="28" fill="none" stroke="#EDF1F7" stroke-width="10"/><path d="${arc(42, 40, 28, 0, 281)}" fill="none" stroke="#22A07A" stroke-width="10" stroke-linecap="round"/><text x="42" y="46" text-anchor="middle" font-size="17" font-weight="700" fill="#222B3B">78</text></svg>
            <div><div class="kt">本机电量</div><div class="kv" style="font-size:18px">市电充电</div><div class="ks">保留线 20% · 正常</div></div>
          </div>
          <div class="kpi">
            <div style="flex:1"><div class="kt">可分配能源</div><div class="kv" style="font-size:23px">46 <span style="font-size:13px;color:#6E798C">Wh</span></div>
              <div style="display:flex;height:7px;width:100%;border-radius:2px;overflow:hidden;margin-top:6px"><div style="width:22%;background:#CBD4E2"></div><div style="width:30%;background:#8AB4F5"></div><div style="width:48%;background:#3B78E7"></div></div>
            </div>
          </div>
          <div class="kpi">
            <div style="flex:1"><div class="kt">本机算力负载</div><div class="kv" style="font-size:23px">42% <span style="font-size:12px;color:#7A8596">CPU</span></div>${sparkline([20,24,30,26,44,48,42,38,45,42,40,43],'#3B78E7',180,28)}</div>
          </div>
          <div class="kpi">
            <svg width="66" height="54" viewBox="0 0 70 56"><rect x="2" y="20" width="18" height="16" fill="#DDE4EF" stroke="#98A4B7"/><path d="M20 28h14" stroke="#D9534F" stroke-width="2" stroke-dasharray="3 2"/><path d="M31 22l8 12M39 22l-8 12" stroke="#D9534F" stroke-width="2"/><rect x="44" y="8" width="22" height="40" fill="#E4EEFF" stroke="#3B78E7"/><rect x="50" y="18" width="10" height="5" fill="#3B78E7"/><rect x="50" y="27" width="10" height="5" fill="#3B78E7"/><rect x="50" y="36" width="10" height="5" fill="#3B78E7"/></svg>
            <div><div class="kt">网络状态</div><div class="kv" style="font-size:17px">外网断开</div><div class="ks" style="color:#15805E;font-weight:600">局域网 3 台互通</div></div>
          </div>
        </div>

        <div class="topo-box">
          <div class="sec-h">${ic('topo', 15)}<span>Grid 拓扑与算力流向</span><span class="r">LAN 直连 · 点击节点查看详情</span></div>
          <div class="topo-body">${topoClean('A')}</div>
        </div>

        <div class="tl-box">
          <div style="border-bottom:1px solid #E6EBF3;padding:8px 12px;font-size:12px;font-weight:600;background:#F8FAFD">任务轨道</div>
          <div style="border-bottom:1px solid #E6EBF3;padding:8px 12px;font-size:11.5px;color:#7B8698;background:#F8FAFD">时间轴（秒）· 菱形为检查点 · 红竖线为当前时刻</div>
          <div class="tl-left">
            <div class="tl-row" style="margin-top:2px"><span style="width:8px;height:8px;background:#3B78E7;border-radius:2px"></span>参数扫描</div>
            <div class="tl-row"><span style="width:8px;height:8px;background:#22A07A;border-radius:2px"></span>语音转写</div>
            <div class="tl-row"><span style="width:8px;height:8px;background:#7B61D1;border-radius:2px"></span>向量索引</div>
            <div class="tl-row"><span style="width:8px;height:8px;background:#E59A2B;border-radius:2px"></span>邮件外发</div>
          </div>
          <div class="tl-right">${trackTimelineSVG('A')}</div>
        </div>
      </main>

      <aside class="insp">
        <div class="card">
          <div class="sec-h">${ic('layers', 14)}上下文预算<span class="r">18.4k / 128k</span></div>
          <div style="display:flex;align-items:center;gap:10px;padding:10px 10px 12px">
            ${donutChart()}
            <div class="leg" style="flex:1">
              <div><i class="sw" style="background:#3B78E7"></i>选区 25%</div>
              <div><i class="sw" style="background:#22A07A"></i>记忆 22%</div>
              <div><i class="sw" style="background:#7B61D1"></i>讲义 20%</div>
              <div><i class="sw" style="background:#E59A2B"></i>任务 18%</div>
              <div><i class="sw" style="background:#CBD3DF"></i>余量 15%</div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="sec-h">${ic('cpu', 14)}本次调用<span class="r">4 项</span></div>
          <div class="cap-row">${ic('search', 16, '#3B78E7')}讲义检索<span class="st-dot" style="background:#22A07A"></span></div>
          <div class="cap-row">${ic('code', 16, '#3B78E7')}本地脚本<span class="st-dot" style="background:#3B78E7"></span></div>
          <div class="cap-row">${ic('mail', 16, '#E59A2B')}邮件草稿<span class="badge" style="margin-left:auto;font-size:10px;background:#FDF3DF;color:#9A6200;padding:1px 6px;border-radius:3px">待确认</span></div>
          <div class="cap-row">${ic('bolt', 16, '#8E98A8')}云端同步<span class="badge" style="margin-left:auto;font-size:10px;background:#EEF1F6;color:#7B8698;padding:1px 6px;border-radius:3px">离线挂起</span></div>
        </div>

        <div class="card" style="border-color:#F0DCB2;background:#FFFBF3">
          <div class="sec-h" style="border-color:#F6E8C9;color:#8A5300">${ic('shield', 15, '#C47B0E')}待批准 · 邮件外发</div>
          <div style="padding:8px 12px 11px">
            <div style="font-size:11.5px;color:#6B5A3A;display:flex;justify-content:space-between"><span>影响范围</span><span class="mono">Once</span></div>
            <div class="risk-bars"><div style="background:#E59A2B"></div><div style="background:#F3E6C8"></div><div style="background:#F3E6C8"></div></div>
            <div style="font-size:11.5px;color:#6B5A3A;margin-top:6px;margin-bottom:10px">去向：外部 SMTP（仅草稿）</div>
            <div style="display:flex;gap:8px">
              <div style="flex:1;background:#2F6BDE;color:#fff;text-align:center;padding:7px 0;border-radius:3px;font-weight:600;font-size:12px;display:flex;align-items:center;justify-content:center;gap:5px">${ic('check', 13, '#fff')}允许一次</div>
              <div style="width:64px;background:#fff;color:#4A5568;border:1px solid #D5DCE6;text-align:center;padding:7px 0;border-radius:3px;font-weight:600;font-size:12px">拒绝</div>
            </div>
          </div>
        </div>

        <div class="card" style="margin-top:auto;padding:8px 10px;display:flex;align-items:center;gap:8px">
          ${petSVG('petA', 58)}
          <div style="flex:1">
            <div style="font-size:11.5px;font-weight:700;margin-bottom:5px">Pet 状态正常</div>
            <div style="display:flex;gap:5px">
              <span style="background:#E3F6EE;color:#15805E;padding:2px 5px;border-radius:3px;display:flex" title="内网正常">${ic('bolt', 13, '#15805E')}</span>
              <span style="background:#E4EEFF;color:#2563EB;padding:2px 5px;border-radius:3px;display:flex" title="2 个后台任务">${ic('cpu', 13, '#2563EB')}</span>
              <span style="background:#EEF1F6;color:#8A94A6;padding:2px 5px;border-radius:3px;display:flex" title="麦克风关闭">${ic('mic', 13, '#8A94A6')}</span>
            </div>
          </div>
        </div>
      </aside>
    </div>
  </div></div></body></html>`;
}

/* ================= DEMO B: 独立调度中心（仪表矩阵 + 拓扑 + 多轨负载曲线） ================= */
function buildB() {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${BASE_CSS}
  .body{grid-template-columns:56px 1fr}
  .main{padding:14px 18px;background:${PINSTRIPE_CANVAS};display:grid;grid-template-columns:1.12fr 1fr;grid-template-rows:390px 1fr;gap:14px;min-height:0}
  .panel{background:#fff;border:1px solid #E2E7F0;border-radius:4px;display:flex;flex-direction:column;overflow:hidden}
  .gauges{display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px 12px;flex:1}
  .gcell{background:#FAFBFD;border:1px solid #EDF1F7;border-radius:4px;display:flex;align-items:center;padding:4px 10px;gap:6px}
  .gmeta{font-size:11.5px;line-height:1.55;color:#6B7688;flex:1}.gmeta b{color:#222B3B;font-size:13px;display:block;margin-bottom:3px}.gmeta .hl{display:block;font-weight:600;margin-top:2px}
  .chart-pan{grid-column:1 / -1}
  .cgrid{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:12px 16px;flex:1}
  .ccard{border:1px solid #EDF1F7;background:${PINSTRIPE_CANVAS};border-radius:4px;padding:8px 12px}
  .ch{display:flex;justify-content:space-between;font-size:11.5px;color:#556275;font-weight:600;margin-bottom:2px}
  </style></head><body>
  <div class="desktop"><div class="appwin">
    <div class="titlebar">
      ${G1_SVG('#222B3B', 19)}<strong style="font-size:13px">PIG 调度中心</strong>
      <div class="menu"><span>拓扑</span><span>能源账本</span><span>任务队列</span><span>能耗历史</span></div>
      <div class="t-right"><span class="pill-status"><span class="sq"></span>Grid 局域网 · 3/4 节点在线</span><span style="color:#7A8595">${ic('min', 14)}</span><span style="color:#7A8595">${ic('close', 14)}</span></div>
    </div>
    <div class="iconbar">
      <div class="seg"><div class="on">均衡 Balanced</div><div>性能</div><div>节电</div><div>应急保电</div><div>离线完成</div></div>
      <div class="vsep"></div>
      <div class="ibtn on">${ic('bolt', 15)}自动调度</div>
      <div class="ibtn">${ic('pause', 15)}暂停全部后台</div>
      <div class="spacer"></div>
      <span style="font-size:11px;color:#6E798C;margin-right:8px">图例：</span>
      <span style="font-size:11px;margin-right:10px"><i class="sw" style="display:inline-block;width:9px;height:9px;background:#3B78E7;border-radius:2px;margin-right:4px"></i>CPU</span>
      <span style="font-size:11px;margin-right:10px"><i class="sw" style="display:inline-block;width:9px;height:9px;background:#22A07A;border-radius:2px;margin-right:4px"></i>能源</span>
      <span style="font-size:11px;margin-right:10px"><i class="sw" style="display:inline-block;width:9px;height:9px;background:#7B61D1;border-radius:2px;margin-right:4px"></i>任务</span>
      <div class="ibtn">${ic('gear', 16)}</div>
    </div>
    <div class="body">
      <div class="actrail">
        ${['topo','bolt','clock','chart','cpu','layers'].map((n, i) => `<div class="aic ${i === 0 ? 'on' : ''}">${ic(n, 21)}</div>`).join('')}
        <div class="aic bot">${ic('gear', 20)}</div>
      </div>
      <main class="main">
        <div class="panel">
          <div class="sec-h">${ic('topo', 15)}<span>实时算力拓扑</span><span class="r">拖线手动指定优先级</span></div>
          <div style="flex:1;background:${PINSTRIPE_CANVAS};padding:6px">${topoClean('B')}</div>
        </div>

        <div class="panel">
          <div class="sec-h">${ic('bolt', 15)}<span>各节点能源仪表</span><span class="r">斜线段 = 20% 保电底线</span></div>
          <div class="gauges">
            <div class="gcell">${halfGauge('g1', 78, '#22A07A', '放电中', 'Node-PC')}<div class="gmeta"><b>Node-PC · 本机</b><div>市电充电 · 手边保护中</div><span class="hl" style="color:#15805E">不派后台重活</span></div></div>
            <div class="gcell">${halfGauge('g2', 100, '#22A07A', '市电供电', 'Node-Server')}<div class="gmeta"><b>Node-Server</b><div>市电 · 当前闲置</div><span class="hl mono" style="color:#2563EB">18.4 W 主算力</span></div></div>
            <div class="gcell">${halfGauge('g3', 64, '#E59A2B', '慢充修正', 'Node-Pad')}<div class="gmeta"><b>Node-Pad</b><div>充电功率受限</div><span class="hl mono" style="color:#B47708">≈ 9 W 降权</span></div></div>
            <div class="gcell">${halfGauge('g4', 0, '#999', '电量未知', 'Node-NB', true)}<div class="gmeta"><b>Node-NB</b><div>心跳与电量缺失</div><span class="hl" style="color:#D9534F">不派限时保障</span></div></div>
          </div>
        </div>

        <div class="panel chart-pan">
          <div class="sec-h">${ic('chart', 15)}<span>60 秒算力与功耗历史曲线</span><span class="r">实测实线 · 估算虚线 · 未知留空断口</span></div>
          <div class="cgrid">
            <div class="ccard"><div class="ch"><span><i class="sw" style="display:inline-block;width:8px;height:8px;background:#3B78E7;border-radius:2px;margin-right:5px"></i>Node-Server 算力负载</span><span class="mono">CPU 76% · 24.2 W</span></div>${sparkline([30,42,55,62,70,68,74,78,76,80,79,77],'#3B78E7',420,118)}</div>
            <div class="ccard"><div class="ch"><span><i class="sw" style="display:inline-block;width:8px;height:8px;background:#22A07A;border-radius:2px;margin-right:5px"></i>Node-PC 电池净放电功率</span><span class="mono">市电 0 W 放电</span></div>${sparkline([4,3,5,2,1,0,0,0,0,0,0,0],'#22A07A',420,118)}</div>
            <div class="ccard"><div class="ch"><span><i class="sw" style="display:inline-block;width:8px;height:8px;background:#7B61D1;border-radius:2px;margin-right:5px"></i>任务队列并发数</span><span class="mono">运行 3 / 排队 4</span></div>${sparkline([1,1,2,3,3,4,4,3,3,4,3,3],'#7B61D1',420,118)}</div>
            <div class="ccard"><div class="ch"><span><i class="sw" style="display:inline-block;width:8px;height:8px;background:#E59A2B;border-radius:2px;margin-right:5px"></i>Node-Pad 功耗（估算）</span><span class="mono">≈ 9.5 W</span></div><svg width="100%" height="118" viewBox="0 0 420 118" preserveAspectRatio="none"><line x1="0" y1="30" x2="420" y2="30" stroke="#E7ECF4"/><line x1="0" y1="72" x2="420" y2="72" stroke="#EEF2F8"/><polyline points="4,92 40,84 80,88 120,66 160,72 200,56 240,60 280,48 320,52 360,44 416,40" fill="none" stroke="#E59A2B" stroke-width="2.4" stroke-dasharray="7 5"/><text x="4" y="114" font-size="9.5" fill="#93A0B3">0s</text><text x="210" y="114" font-size="9.5" fill="#93A0B3">30s</text><text x="398" y="114" font-size="9.5" fill="#93A0B3">60s</text></svg></div>
          </div>
        </div>
      </main>
    </div>
  </div></div></body></html>`;
}

/* ================= DEMO C: 深色细条纹桌面 + 紧凑可视化助手浮窗 ================= */
function buildC() {
  const darkBase = BASE_CSS
    .replace('background:#F6F8FB;', 'background:#222933;')
    .replace(/#fff/g, '#2B3444');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{width:1600px;height:1000px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;color:#E4E9F2;-webkit-font-smoothing:antialiased}
  .desk{width:1600px;height:1000px;position:relative;background:
    repeating-linear-gradient(0deg, rgba(255,255,255,0.028) 0px, rgba(255,255,255,0.028) 1px, transparent 1px, transparent 4px),
    radial-gradient(ellipse at 30% 30%, #2A3B58 0%, #1B2538 55%, #141C2B 100%)}
  /* Classic pinstripe bar on desktop top */
  .menubar{position:absolute;left:0;right:0;top:0;height:28px;background:repeating-linear-gradient(0deg,#2A3344 0,#2A3344 1px,#232B3A 1px,#232B3A 2px);border-bottom:1px solid #121824;display:flex;align-items:center;padding:0 14px;font-size:12px;color:#C6D0E0;gap:18px}
  .demo-tag{position:absolute;left:40px;top:44px;font-size:12px;color:#B9C6DB;background:rgba(20,28,44,0.72);padding:5px 10px;border-radius:4px}
  .fwin{position:absolute;left:64px;top:92px;width:716px;height:746px;background:#232B39;border:1px solid rgba(255,255,255,0.12);border-radius:5px;box-shadow:0 28px 60px -14px rgba(0,0,0,0.55);overflow:hidden;display:flex;flex-direction:column}
  .fhead{height:44px;background:${PINSTRIPE_DARK};border-bottom:1px solid rgba(255,255,255,0.08);display:flex;align-items:center;padding:0 14px;gap:10px}
  .htools{height:42px;display:flex;align-items:center;padding:0 12px;gap:5px;border-bottom:1px solid rgba(255,255,255,0.07);background:#273141}
  .tbtn{width:34px;height:30px;border-radius:4px;display:flex;align-items:center;justify-content:center;color:#AEBBD0}
  .tbtn.on{background:rgba(74,144,255,0.18);color:#7AB3FF}
  .fbody{padding:16px 20px;display:flex;flex-direction:column;gap:14px;flex:1}
  .card{background:#2A3444;border:1px solid rgba(255,255,255,0.08);border-radius:4px;padding:13px 15px}
  .kicker{font-size:11.5px;font-weight:600;color:#9FB0CA;margin-bottom:8px;display:flex;align-items:center;justify-content:space-between}
  .step-chain{display:flex;align-items:center;justify-content:space-between;padding:8px 6px}
  .sc-node{display:flex;flex-direction:column;align-items:center;gap:6px;width:74px}
  .sc-ic{width:42px;height:42px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-weight:700}
  .sc-line{flex:1;height:2px;margin-bottom:24px;background:#3A4A64}
  .kbd{font-size:11px;background:#313D52;border:1px solid #475875;border-bottom-width:2px;border-radius:3px;padding:1px 6px;color:#C5D2E6}
  .pill-status2{background:rgba(74,144,255,0.16);color:#8CBBFF;padding:2px 8px;border-radius:3px;font-size:11px;font-weight:600}
  .float-sm{position:absolute;left:884px;top:470px;width:392px;background:#232B39;border:1px solid rgba(255,255,255,0.13);border-radius:5px;box-shadow:0 20px 44px -12px rgba(0,0,0,0.5);padding:14px 16px}
  .pet-dock{position:absolute;left:908px;top:130px;width:560px;height:300px;display:flex;align-items:flex-end;gap:22px}
  .pet-bubble{background:#232B39;border:1px solid rgba(255,255,255,0.12);border-radius:5px;padding:14px 18px;width:350px;box-shadow:0 16px 32px -10px rgba(0,0,0,0.45);margin-bottom:18px}
  </style></head><body>
  <div class="desk">
    <div class="menubar">${G1_SVG('#E4E9F2', 16)}<strong>PIG</strong><span style="margin-left:6px">浮窗模式</span><span style="margin-left:auto;color:#8CBBFF;font-size:11.5px">LAN 3 节点在线 · 外网断开</span></div>
    <div class="demo-tag">C · 深色细条纹桌面 + 紧凑可视化助手浮窗（图标工具带 + 执行节点链 + 参数图谱）</div>

    <section class="fwin">
      <div class="fhead">
        ${G1_SVG('#E4E9F2', 20)}<strong style="font-size:14px">PIG</strong><span style="font-size:12px;color:#9FB0CA">助手浮窗</span>
        <span class="pill-status2" style="margin-left:8px">局域网端点</span>
        <div style="margin-left:auto;display:flex;gap:14px;color:#9FB0CA">${ic('pin', 14)}${ic('min', 14)}${ic('close', 14)}</div>
      </div>
      <div class="htools">
        <div class="tbtn on">${ic('file', 17)}</div><div class="tbtn">${ic('search', 17)}</div><div class="tbtn">${ic('code', 17)}</div><div class="tbtn">${ic('mic', 17)}</div>
        <div style="width:1px;height:20px;background:rgba(255,255,255,0.1);margin:0 4px"></div>
        <div class="tbtn">${ic('topo', 17)}</div><div class="tbtn">${ic('cast', 17)}</div><div class="tbtn">${ic('bolt', 17)}</div>
        <span style="margin-left:auto;font-size:11.5px;color:#9FB0CA">悬停图标查看功能</span>
      </div>
      <div class="fbody">
        <!-- 选区来源缩略条 -->
        <div class="card" style="padding:10px 14px;display:flex;align-items:center;gap:12px">
          <div style="width:34px;height:40px;background:#38465E;border-radius:3px;display:flex;align-items:center;justify-content:center;color:#8CBBFF">${ic('file', 20)}</div>
          <div style="flex:1">
            <div style="font-size:13px;font-weight:600">冷原子讲义.pdf <span style="color:#8CBBFF;font-weight:500;margin-left:6px">p.14 选区 · 328 字</span></div>
            <div style="height:5px;width:82%;background:#364257;border-radius:2px;margin-top:7px;display:flex;overflow:hidden">
              <div style="width:46%;background:#4A8FFF"></div><div style="width:32%;background:#2BB898"></div><div style="width:22%;background:#8D74E8"></div>
            </div>
          </div>
          <span style="font-size:11.5px;color:#8CBBFF">已固定 Pin</span>
        </div>

        <!-- 计算可视化：参数尺 + 频谱峰 -->
        <div class="card">
          <div class="kicker"><span>塞曼分裂量级估算 · 本地脚本实测</span><span style="color:#5AD3AE">耗时 184 ms</span></div>
          <div style="display:flex;align-items:center;gap:22px">
            <div style="flex:1">
              <div style="font-size:11.5px;color:#9FB0CA">磁场强度 B</div>
              <div style="font-size:28px;font-weight:700;margin:2px 0 8px">10 <span style="font-size:15px;color:#9FB0CA">mG</span></div>
              <svg width="100%" height="28" viewBox="0 0 300 28" preserveAspectRatio="none">
                <line x1="0" y1="14" x2="300" y2="14" stroke="#42506A" stroke-width="4"/>
                <line x1="0" y1="14" x2="60" y2="14" stroke="#4A8FFF" stroke-width="4"/>
                <circle cx="60" cy="14" r="7" fill="#4A8FFF" stroke="#232B39" stroke-width="2"/>
              </svg>
              <div style="display:flex;justify-content:space-between;font-size:10.5px;color:#7E8EAA"><span>0</span><span>25</span><span>50 mG</span></div>
            </div>
            <div style="flex:1.2;border-left:1px solid rgba(255,255,255,0.08);padding-left:18px">
              <div style="font-size:11.5px;color:#9FB0CA">分裂频率 Δf</div>
              <div style="font-size:28px;font-weight:700;color:#7AB3FF;margin:2px 0 4px">≈ 14.0 <span style="font-size:15px">MHz</span></div>
              <svg width="100%" height="42" viewBox="0 0 220 42" preserveAspectRatio="none">
                <line x1="0" y1="36" x2="220" y2="36" stroke="#3B4862"/>
                <path d="M0 36 L70 36 L86 8 L102 36 L118 36 L134 8 L150 36 L220 36" fill="rgba(74,143,255,0.18)" stroke="#4A8FFF" stroke-width="1.8"/>
              </svg>
            </div>
          </div>
          <div style="font-size:11.5px;color:#B8C4D8;margin-top:8px">与讲义第 3 节推导一致 <span style="color:#7AB3FF">[讲义 p.14]</span> · 偏好高斯单位制标<span style="background:rgba(229,166,60,0.18);color:#F0BD63;padding:0 4px;border-radius:2px;margin-left:3px">未确认</span></div>
        </div>

        <!-- 执行链图标节点链 -->
        <div class="card">
          <div class="kicker"><span>执行链可视化</span><span style="color:#8CBBFF">2 完成 · 1 运行 · 1 挂起</span></div>
          <div class="step-chain">
            <div class="sc-node"><div class="sc-ic" style="background:rgba(43,184,152,0.16);color:#5AD3AE">${ic('check', 20, '#5AD3AE')}</div><span style="font-size:11px">取选区</span></div>
            <div class="sc-line" style="background:#2BB898"></div>
            <div class="sc-node"><div class="sc-ic" style="background:rgba(43,184,152,0.16);color:#5AD3AE">${ic('search', 19, '#5AD3AE')}</div><span style="font-size:11px">查讲义</span></div>
            <div class="sc-line" style="background:#2BB898"></div>
            <div class="sc-node"><div class="sc-ic" style="background:rgba(74,143,255,0.2);color:#7AB3FF;border:1.5px solid #4A8FFF">${ic('code', 19, '#7AB3FF')}</div><span style="font-size:11px;color:#8CBBFF">算参数</span></div>
            <div class="sc-line"></div>
            <div class="sc-node"><div class="sc-ic" style="background:rgba(43,184,152,0.16);color:#5AD3AE">${ic('chart', 19, '#5AD3AE')}</div><span style="font-size:11px">出图谱</span></div>
            <div class="sc-line" style="background:#6B5734"></div>
            <div class="sc-node"><div class="sc-ic" style="background:rgba(229,166,60,0.18);color:#F0BD63">${ic('mail', 18, '#F0BD63')}</div><span style="font-size:11px;color:#F0BD63">发邮件</span></div>
          </div>
        </div>

        <!-- 紧凑授权与能耗条 -->
        <div class="card" style="border-color:rgba(229,166,60,0.38);background:linear-gradient(135deg,#2F2E2B 0%,#2A3242 100%)">
          <div style="display:flex;align-items:center;gap:12px">
            <div style="width:34px;height:34px;border-radius:5px;background:rgba(229,166,60,0.18);display:flex;align-items:center;justify-content:center">${ic('shield', 19, '#F0BD63')}</div>
            <div style="flex:1">
              <div style="font-size:13px;font-weight:600">最后一步“发邮件”需你确认</div>
              <div style="font-size:11.5px;color:#B5C0D4;margin-top:2px">外网已断开 · 可存为本地草稿等联网 · 默认仅一次</div>
            </div>
            <div style="background:#3B8CFF;color:#fff;padding:8px 14px;border-radius:4px;font-weight:600;font-size:12.5px">允许一次</div>
            <div style="background:transparent;border:1px solid #56647C;color:#DCE4F2;padding:8px 14px;border-radius:4px;font-weight:600;font-size:12.5px">拒绝</div>
          </div>
        </div>

        <div style="margin-top:auto;background:#1B2330;border:1px solid rgba(255,255,255,0.11);border-radius:4px;padding:9px 12px;display:flex;align-items:center;gap:10px">
          <span style="color:#7AB3FF">${ic('bolt', 16, '#7AB3FF')}</span>
          <span style="color:#8C9BB4;font-size:12.5px;flex:1">继续追问或输入 / 命令…</span>
          <span class="kbd">Alt Space</span>
        </div>
      </div>
    </section>

    <!-- 右侧上方：Pet + 简洁气泡 -->
    <div class="pet-dock">
      <div style="width:180px;height:184px">${petSVG('petC', 176)}</div>
      <div class="pet-bubble">
        <div style="font-size:12px;color:#8CBBFF;font-weight:600;margin-bottom:5px">机械猪球 · 在线待命</div>
        <div style="font-size:13.5px;color:#E4E9F2;line-height:1.5">外网断着没关系，算题和转写都在局域网里跑。</div>
        <div style="display:flex;gap:7px;margin-top:12px">
          <span style="background:#2B3546;padding:5px 9px;border-radius:3px;color:#5AD3AE;display:flex">${ic('bolt', 14, '#5AD3AE')}</span>
          <span style="background:#2B3546;padding:5px 9px;border-radius:3px;color:#7AB3FF;display:flex">${ic('topo', 14, '#7AB3FF')}</span>
          <span style="background:#2B3546;padding:5px 9px;border-radius:3px;color:#8C9BB4;display:flex">${ic('mic', 14, '#8C9BB4')}</span>
        </div>
      </div>
    </div>

    <!-- 右侧下方：图形化通知小浮窗 -->
    <div class="float-sm">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;font-size:12px;font-weight:600;color:#B9C6DB">
        <span>通知与日程 · 3 条</span><span style="color:#7E8EAA;font-weight:400">仅当前屏幕</span>
      </div>
      <div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid rgba(255,255,255,0.07)">
        <div style="width:40px;height:40px;background:rgba(43,184,152,0.18);border-radius:4px;color:#5AD3AE;display:flex;flex-direction:column;align-items:center;justify-content:center;font-weight:700;line-height:1.1;font-size:10px">周四<span style="font-size:12px">16:00</span></div>
        <div style="flex:1;font-size:12.5px;font-weight:600">超冷原子量子简并讲座</div>
        <span style="color:#7AB3FF">${ic('cast', 17, '#7AB3FF')}</span>
      </div>
      <div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid rgba(255,255,255,0.07)">
        <div style="width:40px;height:40px;background:rgba(138,116,232,0.2);border-radius:4px;color:#B5A6FF;display:flex;align-items:center;justify-content:center">${ic('chat', 19, '#B5A6FF')}</div>
        <div style="flex:1;font-size:12.5px;font-weight:600">竞赛群改到周日讨论<span style="font-size:10.5px;color:#9FB0CA;font-weight:400;margin-left:6px">规则摘要</span></div>
        <span style="color:#7E8EAA">${ic('chev', 15, '#7E8EAA')}</span>
      </div>
      <div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-top:1px solid rgba(255,255,255,0.07)">
        <div style="width:40px;height:40px;background:rgba(74,143,255,0.18);border-radius:4px;color:#7AB3FF;display:flex;align-items:center;justify-content:center">${ic('cpu', 19, '#7AB3FF')}</div>
        <div style="flex:1;font-size:12.5px;font-weight:600">扫描任务跑到 3/8 步</div>
        <span style="font-size:11px;color:#5AD3AE">正常</span>
      </div>
    </div>
  </div>
  </body></html>`;
}
const PINSTRIPE_DARK = 'repeating-linear-gradient(0deg,#2A3344 0,#2A3344 1px,#232B3A 1px,#232B3A 2px)';

const wrapScripts = (h) => h.replace('</body>', '<script src="topo-browser.js"></script></body>');
fs.writeFileSync(path.join(__dirname, 'v3-A-visual-workbench.html'), wrapScripts(buildA()), 'utf8');
fs.writeFileSync(path.join(__dirname, 'v3-B-calc-energy-console.html'), wrapScripts(buildB()), 'utf8');
fs.writeFileSync(path.join(__dirname, 'v3-C-dark-pinstripe-float.html'), buildC(), 'utf8');

const pages = [
  ['A', '浅色细条纹 · 主窗口（图标活动栏 + 拓扑图 + 轨道时间线）', 'v3-A-visual-workbench.html', 'demo-v3-A-visual-workbench.png'],
  ['B', '浅色细条纹 · 独立调度中心（能源仪表矩阵 + 算力拓扑 + 曲线）', 'v3-B-calc-energy-console.html', 'demo-v3-B-calc-energy-console.png'],
  ['C', '深色细条纹桌面 · 紧凑助手浮窗（参数图谱 + 执行链节点图）', 'v3-C-dark-pinstripe-float.html', 'demo-v3-C-dark-pinstripe-float.png']
];
fs.writeFileSync(path.join(__dirname, 'v3-index.html'), `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>PIG 可视化 Demo V3</title>
<style>body{margin:0;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#ECEFF4}header{background:#fff;padding:10px 16px;border-bottom:1px solid #D5DCE8;display:flex;gap:8px;align-items:center;flex-wrap:wrap}button{padding:8px 12px;border:1px solid #C8D1DF;background:#F6F8FB;border-radius:4px;font-size:12.5px;font-weight:600;cursor:pointer}button.on{background:#2F6BDE;color:#fff;border-color:#2F6BDE}.stage{margin:12px 16px;height:86vh;position:relative;border:1px solid #C8D1DF;overflow:hidden;background:#EDF0F5}iframe{border:0;position:absolute;transform-origin:0 0}</style></head>
<body><header><strong>PIG 可视化 Demo V3</strong>${pages.map((p, i) => `<button data-f="${p[2]}" class="${i === 0 ? 'on' : ''}">${p[1]}</button>`).join('')}</header><div class="stage"><iframe id="fr" src="${pages[0][2]}" scrolling="no"></iframe></div>
<script>const bs=[...document.querySelectorAll('button')],f=document.getElementById('fr');bs.forEach(b=>b.onclick=()=>{bs.forEach(x=>x.classList.remove('on'));b.classList.add('on');f.src=b.dataset.f;});function fit(){const box=f.parentElement,w=box.clientWidth,h=box.clientHeight,s=Math.min(w/1600,h/1000);f.style.width='1600px';f.style.height='1000px';f.style.transform='scale('+s+')';f.style.left=Math.max(0,(w-1600*s)/2)+'px';f.style.top=Math.max(0,(h-1000*s)/2)+'px';}onresize=fit;f.onload=fit;fit();</script></body></html>`, 'utf8');

const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
for (const p of pages) {
  const out = path.join(__dirname, p[3]);
  const prof = path.join(__dirname, `.tmp-v3-${p[0]}`);
  spawnSync(browser, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=1', '--virtual-time-budget=2000', `--user-data-dir=${prof}`, '--window-size=1600,1000', `--screenshot=${out}`,
    'file:///' + path.join(__dirname, p[2]).replace(/\\/g, '/')
  ], { timeout: 60000, stdio: 'pipe' });
  fs.rmSync(prof, { recursive: true, force: true });
  console.log(p[3], fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL');
}
