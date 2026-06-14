/* =========================================================
   faceTracking.js  (upgraded, same public surface)
   Wraps MediaPipe Face Mesh and emits a smoothed FacePose plus
   a tracking STATE for edge cases.

   FacePose = {
     x, y,            center on nose bridge (px)
     width, height,   frame footprint (px)
     roll, yaw, pitch head pose (roll rad; yaw/pitch -1..1)
     depth,           face span px (closer = larger)
     eyeDist,
     shape,           classified face shape (Round/Oval/Square/Heart)
     raw              landmark array (for occlusion + recompute)
   }

   Smoothing is now a Kalman bank (utils.PoseFilter) — snappier on
   fast motion, calmer when still, vs the old exp smoother.
   ========================================================= */

'use strict';

class FaceTracker {
  /**
   * @param {object} opts
   * @param {(pose:object,image:any)=>void} opts.onPose
   * @param {(state:string)=>void} opts.onState  edge-case state changes
   * @param {boolean} [opts.lite]
   */
  constructor(opts = {}) {
    this.onPose = opts.onPose || (() => {});
    this.onState = opts.onState || (() => {});
    this.lite = !!opts.lite;
    this.mesh = null;
    this.filter = new U.PoseFilter();
    this.lastShape = null;
    this._shapeFrames = 0;
    this._W = 1; this._H = 1;
    this._state = TRACK_STATE.OK;

    // tiny offscreen ctx for lighting checks
    const c = document.createElement('canvas'); c.width = c.height = 32;
    this._lumaCtx = c.getContext('2d', { willReadFrequently: true });
    this._lumaTick = 0;
  }

  async init() {
    this.mesh = new FaceMesh({
      locateFile: (f) => `https://cdn.jsdelivr.net/npm/@mediapipe/face_mesh/${f}`,
    });
    this.mesh.setOptions({
      maxNumFaces: 2,                       // detect 2 so we can warn on multi-face
      refineLandmarks: !this.lite,
      minDetectionConfidence: 0.6,
      minTrackingConfidence: 0.6,
    });
    this.mesh.onResults((r) => this._handle(r));
  }

  async send(image) { if (this.mesh) await this.mesh.send({ image }); }

  setFrameSize(w, h) { this._W = w; this._H = h; }

  _setState(s) { if (s !== this._state) { this._state = s; this.onState(s); } }

  _handle(results) {
    const faces = results.multiFaceLandmarks;

    // ---- edge case: no face ----
    if (!faces || !faces.length) {
      // distinguish darkness from absence (helps the UI hint)
      if (++this._lumaTick % 8 === 0 &&
          U.meanLuma(results.image, this._lumaCtx) < LIGHT.DARK) {
        this._setState(TRACK_STATE.LOW_LIGHT);
      } else {
        this._setState(TRACK_STATE.NO_FACE);
      }
      this.filter.reset();
      return;
    }

    // ---- edge case: multiple faces ----
    if (faces.length > 1) {
      this._setState(TRACK_STATE.MULTI_FACE);
      // still track the largest face so the experience continues
    }

    // pick the largest face (closest / primary user)
    const lm = faces.length > 1 ? this._largestFace(faces) : faces[0];

    const pose = this._computePose(lm);

    // ---- edge case: out of frame ----
    const margin = pose.width * 0.15;
    if (pose.x < -margin || pose.x > this._W + margin ||
        pose.y < -margin || pose.y > this._H + margin) {
      this._setState(TRACK_STATE.OUT_OF_FRAME);
    } else if (faces.length === 1) {
      // occasional lighting check even with a face present
      if (++this._lumaTick % 15 === 0) {
        this._lastLuma = U.meanLuma(results.image, this._lumaCtx);
        this._setState(this._lastLuma < LIGHT.DARK ? TRACK_STATE.LOW_LIGHT : TRACK_STATE.OK);
      } else {
        this._setState(TRACK_STATE.OK);
      }
    }

    this.onPose(pose, results.image);
  }

  _largestFace(faces) {
    let best = faces[0], bestW = 0;
    for (const f of faces) {
      const w = Math.abs(f[LANDMARKS.RIGHT_TEMPLE].x - f[LANDMARKS.LEFT_TEMPLE].x);
      if (w > bestW) { bestW = w; best = f; }
    }
    return best;
  }

