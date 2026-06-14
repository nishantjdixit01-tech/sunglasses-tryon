/* =========================================================
   constants.js
   Single source of truth for landmark indices, tuning values
   and enums shared across modules. Loaded first.
   ========================================================= */

'use strict';

/**
 * MediaPipe Face Mesh landmark indices (468-point model).
 * These indices are stable across versions.
 * @readonly @enum {number}
 */
const LANDMARKS = {
  NOSE_TIP:       1,
  NOSE_BRIDGE:    168,   // between the eyes, top of bridge
  CHIN:           152,
  FOREHEAD_TOP:   10,
  LEFT_EYE_OUTER: 33,    // image-left (user's right)
  RIGHT_EYE_OUTER:263,   // image-right (user's left)
  LEFT_EYE_INNER: 133,
  RIGHT_EYE_INNER:362,
  LEFT_EYE_TOP:   159,
  LEFT_EYE_BOTTOM:145,
  LEFT_FACE_EDGE: 234,   // left cheek / face boundary
  RIGHT_FACE_EDGE:454,   // right cheek / face boundary
  LEFT_TEMPLE:    127,
  RIGHT_TEMPLE:   356,
  JAW_LEFT:       172,
  JAW_RIGHT:      397,
  CHEEK_LEFT:     50,
  CHEEK_RIGHT:    280,
};

/**
 * Rendering / tracking tuning. Centralised so behaviour can be
 * tuned without hunting through modules.
 */
const CONFIG = {
  FPS_CAP:            30,      // render throttle (battery + heat)
  NO_FACE_HINT_MS:    1200,   // ms of loss before showing "move into light"
  LITE_CORE_THRESHOLD:4,      // <= this many CPU cores => lite mode
  CAPTURE_SCALE:      2,       // screenshot supersample factor (HD export)
  YAW_SKEW:           0.18,    // horizontal shear per unit yaw
  YAW_MIN_WIDTH:      0.55,    // width retained at full profile
  PITCH_SHIFT:        0.06,    // vertical nudge per unit pitch * faceWidth
  // Kalman defaults (per tracked scalar)
  KALMAN_Q:           0.012,   // process noise (higher = snappier)
  KALMAN_R:           0.30,    // measurement noise (higher = smoother)
};

/**
 * Lighting quality thresholds (mean luma 0..255 on a downsampled frame).
 */
const LIGHT = { DARK: 55, BRIGHT: 235 };

/** @readonly @enum {string} */
const FACE_SHAPE = {
  ROUND:   'Round',
  OVAL:    'Oval',
  SQUARE:  'Square',
  HEART:   'Heart',
  DIAMOND: 'Diamond',
};

/**
 * Which frame shapes flatter which face shape. Used by the
 * recommendation engine. Values are product `frameShape` tags.
 * Ordered best-first; the recommendation engine uses the rank.
 */
const SHAPE_RECOMMENDATIONS = {
  Oval:    ['aviator', 'wayfarer', 'round', 'square', 'cat-eye', 'sport'], // most frames work
  Round:   ['wayfarer', 'square', 'rectangle', 'sport', 'cat-eye'],        // angular balances round
  Square:  ['round', 'aviator', 'cat-eye', 'oval'],                        // curves soften a square jaw
  Heart:   ['aviator', 'round', 'cat-eye', 'wayfarer'],                    // bottom-heavy/light frames
  Diamond: ['cat-eye', 'oval', 'round', 'aviator'],                        // soften the cheekbones
};

/** Plain-language note shown with each recommendation. */
const SHAPE_NOTES = {
  Oval:    'Balanced proportions — almost any frame suits you.',
  Round:   'Angular frames add definition to soft features.',
  Square:  'Rounded frames soften a strong jawline.',
  Heart:   'Lighter, bottom-balanced frames flatter a wider forehead.',
  Diamond: 'Frames with curves or detailed brows complement high cheekbones.',
};

/** Virtual-fit thresholds: frame-width / face-width ratio bands. */
const FIT_BANDS = {
  TOO_SMALL: 0.90,   // below this: frame narrower than face
  GOOD_LO:   0.96,
  PERFECT_LO:1.00,
  PERFECT_HI:1.12,
  GOOD_HI:   1.20,
  // above GOOD_HI: too large
};

/** @readonly @enum {string} */
const TRACK_STATE = {
  OK:          'ok',
  NO_FACE:     'no_face',
  MULTI_FACE:  'multi_face',
  LOW_LIGHT:   'low_light',
  OUT_OF_FRAME:'out_of_frame',
};

window.LANDMARKS = LANDMARKS;
window.CONFIG = CONFIG;
window.LIGHT = LIGHT;
window.FACE_SHAPE = FACE_SHAPE;
window.SHAPE_RECOMMENDATIONS = SHAPE_RECOMMENDATIONS;
window.SHAPE_NOTES = SHAPE_NOTES;
window.FIT_BANDS = FIT_BANDS;
window.TRACK_STATE = TRACK_STATE;
