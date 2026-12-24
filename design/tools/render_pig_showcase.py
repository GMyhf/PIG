from pathlib import Path
from playwright.sync_api import sync_playwright

base = Path(r'D:\Work\PIG\design\assets\pig-logo-front')
html = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { width: 1600px; height: 1420px; overflow: hidden; padding: 32px 38px;
    font-family: "Microsoft YaHei", "PingFang SC", sans-serif; color: #f7f3ff;
    background: radial-gradient(1100px 700px at 15% 0%, #3f2c7a 0%, #261b49 50%, #1b1334 100%); }
  h1 { font-size: 30px; font-weight: 800; }
  h1 em { color: #ffb9a8; font-style: normal; }
  .sub { font-size: 14px; color: #cbbef2; margin-top: 6px; }
  .row { display: grid; gap: 22px; margin-top: 20px; }
  .r1 { grid-template-columns: 1.15fr 1fr 0.85fr; }
  .card { background: rgba(255,255,255,.07); border: 1px solid rgba(255,255,255,.14); border-radius: 22px; padding: 20px 24px; }
  .card h2 { font-size: 19px; font-weight: 700; margin-bottom: 4px; }
  .card .note { font-size: 13px; color: #cbbef2; line-height: 1.55; }
  .logo-main { display: flex; align-items: center; gap: 24px; margin-top: 12px; }
  .logo-big { width: 200px; height: 200px; border-radius: 44px; background: linear-gradient(145deg,#f6f1ff,#e4d9ff); display: flex; align-items: center; justify-content: center; }
  .logo-big img { width: 168px; height: 168px; object-fit: contain; }
  .logo-dark { width: 96px; height: 96px; border-radius: 22px; background: #2b1c50; display: flex; align-items: center; justify-content: center; }
  .logo-dark img { width: 80px; height: 80px; object-fit: contain; }
  .sz-row { display: flex; align-items: center; gap: 12px; margin-top: 12px; }
  .mini-alt { display: flex; gap: 18px; margin-top: 12px; }
  .alt-box { flex: 1; background: rgba(255,255,255,.06); border-radius: 16px; padding: 12px; text-align: center; }
  .alt-box img { width: 138px; height: 138px; object-fit: contain; }
  .alt-box div { font-size: 13px; font-weight: 600; margin-top: 4px; }
  ul { list-style: none; margin-top: 12px; }
  li { font-size: 13.5px; color: #e4dbff; line-height: 1.8; padding-left: 14px; position: relative; }
  li::before { content: '•'; position: absolute; left: 0; color: #ffb9a8; }
  .tv-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; margin-top: 10px; }
  .tv-item { background: linear-gradient(180deg, rgba(246,242,255,.97), rgba(228,217,255,.95)); border-radius: 18px; text-align: center; padding: 8px 8px 12px; }
  .tv-item img { width: 300px; height: 300px; object-fit: contain; }
  .tv-tag { font-size: 14px; font-weight: 700; color: #4b2e83; }
  .m3-row { display: grid; grid-template-columns: repeat(5, 1fr); gap: 16px; margin-top: 10px; }
  .m3-item { border-radius: 16px; overflow: hidden; background: #f6f2ff; text-align: center; }
  .m3-item img { width: 100%; height: 228px; object-fit: cover; display: block; }
  .m3-tag { font-size: 13px; font-weight: 700; color: #4b2e83; padding: 7px 0 9px; }
  .pill { display: inline-block; background: rgba(124,92,255,.28); border: 1px solid rgba(164,140,255,.4); color: #ece6ff; font-size: 12.5px; border-radius: 999px; padding: 4px 12px; margin: 10px 6px 0 0; }
</style>
</head>
<body>
  <div>
    <h1>🐷 提取「猪降临」小猪本体 → <em>正面抽象 Logo · 三视图 · 三维模型</em></h1>
    <div class="sub">已剥离天使光环、幕布与文字包装，只保留小猪本身（奶油粉橘肤 · 椭圆粉鼻双鼻孔 · 小黑豆眼 · 小圆耳）</div>
  </div>

  <div class="row r1">
    <div class="card">
      <h2>① 正面抽象 Logo（主标 L1 · 纯扁平色块）</h2>
      <div class="logo-main">
        <div class="logo-big"><img src="clean/L1-flat-color-transparent.png"></div>
        <div>
          <div class="logo-dark"><img src="clean/L1-flat-color-transparent.png"></div>
          <div class="sz-row">
            <img src="clean/L1-flat-color-64.png" width="32" height="32">
            <img src="clean/L1-flat-color-64.png" width="24" height="24">
            <img src="clean/L1-flat-color-32.png" width="20" height="20">
            <span class="note">小尺寸清晰</span>
          </div>
        </div>
      </div>
      <div style="margin-top:12px;">
        <span class="pill">透明 PNG 1024~32</span><span class="pill">Windows pig-logo.ico</span>
      </div>
    </div>

    <div class="card">
      <h2>备选 Logo 风格（均已出透明底）</h2>
      <div class="mini-alt">
        <div class="alt-box">
          <img src="clean/L2-soft-3d-logo-transparent.png">
          <div>L2 · 软胶圆润质感</div>
        </div>
        <div class="alt-box">
          <img src="clean/L3-line-badge-transparent.png">
          <div>L3 · 深紫线描徽章</div>
        </div>
      </div>
      <div class="note" style="margin-top:10px;">L2 的三维质感直接用作下方 3D 模型的材质参考；L3 适合文档页眉/单色徽章场景。</div>
    </div>

    <div class="card">
      <h2>抽象化要点</h2>
      <ul>
        <li>严格正面左右对称，正脸圆胖下颌弧线干净</li>
        <li>只保留 4 个核心识别特征：圆胖脸廓、粉椭圆鼻、两颗豆眼、两侧圆耳</li>
        <li>L1 无渐变无描边纯 4 色块，缩到托盘 20px 仍一眼是猪</li>
        <li>光环与幕布没有丢：可留作启动/上线动效或贴纸，不占主 Logo</li>
      </ul>
    </div>
  </div>

  <div class="row r2">
    <div class="card">
      <h2>② 全身标准三视图（正前 / 正侧 / 正后，同比例、同脚底线）</h2>
      <div class="tv-row">
        <div class="tv-item"><img src="three-view-sprites/pig-front-view.png"><div class="tv-tag">正面 Front</div></div>
        <div class="tv-item"><img src="three-view-sprites/pig-side-view.png"><div class="tv-tag">侧面 Side（头朝左）</div></div>
        <div class="tv-item"><img src="three-view-sprites/pig-back-view.png"><div class="tv-tag">背面 Back（卷尾巴）</div></div>
      </div>
    </div>
  </div>

  <div class="row r3">
    <div class="card">
      <h2>③ 三维模型 pig-meme-model.glb（按三视图比例建模，下面为 GLB 实际渲染图）</h2>
      <div class="m3-row">
        <div class="m3-item"><img src="3d/render-front.png"><div class="m3-tag">正面</div></div>
        <div class="m3-item"><img src="3d/render-side.png"><div class="m3-tag">侧面</div></div>
        <div class="m3-item"><img src="3d/render-back.png"><div class="m3-tag">背面</div></div>
        <div class="m3-item"><img src="3d/render-iso.png"><div class="m3-tag">立体 45°</div></div>
        <div class="m3-item"><img src="3d/render-iso-back.png"><div class="m3-tag">后 45°</div></div>
      </div>
      <div>
        <span class="pill">标准二进制 glTF 2.0（.glb）约 2.19 MB</span>
        <span class="pill">17 个独立命名部件 · 可在 Blender 单独改色</span>
        <span class="pill">PBR 材质 · Y 轴向上 · 正面朝 +Z</span>
        <span class="pill">离线可交互查看器 pig-3d-viewer.html（已内嵌模型）</span>
      </div>
    </div>
  </div>
</body>
</html>
"""
html_path = base / 'pig-logo-3d-showcase.html'
html_path.write_text(html, encoding='utf-8')

chrome = r'C:\Program Files\Google\Chrome\Application\chrome.exe'
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=chrome, headless=True, args=['--allow-file-access-from-files'])
    page = browser.new_page(viewport={'width': 1600, 'height': 1420}, device_scale_factor=1)
    page.goto(html_path.as_uri())
    page.wait_for_timeout(600)
    page.screenshot(path=str(base / 'pig-logo-3d-showcase.png'))
    browser.close()
print('board saved', (base / 'pig-logo-3d-showcase.png').stat().st_size)
