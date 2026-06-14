/* =========================================================
   ui.js  (product-readiness upgrade)
   App lifecycle + premium ecommerce UI.
   Adds: filters, face-shape analysis display, % match,
   virtual fit score, wishlist + cart, share card, lazy paging.
   AR engine (ARRenderer/FaceTracker/Camera) untouched.
   ========================================================= */

'use strict';

const $ = (id) => document.getElementById(id);
const el = {
  video: $('video'), canvas: $('output'),
  loading: $('loading'), errorScreen: $('errorScreen'),
  errorTitle: $('errorTitle'), errorSub: $('errorSub'),
  startGate: $('startGate'), startBtn: $('startBtn'), retryBtn: $('retryBtn'),
  tray: $('tray'), carousel: $('carousel'), trayTitle: $('trayTitle'),
  hud: $('hud'), fps: $('fps'),
  stageControls: $('stageControls'), toggleBtn: $('toggleBtn'),
  compareBadge: $('compareBadge'), captureBtn: $('captureBtn'),
  hint: $('stateHint'), liteBadge: $('liteBadge'),
  recoBanner: $('recoBanner'), recoText: $('recoText'),
  shotModal: $('shotModal'), shotImg: $('shotImg'),
  shotClose: $('shotClose'), shotSave: $('shotSave'), shotShare: $('shotShare'),
  cartCount: $('cartCount'),
  drawer: $('drawer'), drawerImg: $('drawerImg'), drawerBrand: $('drawerBrand'),
  drawerName: $('drawerName'), drawerPrice: $('drawerPrice'), drawerSize: $('drawerSize'),
  drawerFav: $('drawerFav'), drawerBuy: $('drawerBuy'), drawerClose: $('drawerClose'),
  drawerColors: $('drawerColors'), drawerMatch: $('drawerMatch'), drawerFit: $('drawerFit'),
  drawerReco: $('drawerReco'), drawerTry: $('drawerTry'),
  filterBtn: $('filterBtn'), filterSheet: $('filterSheet'), filterBody: $('filterBody'),
  filterApply: $('filterApply'), filterClear: $('filterClear'), filterClose: $('filterClose'),
};

const store = new ProductStore(1000);
const cameraMgr = new CameraManager(el.video);
let tracker = null, renderer = null;

const FRAME_MS = 1000 / CONFIG.FPS_CAP;
let lastRender = 0, fpsAvg = 0, lastTs = performance.now();
let latestPose = null, latestImage = null;
let running = false, comparing = false, cart = [];
let faceShape = null, faceConf = 0;
let activeFilters = {};

const thumb = (p) => p.thumbnail || fallbackSVG(p.frameShape);

/* =================== carousel =================== */
function buildCarousel() {
  let products = activeFilters && Object.keys(activeFilters).length
    ? store.filter(activeFilters) : store.list();
  if (faceShape) products = Recommend.rank(products, faceShape);

  el.carousel.innerHTML = '';
  products.slice(0, 60).forEach((p) => el.carousel.appendChild(productCard(p)));

  // "load more" chip for the 1000+ catalogue
  const more = document.createElement('button');
  more.className = 'load-more';
  more.textContent = 'Load more';
  more.addEventListener('click', () => { store.fetchPage(); buildCarousel(); });
  el.carousel.appendChild(more);
}

function productCard(p) {
  const match = faceShape ? Recommend.matchScore(p, faceShape) : 0;
  const isReco = match >= 90;
  const card = document.createElement('div');
  card.className = 'pcard' + (p.id === store.current?.id ? ' selected' : '');
  card.dataset.id = p.id;
  card.innerHTML = `
    ${isReco ? `<div class="pcard-badge">${match}% match</div>` : ''}
    <div class="pcard-img"><img src="${thumb(p)}" alt="${p.name}"
         crossorigin="anonymous" onerror="this.src='${fallbackSVG(p.frameShape)}'"></div>
    <div class="pcard-actions">
      <button class="btn-try" data-act="try">TRY ON</button>
      <button class="btn-fav ${store.isFavorite(p.id) ? 'on' : ''}" data-act="fav" title="Wishlist">♥</button>
    </div>`;
  card.querySelector('[data-act="try"]').addEventListener('click', () => selectProduct(p.id));
  card.querySelector('.pcard-img').addEventListener('click', () => openDrawer(p.id));
  card.querySelector('[data-act="fav"]').addEventListener('click', (e) => {
    e.stopPropagation();
    e.currentTarget.classList.toggle('on', store.toggleFavorite(p.id));
  });
  return card;
}

