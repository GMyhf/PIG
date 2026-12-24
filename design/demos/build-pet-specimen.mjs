import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function earPathRounded() {
  // Wide-set short rounded ears (±54° from top), drawn before body circle so roots hide under sphere
  const left = 'M 43 61 Q 23 48 30 34 Q 37 22 65 39 Z';
  const right = 'M 157 61 Q 177 48 170 34 Q 163 22 135 39 Z';
  // Inner lining positioned closer to tip so it peeks outside main circle without spilling onto face
  const innerL = 'M 39 50 Q 28 42 33 35 Q 39 29 54 39 Z';
  const innerR = 'M 161 50 Q 172 42 167 35 Q 161 29 146 39 Z';
  return { left, right, innerL, innerR };
}

function pixelSnoutPixels(ox, oy, p, bg) {
  // 20x17 grid on screen at (ox,oy), cell p
  const px = (col, row, cw, ch) => `<rect x="${ox + col * p}" y="${oy + row * p}" width="${cw * p}" height="${ch * p}" fill="${bg}" shape-rendering="crispEdges"/>`;
  return [
    px(4, 3, 2, 4),   // left eye
    px(14, 3, 2, 4),  // right eye (symmetric: 20 - 6 = 14)
    // Snout outer frame cols 6..13 (w=8), rows 10..13 (h=4), hollow interior
    px(6, 10, 8, 1),  // top bar
    px(6, 13, 8, 1),  // bottom bar
    px(6, 11, 1, 2),  // left border
    px(13, 11, 1, 2), // right border
    // Nostrils inside: cols 7..8? Let's use 1-cell gap symmetric: interior cols 7..12 (6 cells). Left nostril col 7 (x=7), right nostril col 11? Check symmetry:
    // Outer spans col 6 (start x=6p) to col 14 (end x=14p), center at 10p. Mirror of col 7 (covers 7p..8p) is 12p..13p => col 12!
    px(7, 11, 1, 2),
    px(12, 11, 1, 2)
  ].join('');
}
// Verify nostril symmetry: outer left 6p, right 14p, center 10p. Left nostril 7p..8p (center 7.5p), mirror center = 20p-7.5p = 12.5p -> right nostril covers 12p..13p = col 12. Symmetric! Nostrils 1 cell wide (4px) x 2 cells tall (8px), with left/right inner margin 1 cell each (7-6=1, 13-12=1). Clean!