  /* ---- landmarks -> smoothed 3D pose ----
     yaw / pitch / roll are now REAL head rotations recovered from the
     MediaPipe 3D landmark cloud (x,y,z), not 2D offset heuristics.
     MediaPipe's z is depth relative to the face center, on roughly the
     same scale as x, under a weak-perspective model — so (x*W, y*H, z*W)
     is a consistent 3D point set we can build an orthonormal head basis
     from and read Euler angles off. */
  _computePose(lm) {
    const W = this._W, H = this._H;
    // pixel-consistent 3D point (z shares x's scale -> multiply by W)
    const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H, z: (lm[i].z || 0) * W });

    const L = LANDMARKS;
    const lEye = P(L.LEFT_EYE_OUTER), rEye = P(L.RIGHT_EYE_OUTER);
    const lTemple = P(L.LEFT_TEMPLE), rTemple = P(L.RIGHT_TEMPLE);
    const bridge = P(L.NOSE_BRIDGE), noseTip = P(L.NOSE_TIP);
    const chin = P(L.CHIN), forehead = P(L.FOREHEAD_TOP);

    const faceWidth = U.dist(lTemple, rTemple);       // 2D px width (scale anchor)
    const faceHeight = U.dist(forehead, chin);
    const eyeDist = U.dist(lEye, rEye);

    // ---- REAL 3D head pose via an orthonormal face basis ----
    // right axis: across the eyes; up axis: chin -> forehead;
    // forward = right x up. Orthonormalized, then Euler angles read off.
    const { yaw, pitch, roll } = U.headPose3D(lEye, rEye, forehead, chin);

    // center on the bridge, biased toward the eye line
    const eyeMid = U.mid(lEye, rEye);
    const cx = bridge.x * 0.6 + eyeMid.x * 0.4;
    const cy = bridge.y * 0.6 + eyeMid.y * 0.4;

    // ---- Kalman smoothing ----
    const f = this.filter;
    const pose = {
      x:      f.x.update(cx),
      y:      f.y.update(cy),
      width:  f.w.update(faceWidth),
      height: f.h.update(faceHeight),
      depth:  f.depth.update(faceWidth),
      roll:   f.roll.update(roll),    // radians (true)
      yaw:    f.yaw.update(yaw),      // radians (true)
      pitch:  f.pitch.update(pitch),  // radians (true)
      eyeDist,
      raw:    lm,
    };

    // face-shape classification (every ~20 frames; stable & a bit costly)
    if (this._shapeFrames++ % 20 === 0) {
      const shapePts = {
        leftFaceEdge:  P(L.LEFT_FACE_EDGE),  rightFaceEdge: P(L.RIGHT_FACE_EDGE),
        jawLeft:       P(L.JAW_LEFT),        jawRight:      P(L.JAW_RIGHT),
        cheekLeft:     P(L.CHEEK_LEFT),      cheekRight:    P(L.CHEEK_RIGHT),
        foreheadTop:   forehead,             chin,
      };
      this._lastAnalysis = U.classifyFaceShape(shapePts);
      this.lastShape = this._lastAnalysis.shape;
    }
    pose.shape = this.lastShape;                              // unchanged field
    // additive fields (do not affect existing consumers)
    pose.shapeConfidence = this._lastAnalysis?.confidence ?? 0;
    pose.faceMetrics = this._lastAnalysis?.measurements || null;

    // ---- tracking confidence (0..1) ----
    // Penalize: (a) fast movement (large frame-to-frame anchor jump),
    // (b) partial face (key landmarks near/outside the frame edge),
    // (c) low light (mean luma). The renderer freezes when this is low.
    let conf = 1;
    if (this._prevRawCx != null) {
      const jumpPx = Math.hypot(cx - this._prevRawCx, cy - this._prevRawCy);
      const jumpRatio = jumpPx / (faceWidth || 1);            // normalized speed
      if (jumpRatio > 0.6) conf *= 0.3;                       // very fast -> freeze
      else if (jumpRatio > 0.3) conf *= 0.7;
    }
    this._prevRawCx = cx; this._prevRawCy = cy;               // raw, pre-smoothing

    // partial face: any of the outer anchors outside a small margin?
    const margin = -faceWidth * 0.1;
    const inFrame = (p) => p.x > margin && p.x < W - margin &&
                           p.y > margin && p.y < H - margin;
    const anchors = [lTemple, rTemple, forehead, chin];
    const outside = anchors.filter((p) => !inFrame(p)).length;
    if (outside >= 2) conf *= 0.4; else if (outside === 1) conf *= 0.75;

    // low light (sampled occasionally)
    if (this._lastLuma != null && this._lastLuma < LIGHT.DARK) conf *= 0.6;

    pose.confidence = U.clamp(conf, 0, 1);
    return pose;
  }

  reset() { this.filter.reset(); this._prevRawCx = null; this._prevRawCy = null; }
}

window.FaceTracker = FaceTracker;
