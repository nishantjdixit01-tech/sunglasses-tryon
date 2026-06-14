/* =========================================================
   arRenderer.js  —  Three.js (WebGL) drop-in replacement
   =========================================================
   PUBLIC INTERFACE (unchanged — ui.js / FaceTracker / ProductStore
   / camera.js are all untouched):

     new ARRenderer(canvas, store)
     renderer.resize(w, h)
     renderer.render(image, pose)     // pose = FaceTracker pose | null
     renderer.setCompare(on)
     renderer.capture()               // -> PNG data URL (camera + 3D glasses)

   SELF-CONTAINED THREE.JS LOADING
   --------------------------------
   This file loads three.js + GLTFLoader itself, via dynamic import()
   of the ESM build by FULL URL (no importmap, no <script> edits, no
   bare specifiers). That is why NO other file needs changing — you
   literally only swap arRenderer.js.

   Because the import is async, render()/capture() are safe to call
   before three.js has finished downloading: they simply draw the
   mirrored webcam (and a "Loading 3D" note) until the engine is ready.

   3D MODELS
   ---------
   - If a product has `model3D` (a .glb/.gltf URL) it is loaded + cached.
   - If not (today's catalogue), a real procedural 3D frame is built
     from the product's `shape` tag, so the app keeps working as-is.
   - 3D calibration is read from product.calibration.{scale,offsetX,
     offsetY,offsetZ,rotationX,rotationY,rotationZ} when present, and
     otherwise derived from existing fields with sane defaults.
   ========================================================= */

'use strict';

/* CDN — jsDelivr "+esm" endpoints.
   Why +esm: three's addon files (GLTFLoader) import the BARE specifier
   'three' internally. A plain URL import() would throw "failed to resolve
   module specifier 'three'" with no importmap. jsDelivr's +esm build
   rewrites that bare specifier to a full URL, so dynamic import() works
   standalone — which is what lets this stay a single-file drop-in. */
const THREE_URL  = 'https://cdn.jsdelivr.net/npm/three@0.160.0/+esm';
const GLTF_URL   = 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/GLTFLoader.js/+esm';