function petSVG(id, kind = 'P1', state = 'idle', shell = '#F7F4EE', shade = '#E4DFD4', border = '#D2CBBF') {
  let innerEarCol = '#D6CFC2';
  let face = '';
  if (kind === 'P2') innerEarCol = '#EABFB2';

  const ep = earPathRounded();
  let earsHtml = `
    <path d="${ep.left}" fill="${shell}" stroke="${border}" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="${ep.right}" fill="${shell}" stroke="${border}" stroke-width="2.2" stroke-linejoin="round"/>
    <path d="${ep.innerL}" fill="${innerEarCol}"/>
    <path d="${ep.innerR}" fill="${innerEarCol}"/>
  `;

  if (kind === 'P4') {
    earsHtml = `
      <path d="M 44 58 L 33 30 Q 32 25 38 25 L 61 27 Z" fill="#D7DCE4" stroke="#B4BCC8" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M 156 58 L 167 30 Q 168 25 162 25 L 139 27 Z" fill="#D7DCE4" stroke="#B4BCC8" stroke-width="1.8" stroke-linejoin="round"/>
    `;
  }

  // Eye rendering for non-screen variants
  const eyeRects = (y = 84) => {
    if (state === 'hang') return `<rect x="76" y="${y + 4}" width="12" height="3.2" rx="1.6" fill="#20252D"/><rect x="112" y="${y + 4}" width="12" height="3.2" rx="1.6" fill="#20252D"/>`;
    if (state === 'happy') return `<path d="M76 ${y+7} Q82 ${y} 88 ${y+7}" stroke="#20252D" stroke-width="2.8" fill="none" stroke-linecap="round"/><path d="M112 ${y+7} Q118 ${y} 124 ${y+7}" stroke="#20252D" stroke-width="2.8" fill="none" stroke-linecap="round"/>`;
    return `<rect x="78.2" y="${y}" width="7.6" height="11.5" rx="3.8" fill="#20252D"/><rect x="114.2" y="${y}" width="7.6" height="11.5" rx="3.8" fill="#20252D"/>`;
  };

  if (kind === 'P1') {
    face = `
      <circle cx="100" cy="106" r="44" fill="none" stroke="#DDD6CA" stroke-width="1.2"/>
      ${eyeRects(84)}
      <ellipse cx="100" cy="122" rx="21" ry="12.5" fill="#E2DCD2" stroke="#CFC7B9" stroke-width="1.2"/>
      <ellipse cx="93" cy="122" rx="2.8" ry="4.5" fill="#5B554C"/>
      <ellipse cx="107" cy="122" rx="2.8" ry="4.5" fill="#5B554C"/>
    `;
  } else if (kind === 'P2') {
    face = `
      ${eyeRects(82)}
      <ellipse cx="100" cy="121" rx="22" ry="13" fill="#EABFB2" stroke="#DCA99D" stroke-width="1.2"/>
      <ellipse cx="92.5" cy="121" rx="2.8" ry="4.6" fill="#693F34"/>
      <ellipse cx="107.5" cy="121" rx="2.8" ry="4.6" fill="#693F34"/>
    `;
  } else if (kind === 'P3') {
    let pixels = pixelSnoutPixels(60, 71, 4, '#22302A');
    if (state === 'hang') {
      // replace pixel face with two flat pixel bars + flat snout line
      pixels = `<rect x="76" y="87" width="8" height="4" fill="#22302A"/><rect x="116" y="87" width="8" height="4" fill="#22302A"/><rect x="88" y="115" width="24" height="4" fill="#22302A"/>`;
    }
    face = `
      <rect x="55" y="66" width="90" height="78" rx="11" fill="#D7D1C5" stroke="#C2BAAD" stroke-width="1.2"/>
      <rect x="57" y="68" width="86" height="74" rx="9" fill="#2C323C"/>
      <rect x="60" y="71" width="80" height="68" rx="5" fill="#B9C99E"/>
      ${pixels}
      <circle cx="166" cy="148" r="3.4" fill="${state === 'listen' ? '#2BA88A' : state === 'hang' ? '#D49A2A' : '#8E988E'}"/>
    `;
  } else if (kind === 'P4') {
    let ticks = '';
    for (let a = 0; a < 360; a += 30) {
      const rad = (a - 90) * Math.PI / 180;
      const r1 = 37, r2 = a % 90 === 0 ? 42 : 40;
      ticks += `<line x1="${(100 + r1 * Math.cos(rad)).toFixed(1)}" y1="${(110 + r1 * Math.sin(rad)).toFixed(1)}" x2="${(100 + r2 * Math.cos(rad)).toFixed(1)}" y2="${(110 + r2 * Math.sin(rad)).toFixed(1)}" stroke="#8B93A0" stroke-width="1.4"/>`;
    }
    face = `
      <circle cx="100" cy="110" r="45" fill="#EAECEF" stroke="#7E8694" stroke-width="2"/>
      ${ticks}
      ${state === 'hang'
        ? '<line x1="78" y1="102" x2="88" y2="102" stroke="#2B313C" stroke-width="3"/><line x1="112" y1="102" x2="122" y2="102" stroke="#2B313C" stroke-width="3"/>'
        : '<circle cx="83" cy="102" r="4.4" fill="#2B313C"/><circle cx="117" cy="102" r="4.4" fill="#2B313C"/>'}
      <rect x="91" y="123" width="4" height="8" rx="1.5" fill="#4B535F"/>
      <rect x="105" y="123" width="4" height="8" rx="1.5" fill="#4B535F"/>
      <circle cx="100" cy="73" r="3" fill="#2F6BDE"/>
    `;
  }

  const ring = state === 'listen' ? `<circle cx="100" cy="102" r="88" fill="none" stroke="#2F6BDE" stroke-width="3"/>` : '';

  return `<svg width="100%" height="100%" viewBox="0 0 200 204" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="100" cy="193" rx="50" ry="5.5" fill="rgba(25,35,60,0.12)"/>
    ${earsHtml}
    <defs><clipPath id="bc-${id}"><circle cx="100" cy="102" r="80"/></clipPath></defs>
    <circle cx="100" cy="102" r="80" fill="${shell}"/>
    <g clip-path="url(#bc-${id})"><circle cx="100" cy="30" r="120" fill="${shade}"/></g>
    <circle cx="100" cy="102" r="79.3" fill="none" stroke="${border}" stroke-width="1.4"/>
    ${face}
    ${ring}
  </svg>`;
}

