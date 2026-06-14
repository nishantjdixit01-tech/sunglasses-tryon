/* =========================================================
   camera.js  (upgraded)
   Webcam acquisition with resolution fallback, iOS/Android
   compatibility, and mobile orientation handling.
   ========================================================= */

'use strict';

class CameraManager {
  /** @param {HTMLVideoElement} videoEl */
  constructor(videoEl) {
    this.video = videoEl;
    this.stream = null;
    this.lowRes = false;
    this._orientationCb = null;
  }

  _constraints(tier) {
    const base = { facingMode: 'user', frameRate: { ideal: 30, max: 30 } };
    if (tier === 'hd') return { ...base, width: { ideal: 1280 }, height: { ideal: 720 } };
    if (tier === 'sd') return { ...base, width: { ideal: 640 }, height: { ideal: 480 } };
    return base;
  }

  /**
   * @returns {Promise<{lowRes:boolean,width:number,height:number,portrait:boolean}>}
   */
  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED' });
    }

    const tiers = ['hd', 'sd', 'any'];
    let lastErr = null;
    for (const tier of tiers) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: this._constraints(tier), audio: false,
        });
        this.lowRes = tier !== 'hd';
        break;
      } catch (err) {
        lastErr = err;
        if (['NotAllowedError', 'SecurityError', 'NotFoundError'].includes(err.name)) break;
      }
    }
    if (!this.stream) {
      const e = new Error(lastErr?.name || 'camera');
      e.code = lastErr?.name || 'UNKNOWN';
      throw e;
    }

    // iOS Safari inline-playback requirements
    this.video.setAttribute('playsinline', '');
    this.video.setAttribute('webkit-playsinline', '');
    this.video.muted = true;
    this.video.srcObject = this.stream;

    await this._awaitMetadata();
    await this.video.play();

    return {
      lowRes: this.lowRes,
      width: this.video.videoWidth,
      height: this.video.videoHeight,
      portrait: this.isPortrait(),
    };
  }

  _awaitMetadata() {
    return new Promise((resolve) => {
      if (this.video.readyState >= 1) return resolve();
      this.video.onloadedmetadata = () => resolve();
    });
  }

  /** True when the viewport is taller than wide (mobile portrait). */
  isPortrait() {
    return window.matchMedia('(orientation: portrait)').matches
        || window.innerHeight > window.innerWidth;
  }

  /** Register a callback fired on orientation change. */
  onOrientationChange(cb) {
    this._orientationCb = () => cb(this.isPortrait());
    window.addEventListener('orientationchange', this._orientationCb);
    window.addEventListener('resize', this._orientationCb);
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this._orientationCb) {
      window.removeEventListener('orientationchange', this._orientationCb);
      window.removeEventListener('resize', this._orientationCb);
    }
  }
}

window.CameraManager = CameraManager;
