/* =========================================================
   products.js  (product-readiness upgrade)
   Rich ecommerce catalogue + filters + localStorage session memory.

   Product shape:
   {
     id, brand, name, price, category,        // commerce
     gender,                                    // 'men'|'women'|'unisex'
     frameShape,                                // 'aviator'|'wayfarer'|'round'|'square'|'cat-eye'|'sport'|'rectangle'|'oval'
     frameSize,                                 // 'Small'|'Medium'|'Large'
     colors: [{ name, hex }],
     model3D: "models/unbranded_sunglasses.glb",,                                   // .glb/.gltf URL (optional)
     thumbnail,                                 // card image (transparent PNG/SVG)
     images: [ ... ],                           // gallery
     measurements: { lensWidth, bridgeWidth, templeLength },  // mm
     calibration: {
       scale, offsetX, offsetY, offsetZ, rotation,   // <- spec fields
       // backward-compat fields the frozen ARRenderer reads:
       rotationX, rotationY, rotationZ, widthMultiplier
     }
   }

   Scales to 1000+: the catalogue is generated lazily in pages from a
   compact seed, and product images decode only when selected. Swap
   ProductStore.load()/fetchPage() for a real API with no other changes.
   ========================================================= */

'use strict';

/* ---- seed data the generator expands into a large catalogue ---- */
const BRANDS = ['Lumen', 'Aera', 'Noir', 'Vista', 'Solene', 'Kестral', 'Halcyon', 'Mirae'];
const SHAPES = ['aviator', 'wayfarer', 'round', 'square', 'cat-eye', 'sport', 'rectangle', 'oval'];
const CATEGORIES = ['Sunglasses', 'Eyeglasses', 'Blue-light'];
const GENDERS = ['men', 'women', 'unisex'];
const SIZES = ['Small', 'Medium', 'Large'];
const COLORS = [
  { name: 'Black', hex: '#16100b' }, { name: 'Tortoise', hex: '#6b4423' },
  { name: 'Gold', hex: '#c9a24b' },  { name: 'Gunmetal', hex: '#4a5b6e' },
  { name: 'Rose', hex: '#b76e79' },  { name: 'Crystal', hex: '#cfd6dd' },
];
const NAME_A = ['Classic', 'Retro', 'Urban', 'Coastal', 'Luxe', 'Studio', 'Aero', 'Pioneer', 'Eclipse', 'Atlas'];
const NAME_B = ['Aviator', 'Wayfarer', 'Round', 'Square', 'Cat-Eye', 'Sport', 'Rectangle', 'Oval'];

/* curated front-of-catalogue products (real thumbnails + tuned calibration) */
const FEATURED = [
  {
    id: 'aviator-classic', brand: 'Lumen', name: 'Classic Aviator', price: 2499,
    category: 'Sunglasses', gender: 'unisex', frameShape: 'aviator', frameSize: 'Medium',
    colors: [{ name: 'Gold', hex: '#c9a24b' }, { name: 'Gunmetal', hex: '#4a5b6e' }],
thumbnail: '',
model3D: "models/unbranded_sunglasses.glb",    
measurements: { lensWidth: 58, bridgeWidth: 14, templeLength: 140 },
    calibration: { scale: 1, offsetX: 0, offsetY: 6, offsetZ: 0, rotation: 0,
                   rotationX: 0, rotationY: 0, rotationZ: 0, widthMultiplier: 1.18 },
  },
  {
    id: 'wayfarer-noir', brand: 'Noir', name: 'Wayfarer Noir', price: 1999,
    category: 'Sunglasses', gender: 'men', frameShape: 'wayfarer', frameSize: 'Large',
    colors: [{ name: 'Black', hex: '#16100b' }, { name: 'Tortoise', hex: '#6b4423' }],
thumbnail: '',
model3D: "models/unbranded_sunglasses.glb",    
measurements: { lensWidth: 52, bridgeWidth: 18, templeLength: 145 },
    calibration: { scale: 1, offsetX: 0, offsetY: 4, offsetZ: 0, rotation: 0,
                   rotationX: 0, rotationY: 0, rotationZ: 0, widthMultiplier: 1.12 },
  },
  {
    id: 'round-retro', brand: 'Aera', name: 'Retro Round', price: 1799,
    category: 'Eyeglasses', gender: 'women', frameShape: 'round', frameSize: 'Small',
    colors: [{ name: 'Gold', hex: '#c9a24b' }, { name: 'Rose', hex: '#b76e79' }],
thumbnail: '',
model3D: "models/unbranded_sunglasses.glb",    
measurements: { lensWidth: 47, bridgeWidth: 20, templeLength: 138 },
    calibration: { scale: 1, offsetX: 0, offsetY: 2, offsetZ: 0, rotation: 0,
                   rotationX: 0, rotationY: 0, rotationZ: 0, widthMultiplier: 1.10 },
  },
  {
    id: 'sport-edge', brand: 'Vista', name: 'Sport Edge', price: 2999,
    category: 'Sunglasses', gender: 'unisex', frameShape: 'sport', frameSize: 'Large',
    colors: [{ name: 'Black', hex: '#16100b' }, { name: 'Gunmetal', hex: '#4a5b6e' }],
thumbnail: '',
model3D: "models/unbranded_sunglasses.glb",    
measurements: { lensWidth: 60, bridgeWidth: 12, templeLength: 148 },
    calibration: { scale: 1, offsetX: 0, offsetY: 5, offsetZ: 0, rotation: 0,
                   rotationX: 0, rotationY: 0, rotationZ: 0, widthMultiplier: 1.24 },
  },
];

