import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 1. High-precision showcase board using REAL cutout PNGs
const showcaseHtml = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1600px;height:1250px;overflow:hidden;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:repeating-linear-gradient(0deg,#F4F3FC 0,#F4F3FC 1px,#EAE8F7 1px,#EAE8F7 2px);color:#25264A;padding:24px 30px}
.top{height:104px;background:#fff;border-radius:18px;border:1px solid #E3DFF8;padding:14px 22px;display:flex;align-items:center;gap:18px;box-shadow:0 8px 20px rgba(80,60,160,0.06);margin-bottom:18px}
.top img{width:104px;height:92px;object-fit:contain}
.word{font-size:48px;font-weight:900;font-style:italic;color:#25284E;letter-spacing:0.02em;line-height:1}
.sub{font-size:13px;color:#5F5A8E;font-weight:600;margin-top:5px}
.badge{margin-left:auto;background:#EEEAFF;color:#6A53D8;font-weight:700;font-size:12.5px;padding:8px 14px;border-radius:12px}
.layout{display:grid;grid-template-columns:1.05fr 1fr;gap:20px;height:1040px}

/* Left: Real desktop scene */
.desk-card{background:#fff;border-radius:20px;border:1px solid #E3DFF8;overflow:hidden;box-shadow:0 12px 28px rgba(70,50,150,0.10);display:flex;flex-direction:column}
.card-h{padding:13px 20px;border-bottom:1px solid #ECE8FA;font-size:14px;font-weight:700;display:flex;justify-content:space-between;align-items:center}
.card-h span{font-size:11.5px;color:#7A74A8;font-weight:500}
.desk{flex:1;position:relative;overflow:hidden;background:
  repeating-linear-gradient(0deg,rgba(255,255,255,0.20) 0,rgba(255,255,255,0.20) 1px,transparent 1px,transparent 4px),
  radial-gradient(circle at 20% 15%, #E9DFFF 0%, transparent 50%),
  radial-gradient(circle at 85% 80%, #D9E6FF 0%, transparent 55%),
  linear-gradient(135deg,#DCD4FF 0%,#EAE6FF 48%,#CFDCF8 100%)}
.wm{position:absolute;left:28px;top:22px;font-size:12px;color:#6E64A8;font-weight:600;opacity:.75}

/* Dark indigo float window (matching ref style) */
.fwin{position:absolute;left:38px;top:150px;width:600px;height:466px;background:linear-gradient(145deg,#25284E 0%,#353A6E 100%);border:1px solid rgba(172,175,255,0.45);border-radius:22px;box-shadow:0 26px 50px -14px rgba(32,25,90,0.45),0 0 0 5px rgba(139,124,246,0.08);color:#F5F3FF;padding:20px 24px}
.peek-boy{position:absolute;right:28px;top:-92px;width:250px;height:126px;display:flex;align-items:flex-end;justify-content:center;pointer-events:none}
.peek-boy img{max-width:100%;max-height:132px;object-fit:contain;filter:drop-shadow(0 4px 8px rgba(20,16,50,0.25))}
.fw-top{display:flex;align-items:center;gap:12px}
.fw-top img{width:52px;height:46px;object-fit:contain}
.fw-title{font-size:28px;font-weight:900;font-style:italic;letter-spacing:0.03em;line-height:1}
.fw-status{font-size:12px;color:#C5C8EC;margin-top:5px;display:flex;align-items:center;gap:6px}
.gdot{width:8px;height:8px;background:#4ADE80;border-radius:50%;box-shadow:0 0 8px rgba(74,222,128,0.7)}
.fw-btns{margin-left:auto;display:flex;gap:10px;align-self:flex-start}
.cbtn{width:32px;height:32px;border-radius:50%;background:rgba(255,255,255,0.09);display:flex;align-items:center;justify-content:center;color:#DFE0FF;font-size:16px}
.chat-user{align-self:flex-end;margin:18px 0 12px auto;max-width:76%;background:linear-gradient(135deg,#8B7CF6,#B794F6);padding:10px 15px;border-radius:16px 16px 4px 16px;font-size:13.5px;line-height:1.5}
.chat-ai{background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.09);border-radius:16px 16px 16px 4px;padding:12px 15px;font-size:13px;line-height:1.6;color:#EEEDFF;max-width:90%}
.mini-chips{display:flex;gap:8px;margin-top:9px;flex-wrap:wrap}
.mchip{background:rgba(139,124,246,0.24);border:1px solid rgba(165,150,255,0.3);padding:4px 10px;border-radius:9px;font-size:11.5px;color:#DDD6FF}
.mchip.green{background:rgba(74,222,128,0.14);border-color:rgba(74,222,128,0.25);color:#B8F7D0}
.fw-input{position:absolute;left:24px;right:24px;bottom:20px;background:rgba(18,20,45,0.45);border:1px solid rgba(170,175,255,0.22);border-radius:14px;padding:9px 10px 9px 16px;display:flex;align-items:center}
.fw-input span{color:#A4A7DB;font-size:13px;flex:1}
.send{background:linear-gradient(135deg,#8B7CF6,#B794F6);padding:8px 18px;border-radius:10px;font-size:12.5px;font-weight:700;color:#fff}

/* Light lavender mini notification float */
.lfloat{position:absolute;left:72px;top:644px;width:380px;background:rgba(252,251,255,0.96);border:1px solid #DCD4FF;border-radius:18px;box-shadow:0 16px 34px -10px rgba(70,50,160,0.22);padding:14px 16px;color:#2D2A52}
.lf-head{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#5B4BC4}
.lf-item{display:flex;align-items:center;gap:10px;margin-top:10px;background:#F4F1FF;border-radius:12px;padding:9px 11px;font-size:12.5px;font-weight:600}
.lf-tag{font-size:10.5px;background:#E4DCFF;color:#6347D9;padding:2px 6px;border-radius:6px}
.qinput{position:absolute;left:72px;bottom:34px;width:380px;background:rgba(252,251,255,0.96);border:1px solid #DCD4FF;border-radius:14px;box-shadow:0 12px 26px rgba(70,50,160,0.16);padding:11px 14px;display:flex;align-items:center;gap:10px;font-size:12.5px;color:#8A82B8} .qinput b{margin-left:auto;font-size:10.5px;background:#EFEAFF;color:#6A53D8;padding:3px 7px;border-radius:5px} .qcrown{position:absolute;left:466px;bottom:26px;width:86px;height:86px;object-fit:contain;filter:drop-shadow(0 8px 10px rgba(50,35,120,0.18))}
.lmoji{position:absolute;right:12px;top:-44px;width:68px;height:60px;object-fit:contain}

/* Desktop resident pets showcase */
.pet-zone{position:absolute;right:26px;top:644px;width:260px;height:260px;display:flex;flex-direction:column;align-items:center}
.pet-float{width:196px;height:200px;object-fit:contain;animation:bob 3.2s ease-in-out infinite;filter:drop-shadow(0 18px 18px rgba(50,35,120,0.22))}
@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-8px)}}
.pet-tag{font-size:11.5px;font-weight:700;color:#4B3FB8;background:rgba(255,255,255,0.88);padding:4px 12px;border-radius:12px;margin-top:-4px;box-shadow:0 4px 12px rgba(70,50,150,0.12)}

/* Right: Real extracted asset library grid */
.lib-card{background:#fff;border-radius:20px;border:1px solid #E3DFF8;overflow:hidden;box-shadow:0 12px 28px rgba(70,50,150,0.10);display:flex;flex-direction:column}
.lib-body{padding:12px 16px 16px;display:flex;flex-direction:column;gap:10px;flex:1;overflow:hidden}
.sec-t{font-size:12px;font-weight:700;color:#6357B8;padding:2px 2px 0}
.grid6{display:grid;grid-template-columns:repeat(6,1fr);gap:7px}
.grid5{display:grid;grid-template-columns:repeat(5,1fr);gap:7px}
.gcell{background:#F7F5FF;border:1px solid #ECE7FC;border-radius:10px;height:104px;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:4px 2px}
.gcell img{max-width:88%;max-height:78px;object-fit:contain}
.gcell span{font-size:10px;color:#6E6798;margin-top:3px;font-weight:600}
.gcell.tall{height:128px}
.gcell.tall img{max-height:102px}
.lib-foot{margin-top:auto;background:#F4F1FF;border-radius:10px;padding:8px 12px;font-size:11.5px;color:#574E8F;line-height:1.5}
</style></head><body>
<div class="top">
  <img src="pig-sprites/logo_pig1.png">
  <div><div class="word">PIG</div><div class="sub">Personal Intelligence Grid · 双搭档 IP 视觉设定（原画拆件版）</div></div>
  <span class="badge">30 个透明底原画素材 · 零手绘几何替代</span>
</div>

<div class="layout">
  <div class="desk-card">
    <div class="card-h"><span>桌面实机效果预览（深靛悬浮窗 + 浅色小通知 + 常驻猪球）</span><span>所有角色均为原画抠图</span></div>
    <div class="desk">
      <div class="wm">DESKTOP PREVIEW · 紫蓝柔光 + 细条纹桌面</div>

      <div class="fwin">
        <div class="peek-boy"><img src="pig-sprites/boy_table.png"></div>
        <div class="fw-top">
          <img src="pig-sprites/logo_pig1.png">
          <div><div class="fw-title">PIG</div><div class="fw-status"><span class="gdot"></span>运行中 · 轻松陪伴</div></div>
          <div class="fw-btns"><div class="cbtn">−</div><div class="cbtn">×</div></div>
        </div>
        <div class="chat-user">今天下午想听一场冷原子的讲座，顺便看看脑子里的题～</div>
        <div class="chat-ai">
          找到 <b style="color:#C8B8FF">3 场冷原子讲座</b>啦！周四 16:00 那场和你的笔记主题最接近，我已经按你的日程排好提醒了。局域网的 3 台电脑都在线，要算参数随时说！
          <div class="mini-chips"><span class="mchip">周四 16:00 · 冷原子</span><span class="mchip green">局域网 3 节点可用</span><span class="mchip">已同步 12 条笔记</span></div>
        </div>
        <div class="fw-input"><span>和 PIG 说点什么…</span><div class="send">发送</div></div>
      </div>

      <div class="lfloat">
        <img class="lmoji" src="pig-sprites/mochi3.png">
        <div class="lf-head">● 今日提醒 · 浅色主题浮窗</div>
        <div class="lf-item"><span class="lf-tag">16:00</span><span>超冷原子量子简并讲座</span><span style="margin-left:auto;color:#7B72D8">投到平板 →</span></div>
        <div class="lf-item"><span class="lf-tag" style="background:#FCE1F0;color:#C84B88">群摘要</span><span>竞赛群改到周日讨论</span></div>
      </div>

      <div class="qinput"><span style="color:#7B62E8;font-weight:700">PIG</span><span>快速问一句…</span><b>Alt Space</b></div><img class="qcrown" src="pig-sprites/mochi4.png">
      <div class="pet-zone">
        <img class="pet-float" src="pig-sprites/mecha_front.png">
        <div class="pet-tag">常驻桌面猪球 Pet（原画实体）</div>
      </div>
    </div>
  </div>

  <div class="lib-card">
    <div class="card-h"><span>已拆好的 30 个高清原画透明素材（节选展示）</span><span>存于 design/assets/pig-sprites/</span></div>
    <div class="lib-body">
      <div class="sec-t">少年 · 6 种表情头像（原画抠图）</div>
      <div class="grid6">
        ${[['exp1','开心'],['exp2','疑惑'],['exp3','惊讶'],['exp4','困倦'],['exp5','生气'],['exp6','闪亮']].map(e=>`<div class="gcell"><img src="pig-sprites/${e[0]}.png"><span>${e[1]}</span></div>`).join('')}
      </div>
      <div class="sec-t">少年 · 动作立绘与 Logo</div>
      <div class="grid5">
        <div class="gcell tall"><img src="pig-sprites/boy_front.png"><span>标准站姿</span></div>
        <div class="gcell tall"><img src="pig-sprites/boy_hug.png"><span>抱小猪</span></div>
        <div class="gcell tall"><img src="pig-sprites/boy_cheer.png"><span>开心举手</span></div>
        <div class="gcell tall"><img src="pig-sprites/boy_run.png"><span>奔跑</span></div>
        <div class="gcell tall"><img src="pig-sprites/logo_pig1.png" style="max-height:90px"><span>白猪头 Logo</span></div>
      </div>
      <div class="sec-t">猪球 · 多姿态原画素材</div>
      <div class="grid5">
        <div class="gcell tall"><img src="pig-sprites/mecha_front.png"><span>机甲正视</span></div>
        <div class="gcell tall"><img src="pig-sprites/mecha_sleep.png"><span>趴睡 Zzz</span></div>
        <div class="gcell tall"><img src="pig-sprites/mecha_hug.png"><span>抱爱心</span></div>
        <div class="gcell tall"><img src="pig-sprites/mecha_walk.png"><span>迈步走动</span></div>
        <div class="gcell tall"><img src="pig-sprites/mecha_side.png"><span>侧面耳麦</span></div>
      </div>
      <div class="sec-t">白糯米小团猪 · 4 种软萌形态</div>
      <div class="grid5" style="grid-template-columns:repeat(4,1fr)">
        <div class="gcell"><img src="pig-sprites/mochi1.png"><span>团子一</span></div>
        <div class="gcell"><img src="pig-sprites/mochi2.png"><span>趴趴融化</span></div>
        <div class="gcell"><img src="pig-sprites/mochi3.png"><span>小爱心</span></div>
        <div class="gcell"><img src="pig-sprites/mochi4.png"><span>小皇冠</span></div>
      </div>
      <div class="lib-foot">技术路线：高清原画 → Python OpenCV 描边漫水 / U2-Net 神经网络双路互备抠图（30 张约 15 秒）→ 透明底 PNG 精灵库 → HTML/原生窗口骨骼位移动画（呼吸、浮动、换表情、趴窗）。</div>
    </div>
  </div>
</div>
</body></html>`;

fs.writeFileSync(path.join(__dirname, 'ip-showcase-board.html'), showcaseHtml, 'utf8');

// 2. Live Pet interactive preview using real original-art cutout PNGs
const liveHtml = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>PIG 原画桌宠实机预览</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#ECE9FA;color:#25264A;min-height:100vh;padding:18px 22px}
.top{display:flex;align-items:center;gap:12px;margin-bottom:14px}
.top img{width:44px;height:40px;object-fit:contain}
.top h1{font-size:20px}
.top p{font-size:12.5px;color:#6A639B}
.layout{display:grid;grid-template-columns:1fr 420px;gap:20px}
.stage{height:740px;border-radius:22px;position:relative;overflow:hidden;border:1px solid #D6CEFA;
  background:repeating-linear-gradient(0deg,rgba(255,255,255,0.18) 0,rgba(255,255,255,0.18) 1px,transparent 1px,transparent 4px),
  radial-gradient(circle at 20% 20%, #EDE4FF 0%, transparent 50%),radial-gradient(circle at 80% 80%, #D3E0FF 0%, transparent 55%),linear-gradient(135deg,#DED6FF,#E7E4FF,#D4E2FB)}
.fwin{position:absolute;left:42px;top:180px;width:560px;height:350px;background:linear-gradient(145deg,#25284E,#353A6E);border:1px solid rgba(172,175,255,0.45);border-radius:20px;box-shadow:0 24px 48px -14px rgba(32,25,90,0.42);color:#F5F3FF;padding:20px 22px;z-index:2}
.peek{position:absolute;right:26px;top:-104px;width:250px;height:126px;display:flex;align-items:flex-end;justify-content:center;z-index:3;pointer-events:none}
.peek img{max-height:132px;max-width:100%;object-fit:contain;filter:drop-shadow(0 4px 8px rgba(20,16,50,0.2))}
.fh{display:flex;align-items:center;gap:10px}.fh img{width:46px;height:42px;object-fit:contain}
.ti{font-size:26px;font-weight:900;font-style:italic}.st{font-size:11.5px;color:#BFC2EA;margin-top:3px}
.msg{margin-top:18px;background:rgba(255,255,255,0.08);border-radius:14px;padding:12px 14px;font-size:13px;line-height:1.6}
.inp{position:absolute;left:22px;right:22px;bottom:18px;background:rgba(18,20,45,0.45);border-radius:12px;padding:9px 12px;color:#A4A7DB;font-size:12.5px;display:flex;justify-content:space-between}
.inp b{background:linear-gradient(135deg,#8B7CF6,#B794F6);color:#fff;padding:4px 14px;border-radius:8px;font-size:12px}
.pet{position:absolute;left:420px;top:440px;width:220px;height:240px;z-index:4;cursor:grab;user-select:none;display:flex;align-items:center;justify-content:center}
.pet img{max-width:100%;max-height:100%;object-fit:contain;animation:bob 3s ease-in-out infinite;filter:drop-shadow(0 16px 18px rgba(40,25,100,0.22));pointer-events:none;transition:opacity .15s}
@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-7px)}}
.side{background:#fff;border-radius:18px;padding:18px;border:1px solid #E3DFF8;box-shadow:0 10px 24px rgba(70,50,150,0.08)}
.side h2{font-size:16px;margin-bottom:4px}.side p{font-size:12px;color:#6E679A;margin-bottom:14px;line-height:1.5}
.btns{display:grid;grid-template-columns:1fr 1fr;gap:8px}
button{padding:10px 10px;border:1px solid #DAD3FA;background:#F7F5FF;border-radius:10px;font-size:12.5px;font-weight:600;color:#4D43B0;cursor:pointer}
button.on{background:#8B7CF6;color:#fff;border-color:#8B7CF6}
.note{margin-top:16px;background:#F5F3FF;border-radius:12px;padding:12px;font-size:12px;color:#58528A;line-height:1.6}
</style></head><body>
<div class="top"><img src="pig-sprites/logo_pig1.png"><div><h1>PIG 原画级桌面宠物与悬浮窗实机预览</h1><p>所有角色都是从你选的原画里抠出的高清透明 PNG，不再有任何手绘几何假角色。</p></div></div>
<div class="layout">
  <div class="stage" id="stage">
    <div class="fwin">
      <div class="fh"><img src="pig-sprites/logo_pig1.png"><div><div class="ti">PIG</div><div class="st">● 运行中 · 轻松陪伴</div></div></div>
      <div class="msg" id="winMsg">我在呢！猪球已经在桌面上待命，有什么想查的讲座或想算的题都可以直接说～</div>
      <div class="inp"><span>输入消息…</span><b>发送</b></div>
    </div>
    <div class="peek" id="peek"><img src="pig-sprites/boy_table.png" id="peekImg"></div>
    <div class="pet" id="pet"><img src="pig-sprites/mecha_front.png" id="petImg"></div>
  </div>
  <div class="side">
    <h2>点击切换原画动作与表情</h2>
    <p>拖动桌面上的角色可以自由移动位置；点下面按钮切换真实抠图动作帧（模拟 Shimeji 桌宠序列帧原理）。</p>
    <div class="btns" id="btns">
      <button class="on" data-p="mecha_front.png" data-m="我在呢！猪球已经在桌面上待命。">猪球 · 标准待机</button>
      <button data-p="mecha_hug.png" data-m="抱紧爱心！这个方案就这么定啦。">猪球 · 抱爱心</button>
      <button data-p="mecha_sleep.png" data-m="呼噜…模型端点睡着了吗？本地功能还醒着哦。">猪球 · 趴睡挂起</button>
      <button data-p="mecha_walk.png" data-m="哒哒哒——我去把任务派给空闲电脑！">猪球 · 迈步走动</button>
      <button data-p="mecha_table.png" data-m="（趴在桌边看着你）要我帮忙吗？">猪球 · 趴桌探头</button>
      <button data-p="mochi4.png" data-m="戴上小皇冠，今天也是最棒的小猪！">白糯米猪 · 皇冠</button>
      <button data-p="mochi2.png" data-m="融化成一滩小猪…让我再躺五分钟。">白糯米猪 · 趴趴</button>
      <button data-p="boy_run.png" data-m="（少年模式）任务我来跑，马上给你结果！">少年 · 奔跑执行</button>
      <button data-p="boy_cheer.png" data-m="搞定啦！快来看看结果吧！" data-pk="exp6">少年 · 欢呼完成</button>
      <button data-p="boy_love.png" data-m="抱着小猪球一起等你提问～" data-pk="exp1">少年 · 抱猪卖萌</button>
    </div>
    <div class="note">
      <b>后续真正落地成桌面软件 Pet 的路线：</b><br>
      ① 若继续扩充新动作/表情：你用出原图的工具按设定图出“同角色新姿势”（最好纯色底或浅底单张，一张一个动作），我这边用已跑通的 Python 脚本 15 秒批量拆成透明 PNG；<br>
      ② 桌面透明置顶窗口（Windows 原生分层窗口 / Electron 透明窗）直接播放这套原画帧 + 呼吸浮动 + 鼠标交互，笔触 100% 保留原画；<br>
      ③ 若以后想要更顺滑的骨骼形变（头发飘、头转动），也可以用原画分层 PSD 走 Live2D。
    </div>
  </div>
</div>
<script>
const pet=document.getElementById('pet'), stage=document.getElementById('stage'), petImg=document.getElementById('petImg'), winMsg=document.getElementById('winMsg'), peekImg=document.getElementById('peekImg');
document.querySelectorAll('#btns button').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('#btns button').forEach(x=>x.classList.remove('on')); b.classList.add('on');
  petImg.src='pig-sprites/'+b.dataset.p; winMsg.textContent=b.dataset.m;
  peekImg.src=b.dataset.pk ? ('pig-sprites/'+b.dataset.pk+'.png') : 'pig-sprites/boy_table.png';
});
let drag=false,ox=0,oy=0;
pet.addEventListener('pointerdown',e=>{drag=true;ox=e.clientX-pet.offsetLeft;oy=e.clientY-pet.offsetTop;pet.setPointerCapture(e.pointerId);pet.style.cursor='grabbing';});
pet.addEventListener('pointermove',e=>{if(!drag)return;const x=Math.max(0,Math.min(stage.clientWidth-120,e.clientX-ox)),y=Math.max(0,Math.min(stage.clientHeight-120,e.clientY-oy));pet.style.left=x+'px';pet.style.top=y+'px';});
pet.addEventListener('pointerup',()=>{drag=false;pet.style.cursor='grab';});
</script></body></html>`;
fs.writeFileSync(path.join(__dirname, 'pet-live.html'), liveHtml, 'utf8');

const browser = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(p => fs.existsSync(p));
const out = path.join(__dirname, 'ip-showcase-board.png');
const prof = path.join(__dirname, '.tmp-show');
const r = spawnSync(browser, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--force-device-scale-factor=1', `--user-data-dir=${prof}`, '--window-size=1600,1250', `--screenshot=${out}`,
  'file:///' + path.join(__dirname, 'ip-showcase-board.html').replace(/\\/g, '/')
], { encoding: 'utf8', timeout: 60000 });
fs.rmSync(prof, { recursive: true, force: true });
console.log('Showcase PNG:', fs.existsSync(out) ? Math.round(fs.statSync(out).size / 1024) + 'KB' : 'FAIL ' + r.stderr?.slice(0, 200));
