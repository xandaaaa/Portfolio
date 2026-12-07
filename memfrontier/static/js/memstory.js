// MemFrontier story demo: a guided replay of a recorded run in three beats.
//   1 Explore: the robot navigates to its first goal; the home stays dark where it has not been.
//   2 Ask:     a new request is answered from memory, either a keyframe (seen) or a frontier (not seen).
//   3 Check:   (only with { check: true }) the unexplored rooms are revealed, with the object's annotated position.
// Fully static: reads static/demo/ written by scripts/web_demo/export_run.py.
//   createStory(rootElement, { base: 'static/demo', runs: ['<id>', ...], run: '<id>', autoplay: true })
import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import { GLTFLoader } from './vendor/GLTFLoader.js';

const COL = { blue: 0x6ac6da, amber: 0xeace68, green: 0x35e07a, pink: 0xff3c3c, violet: 0xff3c3c, grey: 0x5d6878 };   // pink / violet = keyframe hit / chosen frontiers: both the viser hit red
const CSS = { blue: '#6ac6da', amber: '#eace68', green: '#35e07a', pink: '#ff3c3c', violet: '#ff3c3c', grey: '#5d6878' };
const FOG_RADIUS = 0.6;       // metres always revealed around the robot itself
const SEE_FOV = 79 * Math.PI / 180;   // camera horizontal field of view
const SEE_RANGE = 5.5;        // metres: how far a view counts as "seen"
const SEE_RAYS = 72;          // sight lines per view
const STEP_SECONDS = 0.12;    // playback time per navigation step
const CAM_HEIGHT = 0.88;      // robot camera above the floor (m); a run can override it (cam_height)

const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const quat = (wxyz) => new THREE.Quaternion(wxyz[1], wxyz[2], wxyz[3], wxyz[0]);
const vec = (p) => new THREE.Vector3(p[0], p[1], p[2]);
const place = (d) => (d || '').replace(/^unexplored\s+/i, '') || 'area';
const article = (w) => (/^[aeiou]/i.test(w) ? 'an' : 'a');
const pct = (v) => `${Math.round(v * 100)}%`;
const pad4 = (i) => String(i).padStart(4, '0');

// Screen-space text tag (constant size on screen).
function makeTag(text, bg, badge) {
  const cv = document.createElement('canvas');
  const x = cv.getContext('2d');
  const font = '600 30px "Noto Sans", system-ui, sans-serif';
  x.font = font;
  const bw = badge ? 46 : 0;
  const h = 52, w = (!text && badge) ? h : Math.ceil(x.measureText(text).width) + 34 + bw;   // badge only: a round tag
  cv.width = w; cv.height = h;
  x.font = font;
  x.fillStyle = 'rgba(13,18,26,.92)';
  x.beginPath(); x.roundRect(0, 0, w, h, 26); x.fill();
  x.lineWidth = 3; x.strokeStyle = bg; x.beginPath(); x.roundRect(1.5, 1.5, w - 3, h - 3, 25); x.stroke();
  if (badge) {
    x.fillStyle = bg; x.beginPath(); x.arc(26, 26, 19, 0, Math.PI * 2); x.fill();
    x.fillStyle = '#fff'; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(badge, 26, 28);
  }
  x.fillStyle = '#fff'; x.textAlign = 'left'; x.textBaseline = 'middle';
  x.fillText(text, 17 + bw, 28);
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, sizeAttenuation: false }));
  const k = 0.034;
  s.scale.set(k * w / h, k, 1);
  s.center.set(0.5, 0);
  s.renderOrder = 20;
  return s;
}

// WebGL draws lines one pixel wide whatever linewidth says, so frustum edges are thin prisms instead.
// `pts` is a flat list of segment endpoints (x,y,z, x,y,z, ...), `r` the edge radius in metres.
function edgeTubes(pts, r) {
  const pos = [], idx = [], N = 6, a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3(), u = new THREE.Vector3(), v = new THREE.Vector3();
  for (let i = 0; i < pts.length; i += 6) {
    a.set(pts[i], pts[i + 1], pts[i + 2]); b.set(pts[i + 3], pts[i + 4], pts[i + 5]); d.subVectors(b, a).normalize();
    u.set(0, 0, 1); if (Math.abs(d.z) > 0.9) u.set(1, 0, 0);
    u.cross(d).normalize(); v.crossVectors(d, u);
    const base = pos.length / 3;
    for (let k = 0; k < N; k++) {
      const t = k / N * Math.PI * 2, ox = (Math.cos(t) * u.x + Math.sin(t) * v.x) * r, oy = (Math.cos(t) * u.y + Math.sin(t) * v.y) * r, oz = (Math.cos(t) * u.z + Math.sin(t) * v.z) * r;
      pos.push(a.x + ox, a.y + oy, a.z + oz, b.x + ox, b.y + oy, b.z + oz);
    }
    for (let k = 0; k < N; k++) { const p0 = base + 2 * k, p1 = base + 2 * ((k + 1) % N); idx.push(p0, p1, p0 + 1, p1, p1 + 1, p0 + 1); }
  }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); return g;
}
const edges = (pts, r, opts) => new THREE.Mesh(edgeTubes(pts, r), new THREE.MeshBasicMaterial(Object.assign({ side: THREE.DoubleSide }, opts)));

// Camera frustum (OpenCV: x right, y down, z forward) with the image on its far plane.
function makeFrustum(color, scale, texture) {
  const g = new THREE.Group();
  const h = scale * Math.tan(0.45), w = h * 4 / 3, z = scale;
  const c = [[-w, -h, z], [w, -h, z], [w, h, z], [-w, h, z]];
  const pts = [];
  for (let i = 0; i < 4; i++) { pts.push(0, 0, 0, ...c[i]); pts.push(...c[i], ...c[(i + 1) % 4]); }
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  g.add(edges(pts, 0.011, { color }));
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.Float32BufferAttribute([...c[0], ...c[1], ...c[2], ...c[3]], 3));
  pg.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2));
  pg.setIndex([0, 1, 2, 0, 2, 3]);
  g.add(new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ map: texture, side: THREE.DoubleSide })));
  return g;
}

