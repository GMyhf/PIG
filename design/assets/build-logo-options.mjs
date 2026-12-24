import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const G1 = `<svg width="76" height="76" viewBox="0 0 24 24" fill="#23264C"><rect x="5" y="4.3" width="7" height="1.4"/><rect x="5" y="11.3" width="15.7" height="1.4"/><rect x="5" y="18.3" width="14" height="1.4"/><rect x="4.3" y="5" width="1.4" height="14"/><rect x="11.3" y="5" width="1.4" height="14"/><rect x="18.3" y="12" width="1.4" height="7"/><rect x="19.3" y="4" width="1.4" height="8.7"/><rect x="3.4" y="3.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="3.4" width="3.2" height="3.2" rx="0.3"/><rect x="3.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="17.4" y="10.4" width="3.2" height="3.2" rx="0.3"/><rect x="3.4" y="17.4" width="3.2" height="3.2" rx="0.3"/><rect x="10.4" y="17.4" width="3.2" height="3.2" rx="0.3"/><rect x="17.4" y="17.4" width="3.2" height="3.2" rx="0.3"/><rect x="18.4" y="2.4" width="3.2" height="3.2" rx="0.3"/></svg>`;

const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1520px;height:600px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:repeating-linear-gradient(0deg,#F5F4FC 0,#F5F4FC 1px,#ECEAF8 1px,#ECEAF8 2px);padding:24px 30px;color:#23264A}
.head{font-size:20px;font-weight:700;margin-bottom:4px}
.sub{font-size:12.5px;color:#6B659C;margin-bottom:16px}
.row{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
.card{background:#fff;border:1px solid #E1DCF8;border-radius:16px;padding:20px;box-shadow:0 8px 22px rgba(70,50,150,0.08)}
.tag{display:inline-block;font-size:12px;font-weight:700;background:#EEEAFF;color:#6247D6;padding:3px 10px;border-radius:8px;margin-bottom:14px}
.lock{display:flex;align-items:center;gap:14px;height:120px}
.lock img{height:104px;width:auto;object-fit:contain}
.wm{font-size:62px;font-weight:900;font-style:italic;color:#25284E;letter-spacing:0.02em;line-height:1}
.wm-up{font-size:58px;font-weight:800;color:#25284E;letter-spacing:0.04em;line-height:1}
.sb{font-size:13px;color:#4F4C78;font-weight:600;margin-top:8px}
.dark{background:#25284E;border-radius:12px;margin-top:14px;padding:14px 16px;display:flex;align-items:center;gap:12px}
.dark .wm{color:#fff;font-size:38px}
.dark .sb{color:#C7C6EE;margin:0;font-size:11px}
.note{font-size:12px;color:#66608F;line-height:1.55;margin-top:12px}
</style></head><body>
<div class="head">Logo 主标志三选一（图标与字标并排展示，副标暂用 Grid 原名，下一题单独确认）</div>
<div class="sub">三种都支持深色悬浮窗底反白显示；区别在于主图标用哪只、以及早期 G1 几何节点标是否保留。</div>
<div class="row">
  <div class="card">
    <span class="tag">L1 · 白猪头 + 粗斜体 PIG（参考图原配）</span>
    <div class="lock"><img src="pig-sprites/logo_pig1.png"><div><div class="wm">PIG</div><div class="sb">Personal Intelligence Grid</div></div></div>
    <div class="dark"><img src="pig-sprites/logo_pig1.png" style="height:62px;width:auto"><div><div class="wm">PIG</div><div class="sb">浅色深底反白组合</div></div></div>
    <div class="note">跟你的参考图 1 最一致；App 圆角图标直接放紫底白猪头。<b>原 G1 节点标不再做主 Logo</b>（最多留作架构图纸水印）。</div>
  </div>

  <div class="card">
    <span class="tag">L2 · 机甲猪头 + 粗斜体 PIG</span>
    <div class="lock"><img src="pig-sprites/mecha_logo.png"><div><div class="wm">PIG</div><div class="sb">Personal Intelligence Grid</div></div></div>
    <div class="dark"><img src="pig-sprites/mecha_logo.png" style="height:62px;width:auto"><div><div class="wm">PIG</div><div class="sb">浅色深底反白组合</div></div></div>
    <div class="note">主 Logo 直接用常驻默认皮肤的猪球脸（面罩+猪鼻），跟默认桌面 Pet 完全一致；白猪头只用在白团子皮肤上。<b>原 G1 同样退出主标。</b></div>
  </div>

  <div class="card">
    <span class="tag">L3 · 双层双标（白猪头图章 + G1 技术标）</span>
    <div class="lock"><img src="pig-sprites/logo_pig1.png"><div><div class="wm">PIG</div><div class="sb">Personal Intelligence Grid</div></div></div>
    <div class="dark"><div style="display:flex">${G1.replace('#23264C', '#FFFFFF')}</div><div><div class="wm">PIG</div><div class="sb">G1 用于架构文档/开发者文档</div></div></div>
    <div class="note">面向用户的一面（App、悬浮窗、Pet）用白猪头；面向开发者/架构文档的一面保留 G1 节点图标。两套识别长期并存。</div>
  </div>
</div>
</body></html>`;

fs.writeFileSync(path.join(__dirname, 'logo-options.html'), html, 'utf8');
const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const out = path.join(__dirname, 'logo-options.png');
const prof = path.join(__dirname, '.tmp-lo');
const r = spawnSync(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--force-device-scale-factor=1', `--user-data-dir=${prof}`, '--window-size=1520,600', `--screenshot=${out}`,
  'file:///' + path.join(__dirname, 'logo-options.html').replace(/\\/g, '/')
], { encoding: 'utf8', timeout: 60000 });
fs.rmSync(prof, { recursive: true, force: true });
console.log('logo-options.png', fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL');