/* ---- renderer-local smoothing helpers ---- */
const lerp = (a, b, t) => a + (b - a) * t;
function lerpAngle(a, b, t) {
  let d = b - a;
  while (d >  Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return a + d * t;
}

class ARRenderer {
  /**
   * @param {HTMLCanvasElement} canvas  shared output canvas (becomes the WebGL canvas)
   * @param {ProductStore} store
   */
  constructor(canvas, store) {
    this.canvas = canvas;
    this.store = store;
    this.compare = false;
    this.watermark = 'LUMEN';

    this.THREE = null;
    this.GLTFLoader = null;
    this.engineReady = false;

    this._lastImage = null;
    this._w = 0; this._h = 0;
    this._modelCache = new Map();    // id -> THREE.Group (master)
    this._loadingIds = new Set();
    this._currentModel = null;
    this._currentId = null;
    this._modelReady = false;

    this._s = { x: 0, y: 0, z: 0, sx: 1, rx: 0, ry: 0, rz: 0, init: false };

    // occlusion: invisible face mask + nose occluder (depth-only)
    this._occluder = null;
    this._occGeo = null;

    // debug / calibration workflow
    this.debug = false;
    this._dbgFps = 0; this._dbgLastTs = 0;
    this._lightInfo = null;
    this._dbgCanvas = null; this._dbgCtx = null;
    this._calOverride = { offsetX: 0, offsetY: 0, offsetZ: 0, scale: 1 }; // live keyboard nudges
    this._installDebugKeys();

    // background 2D canvas (mirrored webcam) sits behind the GL canvas
    this._bg = document.createElement('canvas');
    this._bgCtx = this._bg.getContext('2d');
    this._mountBackground();

    // kick off async engine load; render() tolerates the gap
    this._bootPromise = this._boot().catch((e) => console.error('[ARRenderer] boot failed', e));
  }

  /* ============ async engine boot ============ */
  async _boot() {
    const THREE = await import(/* webpackIgnore: true */ THREE_URL);
    const { GLTFLoader } = await import(/* webpackIgnore: true */ GLTF_URL);
    this.THREE = THREE;
    this.GLTFLoader = GLTFLoader;
    this._initThree();
    this.engineReady = true;
    this._preloadAll();
    if (this._w && this._h) this.resize(this._w, this._h);
  }

  /* ============ 1. THREE.JS SETUP ============ */
  _initThree() {
    const THREE = this.THREE;
    const lowEnd = (navigator.hardwareConcurrency || 8) <= 4;

    this.three = new THREE.WebGLRenderer({
      canvas: this.canvas,
      alpha: true,                      // transparent clear -> bg layer shows through
      antialias: !lowEnd,               // 8. AA off on low-end devices
      preserveDrawingBuffer: true,      // 9. required for capture()/toDataURL
    });
    this.three.setClearColor(0x000000, 0);
    this.three.setPixelRatio(Math.min(window.devicePixelRatio || 1, lowEnd ? 1.5 : 2)); // 8. pixel-ratio limit
    if ('outputColorSpace' in this.three && THREE.SRGBColorSpace) {
      this.three.outputColorSpace = THREE.SRGBColorSpace;
    }

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.1, 1000);
    this.camera.position.set(0, 0, 0);
    this.camera.lookAt(0, 0, -1);
    this._DEPTH_PLANE = 10;             // glasses live on this z-plane in world space

    this._addLights();
    this._buildOccluder();
  }

  /* ============ 2. OCCLUSION ============
     An invisible mesh that writes DEPTH but no color. Rendered after the
     glasses, it lets the real face/nose hide parts of the frame that sit
     behind it (temple arms wrapping the cheeks, the bridge behind the
     nose), instead of the glasses always painting on top.

     We approximate the face surface with a small set of tracked points:
     a low-poly "nose ridge + cheek" patch built each frame from the live
     landmarks, plus a forehead-to-cheek face plane. Depth-only so it is
     invisible but still occludes. */
  _buildOccluder() {
    const THREE = this.THREE;
    // Full 468-vertex face mesh. Positions rewritten every frame from the
    // live landmarks; the triangle INDEX list is the official FaceMesh
    // topology (fetched at runtime, see _loadTessellation). Until it loads
    // we fall back to a coarse nose/cheek patch so occlusion still works.
    this._occGeo = new THREE.BufferGeometry();
    this._occVerts = new Float32Array(468 * 3);
    this._occGeo.setAttribute('position', new THREE.BufferAttribute(this._occVerts, 3));

    // coarse fallback index set (nose ridge + cheeks + brow) using known indices
    const L = LANDMARKS;
    this._coarseIndex = [
      L.NOSE_BRIDGE, L.NOSE_TIP, L.CHEEK_LEFT,
      L.NOSE_BRIDGE, L.CHEEK_RIGHT, L.NOSE_TIP,
      L.NOSE_BRIDGE, L.CHEEK_LEFT, L.LEFT_TEMPLE,
      L.NOSE_BRIDGE, L.RIGHT_TEMPLE, L.CHEEK_RIGHT,
      L.FOREHEAD_TOP, L.LEFT_TEMPLE, L.RIGHT_TEMPLE,
      L.CHIN, L.CHEEK_RIGHT, L.CHEEK_LEFT,
    ];
    this._occGeo.setIndex(this._coarseIndex);
    this._fullTopology = false;

    const occMat = new THREE.MeshBasicMaterial({
      colorWrite: false,        // invisible...
      depthWrite: true,         // ...but writes depth so it occludes
      depthTest: true,
    });
    this._occluder = new THREE.Mesh(this._occGeo, occMat);
    this._occluder.renderOrder = 2;     // after glasses (renderOrder 1)
    this._occluder.frustumCulled = false;
    this._occluder.visible = false;
    this.scene.add(this._occluder);

    this._loadTessellation();           // upgrade to full topology async
  }

  /* Fetch the official MediaPipe/tfjs FaceMesh triangle topology (a flat
     array of vertex-index triplets) and switch the occluder to it. Three
     sources, in order of preference; coarse patch stays if all fail. */
  async _loadTessellation() {
    // 1) already present from the @mediapipe/face_mesh global?
    if (Array.isArray(window.FACEMESH_TESSELATION)) {
      // global form is edge pairs; convert via tfjs triplet fetch instead.
    }
    const urls = [
      'https://cdn.jsdelivr.net/npm/@tensorflow-models/face-landmarks-detection@1.0.6/dist/constants.js',
    ];
    // The robust, dependency-light route: fetch the flat TRIANGULATION
    // triplet array hosted in the tfjs-models source.
    const TRI_URL = 'https://raw.githubusercontent.com/tensorflow/tfjs-models/master/face-landmarks-detection/src/constants.ts';
    try {
      const res = await fetch(TRI_URL, { mode: 'cors' });
      if (!res.ok) throw new Error('fetch failed');
      const text = await res.text();
      const tri = this._parseTriangulation(text);
      if (tri && tri.length >= 300) {
        this._occGeo.setIndex(tri);
        this._fullTopology = true;
      }
    } catch {
      /* keep coarse fallback — occlusion still functions, just lower-poly */
    }
  }

  /* Extract the flat integer triplet list from a constants source file. */
  _parseTriangulation(text) {
    const m = text.match(/TRIANGULATION\s*[:=]\s*\[([\s\S]*?)\]/);
    if (!m) return null;
    const nums = m[1].match(/\d+/g);
    if (!nums) return null;
    const arr = nums.map(Number).filter((n) => n >= 0 && n < 468);
    return (arr.length % 3 === 0) ? arr : arr.slice(0, arr.length - (arr.length % 3));
  }

  _mountBackground() {
    const gl = this.canvas, bg = this._bg;
    bg.style.position = 'absolute';
    bg.style.inset = '0';
    bg.style.width = '100%';
    bg.style.height = '100%';
    bg.style.objectFit = 'cover';
    bg.style.zIndex = '0';
    if (getComputedStyle(gl).position === 'static') gl.style.position = 'absolute';
    gl.style.zIndex = '1';
    gl.style.background = 'transparent';
    gl.parentNode && gl.parentNode.insertBefore(bg, gl);
  }

  /* ============ 5. LIGHTING + ENVIRONMENT ============ */
  _addLights() {
    const THREE = this.THREE;
    this._ambient = new THREE.AmbientLight(0xffffff, 0.9);           // ambient
    this.scene.add(this._ambient);
    this._keyLight = new THREE.DirectionalLight(0xffffff, 1.4);      // key / directional
    this._keyLight.position.set(0.5, 1, 2); this.scene.add(this._keyLight);
    const rim = new THREE.DirectionalLight(0xbfd4ff, 0.5);           // rim
    rim.position.set(-1, 0.4, 1.5); this.scene.add(rim);

    // baked procedural environment map for reflections (metal + glass)
    try {
      const pmrem = new THREE.PMREMGenerator(this.three);
      this._envMap = pmrem.fromScene(this._makeEnvScene(), 0.04).texture;
      this.scene.environment = this._envMap;
      pmrem.dispose();
    } catch { this._envMap = null; }
  }

  _makeEnvScene() {
    const THREE = this.THREE;
    const s = new THREE.Scene();
    const geo = new THREE.SphereGeometry(50, 16, 8);
    const mat = new THREE.MeshBasicMaterial({ side: THREE.BackSide, vertexColors: true });
    const colors = [], pos = geo.attributes.position;
    const top = new THREE.Color(0xf4efe6), bot = new THREE.Color(0x1a1610);
    for (let i = 0; i < pos.count; i++) {
      const t = (pos.getY(i) / 50 + 1) / 2;
      const c = bot.clone().lerp(top, t);
      colors.push(c.r, c.g, c.b);
    }
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    s.add(new THREE.Mesh(geo, mat));
    return s;
  }

  /* ============ MATCH CANVAS SIZE WITH WEBCAM ============ */
  resize(w, h) {
    if (!w || !h) return;
    this._w = w; this._h = h;
    this._bg.width = w; this._bg.height = h;
    if (!this.engineReady) return;
    this.three.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setCompare(on) { this.compare = on; }

  /* ============ 7. LOADING / CACHE / PRELOAD ============ */
  _preloadAll() {
    if (!this.store?.list) return;
    for (const p of this.store.list()) this._ensureModel(p);
  }

  _ensureModel(product) {
    if (!product || !this.engineReady) return;
    const id = product.id;
    if (this._modelCache.has(id) || this._loadingIds.has(id)) return;

    if (product.model3D && this.GLTFLoader) {
      this._loadingIds.add(id);
      const loader = new this.GLTFLoader();
      loader.load(
        product.model3D,
        (gltf) => {
          const root = gltf.scene || gltf.scenes?.[0];
          this._prepModel(root);
          this._modelCache.set(id, root);
          this._loadingIds.delete(id);
        },
        undefined,
        () => {                                       // load error -> procedural
          this._modelCache.set(id, this._buildProcedural(product));
          this._loadingIds.delete(id);
        }
      );
    } else {
      this._modelCache.set(id, this._buildProcedural(product));   // no URL -> procedural
    }
  }

  /* ============ 4. GLB normalization + material handling ============
     - Pivot: center horizontally, and put the vertical/of depth origin at
       the lens centre line (slightly above bbox center where the bridge
       sits) so rotation pivots where the glasses rest on the nose.
     - Normalize width to 1 unit (matches the pose scale convention).
     - Preserve original materials; only ADD env reflections.
     - Auto-detect lens-like meshes (by name) and ensure transparency +
       double-sided rendering so lenses read as glass, not opaque plates. */
  _prepModel(root) {
    const THREE = this.THREE;

    // recenter on bounding box, then lift pivot toward the bridge line
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3(); box.getSize(size);
    const center = new THREE.Vector3(); box.getCenter(center);
    // bridge sits a little above vertical centre of the frame footprint
    const bridgeY = center.y + size.y * 0.18;
    root.position.set(-center.x, -bridgeY, -center.z);

    const unit = size.x > 0 ? 1 / size.x : 1;            // width -> 1 unit
    root.scale.setScalar(unit);

    root.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach((mat) => {
        // preserve the asset's own material; just enrich it
        if (this._envMap) { mat.envMap = this._envMap; mat.envMapIntensity = mat.envMapIntensity ?? 1.0; }

        // detect lens by mesh/material name and make it glassy if so
        const name = `${o.name} ${mat.name || ''}`.toLowerCase();
        const looksLikeLens = /lens|glass|tint|shade/.test(name);
        if (looksLikeLens) {
          mat.transparent = true;
          if (mat.opacity >= 0.99) mat.opacity = 0.6;     // only if author left it opaque
          mat.side = THREE.DoubleSide;
          if ('transmission' in mat && mat.transmission === 0) mat.transmission = 0.6;
          mat.depthWrite = false;                          // see-through, don't block frame
        }
        mat.needsUpdate = true;
      });
    });
    return root;
  }

  /* ============ 2. PROCEDURAL 3D GLASSES (fallback) ============
     A real 3D frame from the product's `shape` tag: two lenses with a
     transparent glass material, a bridge over the nose, and two temple
     arms extending in -Z toward the ears. Normalized to ~1 unit wide. */
  _buildProcedural(product) {
    const THREE = this.THREE;
    const shape = product.shape || 'wayfarer';
    const g = new THREE.Group();

    const frameMat = new THREE.MeshStandardMaterial({
      color: shape === 'aviator' ? 0xc9a24b : 0x161616,
      metalness: shape === 'aviator' ? 0.9 : 0.4,
      roughness: shape === 'aviator' ? 0.25 : 0.5,
      envMap: this._envMap || null, envMapIntensity: 1.0,
    });
    const lensMat = new THREE.MeshPhysicalMaterial({
      color: shape === 'sport' ? 0x7a1f3d : 0x222a33,
      metalness: 0.0, roughness: 0.08,
      transmission: 0.85, transparent: true, opacity: 0.55,
      ior: 1.45, reflectivity: 0.6,
      envMap: this._envMap || null, envMapIntensity: 1.2,
    });

    const lensW = 0.42, lensH = 0.34, gap = 0.16;
    let lensGeo;
    if (shape === 'round') lensGeo = new THREE.CircleGeometry(0.22, 48);
    else if (shape === 'aviator') lensGeo = this._teardrop(0.24, 0.2);
    else if (shape === 'sport') { lensGeo = new THREE.PlaneGeometry(lensW * 1.1, lensH * 0.9, 8, 4); this._curve(lensGeo, 0.12); }
    else lensGeo = new THREE.PlaneGeometry(lensW, lensH);   // wayfarer / square

    const lensL = new THREE.Mesh(lensGeo, lensMat);
    const lensR = new THREE.Mesh(lensGeo, lensMat);
    lensL.position.set(-(lensW / 2 + gap / 2), 0, 0);
    lensR.position.set(+(lensW / 2 + gap / 2), 0, 0);

    if (shape !== 'sport') {
      const ringGeo = shape === 'round'
        ? new THREE.TorusGeometry(0.22, 0.022, 12, 40)
        : new THREE.TorusGeometry(0.26, 0.02, 10, 32);
      const ringL = new THREE.Mesh(ringGeo, frameMat);
      const ringR = new THREE.Mesh(ringGeo, frameMat);
      ringL.position.copy(lensL.position);
      ringR.position.copy(lensR.position);
      if (shape !== 'round') { ringL.scale.set(1, 0.62, 1); ringR.scale.set(1, 0.62, 1); }
      g.add(ringL, ringR);
    }

    const bridge = new THREE.Mesh(
      new THREE.CylinderGeometry(0.012, 0.012, gap + 0.04, 8), frameMat);
    bridge.rotation.z = Math.PI / 2; bridge.position.set(0, 0.08, 0);
    g.add(bridge);

    const armGeo = new THREE.CylinderGeometry(0.012, 0.012, 0.6, 8);
    const armL = new THREE.Mesh(armGeo, frameMat);
    const armR = new THREE.Mesh(armGeo, frameMat);
    armL.rotation.x = Math.PI / 2; armR.rotation.x = Math.PI / 2;
    armL.position.set(-(lensW + gap / 2), 0.06, -0.3);
    armR.position.set(+(lensW + gap / 2), 0.06, -0.3);
    g.add(armL, armR, lensL, lensR);

    const box = new THREE.Box3().setFromObject(g);
    const size = new THREE.Vector3(); box.getSize(size);
    if (size.x > 0) g.scale.setScalar(1 / size.x);     // normalize width -> 1 unit
    return g;
  }

  _teardrop(w, h) {
    const THREE = this.THREE;
    const s = new THREE.Shape();
    s.moveTo(-w, h * 0.6);
    s.bezierCurveTo(-w, -h, w, -h, w, h * 0.6);
    s.bezierCurveTo(w * 0.4, h, -w * 0.4, h, -w, h * 0.6);
    return new THREE.ShapeGeometry(s, 24);
  }
  _curve(geo, amount) {
    const p = geo.attributes.position;
    for (let i = 0; i < p.count; i++) { const x = p.getX(i); p.setZ(i, -amount * (x * x)); }
    p.needsUpdate = true; geo.computeVertexNormals();
  }

  /* ============ swap active model on product change ============ */
  _syncCurrent() {
    const product = this.store.current;
    if (!product) return;
    if (product.id === this._currentId && this._currentModel) return;

    this._ensureModel(product);
    const master = this._modelCache.get(product.id);
    if (!master) { this._modelReady = false; return; }   // still loading

    if (this._currentModel) {
      this.scene.remove(this._currentModel);
      this._disposeObject(this._currentModel);            // 9. dispose unused
    }
    this._currentModel = master.clone(true);
    this._currentModel.renderOrder = 1;        // glasses before the occluder (2)
    this.scene.add(this._currentModel);
    this._currentId = product.id;
    this._modelReady = true;
    this._s.init = false;                                  // re-seed smoothing on swap
  }

  /* ============ 3+4+6. POSE MAPPING + FITTING + INTERPOLATION ============ */
  _applyPose(pose) {
    const product = this.store.current;
    const cal = (product && product.calibration) || {};
    const m = this._currentModel;
    if (!m) return;

    const world = this._screenToWorld(pose.x, pose.y, this._DEPTH_PLANE);

    // 3D calibration (graceful fallback to existing fields/defaults)
    const ov = this._calOverride;
    const cScale = (cal.scale ?? 1) * ov.scale;
    const offX = (cal.offsetX ?? 0) * 0.001 + ov.offsetX;
    const offY = (cal.offsetY ?? 0) * 0.001 + ov.offsetY;
    const offZ = (cal.offsetZ ?? 0) + ov.offsetZ;
    const rOX = cal.rotationX ?? 0, rOY = cal.rotationY ?? 0, rOZ = cal.rotationZ ?? 0;
    const widthMul = cal.widthMultiplier ?? 1.1;

    // ---- real-world sizing (no manual guessing) ----
    // The 3D model is normalized to 1 unit wide. We want the rendered
    // glasses to span the product's real frame width. Anchor mm -> world
    // via the eye distance: adult outer-canthal eye span ≈ 90 mm maps to
    // pose.eyeDist (px) -> world. frame width = 2*lensWidth + bridgeWidth.
    let targetScale;
    const meas = product?.measurements;
    if (meas && meas.lensWidth && pose.eyeDist) {
      const frameMM = (meas.lensWidth * 2) + (meas.bridgeWidth || 0);
      const EYE_SPAN_MM = 90;                                   // outer eye corners
      const worldPerPx = this._pixelWidthToWorld(pose.eyeDist, this._DEPTH_PLANE) / pose.eyeDist;
      const mmToWorld = (worldPerPx * pose.eyeDist) / EYE_SPAN_MM;  // world units per mm
      targetScale = frameMM * mmToWorld * cScale;
    } else {
      // fallback: face-width proportion (legacy)
      const worldFaceW = this._pixelWidthToWorld(pose.width, this._DEPTH_PLANE);
      targetScale = worldFaceW * widthMul * cScale;
    }

    // depth -> Z nudge (closer face = larger span = slight push toward camera)
    const depthRef = pose.depth || pose.width || 1;
    const zPush = offZ + (depthRef / (this._w || 640) - 0.35) * 2.0;

    // pose.yaw/pitch/roll are now TRUE radians from the 3D head basis,
    // so map them 1:1 (no magic multipliers). Signs match the mirrored
    // view + Three.js axes; calibration rotation offsets are added on top.
    const t = {
      x: world.x + offX,
      y: world.y + offY,
      z: world.z + zPush,
      sx: targetScale,
      rz: pose.roll + rOZ,                  // roll  -> rotation.z
      ry: pose.yaw + rOY,                   // yaw   -> rotation.y
      rx: pose.pitch + rOX,                 // pitch -> rotation.x
    };

    const s = this._s;
    if (!s.init) { Object.assign(s, t, { init: true }); }
    else {
      const jump = Math.hypot(t.x - s.x, t.y - s.y);
      const posA = Math.min(0.6, 0.25 + jump * 8);   // adaptive: snappier on big moves
      s.x = lerp(s.x, t.x, posA);
      s.y = lerp(s.y, t.y, posA);
      s.z = lerp(s.z, t.z, 0.3);
      s.sx = lerp(s.sx, t.sx, 0.3);
      s.rz = lerpAngle(s.rz, t.rz, 0.4);
      s.ry = lerpAngle(s.ry, t.ry, 0.4);
      s.rx = lerpAngle(s.rx, t.rx, 0.4);
    }
    m.position.set(s.x, s.y, s.z);
    m.scale.setScalar(s.sx);
    m.rotation.set(s.rx, s.ry, s.rz);
  }

  // unproject a screen pixel (MIRRORED view) to a world point on z = -d
  _screenToWorld(px, py, d) {
    const THREE = this.THREE;
    const mx = (this._w - px);                          // account for horizontal mirror
    const ndcX = (mx / this._w) * 2 - 1;
    const ndcY = -((py / this._h) * 2 - 1);
    const v = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(this.camera);
    const dir = v.sub(this.camera.position).normalize();
    const dist = (-d - this.camera.position.z) / dir.z;
    return this.camera.position.clone().add(dir.multiplyScalar(dist));
  }
  _pixelWidthToWorld(pxW, d) {
    const a = this._screenToWorld(0, this._h / 2, d);
    const b = this._screenToWorld(pxW, this._h / 2, d);
    return Math.abs(a.x - b.x);
  }

  /* ============ OCCLUSION update ============
     Rebuild the depth-only face patch from live landmarks. We place it
     slightly IN FRONT of the glasses plane around the nose/cheeks so it
     hides frame parts that should sit behind the face, and behind the
     lens plane elsewhere. Positioned a touch nearer the camera than the
     glasses centre (smaller world z magnitude). */
  _updateOcclusion(pose) {
    if (!this._occluder || !pose?.raw) return;
    const lm = pose.raw;
    const W = this._w, H = this._h;
    const d = this._DEPTH_PLANE - 0.4;     // occluder slightly toward camera
    const v = this._occVerts;

    // Write a world-space position for EVERY landmark the geometry indexes.
    // With the full topology this fills all 468 verts; with the coarse
    // fallback only the referenced indices matter (others stay valid too).
    const n = Math.min(lm.length, 468);
    for (let i = 0; i < n; i++) {
      const p = this._screenToWorld(lm[i].x * W, lm[i].y * H, d);
      const k = i * 3;
      v[k] = p.x; v[k + 1] = p.y; v[k + 2] = p.z;
    }
    this._occGeo.attributes.position.needsUpdate = true;
    this._occGeo.computeVertexNormals();
    this._occluder.visible = true;
  }

  /* ============ 3. LIGHTING ESTIMATION FROM WEBCAM ============
     Sample the live frame to estimate scene brightness + color temperature,
     then nudge the ambient/key light intensity and tint, and the env-map
     intensity, so the glasses sit in the same light as the user's room.
     Sampled at low rate (every ~20 frames) — cheap. */
  _estimateLighting(image) {
    if (!image || !this.THREE) return;
    if ((this._lightTick = (this._lightTick || 0) + 1) % 20 !== 0) return;
    try {
      const c = this._lightCanvas || (this._lightCanvas = (() => {
        const cv = document.createElement('canvas'); cv.width = 16; cv.height = 16; return cv;
      })());
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0, 16, 16);
      const d = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, lum = 0, nn = d.length / 4;
      for (let i = 0; i < d.length; i += 4) {
        r += d[i]; g += d[i + 1]; b += d[i + 2];
        lum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      }
      r /= nn; g /= nn; b /= nn; lum /= nn;

      // brightness 0..1
      const bright = lum / 255;
      // warm/cool: red vs blue balance -> tint color for the key light
      const warmth = (r - b) / 255;                     // >0 warm, <0 cool
      const tint = new this.THREE.Color(
        1.0,
        1.0 - Math.max(0, -warmth) * 0.25,              // cool: drop green a touch
        1.0 - Math.max(0, warmth) * 0.3,                // warm: drop blue
      );

      if (this._keyLight) {
        this._keyLight.intensity = 0.7 + bright * 1.3;  // brighter room -> stronger key
        this._keyLight.color.copy(tint);
      }
      if (this._ambient) this._ambient.intensity = 0.5 + bright * 0.8;
      if (this.scene) this.scene.environmentIntensity = 0.6 + bright * 0.8;

      this._lightInfo = { bright: +bright.toFixed(2), warmth: +warmth.toFixed(2) };
    } catch { /* CORS-tainted frame: skip */ }
  }
  _installDebugKeys() {
    this._onKey = (e) => {
      if (e.key === 'd' || e.key === 'D') { this.debug = !this.debug; this._ensureDebugCanvas(); if (this._dbgCanvas) this._dbgCanvas.style.display = this.debug ? 'block' : 'none'; return; }
      if (!this.debug) return;
      const o = this._calOverride;
      const step = e.shiftKey ? 0.02 : 0.005;
      switch (e.key) {
        case 'ArrowLeft':  o.offsetX -= step; break;
        case 'ArrowRight': o.offsetX += step; break;
        case 'ArrowUp':    o.offsetY += step; break;
        case 'ArrowDown':  o.offsetY -= step; break;
        case 'PageUp':     o.offsetZ += step; break;
        case 'PageDown':   o.offsetZ -= step; break;
        case '+': case '=': o.scale *= 1.03; break;
        case '-': case '_': o.scale /= 1.03; break;
        case 'e': case 'E': this._exportCalibration(); return;
        case 'r': case 'R': this._calOverride = { offsetX: 0, offsetY: 0, offsetZ: 0, scale: 1 }; break;
        default: return;
      }
      e.preventDefault();
    };
    window.addEventListener('keydown', this._onKey);
  }

  _ensureDebugCanvas() {
    if (this._dbgCanvas || !this._w) return;
    const c = document.createElement('canvas');
    c.width = this._w; c.height = this._h;
    Object.assign(c.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%',
      objectFit: 'cover', zIndex: '2', pointerEvents: 'none', display: 'none',
    });
    this.canvas.parentNode?.insertBefore(c, this.canvas.nextSibling);
    this._dbgCanvas = c; this._dbgCtx = c.getContext('2d');
  }

  _drawDebug(pose) {
    this._ensureDebugCanvas();
    if (!this._dbgCtx) return;
    const ctx = this._dbgCtx, W = this._w, H = this._h;
    if (this._dbgCanvas.width !== W) { this._dbgCanvas.width = W; this._dbgCanvas.height = H; }
    ctx.clearRect(0, 0, W, H);
    if (!pose) return;

    // mirror to match the displayed video
    ctx.save();
    ctx.translate(W, 0); ctx.scale(-1, 1);

    // 1) landmarks (subsample for clarity)
    if (pose.raw) {
      ctx.fillStyle = 'rgba(232,162,61,.65)';
      for (let i = 0; i < pose.raw.length; i += 4) {
        ctx.fillRect(pose.raw[i].x * W - 1, pose.raw[i].y * H - 1, 2, 2);
      }
    }
    // 2) glasses anchor point
    ctx.fillStyle = '#4cd0a0';
    ctx.beginPath(); ctx.arc(pose.x, pose.y, 6, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#4cd0a0'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(pose.x - 14, pose.y); ctx.lineTo(pose.x + 14, pose.y);
    ctx.moveTo(pose.x, pose.y - 14); ctx.lineTo(pose.x, pose.y + 14); ctx.stroke();
    ctx.restore();

    // 3) readout (unmirrored text, top-left)
    const o = this._calOverride;
    const deg = (r) => (r * 180 / Math.PI).toFixed(1);
    const conf = pose.confidence ?? 1;
    const frozen = conf < 0.5;
    const loading = this._loadingIds.size;
    const li = this._lightInfo || { bright: '—', warmth: '—' };
    // JS heap (Chrome only; undefined elsewhere)
    const mem = performance.memory
      ? `${(performance.memory.usedJSHeapSize / 1048576).toFixed(0)}MB`
      : 'n/a';
    const lines = [
      `DEBUG (D)  arrows=offset  +/-=scale  E=export  R=reset`,
      `FPS ${this._dbgFps.toFixed(0)}   confidence ${(conf * 100).toFixed(0)}%${frozen ? '  [FROZEN]' : ''}`,
      `yaw ${deg(pose.yaw)}°   pitch ${deg(pose.pitch)}°   roll ${deg(pose.roll)}°`,
      `anchor ${pose.x.toFixed(0)},${pose.y.toFixed(0)}   faceW ${pose.width.toFixed(0)}px`,
      `scale ${this._s.sx.toFixed(3)}  (cal x${o.scale.toFixed(2)})`,
      `offset  x${o.offsetX.toFixed(3)} y${o.offsetY.toFixed(3)} z${o.offsetZ.toFixed(3)}`,
      `lighting  bright ${li.bright}  warmth ${li.warmth}`,
      `models loading ${loading}  topology ${this._fullTopology ? 'full' : 'coarse'}  heap ${mem}`,
    ];
    ctx.font = '13px ui-monospace, monospace';
    ctx.textBaseline = 'top';
    const pad = 8, lh = 18, boxW = 430, boxH = lines.length * lh + pad * 2;
    ctx.fillStyle = 'rgba(10,9,8,.72)';
    ctx.fillRect(8, 8, boxW, boxH);
    ctx.fillStyle = '#f4efe6';
    lines.forEach((t, i) => ctx.fillText(t, 8 + pad, 8 + pad + i * lh));
  }

  /** Build a calibration JSON for the current product and download it. */
  _exportCalibration() {
    const p = this.store.current; if (!p) return;
    const base = p.calibration || {};
    const o = this._calOverride;
    const out = {
      id: p.id, name: p.name,
      calibration: {
        scale: +(((base.scale ?? 1)) * o.scale).toFixed(4),
        offsetX: +(((base.offsetX ?? 0) / 1000) + o.offsetX).toFixed(4),
        offsetY: +(((base.offsetY ?? 0) / 1000) + o.offsetY).toFixed(4),
        offsetZ: +((base.offsetZ ?? 0) + o.offsetZ).toFixed(4),
        rotationX: base.rotationX ?? 0,
        rotationY: base.rotationY ?? 0,
        rotationZ: base.rotationZ ?? 0,
        widthMultiplier: base.widthMultiplier ?? 1.1,
      },
    };
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `calibration-${p.id}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  /* ============ MAIN RENDER ============ */
  render(image, pose) {
    this._lastImage = image;

    // background layer: mirrored webcam frame (always, even pre-engine)
    if (image && this._bgCtx && this._w) {
      const c = this._bgCtx;
      c.save();
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.translate(this._w, 0); c.scale(-1, 1);          // mirror (matches old renderer)
      c.drawImage(image, 0, 0, this._w, this._h);
      c.restore();
    }

    if (!this.engineReady) return;                       // 7. graceful pre-load state

    this._estimateLighting(image);                       // match room lighting
    this._syncCurrent();
    const showGlasses = !!pose && !this.compare;
    if (this._currentModel) this._currentModel.visible = showGlasses;
    if (pose && !this.compare && this._modelReady) {
      // Tracking confidence gate: when low (fast motion / partial face /
      // bad light), FREEZE the glasses at their last good transform rather
      // than letting them jump. The occluder still follows so the frozen
      // glasses are correctly hidden behind the face.
      const conf = pose.confidence ?? 1;
      this._lastConfidence = conf;
      if (conf >= 0.5) this._applyPose(pose);   // confident -> track
      // else: keep previous transform (frozen)
      this._updateOcclusion(pose);              // depth mask always follows
    } else if (this._occluder) {
      this._occluder.visible = false;
    }

    // render order: camera (bg canvas) -> glasses -> occluder (depth mask)
    this.three.render(this.scene, this.camera);

    // debug overlay (landmarks / anchor / readout) on its own canvas
    if (this.debug) {
      const now = performance.now();
      if (this._dbgLastTs) {
        const inst = 1000 / Math.max(1, now - this._dbgLastTs);
        this._dbgFps = this._dbgFps ? this._dbgFps * 0.9 + inst * 0.1 : inst;
      }
      this._dbgLastTs = now;
      this._drawDebug(pose);
    } else if (this._dbgCtx) this._dbgCtx.clearRect(0, 0, this._w, this._h);
  }

  /* ============ 9. CAPTURE (camera frame + 3D glasses together) ============ */
  capture() {
    try {
      const scale = (window.CONFIG?.CAPTURE_SCALE) || 2;
      const W = this._w, H = this._h;
      if (!W || !H) return null;
      const out = document.createElement('canvas');
      out.width = W * scale; out.height = H * scale;
      const c = out.getContext('2d');
      c.imageSmoothingQuality = 'high';

      c.drawImage(this._bg, 0, 0, out.width, out.height);        // 1) webcam (mirrored)
      if (this.engineReady) {
        this.three.render(this.scene, this.camera);              // ensure latest frame
        c.drawImage(this.canvas, 0, 0, out.width, out.height);   // 2) 3D glasses
      }

      const pad = 24 * scale;                                    // 3) watermark
      c.font = `${22 * scale}px "Fraunces", serif`;
      c.textAlign = 'right'; c.textBaseline = 'bottom';
      c.shadowColor = 'rgba(0,0,0,.5)'; c.shadowBlur = 8 * scale;
      c.fillStyle = 'rgba(244,239,230,.92)';
      c.fillText(`◐ ${this.watermark}`, out.width - pad, out.height - pad);

      return out.toDataURL('image/png');
    } catch { return null; }
  }

  /* ============ 8. DISPOSAL ============ */
  _disposeObject(obj) {
    obj.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        mats.forEach((mt) => {
          for (const k in mt) { if (mt[k]?.isTexture) mt[k].dispose(); }
          mt.dispose();
        });
      }
    });
  }
  dispose() {
    if (this._currentModel) { this.scene.remove(this._currentModel); this._disposeObject(this._currentModel); }
    this._modelCache.forEach((m) => this._disposeObject(m));
    this._modelCache.clear();
    this._occGeo?.dispose();
    this._occluder?.material?.dispose();
    this._envMap?.dispose();
    this.three?.dispose();
    if (this._onKey) window.removeEventListener('keydown', this._onKey);
    // remove sibling canvases we created so they don't leak on re-init
    this._bg?.remove();
    this._dbgCanvas?.remove();
    this._bg = this._bgCtx = this._dbgCanvas = this._dbgCtx = null;
    this._lightCanvas = null;
    this._currentModel = null;
  }
}

window.ARRenderer = ARRenderer;