function selectProduct(id) {
  store.select(id);
  el.trayTitle.textContent = store.get(id)?.name || 'Collection';
  [...el.carousel.children].forEach((c) =>
    c.dataset && c.classList.toggle('selected', c.dataset.id === id));
}

/* =================== details drawer =================== */
function openDrawer(id) {
  const p = store.get(id); if (!p) return;
  selectProduct(id);

  el.drawerImg.src = thumb(p);
  el.drawerImg.onerror = () => { el.drawerImg.src = fallbackSVG(p.frameShape); };
  el.drawerBrand.textContent = p.brand;
  el.drawerName.textContent = p.name;
  el.drawerPrice.textContent = U.inr(p.price);
  el.drawerSize.textContent = `${p.frameSize} · ${p.measurements.lensWidth}-${p.measurements.bridgeWidth}-${p.measurements.templeLength}`;

  // colors
  el.drawerColors.innerHTML = p.colors.map((c) =>
    `<span class="swatch" title="${c.name}" style="background:${c.hex}"></span>`).join('');

  // % match + recommendation note
  if (faceShape) {
    const m = Recommend.matchScore(p, faceShape);
    el.drawerMatch.hidden = false;
    el.drawerMatch.innerHTML = `<span class="big">${m}%</span> match for your ${faceShape.toLowerCase()} face`;
    el.drawerReco.hidden = false;
    el.drawerReco.textContent = Recommend.note(faceShape);
  } else {
    el.drawerMatch.hidden = true; el.drawerReco.hidden = true;
  }

  // virtual fit score (needs a live pose)
  const fit = Recommend.fitScore(p, latestPose);
  if (fit) {
    el.drawerFit.hidden = false;
    el.drawerFit.className = `fit-pill ${Recommend.fitTone(fit.label)}`;
    el.drawerFit.innerHTML = `<strong>${fit.label}</strong> · ${fit.detail}`;
  } else {
    el.drawerFit.hidden = true;
  }

  el.drawerFav.classList.toggle('on', store.isFavorite(id));
  el.drawer.dataset.id = id;
  el.drawer.hidden = false;
  requestAnimationFrame(() => el.drawer.classList.add('open'));
}
function closeDrawer() {
  el.drawer.classList.remove('open');
  setTimeout(() => { el.drawer.hidden = true; }, 250);
}
el.drawerClose.addEventListener('click', closeDrawer);
el.drawerTry.addEventListener('click', () => { selectProduct(el.drawer.dataset.id); closeDrawer(); });
el.drawerFav.addEventListener('click', () => {
  const on = store.toggleFavorite(el.drawer.dataset.id);
  el.drawerFav.classList.toggle('on', on);
  buildCarousel();
});
el.drawerBuy.addEventListener('click', () => {
  cart.push(el.drawer.dataset.id);
  el.cartCount.textContent = cart.length;
  el.cartCount.classList.remove('pop'); void el.cartCount.offsetWidth; el.cartCount.classList.add('pop');
  closeDrawer();
});