export async function createStory(root, opts = {}) {
  const base = (opts.base || 'static/demo').replace(/\/$/, '');
  const withCheck = !!opts.check;            // third beat: reveal the unexplored rooms and the annotated object position
  root.classList.add('memstory');
  root.innerHTML = '';

  // ------------------------------------------------------------------ DOM
  const stage = el('div', 'ms-stage');
  const canvasWrap = el('div', 'ms-canvas');
  const loading = el('div', 'ms-loading', '<div class="ms-spinner"></div><span>Loading home…</span>');
  const top = el('div', 'ms-top');
  const task = el('div', 'ms-task');          // top centre: what the robot was asked to do
  const sceneSel = el('select', 'ms-select');
  const viewBtn = el('button', 'ms-ghost', 'Top view');
  let speed = 1;                              // playback speed, chosen in the dropdown
  const speedBtn = el('select', 'ms-select ms-speed');
  speedBtn.title = 'Playback speed'; speedBtn.setAttribute('aria-label', 'Playback speed');
  [0.25, 0.5, 1, 2].forEach((v) => { const o = el('option', null, `Speed ${v}×`); o.value = v; if (v === 1) o.selected = true; speedBtn.append(o); });
  speedBtn.addEventListener('change', () => { speed = +speedBtn.value; });
  top.append(sceneSel, task, speedBtn, viewBtn);
  const pip = el('div', 'ms-pip', '<img alt="Robot camera"><span>Robot camera</span>');
  const tooltip = el('div', 'ms-tooltip');
  const card = el('div', 'ms-card');
  const dock = el('div', 'ms-dock');
  const caption = el('div', 'ms-caption');
  const actions = el('div', 'ms-actions');
  const guide = el('div', 'ms-guide');        // how to read the answers, shown once the exploration is done
  const progress = el('div', 'ms-progress', '<i></i>');
  dock.append(progress, caption, actions, guide);
  canvasWrap.append(loading, tooltip);
  const hint = el('div', 'ms-hint', matchMedia('(pointer: coarse)').matches ? 'Drag to orbit · pinch to zoom' : 'Drag to orbit · right-drag to pan · scroll to zoom');   // fades once the visitor moves the camera
  const startBtn = el('button', 'ms-start', '<span>▶</span>Start');     // centre of the view until the run is started
  stage.append(canvasWrap, top, pip, card, hint, startBtn, dock);
  // moment readout for giving feedback ("moved run, search 120"): on with { stamp: true } or ?stamp in the URL
  const stamp = el('div', 'ms-stamp');
  stamp.style.cssText = 'position:absolute;left:14px;top:62px;z-index:5;font:600 12px ui-monospace,monospace;color:#fff;background:rgba(10,14,20,.8);border:1px solid #2a3546;border-radius:6px;padding:3px 8px;user-select:all;display:none';
  if (opts.stamp || new URLSearchParams(location.search).has('stamp')) stamp.style.display = 'block';
  stage.append(stamp);
  root.append(stage);

  // ------------------------------------------------------------------ three.js
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  canvasWrap.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.05, 300);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true; controls.dampingFactor = 0.08; controls.maxPolarAngle = Math.PI * 0.47;
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb5b0a8, 3.2));
  const sun = new THREE.DirectionalLight(0xfff4e2, 1.3); sun.position.set(4, 10, 6); scene.add(sun);
  const world = new THREE.Group();          // recorded data is z-up; three.js is y-up
  world.rotation.x = -Math.PI / 2;
  scene.add(world);
  const texLoader = new THREE.TextureLoader();
  const loadTex = (url) => { const t = texLoader.load(url); t.colorSpace = THREE.SRGBColorSpace; return t; };

  // Fog of war: top-down reveal mask sampled in the mesh shader.
  const fogCanvas = document.createElement('canvas');
  fogCanvas.width = fogCanvas.height = 1024;
  const fogCtx = fogCanvas.getContext('2d');
  const fogTex = new THREE.CanvasTexture(fogCanvas);
  fogTex.colorSpace = THREE.NoColorSpace;
  const fogU = {
    uReveal: { value: fogTex }, uRevealAll: { value: 0 },
    uFogMin: { value: new THREE.Vector2() }, uFogSize: { value: new THREE.Vector2(1, 1) },
    uFogColor: { value: new THREE.Color(0x1a2230) },
  };
  function fogMaterial(map, vertexColors = false) {
    // photo-scanned meshes (HM3D) carry their lighting in the texture; vertex-coloured CAD scenes (Isaac) are lit here
    const m = vertexColors ? new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
      : new THREE.MeshBasicMaterial({ map, side: THREE.FrontSide });
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, fogU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWp;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWp = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
           varying vec3 vWp; uniform sampler2D uReveal; uniform float uRevealAll;
           uniform vec2 uFogMin; uniform vec2 uFogSize; uniform vec3 uFogColor;`)
        .replace('#include <dithering_fragment>', `#include <dithering_fragment>
           vec2 fuv = (vec2(vWp.x, -vWp.z) - uFogMin) / uFogSize;
           float seen = texture2D(uReveal, fuv).r;
           float lum = dot(gl_FragColor.rgb, vec3(0.299, 0.587, 0.114));
           vec3 hidden = mix(uFogColor, vec3(lum), 0.3);
           vec3 revealed = mix(vec3(lum), gl_FragColor.rgb, 0.72) * 0.9;   // "checked" rooms: slightly muted
           gl_FragColor.rgb = mix(mix(hidden, revealed, uRevealAll), gl_FragColor.rgb, seen);`);
    };
    return m;
  }

  // ------------------------------------------------------------------ state
  const manifest = await (await fetch(`${base}/manifest.json`, { cache: 'no-cache' })).json();
  if (opts.runs) {                           // feature a chosen subset, in the given order
    manifest.runs = opts.runs.map((e) => {     // entries: '<id>' or { id, label, task }
      const r = manifest.runs.find((x) => x.id === (e.id || e));
      return r && { ...r, ...(e.id ? e : {}) };   // optional overrides: label, task
    }).filter(Boolean);
  }
  const meshCache = new Map();
  const wallCache = new Map();
  let run = null, G = null, meshObj = null;
  let step = 0, playing = false, phase = 'intro';   // intro | nav | ask | answer | checked
  let acc = 0, fogDrawn = -1, topView = false, query = null, focusIdx = null;
  let hoverPin = null;
  let loose = [];                             // exploration frontiers without a memory entry (see drawLoose)
  let pins = new Map(), dots = [], robot = null, pathMesh = null, pathSegs = [], answerObjs = [], gtObjs = [], hits = [];
  let flyTo = null, revealTarget = 0, goalRing = null, goalObj = null;
  const center = new THREE.Vector3(), size = new THREE.Vector3();

  // dropdown: dataset + full scene name; runs sharing a scene are told apart by their task
  const sceneLabel = (r) => r.label || `${r.sim === 'isaac' ? 'Isaac Sim' : 'HM3D'} · ${r.scene_name || r.scene}`;
  const taskLabel = (r) => r.task || (r.sim === 'isaac' ? `explore, then find the ${r.target}` : `find the ${r.target}`);
  // one dropdown entry per scene; a scene with several runs offers them as a choice inside the task pill
  const groups = new Map();
  manifest.runs.forEach((r) => { const k = sceneLabel(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  // the two simulators run different kinds of episode, so the dropdown keeps them apart
  const SIMS = { hm3d: 'Static (HM3D)', isaac: 'Semi-static (Isaac Sim)' };
  const simOf = (r) => (r.sim === 'isaac' ? 'isaac' : 'hm3d');
  const both = new Set(manifest.runs.map(simOf)).size > 1, og = {};
  groups.forEach((rs, k) => {
    const o = el('option', null, esc(k)); o.value = rs[0].id;
    if (!both) { sceneSel.append(o); return; }
    const sim = simOf(rs[0]);
    if (!og[sim]) { og[sim] = document.createElement('optgroup'); og[sim].label = SIMS[sim]; sceneSel.append(og[sim]); }
    og[sim].append(o);
  });
  const groupOf = (id) => [...groups.values()].find((rs) => rs.some((r) => r.id === id)) || [];
  if (groups.size < 2) sceneSel.classList.add('ms-hidden');
  task.addEventListener('change', (e) => { if (e.target.matches('select')) loadRun(e.target.value); });

  // ------------------------------------------------------------------ loading
  async function loadRun(id) {
    loading.classList.remove('ms-hidden');
    playing = false; phase = 'intro'; step = 0; query = null; focusIdx = null; fogDrawn = -1;
    revealTarget = 0; fogU.uRevealAll.value = 0;
    if (G) world.remove(G);
    if (meshObj) world.remove(meshObj);
    run = await (await fetch(`${base}/${id}/data.json`, { cache: 'no-cache' })).json();
    run.queries.sort((x, y) => (x.verdict === 'seed') - (y.verdict === 'seed'));   // chips: memory answers first, then frontier answers
    run.base = `${base}/${id}`;
    run.byIdx = new Map(run.memory.map((m) => [m.idx, m]));
    run.last = run.steps.length - 1;
    run.kept = run.memory.filter((m) => m.type === 'frontier' && m.snapshot_idx != null);
    run.nKeyframes = run.memory.filter((m) => m.type === 'keyframe' && m.snapshot_idx != null).length;
    const zs = run.steps.map((s) => s.pos[2]).sort((a, b) => a - b);
    run.camH = run.cam_height || CAM_HEIGHT;
    run.floorZ = zs[zs.length >> 1] - run.camH;

    if (!meshCache.has(run.mesh)) {
      const gltf = await new GLTFLoader().loadAsync(`${base}/${run.mesh}`);
      gltf.scene.traverse((o) => {
        if (!o.isMesh) return;
        if (/ceiling/i.test(o.name) || /ceiling/i.test(o.parent?.name || '')) { o.visible = false; return; }
        const old = o.material; o.material = fogMaterial(old.map, !!o.geometry.attributes.color); old.dispose();
      });
      meshCache.set(run.mesh, gltf.scene);
    }
    meshObj = meshCache.get(run.mesh);
    run.assetNodes = {};
    meshObj.traverse((o) => { if (o.name && o.name.startsWith('asset')) run.assetNodes[o.name.replace(/^asset[|_]?/, '')] = o; });
    world.add(meshObj);
    world.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(meshObj);
    box.getCenter(center); box.getSize(size);
    const minX = box.min.x, minY = -box.max.z;
    fogU.uFogMin.value.set(minX, minY);
    fogU.uFogSize.value.set(size.x, size.z);
    run.fog = { minX, minY, w: size.x, h: size.z };
    run.occ = wallMap(meshObj, run.floorZ + run.camH, run.fog);
    run.seen = new Map();

    build();
    setView(false, true);
    startView(true);
    setStep(0);
    render();
    loading.classList.add('ms-hidden');
  }

  function build() {
    G = new THREE.Group(); world.add(G);
    pins = new Map(); dots = []; answerObjs = []; gtObjs = []; hits = []; hoverPin = null; loose = [];
    const fz = run.floorZ;

    // path as a ribbon of short segments that light up as the robot advances
    pathSegs = [];
    const mat = new THREE.MeshBasicMaterial({ color: COL.blue });
    let prev = null;
    run.steps.forEach((s, i) => {
      const p = new THREE.Vector3(s.pos[0], s.pos[1], fz + 0.07);
      if (prev && prev.distanceTo(p) > 0.02) {
        const seg = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, prev.distanceTo(p), 6), mat);
        seg.position.copy(prev).add(p).multiplyScalar(0.5);
        seg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), p.clone().sub(prev).normalize());
        seg.userData.step = i; seg.visible = false;
        G.add(seg); pathSegs.push(seg);
      }
      prev = p;
    });

    // robot: a solid violet camera frustum at eye height, looking where the robot looks, on a stem with a floor dot.
    // Violet is used for nothing else, and it is drawn over the walls so the robot is never lost behind one.
    robot = new THREE.Group();
    const ROBOT = 0x9b5cff, EDGE = 0xd9c4ff;
    const rmat = (color, opacity = 1) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthTest: false, depthWrite: false });
    const put = (mesh, order) => { mesh.renderOrder = order; robot.add(mesh); return mesh; };
    const camH = Math.max(0.6, Math.min(1.4, (run.cam_height || 1.0))), len = 0.75, hh = len * Math.tan(0.45), hw = hh * 4 / 3;
    const apexP = new THREE.Vector3(0, 0, camH), cs = [[hw, -hh], [-hw, -hh], [-hw, hh], [hw, hh]].map(([y, z]) => new THREE.Vector3(len, y, camH + z));
    const bar = (a, b, r, color) => {            // an edge as a thin tube: lines cannot be given a width
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, a.distanceTo(b), 8), rmat(color));
      m.position.copy(a).add(b).multiplyScalar(0.5); m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
      return put(m, 9);
    };
    const fpos = [], fidx = [];
    [apexP, ...cs].forEach((v) => fpos.push(v.x, v.y, v.z));
    for (let k = 0; k < 4; k++) fidx.push(0, 1 + k, 1 + (k + 1) % 4);
    const sides = new THREE.BufferGeometry(); sides.setAttribute('position', new THREE.Float32BufferAttribute(fpos, 3)); sides.setIndex(fidx);
    put(new THREE.Mesh(sides, rmat(ROBOT, 0.3)), 8);
    const far = new THREE.BufferGeometry(); far.setAttribute('position', new THREE.Float32BufferAttribute(fpos, 3)); far.setIndex([1, 2, 3, 1, 3, 4]);
    put(new THREE.Mesh(far, rmat(ROBOT, 0.55)), 8);
    for (let k = 0; k < 4; k++) { bar(apexP, cs[k], 0.016, EDGE); bar(cs[k], cs[(k + 1) % 4], 0.022, EDGE); }
    const eye = put(new THREE.Mesh(new THREE.SphereGeometry(0.075, 16, 12), rmat(0xffffff)), 9); eye.position.copy(apexP);
    bar(new THREE.Vector3(0, 0, 0.03), apexP, 0.014, EDGE);
    const dotOut = put(new THREE.Mesh(new THREE.CircleGeometry(0.17, 32), rmat(0xffffff)), 8); dotOut.position.z = 0.04;
    const dotIn = put(new THREE.Mesh(new THREE.CircleGeometry(0.12, 32), rmat(ROBOT)), 9); dotIn.position.z = 0.05;
    G.add(robot);

    goalRing = new THREE.Mesh(new THREE.TorusGeometry(0.45, 0.04, 10, 48),
      new THREE.MeshBasicMaterial({ color: COL.green, depthTest: false, transparent: true }));
    goalRing.renderOrder = 6; goalRing.visible = false;
    if (run.goal_pos) goalRing.position.set(run.goal_pos[0], run.goal_pos[1], fz + 0.1);
    G.add(goalRing);
    goalObj = null;
    if (run.goal_mesh) {                       // the annotated object the robot stopped at, painted green
      const holder = new THREE.Group(); holder.visible = false; G.add(holder); goalObj = holder;
      paintObject(holder, `${run.base}/${run.goal_mesh.file}`, run.target, run.goal_mesh);
    }

    run.memory.forEach((m) => {
      if (m.type === 'keyframe') {
        if (m.snapshot_idx == null) return;
        // memory keyframe: a blue camera frustum at the pose it was taken from, carrying its image (as in the viser demo)
        const d = makeFrustum(COL.blue, 0.42, loadTex(`${run.base}/mem/${pad4(m.idx)}.jpg`));
        d.position.copy(vec(m.pos)); d.quaternion.copy(quat(m.wxyz));
        d.children.forEach((c) => { c.material.transparent = true; });
        d.userData.mem = m; d.children[1].userData.mem = m; d.visible = false;
        G.add(d); dots.push(d); hits.push(d.children[1]);
      } else {
        const g = new THREE.Group();
        // frustum: OpenCV camera axes (z forward), wireframe plus a translucent far plane
        const sc = 0.5, hh = sc * Math.tan(0.45), hw = hh * 4 / 3;
        const c = [[-hw, -hh, sc], [hw, -hh, sc], [hw, hh, sc], [-hw, hh, sc]];
        const lp = [];
        for (let i = 0; i < 4; i++) { lp.push(0, 0, 0, ...c[i]); lp.push(...c[i], ...c[(i + 1) % 4]); }
        const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
        const wire = edges(lp, 0.009, { color: COL.amber, transparent: true });
        const fg = new THREE.BufferGeometry(); fg.setAttribute('position', new THREE.Float32BufferAttribute(c.flat(), 3)); fg.setIndex([0, 1, 2, 0, 2, 3]);
        fg.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2));
        const head = new THREE.Mesh(fg, new THREE.MeshBasicMaterial({ map: loadTex(`${run.base}/mem/${pad4(m.idx)}.jpg`), side: THREE.DoubleSide, transparent: true }));
        // coloured border around the image so the photo reads as one object from any side
        const bw = 0.028, o4 = [[-hw - bw, -hh - bw], [hw + bw, -hh - bw], [hw + bw, hh + bw], [-hw - bw, hh + bw]];
        const bp = []; o4.forEach((q) => bp.push(q[0], q[1], sc)); c.forEach((q) => bp.push(...q));
        const bg2 = new THREE.BufferGeometry(); bg2.setAttribute('position', new THREE.Float32BufferAttribute(bp, 3));
        bg2.setIndex([0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]);
        const frame = new THREE.Mesh(bg2, new THREE.MeshBasicMaterial({ color: COL.amber, side: THREE.DoubleSide, transparent: true }));
        const frustum = new THREE.Group(); frustum.add(wire, head, frame);
        const apex = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 12), new THREE.MeshBasicMaterial({ color: COL.amber }));
        const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 1, 6), new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, opacity: 0.7 }));
        stem.rotation.x = Math.PI / 2;
        const foot = new THREE.Mesh(new THREE.RingGeometry(0.1, 0.15, 24),
          new THREE.MeshBasicMaterial({ color: COL.amber, side: THREE.DoubleSide, transparent: true, opacity: 0.85 }));
        foot.position.z = 0.03;
        // The pin marks the frontier. Its image was taken from where the robot stood when it noticed the
        // frontier, so the frustum sits at that pose (steps[birth_step]) and a line joins it to the pin.
        const linkMat = new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true });
        const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 1, 8), linkMat);
        const tip = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.26, 12), linkMat);
        const link = new THREE.Group(); link.add(tube, tip); link.material = linkMat;     // arrow: photo -> frontier
        const grab = new THREE.Mesh(new THREE.SphereGeometry(0.34, 10, 10), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }));
        const aim = edges(lp, 0.009, { color: COL.amber, transparent: true });   // empty frustum: where the frontier leads
        g.add(stem, apex, frustum, foot, link, grab, aim);
        const shot = m.birth_step != null ? run.steps[Math.min(m.birth_step, run.last)] : null;
        g.userData.pose = (pos, wxyz) => {       // frontier position (floor-relative height)
          const h = Math.max(0.5, Math.min(1.6, pos[2] - run.floorZ));
          g.position.set(pos[0], pos[1], run.floorZ);
          apex.position.z = grab.position.z = aim.position.z = h; stem.scale.y = h; stem.position.z = h / 2;
          aim.quaternion.copy(quat(wxyz));
          if (shot) {
            frustum.position.set(shot.pos[0] - pos[0], shot.pos[1] - pos[1], shot.pos[2] - run.floorZ);
            frustum.quaternion.copy(quat(shot.wxyz));
          } else { frustum.position.set(0, 0, h); frustum.quaternion.copy(quat(wxyz)); }
          const a0 = frustum.position.clone(), b0 = new THREE.Vector3(0, 0, h), dir = b0.clone().sub(a0), len = Math.max(0.01, dir.length());
          dir.normalize();
          const qq = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
          tube.quaternion.copy(qq); tip.quaternion.copy(qq);
          tube.scale.y = Math.max(0.01, len - 0.3); tube.position.copy(a0).addScaledVector(dir, (len - 0.3) / 2);
          tip.position.copy(b0).addScaledVector(dir, -0.25);
        };
        const pose = g.userData.pose;
        g.userData = { mem: m, head, wire, apex, frustum, stem, foot, link, grab, aim, frame, shot, camTag: null, tag: null, pose, cam: false };
        head.userData.mem = grab.userData.mem = m; grab.userData.pin = g;
        frustum.visible = link.visible = false;
        g.visible = false;
        G.add(g); pins.set(m.idx, g); hits.push(head, grab);
      }
    });
  }

  // cam: also show where the frontier's image was taken from (frustum + dashed line); otherwise only on hover
  function stylePin(g, color, scale = 1, opacity = 1, onTop = false, cam = false) {
    const u = g.userData;
    u.cam = cam; u.link.material.color.setHex(color); u.link.material.opacity = 0.9 * opacity;
    u.link.material.depthTest = !onTop; u.link.children.forEach((o) => { o.renderOrder = onTop ? 9 : 0; });
    u.frame.material.color.setHex(color); u.frame.material.opacity = opacity; u.frame.material.depthTest = !onTop; u.frame.renderOrder = onTop ? 9 : 0;
    if (u.camTag) { g.remove(u.camTag); u.camTag.material.map.dispose(); u.camTag = null; }
    if (false && cam && u.shot) {                          // 'seen from here' label on frontier photos: removed, it read as if the object had been seen
      u.camTag = makeTag('seen from here', `#${color.toString(16).padStart(6, '0')}`);
      u.camTag.position.copy(u.frustum.position); u.camTag.position.z += 0.55 + 0.35 * scale;
      g.add(u.camTag);
    }
    u.apex.scale.setScalar(cam ? 1.6 : 1); u.foot.scale.setScalar(cam ? 1.5 : 1);
    u.aim.scale.setScalar(cam ? 1.3 : 1);
    [u.wire, u.aim, u.apex, u.stem, u.foot].forEach((o) => {
      o.material.color.setHex(color);
      o.material.transparent = true; o.material.opacity = (o === u.foot ? 0.85 : (o === u.stem ? 0.7 : 1)) * opacity;
    });
    u.head.material.opacity = opacity;                     // the image keeps its own colours
    [u.wire, u.head].forEach((o) => { o.material.depthTest = !onTop; o.renderOrder = onTop ? 9 : 0; });   // chosen answer shows through walls
    u.frustum.scale.setScalar(scale); u.frustum.visible = u.link.visible = cam || hoverPin === g;
  }
  function setTag(g, text, color, badge) {
    if (g.userData.tag) { g.remove(g.userData.tag); g.userData.tag.material.map.dispose(); g.userData.tag = null; }
    if (!text && !badge) return;
    const t = makeTag(text, color, badge);
    t.position.z = 1.95;
    g.add(t); g.userData.tag = t;
  }

  // ------------------------------------------------------------------ per-step state
  // What the camera saw: a top-down wall map (the scene mesh cut at camera height) and, per recorded
  // pose, the area its sight lines reach before hitting a wall. Depth images are not stored; the poses are.
  function wallMap(obj, y, fog) {
    const key = `${run.mesh}@${y.toFixed(2)}`;
    if (wallCache.has(key)) return wallCache.get(key);
    const px = Math.min(0.05, Math.max(fog.w, fog.h) / 1400);          // metres per pixel
    const W = Math.ceil(fog.w / px), H = Math.ceil(fog.h / px);
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H); cx.strokeStyle = '#fff'; cx.lineWidth = 2; cx.beginPath();
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), P = [a, b, c];
    obj.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      const pos = o.geometry.attributes.position, idx = o.geometry.index, n = idx ? idx.count : pos.count;
      for (let i = 0; i < n; i += 3) {
        for (let k = 0; k < 3; k++) P[k].fromBufferAttribute(pos, idx ? idx.getX(i + k) : i + k).applyMatrix4(o.matrixWorld);
        if ((a.y > y) === (b.y > y) && (b.y > y) === (c.y > y)) continue;      // triangle does not cross the cut
        const pts = [];
        for (let k = 0; k < 3; k++) {
          const u = P[k], v = P[(k + 1) % 3];
          if ((u.y > y) !== (v.y > y)) { const t = (y - u.y) / (v.y - u.y); pts.push(u.x + t * (v.x - u.x), u.z + t * (v.z - u.z)); }
        }
        if (pts.length < 4) continue;
        cx.moveTo((pts[0] - fog.minX) / px, H - (-pts[1] - fog.minY) / px);
        cx.lineTo((pts[2] - fog.minX) / px, H - (-pts[3] - fog.minY) / px);
      }
    });
    cx.stroke();
    const rgba = cx.getImageData(0, 0, W, H).data, wall = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) wall[i] = rgba[i * 4] > 90 ? 1 : 0;
    const occ = { W, H, px, wall };
    wallCache.set(key, occ);
    return occ;
  }
  function seenFrom(st) {                      // polygon (metres, mesh frame) visible from one recorded pose
    const { W, H, px, wall } = run.occ, { minX, minY } = run.fog;
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(quat(st.wxyz)), yaw = Math.atan2(f.y, f.x);
    const x0 = st.pos[0], y0 = st.pos[1], poly = [x0, y0], ds = px * 0.8;
    for (let r = 0; r <= SEE_RAYS; r++) {
      const ang = yaw - SEE_FOV / 2 + SEE_FOV * r / SEE_RAYS, dx = Math.cos(ang), dy = Math.sin(ang);
      let d = 0.25;
      for (; d < SEE_RANGE; d += ds) {
        const ix = Math.floor((x0 + dx * d - minX) / px), iy = Math.floor(H - (y0 + dy * d - minY) / px);
        if (ix < 0 || iy < 0 || ix >= W || iy >= H || wall[iy * W + ix]) break;
      }
      d = Math.min(SEE_RANGE, d + 0.15);         // light the wall itself, not only the floor in front of it
      poly.push(x0 + dx * d, y0 + dy * d);
    }
    return poly;
  }
  function paintSeen(st, key) {
    const { minX, minY, w, h } = run.fog, W = fogCanvas.width, H = fogCanvas.height;
    let poly = key != null ? run.seen.get(key) : null;
    if (!poly) { poly = seenFrom(st); if (key != null) run.seen.set(key, poly); }
    fogCtx.fillStyle = '#fff'; fogCtx.beginPath();
    for (let i = 0; i < poly.length; i += 2) {
      const X = (poly[i] - minX) / w * W, Y = (1 - (poly[i + 1] - minY) / h) * H;
      if (i) fogCtx.lineTo(X, Y); else fogCtx.moveTo(X, Y);
    }
    fogCtx.closePath(); fogCtx.fill();
    const cx = (st.pos[0] - minX) / w * W, cy = (1 - (st.pos[1] - minY) / h) * H, r = FOG_RADIUS / w * W;
    fogCtx.beginPath(); fogCtx.arc(cx, cy, r, 0, Math.PI * 2); fogCtx.fill();
  }

  function drawFog(upTo) {
    const { minX, minY, w, h } = run.fog, W = fogCanvas.width, H = fogCanvas.height;
    if (upTo < fogDrawn) fogDrawn = -1;
    if (fogDrawn < 0) { fogCtx.fillStyle = '#000'; fogCtx.fillRect(0, 0, W, H); }
    for (let i = fogDrawn + 1; i <= upTo; i++) paintSeen(run.steps[i], i);
    fogDrawn = upTo; fogTex.needsUpdate = true;
  }

  function setStep(s) {
    step = Math.max(0, Math.min(run.last, Math.round(s)));
    const st = run.steps[step], atEnd = step === run.last;
    drawFog(step);
    pathSegs.forEach((seg) => { seg.visible = seg.userData.step <= step; });
    robot.position.set(st.pos[0], st.pos[1], run.floorZ + 0.08);
    const f = new THREE.Vector3(0, 0, 1).applyQuaternion(quat(st.wxyz));
    robot.rotation.z = Math.atan2(f.y, f.x);
    goalRing.visible = atEnd && !!run.goal_pos && !goalObj;
    const seenAt = run.goal_mesh && run.goal_mesh.from_step != null ? run.goal_mesh.from_step : run.last;
    if (goalObj) goalObj.visible = phase !== 'intro' && step >= seenAt && !query;
    dots.forEach((d) => { d.visible = d.userData.mem.birth_step <= step; });

    // frontiers alive at this step; at the end, the ones the memory keeps
    const live = new Map();
    st.frontiers.forEach((fr) => { if (fr.sm != null && pins.has(fr.sm)) live.set(fr.sm, fr); });
    pins.forEach((g, idx) => {
      const m = g.userData.mem, fr = live.get(idx);
      if (atEnd) {
        g.visible = m.snapshot_idx != null;
        if (g.visible) g.userData.pose(m.pos, m.wxyz);
      } else {
        g.visible = !!fr && phase !== 'intro';
        if (fr) g.userData.pose(fr.pos, fr.wxyz);
      }
      if (!g.visible) return;
      const isGoal = !atEnd && fr && fr.goal;
      stylePin(g, isGoal ? COL.green : COL.amber, isGoal ? 1.3 : 1);
      const want = '';                         // no text labels on frontiers while exploring
      if ((g.userData.tagText || '') !== want) { setTag(g, want, isGoal ? CSS.green : CSS.amber); g.userData.tagText = want; }
    });
    drawLoose(loose, atEnd || phase === 'intro' ? [] : st.frontiers.filter((fr) => fr.sm == null || !pins.has(fr.sm)));
    showFrame(run.steps, step);
    stamp.textContent = `${run.id} · explore ${step}/${run.last}`;
    progress.firstChild.style.width = `${(step / run.last) * 100}%`;
  }

  // Frontiers the planner holds but the memory has no entry (and so no photo) for: an empty frustum on a stem,
  // green when it is the one the robot is driving to. `pool` is reused from step to step.
  function drawLoose(pool, list, owner) {
    list.forEach((fr, k) => {
      let g = pool[k];
      if (!g) {
        g = new THREE.Group();
        const mat = () => new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true });
        const foot = new THREE.Mesh(new THREE.TorusGeometry(0.13, 0.022, 8, 32), mat()); foot.position.z = 0.05;
        const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.014, 0.014, 1, 6), mat()); stem.rotation.x = Math.PI / 2;
        const apex = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 12), mat());
        const sc = 0.5, hh = sc * Math.tan(0.45), hw = hh * 4 / 3, c = [[-hw, -hh, sc], [hw, -hh, sc], [hw, hh, sc], [-hw, hh, sc]], lp = [];
        for (let e = 0; e < 4; e++) { lp.push(0, 0, 0, ...c[e]); lp.push(...c[e], ...c[(e + 1) % 4]); }
        const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
        const aim = edges(lp, 0.012, { color: COL.amber, transparent: true });
        const fg = new THREE.BufferGeometry(); fg.setAttribute('position', new THREE.Float32BufferAttribute(c.flat(), 3)); fg.setIndex([0, 1, 2, 0, 2, 3]);
        const pane = new THREE.Mesh(fg, new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, side: THREE.DoubleSide, depthWrite: false }));
        aim.add(pane); g.add(foot, stem, apex, aim); g.userData = { stem, apex, aim, pane };
        G.add(g); if (owner) owner.push(g); pool.push(g);
      }
      g.visible = true; g.position.set(fr.pos[0], fr.pos[1], run.floorZ);
      const h = Math.max(0.5, Math.min(1.6, fr.pos[2] - run.floorZ)), u = g.userData;
      u.apex.position.z = u.aim.position.z = h; u.stem.scale.y = h; u.stem.position.z = h / 2;
      if (fr.wxyz) u.aim.quaternion.copy(quat(fr.wxyz));
      u.aim.scale.setScalar(fr.goal ? 1.5 : 1); u.apex.scale.setScalar(fr.goal ? 1.5 : 1);
      g.traverse((c) => { if (!c.material) return; c.material.color.setHex(fr.goal ? COL.green : COL.amber); c.material.opacity = (fr.goal ? 1 : 0.6) * (c === u.pane ? 0.22 : 1); });
    });
    for (let k = list.length; k < pool.length; k++) pool[k].visible = false;
  }
  function showFrame(steps, i) {            // nearest saved first-person frame at or before step i
    if (!('frame' in steps[0])) { pip.querySelector('img').src = `${run.base}/frames/${pad4(i)}.jpg`; return; }
    let k = i; while (k > 0 && steps[k].frame == null) k--;
    if (steps[k].frame != null) pip.querySelector('img').src = `${run.base}/frames/${pad4(steps[k].frame)}.jpg`;
  }
  function showAssets(after) {              // semi-static scenes: the instance present before / after the change
    const a = run.assets || {};
    Object.entries(run.assetNodes || {}).forEach(([name, node]) => {
      const key = (n) => (n || '').replace(/^asset[|_]?/, '');
      if (name === key(a.prior) || key(a.prior).endsWith(name)) node.visible = !after;
      else if (name === key(a.current) || key(a.current).endsWith(name)) node.visible = after || (!a.prior && !a.hidden_before);   // novel (hidden) runs: the target is not in the scene while exploring
    });
  }

  // ------------------------------------------------------------------ follow-up replay (Isaac)
  let follow = null;                          // { steps, i, segs, acc, hold }
  function startFollow() {
    const f = query.follow;
    follow = { f, i: 0, segs: [], hold: 0 };
    let prev = null;
    f.steps.forEach((s, i) => {
      const p = new THREE.Vector3(s.pos[0], s.pos[1], run.floorZ + 0.09);
      if (prev && prev.distanceTo(p) > 0.02 && prev.distanceTo(p) < 1.5) {
        const drive = s.phase === 'memory_drive';
        const seg = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, prev.distanceTo(p), 6),
          new THREE.MeshBasicMaterial({ color: drive ? COL.pink : COL.violet }));
        seg.position.copy(prev).add(p).multiplyScalar(0.5);
        seg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), p.clone().sub(prev).normalize());
        seg.userData.step = i; seg.visible = false;
        G.add(seg); follow.segs.push(seg); answerObjs.push(seg);
      }
      prev = p;
    });
    answerObjs.filter((o) => o.userData.curve || o.isSprite).forEach((o) => { o.visible = false; });   // the replay replaces the preview trail and label
    // the robot is put back where the episode started: mark the spot and hold on it before it sets off
    const s0 = f.steps[0].pos;
    const startRing = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.045, 10, 48),
      new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.9 }));
    startRing.position.set(s0[0], s0[1], run.floorZ + 0.1); startRing.renderOrder = 7;
    const startTag = makeTag('back at the start', '#ffffff');
    startTag.position.set(s0[0], s0[1], run.floorZ + 1.0);
    startRing.visible = false;                 // the ring is gone: the robot marker and the tag are enough
    G.add(startRing, startTag); answerObjs.push(startRing, startTag);
    follow.startRing = startRing; follow.startTag = startTag; follow.live = []; follow.hold = 2.4;
    follow.hitFrustum = answerObjs.find((o) => o.userData.hit) || null;
    // no detection log in the recording: the object counts as spotted from the start of the final straight approach
    if (query.found_mesh && query.gt) {
      const g = query.gt[0], dist = (k) => Math.hypot(f.steps[k].pos[0] - g[0], f.steps[k].pos[1] - g[1]);
      let k = f.steps.length - 1;
      while (k > 1 && dist(k - 1) >= dist(k) - 0.02 && dist(k - 1) < 3.5) k--;
      follow.spot = Math.max(k, (f.seed_step ?? 0) + 1, 1);
      if (follow.spot >= f.steps.length - 1) follow.spot = null;
    }
    phase = 'follow'; playing = true; card.classList.remove('ms-on');
    // story runs: stop on the reset, and let the viewer start the drive
    follow.wait = follow.story = run.sim === 'isaac' && run.queries.length === 1;
    if (follow.wait) { playing = false; follow.hold = 0; showChange(); storyView(); }
    setFollowStep(0); render();
  }
  // Reset slide of a story run: show what changed in the scene while the robot was away. A moved object gets
  // marching dots from its old place to the new one; an object that was put in gets a pulsing ring. All of it
  // goes again when the robot sets off, so the search itself is not given away.
  function showChange() {
    follow.change = [];
    const q = query, g = q.gt && q.gt[0], o = q.prior;
    if (!g || !(q.case === 'stale' || q.case === 'seed')) return;
    const WHITE = 0xffffff, gv = new THREE.Vector3(g[0], g[1], g[2]);
    const keep = (obj) => { G.add(obj); answerObjs.push(obj); follow.change.push(obj); return obj; };
    const ring = keep(new THREE.Mesh(new THREE.TorusGeometry(0.6, 0.04, 10, 56),
      new THREE.MeshBasicMaterial({ color: WHITE, depthTest: false, transparent: true, opacity: 0.95 })));
    ring.position.copy(gv); ring.renderOrder = 8; ring.visible = false;   // pulsing ring removed: the label is enough
    const top = (q.found_mesh && q.found_mesh.top) || g[2] + 0.5;
    const tagNew = keep(makeTag(q.case === 'stale' ? 'moved here' : `a ${q.text} is placed here`, '#ffffff'));
    tagNew.position.set(g[0], g[1], top + 0.35);
    const pts = [gv, new THREE.Vector3(follow.f.steps[0].pos[0], follow.f.steps[0].pos[1], run.floorZ)];
    if (q.case === 'stale' && o) {
      const ov = new THREE.Vector3(o[0], o[1], o[2]);
      follow.change.push(trail(ov, gv, WHITE));              // old place -> new place
      const tagOld = keep(makeTag(`${q.text} was here`, '#ffffff'));
      tagOld.position.set(o[0], o[1], o[2] + 0.9);
      pts.push(ov);
    }
  }
  // Story runs hold one camera for the whole follow-up (reset slide, drive, arrival): it frames the route the robot
  // will take, where the object is and where it was. The robot is drawn over walls, so it stays visible throughout.
  function storyView() {
    const f = follow.f, q = query, pts = [];
    for (let k = 0; k < f.steps.length; k += 4) pts.push(new THREE.Vector3(f.steps[k].pos[0], f.steps[k].pos[1], run.floorZ));
    if (q.gt && q.gt[0]) {                     // with room around the object for its label
      for (const [dx, dy] of [[0, 0], [1.6, 0], [-1.6, 0], [0, 1.6], [0, -1.6]]) pts.push(new THREE.Vector3(q.gt[0][0] + dx, q.gt[0][1] + dy, run.floorZ));
    }
    if (q.prior) pts.push(new THREE.Vector3(q.prior[0], q.prior[1], run.floorZ));
    focus(pts);
  }
  function setFollowStep(i) {
    const f = follow.f; follow.i = Math.max(0, Math.min(f.steps.length - 1, i));
    const st = f.steps[follow.i];
    paintSeen(st, null);
    fogTex.needsUpdate = true; fogDrawn = run.last + 1;      // forces a clean redraw on replay
    follow.segs.forEach((seg) => { seg.visible = seg.userData.step <= follow.i; });
    robot.position.set(st.pos[0], st.pos[1], run.floorZ + 0.08);
    const d = new THREE.Vector3(0, 0, 1).applyQuaternion(quat(st.wxyz));
    robot.rotation.z = Math.atan2(d.y, d.x);
    showFrame(f.steps, follow.i);
    // frontiers the search itself sees at this step; remembered ones stay only while still open
    const live = st.frontiers || [], near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.4;
    const searching = st.phase === 'search' && follow.i > (f.seed_step ?? 0);
    const kept = [];
    if (searching) pins.forEach((g) => {
      const m = g.userData.mem;
      g.visible = query.frontiers.some((r) => r.idx === m.idx) && live.some((fr) => near(fr.pos, m.pos));
      if (g.visible) kept.push(m.pos);
    });
    const show = searching ? live.filter((fr) => !kept.some((p) => near(fr.pos, p))) : [];
    drawLoose(follow.live, show, answerObjs);
    if (follow.spot != null) {                 // the object turns green from the moment the robot spots it
      if (follow.i >= follow.spot) paintFound(); else if (follow.found) follow.found.visible = false;
    }
    if (!follow.story && follow.i > 2 && follow.i < f.steps.length - 1) {   // keep the robot in the picture as it drives off
      const w = toWorld(robot.position.clone()), n = w.clone().project(camera);
      if (n.x > 0.28 || n.x < -0.5 || n.y > 0.45 || n.y < -0.3) {   // the right side is under the answer card
        const d = w.sub(controls.target); d.y = 0;
        flyTo = { target: controls.target.clone().add(d), pos: camera.position.clone().add(d), follow: true };
      }
    }
    stamp.textContent = `${run.id} · follow ${follow.i}/${f.steps.length - 1}`;
    progress.firstChild.style.width = `${(follow.i / (f.steps.length - 1)) * 100}%`;
  }
  function followStage() {                    // which beat of the follow-up the replay is in
    const f = follow.f;
    if (follow.i >= f.steps.length - 1) return 'end';
    if (follow.i === 0) return 'reset';
    if (f.seed_step != null && follow.i >= f.seed_step) return 'seeded';
    return query.verdict === 'recall' ? 'drive' : 'seeded';
  }
  // The search takes over (a stale memory was just found out, or there never was one): show the remembered frontiers
  // it falls back on. A story run stops here on its own slide and lets the viewer start the search.
  function styleSeeded() {
    const rows = query.frontiers.slice(0, 3), sel = rows.find((r) => r.idx === focusIdx) || rows[0];
    rows.forEach((r) => {
      const g = pins.get(r.idx); if (!g) return;
      g.visible = true; stylePin(g, COL.violet, r === sel ? 1.5 : 1.1, 1, false, r === sel);
      setTag(g, pct(r.vlm_prob), CSS.violet, String(r.rank));
    });
  }
  function enterSeeded() {
    if (query.case === 'stale') markStale();
    if (query.case === 'stale' && follow.story) { follow.wait = true; follow.waitLabel = '▶ Watch the robot explore'; playing = false; follow.hold = 0; }
    pins.forEach((g) => { if (g.visible) stylePin(g, COL.grey, 0.7, 0.45); });
    focusIdx = null; styleSeeded();
    if (query.prior) { const keep = query.gt; query.gt = null; showTruthPrior(); query.gt = keep; }
  }
  function skipFollow() {                     // Skip goes to the next slide of the story, not straight to the end
    const f = follow.f;
    if (follow.story && query.case === 'stale' && f.seed_step != null && follow.i < f.seed_step) {
      follow.startTag.visible = false; follow.hold = 0;
      setFollowStep(f.seed_step); enterSeeded(); render();
    } else finishFollow();
  }
  function finishFollow() {
    playing = false; setFollowStep(follow.f.steps.length - 1); phase = 'followed';
    answerObjs.filter((o) => o.isSprite && o !== follow.staleTag).forEach((o) => { o.visible = false; });   // the recall label gives way to the truth markers
    if (query.case === 'stale') markStale();
    follow.live.forEach((g) => { g.visible = false; });
    revealTarget = 1; showTruth();
    if (follow.story) { /* the story view already frames everything */ }
    else if (query.found_mesh && query.prior) {     // old and new place are far apart: frame both with room to spare
      const g = new THREE.Vector3(query.gt[0][0], query.gt[0][1], run.floorZ), o = new THREE.Vector3(query.prior[0], query.prior[1], run.floorZ);
      const d = g.clone().sub(o).multiplyScalar(0.45);
      focus([g, o, g.clone().add(d), o.clone().sub(d)]);
    }
    else if (query.found_mesh && query.case === 'seed' && query.gt) {   // never seen before: frame the whole search, start to object
      const g = new THREE.Vector3(query.gt[0][0], query.gt[0][1], run.floorZ), p0 = follow.f.steps[0].pos, o = new THREE.Vector3(p0[0], p0[1], run.floorZ);
      const d = g.clone().sub(o).multiplyScalar(0.45);
      focus([g, o, g.clone().add(d), o.clone().sub(d)]);
    }
    paintFound();                              // the object the search ended at, painted green
    render();
  }
  function paintFound() {
    const fm = query.found_mesh; if (!fm) return;
    if (!follow.found) { follow.found = new THREE.Group(); G.add(follow.found); answerObjs.push(follow.found); paintObject(follow.found, `${run.base}/${fm.file}`, '', fm); }
    follow.found.visible = true;
  }
  function markStale() {                       // the remembered view no longer holds: grey it out and say so
    const fr = follow.hitFrustum; if (!fr || follow.stale) return;
    follow.stale = true;
    fr.traverse((o) => { if (!o.material) return; if (!o.material.map) o.material.color.setHex(COL.grey); o.material.opacity = o.material.map ? 0.35 : 0.8; });
    const tag = makeTag('stale memory', CSS.grey);
    tag.position.copy(fr.position); tag.position.z += 1.5;
    tag.visible = false;                       // 'stale memory' label removed; the frustum still turns grey
    G.add(tag); answerObjs.push(tag); follow.staleTag = tag;
  }

  // ------------------------------------------------------------------ answers
  // memory answers worth showing: confident keyframes only (the best one always stays)
  const recallRows = (q) => {
    const rows = q.keyframes.filter((r) => r.vlm_prob != null).sort((a, b) => b.vlm_prob - a.vlm_prob);
    return rows.slice(0, 1);                 // memory answers show the single best keyframe
  };
  function paintObject(holder, url, label, info) {   // an annotated object's mesh in green, with a label on top
    new GLTFLoader().load(url, (gltf) => {
      gltf.scene.traverse((o) => {
        if (!o.isMesh) return;
        o.material = new THREE.MeshBasicMaterial({ color: COL.green, transparent: true, opacity: 0.6, depthTest: false, side: THREE.DoubleSide });
        o.renderOrder = 4;
      });
      holder.add(gltf.scene);
      if (!label) { render(); return; }
      const tag = makeTag(label, CSS.green);
      tag.position.set(info.centre[0], info.centre[1], info.top + 0.15);
      holder.add(tag);
    });
  }
  function clearAnswer() {
    answerObjs.forEach((o) => o.parent && o.parent.remove(o)); answerObjs = [];
    gtObjs.forEach((o) => o.parent && o.parent.remove(o)); gtObjs = [];
    pins.forEach((g) => { if (g.visible) { stylePin(g, COL.amber, 1); setTag(g, '', CSS.amber); g.userData.tagText = ''; } });
    dimKeyframes(1);
  }

  function dimKeyframes(opacity, hideIdx = null) {
    dots.forEach((d) => {
      d.children.forEach((c) => { c.material.opacity = opacity; });
      if (d.userData.mem.idx === hideIdx) d.visible = false;
      else d.visible = d.userData.mem.birth_step <= step;
    });
  }
  function trail(from, to, color) {          // marching dots from the robot to the answer
    const g = new THREE.Group();
    const mid = from.clone().add(to).multiplyScalar(0.5); mid.z += Math.min(1.6, from.distanceTo(to) * 0.25);
    const curve = new THREE.QuadraticBezierCurve3(from, mid, to);
    const n = Math.max(8, Math.round(from.distanceTo(to) * 2.2));
    for (let i = 0; i < n; i++) {
      const s = new THREE.Mesh(new THREE.SphereGeometry(0.085, 10, 10),
        new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }));
      s.renderOrder = 8; g.add(s);
    }
    g.userData = { curve, n };
    G.add(g); answerObjs.push(g);
    return g;
  }

  function showAnswer() {
    clearAnswer();
    const q = query; if (!q) return;
    const robotPos = robot.position.clone(); robotPos.z = run.floorZ + 0.3;
    const recall = q.verdict === 'recall';
    if (recall) {
      pins.forEach((g) => { if (g.visible) stylePin(g, COL.grey, 0.7, 0.45); });
      const rows = recallRows(q);
      const best = run.byIdx.get(focusIdx ?? rows[0].idx);
      const fr = makeFrustum(COL.pink, 0.95, loadTex(`${run.base}/mem/${pad4(best.idx)}.jpg`));
      fr.position.copy(vec(best.pos)); fr.quaternion.copy(quat(best.wxyz));
      // same look as a chosen frontier's photo: red border, drawn over walls, labelled, arrow to what it shows
      const fsc = 0.95, fh = fsc * Math.tan(0.45), fw = fh * 4 / 3, fb = 0.045;
      const o4 = [[-fw - fb, -fh - fb], [fw + fb, -fh - fb], [fw + fb, fh + fb], [-fw - fb, fh + fb]], i4 = [[-fw, -fh], [fw, -fh], [fw, fh], [-fw, fh]];
      const bp = []; o4.concat(i4).forEach((v) => bp.push(v[0], v[1], fsc));
      const bgeo = new THREE.BufferGeometry(); bgeo.setAttribute('position', new THREE.Float32BufferAttribute(bp, 3));
      bgeo.setIndex([0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7]);
      fr.add(new THREE.Mesh(bgeo, new THREE.MeshBasicMaterial({ color: COL.pink, side: THREE.DoubleSide })));
      fr.traverse((o) => { if (o.material) { o.material.depthTest = false; o.material.transparent = true; o.renderOrder = 9; } });
      fr.userData.hit = true;
      G.add(fr); answerObjs.push(fr);
      const seenTag = makeTag('seen from here', CSS.pink);
      seenTag.position.copy(vec(best.pos)); seenTag.position.z += 1.5;
      G.add(seenTag); answerObjs.push(seenTag);
      dimKeyframes(0.3, best.idx);            // the hit gets its own larger red frustum; the rest step back
      const om = q.object_mesh;
      if (om) {                                // the object the memory points at, painted green
        const holder = new THREE.Group(); G.add(holder); answerObjs.push(holder);
        paintObject(holder, `${run.base}/${om.file}`, q.text, om);
      }
      // camera: behind and above the keyframe, looking the way it looked
      const f = new THREE.Vector3(0, 0, 1).applyQuaternion(quat(best.wxyz)); f.z = 0; f.normalize();
      const kf = new THREE.Vector3(best.pos[0], best.pos[1], run.floorZ + 0.6);
      const at = om ? kf.clone().lerp(new THREE.Vector3(om.centre[0], om.centre[1], run.floorZ + 0.6), 0.5)   // keyframe and object both in view
        : kf.clone().addScaledVector(f, 2.0);
      const from = new THREE.Vector3(best.pos[0], best.pos[1], run.floorZ).addScaledVector(f, -4.6); from.z += topView ? 10 : 6.2;
      flyTo = { target: toWorld(at), pos: toWorld(from) };
    } else {
      const ranked = q.frontiers.slice(0, 3);
      dimKeyframes(0.3);
      const rankOf = new Map(ranked.map((r) => [r.idx, r]));
      pins.forEach((g, idx) => {
        if (!g.visible) return;
        const r = rankOf.get(idx);
        if (!r) { stylePin(g, COL.grey, 0.7, 0.45); return; }
        const isSel = idx === (focusIdx ?? ranked[0].idx);
        stylePin(g, COL.violet, isSel ? 1.9 : 1.2, 1, isSel, isSel);      // only the chosen frontier shows its photo
        setTag(g, pct(r.vlm_prob), CSS.violet, String(r.rank));
        g.userData.tagText = 'answer';
        if (isSel) g.userData.tag.position.z = 2.4;   // lift the chosen label above its neighbours
      });
      const sel = run.byIdx.get(focusIdx ?? ranked[0].idx);
      // no dotted trail from the robot to the chosen frontier (removed for Isaac too)
      const selShot = pins.get(sel.idx)?.userData.shot;
      focus([vec(sel.pos), robotPos].concat(selShot ? [vec(selShot.pos)] : [], ranked.map((r) => vec(run.byIdx.get(r.idx).pos))));
    }
    if (phase === 'checked') showTruth();
  }

  function showTruth() {
    gtObjs.forEach((o) => o.parent && o.parent.remove(o)); gtObjs = [];
    if (!query || !query.gt) return;
    const pts = [];
    if (query.prior) {
      const p = query.prior;
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.4, 0.035, 10, 48),
        new THREE.MeshBasicMaterial({ color: COL.pink, depthTest: false, transparent: true, opacity: 0.8 }));
      ring.position.set(p[0], p[1], run.floorZ + 0.12); ring.renderOrder = 7;
      const tag = makeTag(`${query.text} was here`, CSS.pink);
      tag.position.set(p[0], p[1], run.floorZ + 1.1);
      G.add(tag); gtObjs.push(tag); pts.push(new THREE.Vector3(p[0], p[1], run.floorZ));
    }
    query.gt.slice(0, 4).forEach((p) => {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.05, 10, 48),
        new THREE.MeshBasicMaterial({ color: COL.green, depthTest: false, transparent: true }));
      ring.position.set(p[0], p[1], run.floorZ + 0.12); ring.renderOrder = 7; ring.userData.pulse = true;
      const tag = makeTag(`${query.text} is here`, CSS.green);
      tag.position.set(p[0], p[1], run.floorZ + 1.1);
      G.add(tag); gtObjs.push(tag); pts.push(new THREE.Vector3(p[0], p[1], run.floorZ));
      if (!query.found_mesh) { G.add(ring); gtObjs.push(ring); }   // the object's own mesh is painted instead of a ring
    });
    const target = query.verdict === 'recall'
      ? query.keyframes.filter((r) => r.vlm_prob != null).sort((a, b) => b.vlm_prob - a.vlm_prob)[0]
      : query.frontiers[0];
    if (target) pts.push(vec(run.byIdx.get(focusIdx ?? target.idx).pos));
    pts.push(robot.position.clone());
    focus(pts);
  }

  function showTruthPrior() {                 // mark the remembered (now empty) place
    const p = query.prior; if (!p) return;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.4, 0.035, 10, 48),
      new THREE.MeshBasicMaterial({ color: COL.pink, depthTest: false, transparent: true, opacity: 0.8 }));
    ring.position.set(p[0], p[1], run.floorZ + 0.12); ring.renderOrder = 7;
    const tag = makeTag(`${query.text} was here`, CSS.pink);
    tag.position.set(p[0], p[1], run.floorZ + 1.1);
    G.add(tag); gtObjs.push(tag);
  }

  // ------------------------------------------------------------------ camera
  const toWorld = (v) => v.clone().applyMatrix4(world.matrixWorld);
  function focus(localPts) {
    const pts = localPts.map(toWorld);
    const b = new THREE.Box3().setFromPoints(pts);
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(b.getSize(new THREE.Vector3()).length() * 0.5, 4.6);
    const dir = topView ? new THREE.Vector3(0, 1, 0.001)
      : new THREE.Vector3(0.17, 0.82, 0.55).normalize();
    flyTo = { target: c, pos: c.clone().add(dir.multiplyScalar(r * 2.5)) };
  }
  function startView(instant = false, p = run.steps[0].pos) {   // closer in on where the robot starts; the overview returns when it is done
    const t = toWorld(new THREE.Vector3(p[0], p[1], run.floorZ));
    const d = Math.min(Math.max(size.x, size.z) * 0.7, 13);
    t.z -= d * 0.13;                           // robot sits just below the centre, clear of the Start button
    const pos = topView ? t.clone().add(new THREE.Vector3(0, d * 1.15, 0.01))
      : t.clone().add(new THREE.Vector3(d * 0.14, d * 0.82, d * 0.56));
    if (instant) { camera.position.copy(pos); controls.target.copy(t); controls.update(); flyTo = null; } else flyTo = { target: t, pos };
  }
  function setView(isTop, instant = false) {
    topView = isTop; viewBtn.textContent = isTop ? '3D view' : 'Top view';
    const d = Math.max(size.x, size.z);
    const t = center.clone(); t.y = center.y - size.y * 0.3;
    const pos = isTop ? t.clone().add(new THREE.Vector3(0, d * 0.98, 0.01))
      : t.clone().add(new THREE.Vector3(d * 0.12, d * 0.7, d * 0.46));
    if (instant) { camera.position.copy(pos); controls.target.copy(t); controls.update(); flyTo = null; } else flyTo = { target: t, pos };
  }

  // ------------------------------------------------------------------ UI
  const btn = (label, cls, fn) => { const b = el('button', cls, label); b.addEventListener('click', fn); return b; };

  function renderCard() {
    card.innerHTML = '';
    card.classList.toggle('ms-on', !!query);
    if (!query) return;
    if (phase === 'followed' && follow && follow.story) {   // arrived: what the robot sees at the end
      const fs = follow.f.steps; let k = fs.length - 1; while (k > 0 && fs[k].frame == null) k--;
      const found = follow.f.found !== false;
      card.dataset.kind = found ? 'found' : 'seed';
      card.append(el('div', 'ms-kicker', found ? 'Found' : 'Not found'));
      card.append(el('h4', null, found ? `Found the ${esc(query.text)}.` : `The ${esc(query.text)} was not found in time.`));
      if (fs[k].frame != null) card.append(el('figure', null, `<img src="${run.base}/frames/${pad4(fs[k].frame)}.jpg" alt="">
        <figcaption>What the robot sees at the end</figcaption>`));
      return;
    }
    const q = query, stale = !!(follow && follow.stale && q.frontiers && q.frontiers.length);
    const recall = q.verdict === 'recall' && !stale;
    const rows = recall ? recallRows(q)
      : q.frontiers.slice(0, 3);
    const sel = rows.find((r) => r.idx === focusIdx) || rows[0];
    const m = run.byIdx.get(sel.idx);
    card.dataset.kind = recall ? 'recall' : 'seed';
    card.append(el('div', 'ms-kicker', recall ? 'Memory' : 'Frontier'));
    card.append(el('h4', null, stale ? `The ${esc(q.text)} is not where I remembered it.` : recall
      ? `I have seen ${article(q.text)} ${esc(q.text)}.`
      : `I have not seen ${article(q.text)} ${esc(q.text)} yet.`));
    let checkEl = null;
    if (withCheck && q.gt && q.check && !q.follow) {
      if (phase !== 'checked') {
        checkEl = (btn(recall ? 'Check against ground truth' : 'Reveal the hidden rooms', 'ms-btn ms-btn--check', () => check()));
      } else {
        const c = q.check;
        checkEl = (el('div', 'ms-truth', recall
          ? `<b>Ground truth</b> An annotated ${esc(q.text)} is ${c.object_dist.toFixed(1)} m ahead of this view.`
          : `<b>Ground truth</b> The nearest ${esc(q.text)} is ${c.object_dist.toFixed(1)} m from frontier 1${
            c.gt_rank === 1 ? `, the closest of all ${c.n_frontiers} frontiers.` : ` (${c.gt_rank === 2 ? '2nd' : (c.gt_rank === 3 ? '3rd' : `${c.gt_rank}th`)} closest of ${c.n_frontiers}).`}`));
      }
    }
    if (checkEl && phase === 'checked') card.append(checkEl);
    const fig = el('figure', null, `<img src="${run.base}/mem/${pad4(sel.idx)}.jpg" alt="">
      <figcaption>${recall ? 'What the robot saw' : 'What the robot saw when it noticed this frontier'}</figcaption>`);
    card.append(fig);
    if (rows.length > 1) {
      const list = el('div', 'ms-alts');
      rows.forEach((r, i) => {
        const mm = run.byIdx.get(r.idx);
        const b = el('button', (r === sel ? 'is-on' : '') + (recall ? '' : ' is-bar'),
          `<b>${recall ? `#${i + 1}` : r.rank}</b><span>${recall ? `step ${mm.birth_step}` : ''}</span>
           <i><u style="width:${pct(r.vlm_prob)}"></u></i><em>${pct(r.vlm_prob)}</em>`);
        b.addEventListener('click', () => {
          focusIdx = r.idx;
          if (stale) styleSeeded(); else showAnswer();   // mid-replay: only switch which frontier is shown
          renderCard();
        });
        list.append(b);
      });
      card.append(list);
    }
    if (checkEl && phase !== 'checked') card.append(checkEl);
  }

  function render() {
    startBtn.classList.toggle('ms-on', phase === 'intro');
    pip.classList.toggle('ms-on', phase === 'nav' || phase === 'follow');
    progress.classList.toggle('ms-on', phase === 'nav' || phase === 'follow');
    actions.innerHTML = '';
    // known place: the follow-up task is the object just found, so there is nothing to pick, only the replay to watch
    const q0 = run.queries.length === 1 ? run.queries[0] : null;
    const direct = q0 && run.sim === 'isaac' && (q0.case === 'recall' || q0.case === 'stale' || q0.case === 'seed') && q0.text === run.explore_target && q0.follow && q0.follow.steps.length > 1 ? q0 : null;
    const asking = phase === 'ask' || phase === 'answer' || phase === 'checked' || phase === 'followed';
    guide.classList.toggle('ms-on', asking && !direct);   // one fixed follow-up: no legend needed
    if (asking) {
      const kinds = new Set(run.queries.map((q) => q.verdict));
      guide.innerHTML = (kinds.has('recall') ? `<span><i style="background:${CSS.blue}"></i><b>Seen before:</b> answered from a memory keyframe</span>` : '')
        + (kinds.has('seed') ? `<span><i style="background:${CSS.amber}"></i><b>Not seen yet:</b> answered by the most promising frontier</span>` : '')
        + (run.queries.some((q) => q.follow) ? '<span><b>▶ Watch the robot go</b> replays what it actually did next</span>' : '');
    }
    const t = `<b>${esc(run.explore_target || run.target)}</b>`;
    const sib = groupOf(run.id);
    task.innerHTML = sib.length > 1
      ? `<b>Task</b><select class="ms-tasksel" aria-label="Task">${sib.map((r) => `<option value="${r.id}"${r.id === run.id ? ' selected' : ''}>${esc(taskLabel(r))}</option>`).join('')}</select>`
      : `<b>Task</b>${esc(taskLabel(manifest.runs.find((r) => r.id === run.id) || run))}`;
    if (phase === 'intro') {
      caption.innerHTML = run.explore_only ? 'A robot starts in an apartment it has never seen and explores it, building its memory.'
        : `A robot starts in ${run.sim === 'isaac' ? 'an apartment' : 'a home'} it has never seen. First task: find the ${t}.`;
    } else if (phase === 'nav') {
      const spotted = run.goal_mesh && run.goal_mesh.from_step != null && step >= run.goal_mesh.from_step;
      caption.innerHTML = spotted ? `Spotted the ${t} (green). Driving to it.` : `${run.explore_only ? 'Exploring.' : `Looking for the ${t}.`} <span style="color:${CSS.blue}">Blue</span> is what it has seen,
        <span style="color:${CSS.amber}">yellow frustums</span> are frontiers.`;
      actions.append(btn(playing ? '❚❚ Pause' : '▶ Resume', 'ms-btn', () => { playing = !playing; render(); }),
        btn('Skip ⏭', 'ms-ghost', () => finish()));
    } else {
      if (phase === 'follow' || phase === 'followed') {
        const f = query.follow, st = phase === 'followed' ? 'end' : followStage();
        const gone = `It realises the <b>${esc(query.text)}</b> is not there any more, so it explores to find it.`;
        caption.innerHTML = st === 'reset' ? `The robot is back at its <b>starting position</b>.${query.case === 'recall' ? ` It is asked to find the <b>${esc(query.text)}</b> again. It has seen it before, so it can answer from memory.`
          : query.case === 'seed' ? ` Meanwhile, a <b>${esc(query.text)}</b> was placed in the apartment and the robot is asked to find it. It has never seen one, so it picks the most promising frontier it remembers.`
          : query.case === 'stale' ? ` Meanwhile, the <b>${esc(query.text)}</b> was moved and the robot is asked to find it again.` : ''}`
          : st === 'drive' ? (query.case === 'stale' ? `It remembers seeing the <b>${esc(query.text)}</b> here, so it drives there first.`
            : 'It drives straight there.')
          : st === 'seeded' ? (query.case === 'stale' ? gone : `Never seen: exploring from the remembered frontiers most likely to lead to the <b>${esc(query.text)}</b>…`)
          : direct ? ''
          : (f.found ? `Found the <b>${esc(query.text)}</b>${f.seconds ? ` ${Math.round(f.seconds)} s after being asked` : ''}${
              query.case === 'stale' ? ', at its new place' : (query.case === 'recall' ? ', right where it was remembered' : '')}.`
            : `The <b>${esc(query.text)}</b> was not found within the time budget.`);
      } else if (!query && direct) {
        caption.innerHTML = direct.case === 'stale'
          ? `Found the <b>${esc(direct.text)}</b>.`
          : direct.case === 'seed' ? `The robot has explored the whole apartment but has not spotted a <b>${esc(direct.text)}</b>, as there is none.`
          : `Found the <b>${esc(direct.text)}</b>.`;
      } else if (!query) {
        const moved = run.queries[0] && run.queries[0].case === 'stale';
        caption.innerHTML = run.sim === 'isaac'
          ? `${moved ? `While the robot was away, the <b>${esc(run.queries[0].text)}</b> was moved. ` : ''}<b>${run.explore_target && run.explore_target !== run.queries[0].text ? 'Now ask for something it never saw:' : 'Now ask for it:'}</b>`
          : '<b>Now ask for something else:</b>';
      } else if (query.follow) {
        caption.innerHTML = 'Press <b>▶ Watch the robot go</b> to see what the robot actually did next.';
      } else {
        caption.innerHTML = '';
      }
      if (phase === 'follow' && follow.wait) {
        actions.append(btn(follow.waitLabel || '▶ Watch the robot go', 'ms-ghost ms-go', () => {
          follow.wait = false; playing = true;
          (follow.change || []).forEach((o) => { o.visible = false; });
          render();
        }));
      } else if (phase === 'follow') {
        actions.append(btn(playing ? '❚❚ Pause' : '▶ Resume', 'ms-btn', () => { playing = !playing; render(); }),
          btn('Skip ⏭', 'ms-ghost', () => skipFollow()));
      } else {
        // the camera stays on where the robot sets off from, as at the very start, instead of flying to the memory hit
        if (direct && !query) actions.append(btn('Next ▶', 'ms-ghost ms-go', () => { ask(direct); startFollow(); }));
        if (!direct) run.queries.forEach((q) => {
          const b = btn(esc(q.text), `ms-chip ${query === q ? 'is-on' : ''}`, () => ask(q));
          b.dataset.kind = q.verdict; actions.append(b);
        });
        if (query && query.follow && query.follow.steps.length > 1 && !(direct && phase === 'followed')) {
          actions.append(btn(phase === 'followed' ? '↺ Watch again' : '▶ Watch the robot go', direct ? 'ms-ghost ms-go' : 'ms-btn ms-btn--go',
            () => { showAnswer(); startFollow(); if (direct) startView(false, direct.follow.steps[0].pos); }));
        }
      }
      if (!direct || phase === 'followed') actions.append(btn('↺ Replay', 'ms-ghost', () => { ask(null); phase = 'intro'; setStep(0); startView(); render(); }));
    }
    if (goalObj) goalObj.visible = goalObj.visible && !query || (!query && phase === 'ask');
    // the answer panel goes once the robot sets off; a story run brings up the robot's final view when it arrives
    if (phase === 'follow' && !(direct && follow.wait)) card.classList.remove('ms-on'); else renderCard();
    // story runs: the scene only changes (object moved / put in) once the viewer presses Next
    showAssets(direct ? (phase === 'follow' || phase === 'followed') : !(phase === 'intro' || phase === 'nav'));
  }

  function play() { if (step >= run.last) setStep(0); if (step === 0) startView(); playing = true; phase = 'nav'; render(); }
  function finish() {
    playing = false; setStep(run.last); phase = 'ask'; setView(topView); render();
  }
  function ask(q) {
    if (phase === 'intro' || phase === 'nav') { playing = false; setStep(run.last); }
    if (follow) { setStep(run.last); follow = null; }
    query = q; focusIdx = null; phase = q ? 'answer' : 'ask';
    revealTarget = 0;
    if (q) showAnswer(); else { clearAnswer(); setView(topView); }
    render();
  }
  function check() { phase = 'checked'; revealTarget = 1; showTruth(); render(); }

  // ------------------------------------------------------------------ events
  sceneSel.addEventListener('change', () => loadRun(sceneSel.value));
  startBtn.addEventListener('click', () => play());
  viewBtn.addEventListener('click', () => { setView(!topView); if (phase === 'intro') startView(); if (query) showAnswer(); });
  controls.addEventListener('start', () => { flyTo = null; hint.classList.add('ms-gone'); });

  const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
  renderer.domElement.addEventListener('pointermove', (e) => {
    const r = renderer.domElement.getBoundingClientRect();
    mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(mouse, camera);
    const hit = ray.intersectObjects(hits.filter((h) => h.visible && (h.parent.visible)), false)[0];
    const overPin = hit && hit.object.userData.pin || null;      // hovering a frontier pin shows where its image was taken
    if (overPin !== hoverPin) {
      const was = hoverPin; hoverPin = overPin;
      [was, overPin].forEach((g) => { if (g) g.userData.frustum.visible = g.userData.link.visible = g.userData.cam || hoverPin === g; });
    }
    if (!hit) { tooltip.classList.remove('ms-on'); return; }
    const m = hit.object.userData.mem;
    tooltip.innerHTML = `<img src="${run.base}/mem/${pad4(m.idx)}.jpg" alt="">
      <div>${m.type === 'keyframe' ? '<b>Memory keyframe</b>' : '<b>Frontier</b><br>not explored yet'}${withCheck ? `<br>id ${m.idx}` : ''}</div>`;
    tooltip.style.left = `${Math.min(e.clientX - r.left + 14, r.width - 250)}px`;
    tooltip.style.top = `${e.clientY - r.top + 14}px`;
    tooltip.classList.add('ms-on');
  });
  renderer.domElement.addEventListener('pointerleave', () => tooltip.classList.remove('ms-on'));

  let viewShift = 0;                         // px the picture is shifted left to clear the answer card
  function resize() {
    const w = canvasWrap.clientWidth, h = canvasWrap.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false); camera.aspect = w / h;
    camera.setViewOffset(w, h, Math.round(viewShift), Math.round(h * 0.07), w, h);
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(canvasWrap);

  // ------------------------------------------------------------------ loop
  const clock = new THREE.Clock();
  // Isaac records one entry per rendered frame, HM3D one per action (0.25 m forward or a 30 degree turn).
  // Pace Isaac by distance and turning so that the robot moves about as fast on screen as in HM3D.
  const yawOf = (st) => { const f = new THREE.Vector3(0, 0, 1).applyQuaternion(quat(st.wxyz)); return Math.atan2(f.y, f.x); };
  function paceOf(s0, s1) {
    const d = Math.hypot(s1.pos[0] - s0.pos[0], s1.pos[1] - s0.pos[1]);
    let dy = Math.abs(yawOf(s1) - yawOf(s0)); if (dy > Math.PI) dy = 2 * Math.PI - dy;
    return Math.max(d / (0.25 / STEP_SECONDS), dy / ((Math.PI / 6) / (STEP_SECONDS * 0.4)), 0.003);
  }
  function tick() {
    const dt = Math.min(clock.getDelta(), 0.1), now = performance.now() / 1000;
    if (run && playing && phase === 'nav') {
      acc += dt * speed;
      while (playing) {
        const a = run.steps[step].pos, b = run.steps[Math.min(step + 1, run.last)].pos;
        const need = run.sim === 'isaac' ? paceOf(run.steps[step], run.steps[Math.min(step + 1, run.last)])
          : (Math.hypot(b[0] - a[0], b[1] - a[1]) > 0.03 ? STEP_SECONDS : STEP_SECONDS * 0.4) * Math.min(1, 250 / run.steps.length);
        if (acc < need) break;
        acc -= need;
        if (step >= run.last) finish(); else { setStep(step + 1); if (run.goal_mesh && step === run.goal_mesh.from_step) render(); }
      }
    }
    if (run && playing && phase === 'follow') {
      acc += dt * speed;
      while (playing && phase === 'follow') {
        if (follow.hold > 0) { follow.hold -= dt; acc = 0; break; }
        const fNeed = run.sim === 'isaac' ? paceOf(follow.f.steps[follow.i], follow.f.steps[Math.min(follow.i + 1, follow.f.steps.length - 1)]) : 0.045;
        if (acc < fNeed) break;
        acc -= fNeed;
        const before = followStage();
        if (follow.i >= follow.f.steps.length - 1) { finishFollow(); break; }
        setFollowStep(follow.i + 1);
        const after = followStage();
        if (after === 'end') { finishFollow(); break; }   // arrived: no pause, the Replay button comes up at once
        if (after !== before) {                // a beat changed: pause on it and update the caption
          follow.hold = before === 'reset' ? 0 : 2.6;
          if (before === 'reset') follow.startTag.visible = false;
          if (after === 'seeded') enterSeeded();
          render();
        }
      }
    }
    if (run) {
      fogU.uRevealAll.value += (revealTarget - fogU.uRevealAll.value) * Math.min(1, dt * 3.5);
      answerObjs.forEach((g) => {
        if (!g.userData.curve) return;
        g.children.forEach((s, i) => {
          const u = ((i / g.userData.n) + now * 0.22) % 1;
          s.position.copy(g.userData.curve.getPoint(u));
          s.material.opacity = Math.sin(u * Math.PI);
        });
      });
      const pulse = 1 + 0.14 * Math.sin(now * 4);
      answerObjs.forEach((o) => { if (o.userData.pulse && o.visible) { o.scale.setScalar(1 + 0.3 * (0.5 + 0.5 * Math.sin(now * 3))); } });
      gtObjs.forEach((o) => { if (o.userData.pulse) o.scale.setScalar(pulse); });
      if (goalRing.visible) goalRing.scale.setScalar(pulse);
    }
    const wantShift = (query && canvasWrap.clientWidth > 820) ? 165 : 0;
    if (Math.abs(wantShift - viewShift) > 0.5) { viewShift += (wantShift - viewShift) * Math.min(1, dt * 5); resize(); }
    if (flyTo) {
      const k = Math.min(1, dt * 3);
      camera.position.lerp(flyTo.pos, k); controls.target.lerp(flyTo.target, k);
      if (camera.position.distanceTo(flyTo.pos) < 0.03) flyTo = null;
    }
    controls.update();
    renderer.render(scene, camera);
    requestAnimationFrame(tick);
  }

  resize();
  await loadRun(opts.run && manifest.runs.some((r) => r.id === opts.run) ? opts.run : manifest.runs[0].id);
  sceneSel.value = (groupOf(run.id)[0] || run).id;
  tick();
  if (opts.autoplay) {
    new IntersectionObserver((es, ob) => {
      if (es[0].isIntersecting && phase === 'intro') { play(); ob.disconnect(); }
    }, { threshold: 0.6 }).observe(root);
  }
  const settle = () => { viewShift = (query && canvasWrap.clientWidth > 820) ? 165 : 0; resize(); if (flyTo) { camera.position.copy(flyTo.pos); controls.target.copy(flyTo.target); flyTo = null; } fogU.uRevealAll.value = revealTarget; };
  return {                                   // hooks for screenshots / tests
    get run() { return run; },
    setStep: (s) => { phase = 'nav'; setStep(s); if (step >= run.last) finish(); else render(); settle(); },
    query: (i) => { ask(run.queries[i]); settle(); },
    check: () => { check(); settle(); },
    follow: (i) => { showAnswer(); startFollow(); playing = false; for (let k = 1; k <= i; k++) setFollowStep(k); if (i >= follow.f.steps.length - 1) finishFollow(); render(); settle(); },
    top: (on) => { setView(on, true); if (query) { showAnswer(); settle(); } },
  };
}
