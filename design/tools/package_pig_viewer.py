"""Package self-contained offline 3D viewer HTML + render five views of final GLB."""
import base64
import functools
import http.server
import socketserver
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

OUT = Path(r'D:\Work\PIG\design\assets\pig-logo-front')
D3 = OUT / '3d'
VENDOR = Path(r'D:\Work\PIG\design\tools\vendor')


def b64_js(text: str) -> str:
    return 'data:text/javascript;base64,' + base64.b64encode(text.encode('utf-8')).decode('ascii')


three_src = (VENDOR / 'three.module.js').read_text(encoding='utf-8')
loader_src = (VENDOR / 'GLTFLoader.js').read_text(encoding='utf-8')
orbit_src = (VENDOR / 'OrbitControls.js').read_text(encoding='utf-8')
buf_src = (VENDOR / 'BufferGeometryUtils.js').read_text(encoding='utf-8')

# rewrite all relative imports to bare specifiers handled by importmap
loader_src = loader_src.replace("from './three.module.js'", "from 'three'").replace("from '../utils/BufferGeometryUtils.js'", "from 'bufutils'")
orbit_src = orbit_src.replace("from './three.module.js'", "from 'three'")
buf_src = buf_src.replace("from './three.module.js'", "from 'three'").replace("from 'three'", "from 'three'")

glb_b64 = base64.b64encode((D3 / 'pig-meme-model.glb').read_bytes()).decode('ascii')

importmap = {
    'imports': {
        'three': b64_js(three_src),
        'bufutils': b64_js(buf_src),
        'gltfloader': b64_js(loader_src),
        'orbitcontrols': b64_js(orbit_src),
    }
}
import json

