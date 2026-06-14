/* =========================================================
   recommendation.js
   Pure product-fit logic, separate from UI and from the AR engine.

   Two responsibilities:
     1. matchScore(product, faceShape) -> 0..100  "% match for your face"
     2. fitScore(product, pose)        -> {label, ratio, detail}
        Perfect Fit / Good Fit / Too Large / Too Small from real
        frame measurements vs the tracked face width + eye alignment.

   Reads only public data (product fields + FaceTracker pose). No DOM.
   ========================================================= */

'use strict';

const Recommend = {
  /**
   * How well a frame suits a detected face shape, as a percentage.
   * Uses the ranked SHAPE_RECOMMENDATIONS list: rank 0 == best.
   * @param {object} product
   * @param {string} faceShape  FACE_SHAPE value (or null)
   * @returns {number} 0..100
   */
  matchScore(product, faceShape) {
    if (!faceShape) return 0;
    const ranked = SHAPE_RECOMMENDATIONS[faceShape] || [];
    const idx = ranked.indexOf(product.frameShape);
    if (idx === -1) return 62;                 // not contraindicated, just neutral
    // best match ~96%, decaying with rank
    const pct = 96 - idx * 7;
    return Math.max(70, pct);
  },

  /** Sort a product list best-match-first for a face shape. */
  rank(products, faceShape) {
    return [...products].sort(
      (a, b) => this.matchScore(b, faceShape) - this.matchScore(a, faceShape)
    );
  },

  /** Short reason string for a recommendation. */
  note(faceShape) { return SHAPE_NOTES[faceShape] || ''; },

  /**
   * Virtual fit score from real frame measurements.
   *
   * A webcam can't recover absolute millimetres without a depth sensor,
   * so — like online opticians who only know your frame size — we compare
   * the frame's physical width to the population-average face width, then
   * nudge by the live face's relative width when a pose is available
   * (a visibly wider/narrower face shifts the band).
   *
   * frame total width ≈ 2*lensWidth + bridgeWidth (mm)
   * reference adult temple-to-temple ≈ 139mm
   *
   * @param {object} product
   * @param {object} [pose] FaceTracker pose (optional; refines the estimate)
   * @returns {{label:string, ratio:number, detail:string}|null}
   */
  fitScore(product, pose) {
    if (!product?.measurements) return null;
    const m = product.measurements;
    const frameMM = (m.lensWidth * 2) + (m.bridgeWidth || 0);

    const AVG_FACE_MM = 139;            // anthropometric mean temple-to-temple
    let faceMM = AVG_FACE_MM;

    // If we have a live pose, bias the reference by how this face's width
    // compares to a neutral face at the same distance. eyeDist is our scale
    // anchor: a face with a larger eye-span-to-temple ratio reads as broader.
    if (pose?.width && pose?.eyeDist) {
      const broadness = (pose.width / pose.eyeDist);   // ~1.0 neutral
      faceMM = AVG_FACE_MM * U.clamp(broadness / 1.05, 0.85, 1.18);
    }

    const ratio = frameMM / faceMM;
    const B = FIT_BANDS;

    let label, detail;
    if (ratio < B.TOO_SMALL)        { label = 'Too Small';   detail = 'Frame sits narrow on your face'; }
    else if (ratio < B.PERFECT_LO)  { label = 'Good Fit';    detail = 'Comfortable, slightly snug'; }
    else if (ratio <= B.PERFECT_HI) { label = 'Perfect Fit'; detail = 'Frame width matches your face'; }
    else if (ratio <= B.GOOD_HI)    { label = 'Good Fit';    detail = 'Comfortable, slightly wide'; }
    else                            { label = 'Too Large';   detail = 'Frame overhangs your face'; }

    return { label, ratio: +ratio.toFixed(2), detail };
  },

  /** Map a fit label to a UI tone class. */
  fitTone(label) {
    return label === 'Perfect Fit' ? 'good'
         : label === 'Good Fit'    ? 'ok'
         : 'warn';
  },
};

window.Recommend = Recommend;