/* ---- transparent SVG fallback (kept; frozen renderer + cards use it) ---- */
function fallbackSVG(shape) {
  const svgs = {
    aviator: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a5b6e" stop-opacity=".85"/><stop offset="1" stop-color="#1c2530" stop-opacity=".92"/></linearGradient></defs><path d="M40 40 H360" stroke="#c9a24b" stroke-width="5" fill="none"/><path d="M150 38 q50 -16 100 0" stroke="#c9a24b" stroke-width="5" fill="none"/><path d="M40 44 q-2 60 60 64 q60 4 70 -52 q2 -14 -12 -16 H52 q-10 1 -12 4 Z" fill="url(#g)" stroke="#c9a24b" stroke-width="4"/><path d="M360 44 q2 60 -60 64 q-60 4 -70 -52 q-2 -14 12 -16 H348 q10 1 12 4 Z" fill="url(#g)" stroke="#c9a24b" stroke-width="4"/></svg>`,
    wayfarer: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a3a3c" stop-opacity=".9"/><stop offset="1" stop-color="#0e0e10" stop-opacity=".95"/></linearGradient></defs><path d="M178 46 q22 -10 44 0" stroke="#111" stroke-width="9" fill="none"/><rect x="20" y="38" width="160" height="86" rx="26" fill="url(#g)" stroke="#111" stroke-width="8"/><rect x="220" y="38" width="160" height="86" rx="26" fill="url(#g)" stroke="#111" stroke-width="8"/></svg>`,
    round: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><radialGradient id="g" cx="40%" cy="35%" r="75%"><stop offset="0" stop-color="#7a5a3a" stop-opacity=".55"/><stop offset="1" stop-color="#2a1c10" stop-opacity=".9"/></radialGradient></defs><path d="M158 60 q42 -14 84 0" stroke="#8a6a30" stroke-width="5" fill="none"/><circle cx="100" cy="78" r="58" fill="url(#g)" stroke="#8a6a30" stroke-width="5"/><circle cx="300" cy="78" r="58" fill="url(#g)" stroke="#8a6a30" stroke-width="5"/></svg>`,
    square: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2c2c30" stop-opacity=".9"/><stop offset="1" stop-color="#0c0c0e" stop-opacity=".95"/></linearGradient></defs><rect x="22" y="40" width="156" height="80" rx="10" fill="url(#g)" stroke="#111" stroke-width="8"/><rect x="222" y="40" width="156" height="80" rx="10" fill="url(#g)" stroke="#111" stroke-width="8"/><path d="M178 52 h44" stroke="#111" stroke-width="9"/></svg>`,
    'cat-eye': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a2c34" stop-opacity=".9"/><stop offset="1" stop-color="#140d12" stop-opacity=".95"/></linearGradient></defs><path d="M20 70 q10 -34 90 -30 q60 4 70 30 q-70 28 -160 0 Z" fill="url(#g)" stroke="#111" stroke-width="7"/><path d="M220 70 q70 -34 160 -30 q-10 38 -90 38 q-60 0 -70 -8 Z" fill="url(#g)" stroke="#111" stroke-width="7"/></svg>`,
    sport: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e8a23d" stop-opacity=".55"/><stop offset="1" stop-color="#7a1f3d" stop-opacity=".85"/></linearGradient></defs><path d="M12 54 q188 -52 376 0 q6 30 -20 52 q-40 30 -168 30 q-128 0 -168 -30 q-26 -22 -20 -52 Z" fill="url(#g)" stroke="#16100b" stroke-width="6"/><path d="M196 36 v84" stroke="#16100b" stroke-width="5" opacity=".5"/></svg>`,
    rectangle: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2c2c30" stop-opacity=".9"/><stop offset="1" stop-color="#0c0c0e" stop-opacity=".95"/></linearGradient></defs><rect x="20" y="48" width="160" height="60" rx="8" fill="url(#g)" stroke="#111" stroke-width="8"/><rect x="220" y="48" width="160" height="60" rx="8" fill="url(#g)" stroke="#111" stroke-width="8"/><path d="M180 58 h40" stroke="#111" stroke-width="9"/></svg>`,
    oval: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a3a3c" stop-opacity=".9"/><stop offset="1" stop-color="#0e0e10" stop-opacity=".95"/></linearGradient></defs><ellipse cx="100" cy="78" rx="80" ry="42" fill="url(#g)" stroke="#111" stroke-width="8"/><ellipse cx="300" cy="78" rx="80" ry="42" fill="url(#g)" stroke="#111" stroke-width="8"/><path d="M180 70 h40" stroke="#111" stroke-width="9"/></svg>`,
  };
  const key = Object.keys(svgs).find((k) => String(shape).includes(k)) || 'wayfarer';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgs[key]);
}