/* =================== filters =================== */
function buildFilters() {
  const f = store.facets();
  const group = (label, key, opts, withAll = true) => `
    <div class="filter-group">
      <div class="filter-label">${label}</div>
      <div class="chips" data-key="${key}">
        ${withAll ? `<button class="chip on" data-val="all">All</button>` : ''}
        ${opts.map((o) => `<button class="chip" data-val="${o}">${o}</button>`).join('')}
      </div>
    </div>`;

  el.filterBody.innerHTML =
    group('Gender', 'gender', ['men', 'women', 'unisex']) +
    group('Brand', 'brand', f.brands) +
    group('Frame shape', 'frameShape', f.shapes) +
    group('Size', 'frameSize', f.sizes) +
    group('Color', 'color', f.colors) +
    `<div class="filter-group">
       <div class="filter-label">Max price · <span id="priceOut">${U.inr(f.priceRange[1])}</span></div>
       <input id="priceRange" type="range" min="${f.priceRange[0]}" max="${f.priceRange[1]}"
              value="${f.priceRange[1]}" step="100">
     </div>`;

  // single-select chips per group
  el.filterBody.querySelectorAll('.chips').forEach((row) => {
    row.addEventListener('click', (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      row.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === b));
    });
  });
  const range = $('priceRange');
  range?.addEventListener('input', () => { $('priceOut').textContent = U.inr(+range.value); });
}
function applyFilters() {
  const f = {};
  el.filterBody.querySelectorAll('.chips').forEach((row) => {
    const sel = row.querySelector('.chip.on');
    if (sel && sel.dataset.val !== 'all') f[row.dataset.key] = sel.dataset.val;
  });
  const range = $('priceRange');
  if (range) f.priceMax = +range.value;
  activeFilters = f;
  buildCarousel();
  closeFilters();
}
function openFilters() { el.filterSheet.hidden = false; requestAnimationFrame(() => el.filterSheet.classList.add('open')); }
function closeFilters() { el.filterSheet.classList.remove('open'); setTimeout(() => { el.filterSheet.hidden = true; }, 250); }
el.filterBtn.addEventListener('click', openFilters);
el.filterClose.addEventListener('click', closeFilters);
el.filterApply.addEventListener('click', applyFilters);
el.filterClear.addEventListener('click', () => {
  activeFilters = {};
  el.filterBody.querySelectorAll('.chips').forEach((row) => {
    row.querySelectorAll('.chip').forEach((c, i) => c.classList.toggle('on', i === 0));
  });
  const range = $('priceRange'); if (range) { range.value = range.max; $('priceOut').textContent = U.inr(+range.max); }
  buildCarousel();
});

/* =================== edge-case hints =================== */
const HINTS = {
  [TRACK_STATE.NO_FACE]:     'Looking for your face — center it in the frame',
  [TRACK_STATE.MULTI_FACE]:  'Multiple faces detected — fitting the closest one',
  [TRACK_STATE.LOW_LIGHT]:   'A bit dark — move toward better light',
  [TRACK_STATE.OUT_OF_FRAME]:'Move back into the frame',
  [TRACK_STATE.OK]:          null,
};
function setHint(state) {
  const msg = HINTS[state];
  el.hint.hidden = !msg;
  if (msg) el.hint.textContent = msg;
}

/* =================== render loop =================== */
function loop(ts) {
  if (!running) return;
  requestAnimationFrame(loop);
  if (ts - lastRender < FRAME_MS) return;
  lastRender = ts;
  if (latestImage) {
    renderer.resize(el.video.videoWidth, el.video.videoHeight);
    renderer.render(latestImage, latestPose);
  }
  const dt = ts - lastTs; lastTs = ts;
  fpsAvg = fpsAvg ? fpsAvg * 0.9 + (1000 / dt) * 0.1 : 1000 / dt;
  el.fps.textContent = `${Math.round(fpsAvg)} FPS`;
}

/* =================== face-shape recommendation =================== */
function maybeRecommend(pose) {
  const shape = pose.shape;
  // only react to confident, changed classifications
  if (!shape || (shape === faceShape && Math.abs((pose.shapeConfidence || 0) - faceConf) < 0.1)) return;
  faceShape = shape; faceConf = pose.shapeConfidence || 0;
  el.recoText.textContent = `${Math.round(faceConf * 100)}% sure: ${shape} face · ${Recommend.note(shape)}`;
  el.recoBanner.hidden = false;
  el.recoBanner.classList.remove('show'); void el.recoBanner.offsetWidth;
  el.recoBanner.classList.add('show');
  buildCarousel();
}

