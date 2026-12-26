import * as T from 'three';
import { OrbitControls } from '../../../design/tools/vendor/OrbitControls.js';
import { GLTFLoader } from '../../../design/tools/vendor/GLTFLoader.js';
import { RoomEnvironment } from '../../../design/tools/vendor/RoomEnvironment.js';

const $ = selector => document.querySelector(selector);
const host = $('main');
const labels = {
  idle:'待机', listen:'倾听', think:'思考', happy:'开心', roll:'打滚', lie:'趴下', sleep:'睡觉', wake:'醒来',
  error:'摇头', walk:'走路', pace:'踱步', work:'工作', mem:'回忆', search:'寻找', policy:'点头', charge:'充电', run:'奔跑',
};

// Payload is outer base64 of JSON {"a": "<gzip b64 mecha>", "b": "<gzip b64 mochi>"}
function unpackPayloads() {
  const outer = Uint8Array.from(atob($('#model').textContent.trim()), c => c.charCodeAt(0));
  const map = JSON.parse(new TextDecoder().decode(outer));
  return map;
}

async function parseGlbFromB64(b64) {
  const compressed = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const data = await new Response(stream).arrayBuffer();
  return new GLTFLoader().parseAsync(data, '');
}

function prepareMaterials(root) {
  root.traverse(o => {
    if (!o.isMesh) return;
    const mat = o.material;
    if (!mat) return;
    mat.envMapIntensity = mat.name.includes('visor') ? .25 : .76;
    if (mat.name.includes('visor')) mat.roughness = .27;
  });
}

async function start() {
  const payloads = unpackPayloads();
  const renderer = new T.WebGLRenderer({alpha:true, antialias:true});
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  host.append(renderer.domElement);
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-2,2,2,-2,.05,50);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.minZoom = .5;
  controls.maxZoom = 2.8;
  controls.target.set(0,1.16,0);
  function view(degrees) {
    const angle = degrees * Math.PI / 180;
    camera.position.set(8*Math.sin(angle),degrees===90 ? 2.3 : 3.3,8*Math.cos(angle));
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    controls.update();
    document.querySelectorAll('[data-view]').forEach(btn => btn.setAttribute('aria-pressed', +btn.dataset.view===degrees));
  }
  view(35);
  controls.addEventListener('start', () => document.querySelectorAll('[data-view]').forEach(btn => btn.setAttribute('aria-pressed','false')));
  document.querySelectorAll('[data-view]').forEach(btn => btn.onclick=()=>view(+btn.dataset.view));
  const env = new T.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  scene.environment = env.fromScene(room,.055).texture;
  env.dispose();
  room.dispose();
  for (const [x,y,z,intensity,color] of [[-4,6,4,1.65,0xfff3e9],[4,3,-3,2.2,0xbbf6ff],[3,1,4,.7,0xe4ebff]]) {
    const light = new T.DirectionalLight(color,intensity);
    light.position.set(x,y,z);
    scene.add(light);
  }
  const shadow = new T.Mesh(new T.PlaneGeometry(3.2,4.4),new T.ShaderMaterial({
    transparent:true,depthWrite:false,
    vertexShader:'varying vec2 st; void main(){st=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader:'varying vec2 st; void main(){vec2 d=st-.5; gl_FragColor=vec4(.06,.18,.34,.25*exp(-22.*dot(d,d)));}'
  }));
  shadow.rotation.x=-Math.PI/2;
  shadow.position.y=-.014;
  scene.add(shadow);

  const selector=$('#clip'), seek=$('#seek'), play=$('#play'), skinSel=$('#skinSel');
  let playing=true, action, mixer, currentRoot = null, currentGltf = null, currentSkin = 'a';
  let currentClipName = 'idle';
  const gltfCache = {};

  function toggle(flag) {
    playing=flag;
    play.textContent=flag?'暂停':'播放';
  }
  function choose(name) {
    if (!currentGltf) return;
    const clip=T.AnimationClip.findByName(currentGltf.animations,name) || currentGltf.animations[0];
    if (!clip) return;
    currentClipName = clip.name;
    const next=mixer.clipAction(clip);
    if (action && action!==next) action.fadeOut(.12);
    action=next.reset().fadeIn(.12).play();
    selector.value=clip.name;
    document.querySelectorAll('[data-clip]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.clip===clip.name));
    toggle(true);
  }

  async function loadSkin(key) {
    const st = $('#status') || Object.assign(document.createElement('div'), {id:'status'});
    if (!st.parentElement) { st.textContent = '切换皮肤装配中…'; host.append(st); }
    if (!gltfCache[key]) gltfCache[key] = await parseGlbFromB64(payloads[key] || payloads.a);
    const g = gltfCache[key];
    if (currentRoot) scene.remove(currentRoot);
    if (mixer) mixer.stopAllAction();
    currentGltf = g;
    currentRoot = g.scene;
    prepareMaterials(currentRoot);
    scene.add(currentRoot);
    mixer = new T.AnimationMixer(currentRoot);
    selector.innerHTML = '';
    for(const clip of g.animations) selector.add(new Option(labels[clip.name]||clip.name, clip.name));
    const wanted = g.animations.some(c => c.name === currentClipName) ? currentClipName : 'idle';
    choose(wanted);
    currentSkin = key;
    if (st.parentElement) st.remove();
    document.documentElement.dataset.skin = key;
  }

  selector.onchange=()=>choose(selector.value);
  skinSel.onchange=async()=>{
    skinSel.disabled = true;
    try { await loadSkin(skinSel.value); } finally { skinSel.disabled = false; }
  };
  document.querySelectorAll('[data-clip]').forEach(btn=>btn.onclick=()=>choose(btn.dataset.clip));
  play.onclick=()=>toggle(!playing);
  seek.oninput=()=>{
    if (!action) return;
    toggle(false);
    action.time=+seek.value/1000*(action.getClip().duration-.00001);
    mixer.update(0);
  };
  function resize() {
    const width=host.clientWidth,height=host.clientHeight;
    if (!height || !width) return;
    const aspect=width/height;
    const h=Math.max(1.68,2.18/aspect);
    Object.assign(camera,{top:h,bottom:-h,left:-h*aspect,right:h*aspect});
    camera.updateProjectionMatrix();
    renderer.setSize(width,height,false);
  }
  new ResizeObserver(resize).observe(host);
  resize();
  await loadSkin('a');
  const clock=new T.Clock();
  renderer.setAnimationLoop(()=>{
    if (!mixer || !action) return;
    const dt=Math.min(.075,clock.getDelta());
    if (playing) mixer.update(dt);
    const duration=action.getClip().duration;
    seek.value=1000*action.time/duration;
    $('#position').textContent=action.time.toFixed(2)+' s';
    controls.update();
    renderer.render(scene,camera);
  });
}
start().catch(err=>{
  console.error(err);
  if ($('#status')) $('#status').textContent='无法载入模型，请使用支持 WebGL 2 的浏览器打开。';
});
