/* =========================================================
   utils.js
   Pure helpers: geometry, a 1-D Kalman filter (and angle/vector
   wrappers), face-shape classification, and lighting analysis.
   No DOM, no side effects — easy to unit test.
   ========================================================= */

'use strict';

/* ----------------------- math ----------------------- */

/** Clamp v into [lo, hi]. @returns {number} */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Euclidean distance between two {x,y} points. @returns {number} */
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** Midpoint of two {x,y} points. @returns {{x:number,y:number}} */
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Wrap an angle (rad) into [-PI, PI]. @returns {number} */
function wrapAngle(a) {
  while (a >  Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

/* --------------------- 3D head pose ---------------------
   Recover true yaw/pitch/roll (radians) from 3D landmarks by building
   an orthonormal head basis and reading Euler angles off the rotation
   matrix. Inputs are 3D points {x,y,z} in a consistent scale (MediaPipe
   z multiplied by image width so it matches x/y).

   Basis (camera/image convention: +x right, +y DOWN, +z into screen):
     right   = normalize(rEye - lEye)          across the eyes
     upRaw   = forehead - chin                  (image y is down, so this
               points "up" in world = negative image-y)
     forward = normalize(right x up)            out toward the camera
     up      = normalize(forward x right)       re-orthogonalized
   Then R = [right | up | forward] (columns) and we extract intrinsic
   Euler angles. Signs are normalized so a head turned to the user's
   right gives +yaw, chin-up gives +pitch, head tilted gives roll.   */
function headPose3D(lEye, rEye, forehead, chin) {
  const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
  const cross = (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  });
  const norm = (v) => {
    const l = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / l, y: v.y / l, z: v.z / l };
  };

  // Work in a y-UP world: flip image-y (which points down) so that a
  // frontal face yields the identity basis -> all angles 0.
  const flip = (p) => ({ x: p.x, y: -p.y, z: p.z });
  const le = flip(lEye), re = flip(rEye), fh = flip(forehead), ch = flip(chin);

  const right = norm(sub(re, le));        // +x : across eyes, L->R
  let up = norm(sub(fh, ch));             // +y : chin -> forehead (now truly up)
  let forward = norm(cross(right, up));   // +z : out of the face toward camera
  up = norm(cross(forward, right));       // re-orthogonalize

  // Rotation matrix with basis vectors as columns: R = [right up forward]
  const m = [
    [right.x, up.x, forward.x],
    [right.y, up.y, forward.y],
    [right.z, up.z, forward.z],
  ];

  // Extract intrinsic yaw(Y) / pitch(X) / roll(Z).
  const pitch = Math.asin(clamp(m[2][1], -1, 1));   // forward tilt about X
  let yaw, roll;
  if (Math.abs(m[2][1]) < 0.9999) {
    yaw  = Math.atan2(-m[2][0], m[2][2]);           // turn about Y
    roll = Math.atan2(-m[0][1], m[1][1]);           // tilt about Z
  } else {
    yaw  = Math.atan2(m[0][2], m[0][0]);
    roll = 0;
  }
  return { yaw, pitch, roll };
}

/* --------------------- Kalman 1-D ---------------------
   Classic constant-position Kalman filter. Far less laggy than
   exponential smoothing during fast motion, while still killing
   small jitter, because the gain adapts to innovation each step. */
class Kalman1D {
  /**
   * @param {number} q process noise (higher = trusts new data, snappier)
   * @param {number} r measurement noise (higher = smoother, slower)
   */
  constructor(q = CONFIG.KALMAN_Q, r = CONFIG.KALMAN_R) {
    this.q = q; this.r = r;
    this.x = null;   // estimate
    this.p = 1;      // estimate covariance
  }
  /** @param {number} z measurement @returns {number} filtered estimate */
  update(z) {
    if (this.x === null) { this.x = z; return z; }
    // predict
    this.p += this.q;
    // update
    const k = this.p / (this.p + this.r);   // Kalman gain
    this.x += k * (z - this.x);
    this.p *= (1 - k);
    return this.x;
  }
  reset() { this.x = null; this.p = 1; }
}

/** Kalman filter for an angle (rad) — filters on the shortest arc.
 *  Keeps the estimate continuous by accumulating wrapped deltas, so it
 *  stays correct even if the raw angle crosses the ±PI boundary. */
class KalmanAngle {
  constructor(q, r) { this.k = new Kalman1D(q, r); this._prev = null; this._acc = 0; }
  update(z) {
    if (this._prev === null) { this._prev = z; this._acc = z; }
    else { this._acc += wrapAngle(z - this._prev); this._prev = z; }  // unwrapped, continuous
    return this.k.update(this._acc);
  }
  reset() { this.k.reset(); this._prev = null; this._acc = 0; }
}

