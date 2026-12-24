import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Extract mechaFront and boyHeadGroup/boyFullSVG by importing? build-ip-boards.mjs runs top-level fs/spawn on import, so instead reuse exported PNG? Better: render standalone SVGs via lightweight copy of functions by importing module? Avoid side effects by reading build-ip-boards source and extracting functions text:
const src = fs.readFileSync(path.join(__dirname, 'build-ip-boards.mjs'), 'utf8');
function sliceFn(startMarker, endMarker) {
  const a = src.indexOf(startMarker), b = src.indexOf(endMarker, a);
  if (a < 0 || b < 0) throw new Error('Slice markers missing: ' + startMarker);
  return src.slice(a, b);
}
const helpersCode = [
  sliceFn('function pigLogoHead(', '// ================== Mecha'),
  sliceFn('function mechaDefs(', '// ================== Chibi dark-hair boy'),
  sliceFn('function boyHeadGroup(', 'function boyPeekSVG(')
].join('\n');
const factory = new Function(helpersCode + '\nreturn { mechaFront, mechaPeek, boyFullSVG, pigLogoSVG };');
const { mechaFront, mechaPeek, boyFullSVG, pigLogoSVG } = factory();

// Cute mochi white pig blob (from ref v1 bottom stickers: round white blob, rounded ears, tiny pink snout, purple inner ears, tiny lavender paws)
function mochiPigSVG(id, pose = 'stand', prop = 'none') {
  const blink = pose === 'sleep';
  return `<svg width="100%" height="100%" viewBox="0 0 200 180" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="mw-${id}" cx="40%" cy="28%" r="70%"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="75%" stop-color="#FBF9FF"/><stop offset="100%" stop-color="#EDE8FA"/></radialGradient>
      <linearGradient id="ms-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFC6DE"/><stop offset="100%" stop-color="#F5A0C6"/></linearGradient>
    </defs>
    ${pose === 'stand' ? `
      <!-- Little lavender-grey feet -->
      <ellipse cx="62" cy="160" rx="15" ry="8" fill="#CFC7F0"/><ellipse cx="138" cy="160" rx="15" ry="8" fill="#CFC7F0"/>
      <!-- Ears -->
      <path d="M 46 48 C 34 34, 40 18, 54 20 C 66 22, 72 32, 72 40 Z" fill="url(#mw-${id})" stroke="#2B2848" stroke-width="3.4"/>
      <path d="M 154 48 C 166 34, 160 18, 146 20 C 134 22, 128 32, 128 40 Z" fill="url(#mw-${id})" stroke="#2B2848" stroke-width="3.4"/>
      <ellipse cx="53" cy="31" rx="5" ry="6" fill="#D9CEF7"/><ellipse cx="147" cy="31" rx="5" ry="6" fill="#D9CEF7"/>
      <!-- Chubby mochi body -->
      <path d="M 100 30 C 150 30, 174 60, 172 108 C 170 144, 142 158, 100 158 C 58 158, 30 144, 28 108 C 26 60, 50 30, 100 30 Z" fill="url(#mw-${id})" stroke="#2B2848" stroke-width="3.8"/>
      <ellipse cx="62" cy="116" rx="8" ry="4.5" fill="#FFB8D4" opacity="0.55"/>
      <ellipse cx="138" cy="116" rx="8" ry="4.5" fill="#FFB8D4" opacity="0.55"/>
      ${blink
        ? '<path d="M66 94 Q74 100 82 94 M118 94 Q126 100 134 94" stroke="#2B2848" stroke-width="3.4" fill="none" stroke-linecap="round"/>'
        : '<ellipse cx="74" cy="95" rx="5" ry="6.5" fill="#2B2848"/><ellipse cx="126" cy="95" rx="5" ry="6.5" fill="#2B2848"/><circle cx="72.5" cy="92.5" r="1.8" fill="#fff"/><circle cx="124.5" cy="92.5" r="1.8" fill="#fff"/>'}
      <ellipse cx="100" cy="112" rx="16" ry="11" fill="url(#ms-${id})"/>
      <ellipse cx="94.5" cy="112" rx="2.2" ry="4" fill="#B35E85"/><ellipse cx="105.5" cy="112" rx="2.2" ry="4" fill="#B35E85"/>
      <ellipse cx="100" cy="158" rx="0" ry="0"/>
      <ellipse cx="56" cy="148" rx="11" ry="7" fill="#CFC7F0"/><ellipse cx="144" cy="148" rx="11" ry="7" fill="#CFC7F0"/>
      ${prop === 'crown' ? '<path d="M 80 24 L 84 8 L 100 16 L 116 8 L 120 24 Z" fill="#FFD66B" stroke="#D69E2E" stroke-width="2.5" stroke-linejoin="round"/>' : ''}
      ${prop === 'heart' ? '<path d="M 152 24 C 140 14 146 2 156 8 C 166 2 172 14 158 26 Z" fill="#FF8AB8"/>' : ''}
    ` : `
      <!-- Lying-down mochi pig -->
      <ellipse cx="100" cy="158" rx="76" ry="8" fill="rgba(60,45,120,0.08)"/>
      <ellipse cx="54" cy="44" rx="16" ry="14" fill="#FBF9FF" stroke="#2B2848" stroke-width="3.4"/>
      <ellipse cx="54" cy="44" rx="7" ry="6" fill="#D9CEF7"/>
      <path d="M 100 42 C 154 42, 184 74, 180 126 C 178 148, 142 156, 92 156 C 46 156, 24 146, 26 118 C 28 74, 52 42, 100 42 Z" fill="url(#mw-${id})" stroke="#2B2848" stroke-width="3.8"/>
      <path d="M62 124 Q68 130 74 124 M96 124 Q102 130 108 124" stroke="#2B2848" stroke-width="3" fill="none" stroke-linecap="round"/>
      <ellipse cx="85" cy="139" rx="13" ry="8.5" fill="url(#ms-${id})"/>
      <ellipse cx="80" cy="139" rx="2" ry="3.4" fill="#B35E85"/><ellipse cx="90" cy="139" rx="2" ry="3.4" fill="#B35E85"/>
      <ellipse cx="126" cy="154" rx="14" ry="6" fill="#CFC7F0"/><ellipse cx="158" cy="150" rx="12" ry="6" fill="#CFC7F0"/>
      <text x="142" y="56" font-size="20" font-weight="800" fill="#9B8BE8">Z</text><text x="158" y="42" font-size="14" font-weight="800" fill="#C0B3F7">z</text>
    `}
  </svg>`;
}

