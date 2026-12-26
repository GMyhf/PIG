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

async function start() {
  const compressed = Uint8Array.from(atob($('#model').textContent.trim()), c => c.charCodeAt(0));
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const data = await new Response(stream).arrayBuffer();
  const gltf = await new GLTFLoader().parseAsync(data, '');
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
  gltf.scene.traverse(o=>{
    if (!o.isMesh) return;
    const mat=o.material;
    mat.envMapIntensity = mat.name.includes('visor') ? .25 : .76;
    if (mat.name.includes('visor')) mat.roughness=.27;
  });
  scene.add(gltf.scene);
  const shadow = new T.Mesh(new T.PlaneGeometry(3.2,4.4),new T.ShaderMaterial({
    transparent:true,depthWrite:false,
    vertexShader:'varying vec2 st; void main(){st=uv;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
    fragmentShader:'varying vec2 st; void main(){vec2 d=st-.5; gl_FragColor=vec4(.06,.18,.34,.25*exp(-22.*dot(d,d)));}'
  }));
  shadow.rotation.x=-Math.PI/2;
  shadow.position.y=-.014;
  scene.add(shadow);

  const mixer = new T.AnimationMixer(gltf.scene);
  const selector=$('#clip'), seek=$('#seek'), play=$('#play');
  let playing=true,action;
  function toggle(flag) {
    playing=flag;
    play.textContent=flag?'暂停':'播放';
  }
  function choose(name) {
    const clip=T.AnimationClip.findByName(gltf.animations,name);
    const next=mixer.clipAction(clip);
    if (action && action!==next) action.fadeOut(.12);
    action=next.reset().fadeIn(.12).play();
    selector.value=name;
    document.querySelectorAll('[data-clip]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.clip===name));
    toggle(true);
  }
  for(const clip of gltf.animations) selector.add(new Option(labels[clip.name]||clip.name,clip.name));
  choose('idle');
  selector.onchange=()=>choose(selector.value);
  document.querySelectorAll('[data-clip]').forEach(btn=>btn.onclick=()=>choose(btn.dataset.clip));
  play.onclick=()=>toggle(!playing);
  seek.oninput=()=>{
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
  $('#status').remove();
  const clock=new T.Clock();
  renderer.setAnimationLoop(()=>{
    const dt=Math.min(.075,clock.getDelta());
    if (playing) mixer.update(dt);
    const duration=action.getClip().duration;
    seek.value=1000*action.time/duration;
    $('#position').textContent=(Math.floor(action.time*24)+1)+' / '+Math.round(duration*24)+' 帧';
    controls.update();
    renderer.render(scene,camera);
  });
}
start().catch(err=>{
  console.error(err);
  if ($('#status')) $('#status').textContent='无法载入模型，请使用支持 WebGL 2 的浏览器打开。';
});