viewer = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>PIG 小猪三维模型查看器</title>
<style>
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  body {{ font-family: "Microsoft YaHei", system-ui, sans-serif; height: 100vh; display: flex; flex-direction: column; background: radial-gradient(circle at 30% 20%, #5b43a8, #251a49); color: #f6f2ff; overflow: hidden; }}
  header {{ padding: 18px 28px; display: flex; justify-content: space-between; align-items: center; }}
  header h1 {{ font-size: 20px; }} header p {{ font-size: 13px; color: #d3c6f7; margin-top: 4px; }}
  .bar {{ display: flex; gap: 8px; flex-wrap: wrap; padding: 0 28px 14px; }}
  button {{ border: 1px solid rgba(255,255,255,.22); background: rgba(255,255,255,.1); color: #fff; padding: 7px 14px; border-radius: 999px; cursor: pointer; font-size: 13px; }}
  button:hover, button.active {{ background: #7c5cff; border-color: #9d85ff; }}
  #stage {{ flex: 1; margin: 0 28px 22px; border-radius: 22px; overflow: hidden; position: relative; background: #f6f2ff; }}
  #tip {{ position: absolute; bottom: 14px; left: 18px; font-size: 12px; color: #7c6aa8; pointer-events: none; }}
</style>
<script type="importmap">{json.dumps(importmap)}</script>
</head>
<body>
<header>
  <div><h1>🐷 小猪三维模型 · pig-meme-model.glb</h1><p>左键拖动旋转 · 滚轮缩放 · 右键平移 ｜ 一体平滑雕刻 + 独立亮面眼珠，5 种 PBR 材质，可在 Blender 直接编辑</p></div>
</header>
<div class="bar">
  <button data-v="front">正面</button>
  <button data-v="side">侧面</button>
  <button data-v="back">背面</button>
  <button data-v="iso" class="active">立体 45°</button>
  <button data-v="iso-back">后 45°</button>
  <button id="spin">自动旋转：关</button>
  <button data-bg="#f6f2ff">浅紫底</button>
  <button data-bg="#2b1d52">深靛底</button>
</div>
<div id="stage"><div id="tip">pig-meme-model.glb · PBR 材质 · 已内嵌，完全离线可用</div></div>
<script type="module">
import * as THREE from 'three';
import {{ GLTFLoader }} from 'gltfloader';
import {{ OrbitControls }} from 'orbitcontrols';

const stage = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({{ antialias: true, preserveDrawingBuffer: true }});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(stage.clientWidth, stage.clientHeight);
renderer.toneMapping = THREE.NoToneMapping;
stage.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#f6f2ff');

scene.add(new THREE.HemisphereLight(0xffffff, 0xffe8e2, 1.25));
scene.add(new THREE.AmbientLight(0xffffff, 1.55));
const key = new THREE.DirectionalLight(0xffffff, 1.10); key.position.set(2, 3.2, 6); scene.add(key);
const fill = new THREE.DirectionalLight(0xfff0ea, 0.6); fill.position.set(-3.5, 1.8, 4); scene.add(fill);
const rim = new THREE.DirectionalLight(0xffe8e0, 0.55); rim.position.set(0, 3, -5); scene.add(rim);

const shadowCanvas = document.createElement('canvas'); shadowCanvas.width = shadowCanvas.height = 256;
const ctx = shadowCanvas.getContext('2d');
const g = ctx.createRadialGradient(128,128,10,128,128,120);
g.addColorStop(0,'rgba(70,40,100,0.20)'); g.addColorStop(1,'rgba(70,40,100,0)');
ctx.fillStyle = g; ctx.fillRect(0,0,256,256);
const plane = new THREE.Mesh(new THREE.PlaneGeometry(3.4,3.4), new THREE.MeshBasicMaterial({{ map: new THREE.CanvasTexture(shadowCanvas), transparent: true, depthWrite: false }}));
plane.rotation.x = -Math.PI/2; plane.position.y = 0.002; scene.add(plane);

const camera = new THREE.PerspectiveCamera(32, stage.clientWidth/stage.clientHeight, 0.1, 100);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.85, 0);
controls.enableDamping = true;
controls.autoRotateSpeed = 1.8;

const views = {{
  front: [0, 0.92, 4.6], side: [4.6, 0.92, 0], back: [0, 0.92, -4.6],
  'iso': [2.6, 1.9, 3.8], 'iso-back': [2.7, 1.8, -3.8]
}};
function setView(v) {{
  const p = views[v] || views.iso;
  camera.position.set(...p); controls.target.set(0, 0.85, 0); controls.update();
}}
setView('iso');

const b64 = "{glb_b64}";
const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
new GLTFLoader().parse(bin, '', (gltf) => {{
  scene.add(gltf.scene);
  renderer.render(scene, camera);
  window.__DONE = true;
}}, (e) => console.error(e));

document.querySelectorAll('[data-v]').forEach(b => b.onclick = () => {{
  document.querySelectorAll('[data-v]').forEach(x => x.classList.remove('active'));
  b.classList.add('active'); setView(b.dataset.v);
}});
document.querySelectorAll('[data-bg]').forEach(b => b.onclick = () => {{
  scene.background = new THREE.Color(b.dataset.bg); stage.style.background = b.dataset.bg;
}});
document.getElementById('spin').onclick = (e) => {{
  controls.autoRotate = !controls.autoRotate;
  e.target.textContent = '自动旋转：' + (controls.autoRotate ? '开' : '关');
}};
window.addEventListener('resize', () => {{
  camera.aspect = stage.clientWidth/stage.clientHeight; camera.updateProjectionMatrix();
  renderer.setSize(stage.clientWidth, stage.clientHeight);
}});
function loop() {{ requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); }}
loop();
</script>
</body>
</html>
"""
(D3 / 'pig-3d-viewer.html').write_text(viewer, encoding='utf-8')
print('viewer written:', (D3 / 'pig-3d-viewer.html').stat().st_size // 1024, 'KB')

# Also render final 5 views from interactive viewer's clean canvas setup via render.html
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

Handler = functools.partial(Quiet, directory=str(D3))
socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.TCPServer(('127.0.0.1', 18931), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
chrome = r'C:\Program Files\Google\Chrome\Application\chrome.exe'
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=chrome, headless=True, args=['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox'])
    page = browser.new_page(viewport={'width': 760, 'height': 760}, device_scale_factor=1)
    for v in ['front', 'side', 'back', 'iso', 'iso-back']:
        page.goto(f'http://127.0.0.1:18931/render.html?view={v}')
        page.wait_for_function('window.__DONE === true', timeout=45000)
        page.wait_for_timeout(250)
        page.screenshot(path=str(D3 / f'render-{v}.png'))
    # verify interactive viewer loads GLB standalone too (via file://)
    page2 = browser.new_page(viewport={'width': 1200, 'height': 800})
    errs = []
    page2.on('pageerror', lambda e: errs.append(str(e)))
    page2.goto('file:///' + str(D3 / 'pig-3d-viewer.html').replace('\\', '/'))
    page2.wait_for_function('window.__DONE === true', timeout=45000)
    page2.screenshot(path=str(D3 / '_viewer_check.png'))
    print('interactive offline viewer OK, pageerrors:', errs)
    browser.close()
srv.shutdown()