function sceneCard(kind) {
  const isMochi = kind === 'mochi';
  const petBig = isMochi ? mochiPigSVG('m1', 'stand', 'none') : mechaFront('mec1', 'happy');
  const petSmall1 = isMochi ? mochiPigSVG('m2', 'sleep', '') : mechaFront('mec2', 'love', 'hug-heart');
  const petSmall2 = isMochi ? mochiPigSVG('m3', 'stand', 'crown') : mechaFront('mec3', 'excited', 'wave');
  return `<div class="scene">
    <div class="wall-deco"></div>
    <div class="boy"><div class="boy-art">${boyFullSVG('boy-' + kind, 'happy', !isMochi)}</div><div class="cap">向导少年（比例参照）</div></div>
    <div class="pet-main"><div class="pet-art">${petBig}</div><div class="cap pet-cap">${isMochi ? '白糯米团子猪 · 站姿' : '猫耳机甲猪球 · 站姿'}</div></div>
    <div class="mini-row">
      <div class="mini-cell"><div class="m-art">${petSmall1}</div><div class="m-lbl">${isMochi ? '趴趴睡觉' : '抱爱心'}</div></div>
      <div class="mini-cell"><div class="m-art">${petSmall2}</div><div class="m-lbl">${isMochi ? '小皇冠皮肤' : '挥手完成'}</div></div>
    </div>
    <div class="float-sample">
      <div class="fs-peek">${isMochi ? mochiPigSVG('mpk', 'stand') : mechaPeek('mecp', 'happy')}</div>
      <div class="fs-card">
        <div class="fs-top"><div class="fs-ic">${isMochi ? pigLogoSVG(32, 'fsl') : `<div style="width:32px;height:32px">${mechaFront('fmi', 'happy')}</div>`}</div><strong>PIG</strong><span class="st">● 运行中 · 轻松陪伴</span></div>
        <div class="fs-txt">${isMochi ? '你好呀～今天想让我帮你查点什么？' : '局域网 3 台节点已就位，本地计算随时开跑。'}</div>
        <div class="fs-input">和 PIG 说点什么…</div>
      </div>
    </div>
  </div>`;
}