/* =================== boot =================== */
async function start() {
  el.startGate.hidden = true; el.errorScreen.hidden = true; el.loading.hidden = false;

  let camInfo;
  try { camInfo = await cameraMgr.start(); }
  catch (e) {
    return showError(
      e.code === 'NotAllowedError' ? 'Camera blocked' : 'Camera unavailable',
      e.code === 'NotAllowedError'
        ? 'Allow camera access, then tap Try again.'
        : 'We couldn’t open a camera on this device.');
  }

  const lite = camInfo.lowRes || (navigator.hardwareConcurrency || 8) <= CONFIG.LITE_CORE_THRESHOLD;
  el.liteBadge.hidden = !lite;

  tracker = new FaceTracker({
    lite,
    onPose: (pose, image) => { latestPose = pose; latestImage = image; maybeRecommend(pose); },
    onState: (state) => {
      setHint(state);
      if (state !== TRACK_STATE.OK && state !== TRACK_STATE.MULTI_FACE) latestPose = null;
    },
  });
  tracker.setFrameSize(el.video.videoWidth, el.video.videoHeight);
  renderer = new ARRenderer(el.canvas, store);

  try { await tracker.init(); }
  catch { return showError('Tracking failed to load', 'Check your connection and tap Try again.'); }

  const mpCam = new Camera(el.video, {
    onFrame: async () => { await tracker.send(el.video); },
    width: el.video.videoWidth, height: el.video.videoHeight,
  });
  await mpCam.start();
  cameraMgr.onOrientationChange(() => tracker.setFrameSize(el.video.videoWidth, el.video.videoHeight));

  el.loading.hidden = true; el.hud.hidden = false;
  el.stageControls.hidden = false; el.tray.hidden = false;
  running = true;
  requestAnimationFrame(loop);
}

function showError(title, sub) {
  el.loading.hidden = true; el.startGate.hidden = true;
  el.errorTitle.textContent = title; el.errorSub.textContent = sub;
  el.errorScreen.hidden = false;
}

/* =================== controls =================== */
el.toggleBtn.addEventListener('click', () => {
  comparing = !comparing;
  renderer?.setCompare(comparing);
  el.toggleBtn.classList.toggle('active', comparing);
  el.compareBadge.hidden = !comparing;
});

el.captureBtn.addEventListener('click', () => {
  const base = renderer?.capture(); if (!base) return;
  buildShareCard(base).then((url) => {
    el.shotImg.src = url; el.shotSave.href = url; el._shotURL = url;
    el.shotModal.hidden = false;
  });
});
el.shotClose.addEventListener('click', () => { el.shotModal.hidden = true; });

el.shotShare.addEventListener('click', async () => {
  const url = el._shotURL; if (!url) return;
  try {
    const blob = await (await fetch(url)).blob();
    const file = new File([blob], 'lumen-tryon.png', { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: 'My LUMEN try-on', text: 'Check out my virtual try-on' });
      return;
    }
  } catch { /* fall through */ }
  el.shotSave.click();
});

/* =================== share card =================== */
/* Composes the captured try-on with a product info strip + watermark. */
function buildShareCard(baseDataURL) {
  return new Promise((resolve) => {
    const p = store.current;
    const img = new Image();
    img.onload = () => {
      const W = img.width, H = img.height;
      const strip = Math.round(H * 0.16);
      const c = document.createElement('canvas');
      c.width = W; c.height = H + strip;
      const x = c.getContext('2d');

      x.drawImage(img, 0, 0, W, H);
      // info strip
      x.fillStyle = '#16100b'; x.fillRect(0, H, W, strip);
      const pad = strip * 0.28;
      x.textBaseline = 'middle';
      x.fillStyle = '#f4efe6';
      x.font = `600 ${strip * 0.3}px "Fraunces", serif`;
      x.fillText(p ? p.name : 'LUMEN Try-On', pad, H + strip * 0.36);
      x.fillStyle = '#a89f90';
      x.font = `500 ${strip * 0.2}px Inter, sans-serif`;
      x.fillText(p ? `${p.brand}` : '', pad, H + strip * 0.7);
      // price + watermark right-aligned
      x.textAlign = 'right';
      x.fillStyle = '#e8a23d';
      x.font = `700 ${strip * 0.3}px Inter, sans-serif`;
      if (p) x.fillText(U.inr(p.price), W - pad, H + strip * 0.36);
      x.fillStyle = '#a89f90';
      x.font = `500 ${strip * 0.17}px Inter, sans-serif`;
      x.fillText('lumen.style · virtual try-on', W - pad, H + strip * 0.72);
      x.textAlign = 'left';

      resolve(c.toDataURL('image/png'));
    };
    img.onerror = () => resolve(baseDataURL);
    img.src = baseDataURL;
  });
}

el.startBtn.addEventListener('click', start);
el.retryBtn.addEventListener('click', start);

/* =================== init =================== */
(async function init() {
  await store.load();
  buildFilters();
  buildCarousel();
})();