/** Bundle of Kalman filters for a full pose. */
class PoseFilter {
  constructor() {
    this.x = new Kalman1D(); this.y = new Kalman1D();
    this.w = new Kalman1D(); this.h = new Kalman1D();
    this.depth = new Kalman1D();
    this.roll = new KalmanAngle();
    this.yaw = new Kalman1D(0.02, 0.25);
    this.pitch = new Kalman1D(0.02, 0.25);
  }
  reset() { Object.values(this).forEach((f) => f.reset()); }
}

/* ----------------- face-shape classifier -----------------
   Heuristic from facial ratios. Not medical-grade, but matches
   the rules opticians use for frame recommendations.
   Returns shape + a confidence (0..1) + raw measurements so the
   product layer can compute fit scores. `.shape` and `.ratios`
   are preserved for backward compatibility with faceTracking. */
/**
 * @param {Object<string,{x:number,y:number}>} P pixel-space landmarks
 * @returns {{shape:string, confidence:number, ratios:object, measurements:object}}
 */
function classifyFaceShape(P) {
  const faceW     = dist(P.leftFaceEdge, P.rightFaceEdge);   // cheekbone width
  const jawW      = dist(P.jawLeft, P.jawRight);
  const foreheadW = dist(P.cheekLeft, P.cheekRight);         // upper width proxy
  const faceLen   = dist(P.foreheadTop, P.chin);

  const lenToWidth  = faceLen / (faceW || 1);
  const jawToCheek  = jawW / (faceW || 1);
  const foreToCheek = foreheadW / (faceW || 1);

  // Score each candidate shape; pick the best, derive confidence from
  // the margin between the top two scores (clear winner = high confidence).
  const scores = {
    [FACE_SHAPE.OVAL]:    score1D(lenToWidth, 1.5, 0.25) * 0.6
                        + within(jawToCheek, 0.78, 0.92) * 0.4,
    [FACE_SHAPE.ROUND]:   score1D(lenToWidth, 1.05, 0.18) * 0.7
                        + within(jawToCheek, 0.85, 1.0) * 0.3,
    [FACE_SHAPE.SQUARE]:  within(jawToCheek, 0.92, 1.1) * 0.55
                        + score1D(lenToWidth, 1.1, 0.18) * 0.45,
    [FACE_SHAPE.HEART]:   score1D(foreToCheek, 1.06, 0.12) * 0.55
                        + score1D(1 - jawToCheek, 0.25, 0.12) * 0.45,
    [FACE_SHAPE.DIAMOND]: score1D(faceW, faceW, 1) * 0   // base 0; built from ratios below
                        + score1D(foreToCheek, 0.9, 0.08) * 0.4
                        + score1D(jawToCheek, 0.8, 0.08) * 0.3
                        + score1D(lenToWidth, 1.3, 0.15) * 0.3,
  };

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [shape, top] = ranked[0];
  const second = ranked[1]?.[1] ?? 0;
  // confidence: how decisively the winner beat the runner-up, plus its abs score
  const confidence = clamp(0.45 + (top - second) * 0.9 + top * 0.1, 0.4, 0.98);

  return {
    shape, confidence,
    ratios: { lenToWidth, jawToCheek, foreToCheek },
    measurements: { faceW, jawW, foreheadW, faceLen },
  };
}

/* gaussian-ish closeness of v to target, width = tolerance */
function score1D(v, target, width) {
  const d = (v - target) / (width || 1);
  return Math.exp(-d * d);
}
/* 1 if v inside [lo,hi], decaying outside */
function within(v, lo, hi) {
  if (v >= lo && v <= hi) return 1;
  const d = v < lo ? lo - v : v - hi;
  return Math.exp(-(d * d) / 0.02);
}

/* ------------------- lighting analysis -------------------
   Mean luma of a tiny downsample of the video frame. Cheap enough
   to run a few times a second. */
/**
 * @param {HTMLVideoElement|HTMLCanvasElement|ImageBitmap} src
 * @param {CanvasRenderingContext2D} scratchCtx 32x32 offscreen ctx
 * @returns {number} mean luma 0..255
 */
function meanLuma(src, scratchCtx) {
  try {
    scratchCtx.drawImage(src, 0, 0, 32, 32);
    const d = scratchCtx.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    }
    return sum / (d.length / 4);
  } catch { return 128; }   // CORS-tainted or not ready: assume fine
}

/** Format paise-free INR. */
const inr = (n) => '₹' + Number(n).toLocaleString('en-IN');

window.U = {
  clamp, dist, mid, wrapAngle, inr, headPose3D,
  Kalman1D, KalmanAngle, PoseFilter,
  classifyFaceShape, meanLuma,
};