/* deterministic pseudo-random so a given id always yields the same product */
function seeded(n) { let x = Math.sin(n) * 10000; return x - Math.floor(x); }

/* expand the seed into a synthetic product (stands in for a DB row) */
function generateProduct(i) {
  const r = (k) => seeded(i * 9.13 + k);
  const shape = SHAPES[Math.floor(r(1) * SHAPES.length)];
  const brand = BRANDS[Math.floor(r(2) * BRANDS.length)];
  const size = SIZES[Math.floor(r(3) * SIZES.length)];
  const gender = GENDERS[Math.floor(r(4) * GENDERS.length)];
  const cat = CATEGORIES[Math.floor(r(5) * CATEGORIES.length)];
  const price = 999 + Math.floor(r(6) * 40) * 100;
  const nColors = 1 + Math.floor(r(7) * 3);
  const colors = [];
  for (let c = 0; c < nColors; c++) colors.push(COLORS[Math.floor(r(8 + c) * COLORS.length)]);
  const lensW = 46 + Math.floor(r(12) * 16);
  return {
    id: `sku-${i}`,
    brand, name: `${NAME_A[Math.floor(r(9) * NAME_A.length)]} ${NAME_B[SHAPES.indexOf(shape)]}`,
    price, category: cat, gender, frameShape: shape, frameSize: size,
    colors,
    thumbnail: fallbackSVG(shape),
    measurements: { lensWidth: lensW, bridgeWidth: 12 + Math.floor(r(13) * 10), templeLength: 135 + Math.floor(r(14) * 15) },
    calibration: { scale: 1, offsetX: 0, offsetY: 4, offsetZ: 0, rotation: 0,
                   rotationX: 0, rotationY: 0, rotationZ: 0,
                   widthMultiplier: shape === 'sport' ? 1.24 : shape === 'aviator' ? 1.18 : 1.12 },
  };
}

const LS_KEY = 'lumen.session.v1';

class ProductStore {
  constructor(totalCatalogue = 1000) {
    this.products = [];           // currently materialized page(s)
    this.byId = new Map();
    this.images = {};
    this._currentId = null;
    this.favorites = new Set();
    this.recent = [];
    this.total = totalCatalogue;  // logical catalogue size (1000+)
    this._page = 0;
    this._pageSize = 24;
  }

  /** Materialize featured + first page. Swap for fetch('/api/glasses?page=0'). */
  async load() {
    const first = FEATURED.map((p) => this._normalize(p));
    this.products = first;
    first.forEach((p) => this.byId.set(p.id, p));
    this.fetchPage(0);                  // append synthetic page for scale demo
    this._restoreSession();
    this._currentId = this.recent[0] || this.products[0]?.id || null;
    if (this._currentId) this._decode(this._currentId);
    return this.products;
  }

  /** Append a page of products (lazy 1000+ support). */
  fetchPage(page = this._page + 1) {
    const start = FEATURED.length + page * this._pageSize;
    const end = Math.min(start + this._pageSize, this.total);
    for (let i = start; i < end; i++) {
      if (this.byId.has(`sku-${i}`)) continue;
      const p = this._normalize(generateProduct(i));
      this.products.push(p);
      this.byId.set(p.id, p);
    }
    this._page = page;
    return this.products;
  }