const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1680px;height:980px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#F2F0FC;color:#25264A;padding:28px 36px}
.head{background:#fff;border-radius:16px;padding:18px 26px;margin-bottom:20px;display:flex;justify-content:space-between;align-items:center;box-shadow:0 8px 22px rgba(80,60,150,0.08)}
.head h1{font-size:25px}.head p{font-size:13px;color:#6C6796;margin-top:4px}
.badge{background:#8B7CF6;color:#fff;padding:7px 14px;border-radius:12px;font-size:12.5px;font-weight:700}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:24px}
.col{background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 14px 32px rgba(70,50,150,0.12);border:1px solid #E4DEFB}
.col-h{padding:16px 22px 12px;border-bottom:1px solid #EFEAFB;display:flex;align-items:center;justify-content:space-between}
.col-h h2{font-size:19px}.col-h span{font-size:12px;color:#6E679B}
.scene{height:570px;position:relative;background:radial-gradient(circle at 30% 20%, #FDFBFF 0%, #EAE4FF 52%, #D5E1FA 100%);overflow:hidden}
.scene::before{content:"";position:absolute;inset:0;background:repeating-linear-gradient(0deg,rgba(255,255,255,0.22) 0,rgba(255,255,255,0.22) 1px,transparent 1px,transparent 4px);pointer-events:none}
.boy{position:absolute;left:44px;top:76px;width:196px;display:flex;flex-direction:column;align-items:center}
.boy-art{width:190px;height:276px}.cap{font-size:11.5px;color:#6E6796;font-weight:600;margin-top:4px}
.pet-main{position:absolute;left:314px;top:184px;width:196px;display:flex;flex-direction:column;align-items:center}
.pet-art{width:186px;height:186px}.pet-cap{font-weight:700;color:#3F3896;background:rgba(255,255,255,0.8);padding:3px 10px;border-radius:10px}
.mini-row{position:absolute;left:44px;top:392px;display:flex;gap:12px}
.mini-cell{width:122px;height:160px;background:rgba(255,255,255,0.62);border:1px solid rgba(255,255,255,0.9);border-radius:12px;display:flex;flex-direction:column;align-items:center;padding-top:10px}
.m-art{width:104px;height:104px}.m-lbl{font-size:11px;color:#575082;font-weight:600}
.float-sample{position:absolute;right:24px;top:58px;width:330px}
.fs-peek{width:112px;height:72px;margin-left:auto;margin-right:20px;margin-bottom:-10px;position:relative;z-index:2}
.fs-card{background:linear-gradient(145deg,#26294E,#373B70);border-radius:14px;border:1px solid rgba(175,180,255,0.4);padding:12px 14px;color:#fff;box-shadow:0 14px 28px rgba(30,25,80,0.28)}
.fs-top{display:flex;align-items:center;gap:7px}.fs-top strong{font-style:italic;font-size:18px}.st{font-size:10.5px;color:#B9C5FF;margin-left:4px}
.fs-txt{font-size:11.5px;color:#ECEBFF;background:rgba(255,255,255,0.08);border-radius:8px;padding:7px 9px;margin-top:8px;line-height:1.45}
.fs-input{font-size:11px;color:#9FA3D8;background:rgba(15,17,40,0.4);border-radius:7px;padding:6px 9px;margin-top:7px}
.footer{display:grid;grid-template-columns:1fr 1fr;gap:24px;margin-top:18px}
.fc{background:#fff;border-radius:12px;padding:12px 18px;font-size:12.5px;line-height:1.65;color:#4E4A7A}
.fc b{color:#25264A}
</style></head><body>
<div class="head">
  <div><h1>常驻桌面 Pet 二选一 · 两种“猪球”与向导少年的真实比例对比</h1><p>少年已经确定是向导形象；这里只决定每天待在你桌面上的小宠物长什么样。两版都用同一少年、同一悬浮窗配色对比。</p></div>
  <span class="badge">角色分工已定：少年向导 + 猪球常驻 Pet</span>
</div>
<div class="cols">
  <div class="col">
    <div class="col-h"><h2>A · 白糯米团子小猪</h2><span>来自图 1 的白色小猪素材 / 白猪头 Logo 同源</span></div>
    ${sceneCard('mochi')}
  </div>
  <div class="col">
    <div class="col-h"><h2>B · 猫耳机甲猪球</h2><span>来自图 2 的机甲猪球 / 带面罩与耳麦</span></div>
    ${sceneCard('mecha')}
  </div>
</div>
<div class="footer">
  <div class="fc"><b>选 A（白糯米团子猪）：</b>跟白猪头 Logo 完全同一个形象，软萌圆润、像小糯米团/毛绒玩偶，姿态变化（趴趴、融化、戴皇冠、抱爱心）最可爱自然；缺点是“机械感”弱，更偏萌宠玩偶。</div>
  <div class="fc"><b>选 B（猫耳机甲猪球）：</b>带“机械”属性，贴合“机械猪球”的名字；深蓝面罩只换发光眼就能变表情（矢量实现最容易、最清晰），耳麦、小卷尾、背包细节有科技感，带一点猫耳元素但很萌。</div>
</div>
</body></html>`;

fs.writeFileSync(path.join(__dirname, 'pig-forms-compare.html'), html, 'utf8');
const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const out = path.join(__dirname, 'pig-forms-compare.png');
const prof = path.join(__dirname, '.tmp-pfc');
const r = spawnSync(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--force-device-scale-factor=1', `--user-data-dir=${prof}`, '--window-size=1680,980', `--screenshot=${out}`,
  'file:///' + path.join(__dirname, 'pig-forms-compare.html').replace(/\\/g, '/')
], { encoding: 'utf8', timeout: 60000 });
fs.rmSync(prof, { recursive: true, force: true });
console.log('pig-forms-compare.png:', fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL ' + r.stderr?.slice(0, 200));