const cards = [
  {
    k: 'P1', name: '圆钝侧耳 · 暖石鼻微猪', tag: '不靠粉色，干净克制',
    desc1: '耳朵外移到两侧、做短圆扇形，去掉猫耳感', desc2: '暖石灰椭圆鼻盘暗示猪鼻，像白瓷小摆件',
    shell: '#F7F4EE', shade: '#E4DFD4', border: '#D2CBBF'
  },
  {
    k: 'P2', name: '圆钝侧耳 · 柔粉鼻小猪', tag: '最一眼是猪，亲和 IP 感',
    desc1: '与 P1 同款短圆侧耳，彻底避开猫形', desc2: '柔雾肉粉鼻盘与耳内，不艳俗、辨识最快',
    shell: '#F7F4EE', shade: '#E4DFD4', border: '#D2CBBF'
  },
  {
    k: 'P3', name: '复古像素屏 · 电子宠物猪', tag: '致敬 1996 拓麻歌子',
    desc1: '鼠尾草绿 LCD 屏 + 像素方眼与像素鼻框', desc2: '“机械电子宠物”味最浓，像素方块天生像猪',
    shell: '#F3F0E8', shade: '#DFDAD0', border: '#CCC5B8'
  },
  {
    k: 'P4', name: 'Braun 表盘 · 工业机械球', tag: '致敬 Braun 仪器与初代 AIBO',
    desc1: '正面是一圈刻度表盘 bezel，金属小耳', desc2: '机械仪器感最强、最冷峻，萌感相对最少',
    shell: '#ECEEF1', shade: '#D6DBE2', border: '#B8C1CE'
  }
];