  /** ensure calibration carries both spec + frozen-renderer fields */
  _normalize(p) {
    const c = p.calibration || {};
    p.calibration = {
      scale: c.scale ?? 1,
      offsetX: c.offsetX ?? 0, offsetY: c.offsetY ?? 0, offsetZ: c.offsetZ ?? 0,
      rotation: c.rotation ?? 0,
      // frozen ARRenderer reads these — derive from `rotation` if absent
      rotationX: c.rotationX ?? 0,
      rotationY: c.rotationY ?? 0,
      rotationZ: c.rotationZ ?? c.rotation ?? 0,
      widthMultiplier: c.widthMultiplier ?? 1.12,
    };
    // frozen ARRenderer also reads product.shape (legacy) — mirror frameShape
    p.shape = p.frameShape;
    return p;
  }

  list() { return this.products; }
  get(id) { return this.byId.get(id) || null; }
  get current() { return this.get(this._currentId); }

  select(id) {
    if (!this.get(id)) return;
    this._currentId = id;
    this._decode(id);
    this.recent = [id, ...this.recent.filter((x) => x !== id)].slice(0, 12);
    this._persist();
  }

  image(id) { return this.images[id] || null; }

  /* ---------------- favorites / wishlist ---------------- */
  toggleFavorite(id) {
    if (this.favorites.has(id)) this.favorites.delete(id); else this.favorites.add(id);
    this._persist();
    return this.favorites.has(id);
  }
  isFavorite(id) { return this.favorites.has(id); }
  favoriteProducts() { return [...this.favorites].map((id) => this.get(id)).filter(Boolean); }

  recentProducts() { return this.recent.map((id) => this.get(id)).filter(Boolean); }

  /* ---------------- filters ---------------- */
  /**
   * @param {object} f { gender, brand, frameShape, frameSize, color, priceMin, priceMax }
   * @returns {Array}
   */
  filter(f = {}) {
    return this.products.filter((p) => {
      if (f.gender && f.gender !== 'all' && p.gender !== f.gender && p.gender !== 'unisex') return false;
      if (f.brand && f.brand !== 'all' && p.brand !== f.brand) return false;
      if (f.frameShape && f.frameShape !== 'all' && p.frameShape !== f.frameShape) return false;
      if (f.frameSize && f.frameSize !== 'all' && p.frameSize !== f.frameSize) return false;
      if (f.color && f.color !== 'all' && !p.colors.some((c) => c.name === f.color)) return false;
      if (f.priceMin != null && p.price < f.priceMin) return false;
      if (f.priceMax != null && p.price > f.priceMax) return false;
      return true;
    });
  }

  /** distinct values for building filter UIs */
  facets() {
    const uniq = (arr) => [...new Set(arr)];
    return {
      brands: uniq(this.products.map((p) => p.brand)).sort(),
      shapes: uniq(this.products.map((p) => p.frameShape)).sort(),
      sizes: SIZES,
      genders: ['all', ...GENDERS],
      colors: uniq(this.products.flatMap((p) => p.colors.map((c) => c.name))).sort(),
      priceRange: [
        Math.min(...this.products.map((p) => p.price)),
        Math.max(...this.products.map((p) => p.price)),
      ],
    };
  }

  /* legacy API used elsewhere — keep working */
  recommendFor(shape) {
    return window.Recommend ? window.Recommend.rank(this.products, shape) : this.products;
  }

  /* ---------------- image decode (lazy) ---------------- */
  _decode(id) {
    if (this.images[id]) return;
    const p = this.get(id);
    if (!p) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onerror = () => { img.src = fallbackSVG(p.frameShape); };
    img.src = p.thumbnail;
    this.images[id] = img;
  }

  /* ---------------- session memory (localStorage) ---------------- */
  _persist() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        recent: this.recent,
        favorites: [...this.favorites],
        last: this._currentId,
      }));
    } catch { /* storage unavailable (private mode) — non-fatal */ }
  }
  _restoreSession() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const s = JSON.parse(raw);
      this.recent = (s.recent || []).filter((id) => this.byId.has(id));
      this.favorites = new Set((s.favorites || []).filter((id) => this.byId.has(id)));
      if (s.last && this.byId.has(s.last)) this._currentId = s.last;
    } catch { /* ignore corrupt storage */ }
  }
}

window.ProductStore = ProductStore;
window.fallbackSVG = fallbackSVG;