const board = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1680px;height:920px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:repeating-linear-gradient(0deg,#F4F6F9 0,#F4F6F9 1px,#EBEFF4 1px,#EBEFF4 2px);color:#232B3B;padding:30px 44px}
.head{display:flex;justify-content:space-between;align-items:flex-end;background:#fff;border:1px solid #DDE3EC;border-radius:6px;padding:18px 24px;margin-bottom:20px}
.head h1{font-size:26px;letter-spacing:-0.01em}
.head p{font-size:13px;color:#6B7688;margin-top:4px}
.head .tip{background:#E7EFFE;color:#2563EB;font-size:12px;font-weight:600;padding:6px 12px;border-radius:4px}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:20px}
.card{background:#fff;border:1px solid #DDE3EC;border-radius:6px;overflow:hidden;box-shadow:0 8px 20px -10px rgba(30,45,80,0.10);display:flex;flex-direction:column}
.card-h{padding:14px 18px 10px;border-bottom:1px solid #EEF1F6}
.card-h .code{display:inline-block;font-size:11.5px;font-weight:700;background:#EDF2FA;color:#2F5FD0;padding:2px 7px;border-radius:3px;margin-right:6px}
.card-h h3{display:inline;font-size:15.5px}
.card-h p{font-size:12px;color:#6B7688;margin-top:5px}
.big-stage{height:268px;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 50% 46%, #FFFFFF 0%, #F4F6FA 100%);border-bottom:1px solid #EEF1F6}
.big-art{width:238px;height:246px}
.mid-strip{display:grid;grid-template-columns:1fr 1fr;background:#F8FAFD;border-bottom:1px solid #EEF1F6;padding:10px 12px;gap:8px}
.scale-box{background:#fff;border:1px solid #E8ECF3;border-radius:4px;padding:6px;text-align:center}
.scale-box .lbl{font-size:10.5px;color:#7A8596;margin-top:3px}
.states{padding:10px 12px 8px;border-bottom:1px solid #EEF1F6;background:#FAFBFD}
.st-row{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;text-align:center}
.st-cell{display:flex;flex-direction:column;align-items:center}
.st-cell .ic{width:48px;height:49px}
.st-cell span{font-size:10.5px;color:#6B7688;margin-top:2px}
.dl{padding:11px 16px 13px;font-size:12px;color:#4E596B;line-height:1.65}
.dl div::before{content:"· ";color:#2F6BDE;font-weight:700}
.refs{margin-top:20px;background:#fff;border:1px solid #DDE3EC;border-radius:6px;padding:14px 22px;display:grid;grid-template-columns:repeat(3,1fr);gap:20px;font-size:12px;color:#4E596B}
.refs b{color:#232B3B;display:block;margin-bottom:3px;font-size:12.5px}
</style></head><body>
<div class="head">
  <div><h1>机械猪球 Pet 造型四候选 · 放大细节 + 桌面实尺 + 表情状态对照</h1><p>统一前提：都改用靠两侧（10 点 / 2 点方向）的短圆耳，修掉上一版的“猫耳感”；球体明暗硬边不变。</p></div>
  <span class="tip">下一题：选一个 Pet 主造型方向（可混搭，例如 P2 造型 + P3 像素表情）</span>
</div>
<div class="grid">
  ${cards.map(c => `<div class="card">
    <div class="card-h"><span class="code">${c.k}</span><h3>${c.name}</h3><p>${c.tag}</p></div>
    <div class="big-stage"><div class="big-art">${petSVG(c.k + '-big', c.k, 'idle', c.shell, c.shade, c.border)}</div></div>
    <div class="mid-strip">
      <div class="scale-box"><div style="width:68px;height:69px;margin:0 auto">${petSVG(c.k + '-s72', c.k, 'idle', c.shell, c.shade, c.border)}</div><div class="lbl">桌面实尺 ≈68px</div></div>
      <div class="scale-box"><div style="width:34px;height:35px;margin:6px auto 7px">${petSVG(c.k + '-s32', c.k, 'idle', c.shell, c.shade, c.border)}</div><div class="lbl">小图标 ≈34px</div></div>
    </div>
    <div class="states"><div class="st-row">
      <div class="st-cell"><div class="ic">${petSVG(c.k + '-t', c.k, 'idle', c.shell, c.shade, c.border)}</div><span>待机</span></div>
      <div class="st-cell"><div class="ic">${petSVG(c.k + '-l', c.k, 'listen', c.shell, c.shade, c.border)}</div><span>聆听中</span></div>
      <div class="st-cell"><div class="ic">${petSVG(c.k + '-h', c.k, 'hang', c.shell, c.shade, c.border)}</div><span>无模型挂起</span></div>
    </div></div>
    <div class="dl"><div>${c.desc1}</div><div>${c.desc2}</div></div>
  </div>`).join('')}
</div>
<div class="refs">
  <div><b>前 AI 参照 · 索尼 AIBO（1999）</b>圆润金属躯壳 + 极简五官孔位带来“机械生命感”，不是毛绒玩具路线（P1/P4 参考其克制）。</div>
  <div><b>前 AI 参照 · 拓麻歌子（1996）</b>32×16 低分辨率像素屏证明：方眼和方框鼻用最少的像素就能成为高辨识度的宠物脸（P3 参考）。</div>
  <div><b>小尺寸可读性说明</b>“小图标 34px”一栏用来检验缩小后五官是否糊成一团——P1/P2/P4 鼻孔会偏弱，P3 像素块最挺。</div>
</div>
</body></html>`;

fs.writeFileSync(path.join(__dirname, 'pet-specimen-board.html'), board, 'utf8');
const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const out = path.join(__dirname, 'pet-specimen-board.png');
const prof = path.join(__dirname, '.tmp-pet-board');
const r = spawnSync(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--force-device-scale-factor=1', `--user-data-dir=${prof}`, '--window-size=1680,920', `--screenshot=${out}`,
  'file:///' + path.join(__dirname, 'pet-specimen-board.html').replace(/\\/g, '/')
], { encoding: 'utf8', timeout: 60000 });
fs.rmSync(prof, { recursive: true, force: true });
console.log('Pet board:', fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL ' + r.stderr?.slice(0, 300));
