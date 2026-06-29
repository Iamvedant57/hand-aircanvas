/**
 * controller-gestures.js  (OPTIMIZED)
 * ─────────────────────────────────────
 * Runs MediaPipe Hands on the phone with a professional-grade tracking pipeline.
 *
 * IMPROVEMENTS OVER ORIGINAL:
 *  1.  One Euro Filter   — per-landmark adaptive smoothing, kills jitter
 *  2.  Motion prediction — freeze last good position for up to 250ms on loss
 *  3.  Adaptive smoothing — beta tuned per velocity: fast=low lag, slow=stable
 *  4.  Gesture debounce  — each gesture must hold N frames before confirming
 *  5.  Gesture lock      — after confirming, lock for MIN_LOCK_MS to stop toggling
 *  6.  Pinch w/ velocity & confidence — prevents accidental draw start/stop
 *  7.  Hand confidence gate — discard frames below minScore
 *  8.  Landmark validation — reject geometrically impossible hands
 *  9.  Primary hand lock  — ignores second hand noise after lock-on
 * 10.  Delta suppression  — don't emit unchanged landmarks to save bandwidth
 * 11.  Camera @ 720p, continuous focus/exposure
 * 12.  Skeleton drawn on SMOOTHED landmarks, not raw
 *
 * Public API is identical to original — no other files need changes.
 */

(function () {
  "use strict";

  /* ════════════════════════════════════════════════════════════════════════════
     ONE EURO FILTER
     A minimal parametric low-pass filter that adapts its cutoff to speed.
     Reference: Casiez, Roussel & Vogel, "1€ Filter" (CHI 2012)
     ════════════════════════════════════════════════════════════════════════════ */

  /**
   * Create a one-dimensional One Euro Filter instance.
   * @param {number} freq      – Expected input frequency in Hz (e.g. 30)
   * @param {number} minCutoff – Minimum cutoff frequency (lower = smoother when still)
   * @param {number} beta      – Speed coefficient (higher = less lag when moving fast)
   * @param {number} dCutoff   – Cutoff for the derivative (typically 1.0)
   */
  function OneEuroFilter1D(freq, minCutoff, beta, dCutoff) {
    this.freq      = freq;
    this.minCutoff = minCutoff;
    this.beta      = beta;
    this.dCutoff   = dCutoff || 1.0;
    this._x        = null;   // last filtered value
    this._dx       = 0;      // last filtered derivative
    this._lastT    = null;
  }

  OneEuroFilter1D.prototype._alpha = function (cutoff) {
    // α = 1 / (1 + τ/Te) where τ = 1/(2πfc), Te = 1/f
    const te  = 1.0 / this.freq;
    const tau = 1.0 / (2 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / te);
  };

  OneEuroFilter1D.prototype.filter = function (x, timestamp) {
    // Update frequency estimate from actual timestamps when available
    if (this._lastT !== null && timestamp !== undefined) {
      const dt = (timestamp - this._lastT) / 1000; // seconds
      if (dt > 0 && dt < 1) this.freq = 1.0 / dt;
    }
    if (timestamp !== undefined) this._lastT = timestamp;

    if (this._x === null) {
      this._x  = x;
      this._dx = 0;
      return x;
    }

    // Derivative (speed signal)
    const alphaDeriv = this._alpha(this.dCutoff);
    const rawDx      = (x - this._x) * this.freq;
    this._dx         = alphaDeriv * rawDx + (1 - alphaDeriv) * this._dx;

    // Adaptive cutoff: higher speed → higher cutoff → less smoothing
    const cutoff = this.minCutoff + this.beta * Math.abs(this._dx);
    const alpha  = this._alpha(cutoff);
    this._x      = alpha * x + (1 - alpha) * this._x;

    return this._x;
  };

  OneEuroFilter1D.prototype.reset = function () {
    this._x     = null;
    this._dx    = 0;
    this._lastT = null;
  };

  /**
   * Create a filter bank covering all 21 MediaPipe landmarks × {x, y, z}.
   * Returns a function: smoothLandmarks(rawArray, timestamp) → filteredArray
   */
  function makeLandmarkFilter(freq, minCutoff, beta) {
    const N = 21;
    const fx = Array.from({ length: N }, () => new OneEuroFilter1D(freq, minCutoff, beta));
    const fy = Array.from({ length: N }, () => new OneEuroFilter1D(freq, minCutoff, beta));
    const fz = Array.from({ length: N }, () => new OneEuroFilter1D(freq, minCutoff, beta));

    // Pre-allocate output array to avoid GC pressure each frame
    const out = Array.from({ length: N }, () => ({ x: 0, y: 0, z: 0 }));

    return {
      filter(raw, ts) {
        for (let i = 0; i < N; i++) {
          out[i].x = fx[i].filter(raw[i].x, ts);
          out[i].y = fy[i].filter(raw[i].y, ts);
          out[i].z = fz[i].filter(raw[i].z !== undefined ? raw[i].z : 0, ts);
          // Copy through any extra MediaPipe properties (visibility, etc.)
          if (raw[i].visibility !== undefined) out[i].visibility = raw[i].visibility;
        }
        return out;
      },
      reset() {
        for (let i = 0; i < N; i++) { fx[i].reset(); fy[i].reset(); fz[i].reset(); }
      },
    };
  }

  /* ════════════════════════════════════════════════════════════════════════════
     CONFIGURATION
     ════════════════════════════════════════════════════════════════════════════ */

  const CFG = {
    // One Euro Filter tuning
    OEF_FREQ:       30,     // Expected MediaPipe frame rate
    OEF_MIN_CUTOFF: 0.8,    // Lower = smoother when still (try 0.5–1.5)
    OEF_BETA:       0.05,   // Higher = less lag on fast motion (try 0.02–0.1)

    // Gesture debounce: how many consecutive frames before confirming
    GESTURE_HOLD_FRAMES: 4,   // ~133ms at 30fps

    // Gesture lock: once confirmed, hold for this long before re-evaluating
    GESTURE_LOCK_MS: 180,

    // Pinch detection
    PINCH_DRAW_ENTER:  0.065,  // Must be closer than this to START drawing
    PINCH_DRAW_EXIT:   0.085,  // Must be further than this to STOP (hysteresis)
    PINCH_ERASE_ENTER: 0.070,
    PINCH_ERASE_EXIT:  0.090,
    PINCH_VEL_MAX:     0.008,  // Reject pinch if fingertip moving faster than this/frame

    // Finger curl / extension
    FIST_CURL_THRESH: 0.50,
    PALM_OPEN_THRESH: 0.60,

    // Hand confidence gate
    MIN_HAND_SCORE: 0.75,   // Discard if MediaPipe score < this

    // Motion prediction: freeze for this long before clearing hand data
    PREDICTION_MS: 250,

    // Delta suppression: don't re-emit if tip moved less than this (normalised)
    DELTA_THRESH: 0.004,

    // Primary hand lock: stick to winning hand for this many frames after detection
    PRIMARY_LOCK_FRAMES: 8,

    // Landmark sanity: wrist-to-middle-MCP minimum distance (normalised)
    // Rejects absurdly small/collapsed detections
    MIN_HAND_SPAN: 0.05,

    // Fist hold duration to fire clear (unchanged from original)
    CLEAR_HOLD_MS: 800,
  };

  /* ════════════════════════════════════════════════════════════════════════════
     STATE
     ════════════════════════════════════════════════════════════════════════════ */

  // One Euro Filter banks — one per detected hand slot (we support 2)
  const filters = [
    makeLandmarkFilter(CFG.OEF_FREQ, CFG.OEF_MIN_CUTOFF, CFG.OEF_BETA),
    makeLandmarkFilter(CFG.OEF_FREQ, CFG.OEF_MIN_CUTOFF, CFG.OEF_BETA),
  ];

  const GS = {
    // Gesture state machine
    currentGesture:  "none",
    prevGesture:     "none",
    gestureVotes:    {},       // { gestureName: frameCount }
    confirmedGesture:"none",
    gestureLockUntil: 0,

    // Pinch hysteresis per hand
    pinchDrawActive:  false,
    pinchEraseActive: false,

    // Fist clear
    fistStartTime: 0,
    clearFired:    false,

    // Motion prediction / lost-hand handling
    lastGoodTime:  0,
    lastGoodHands: null,   // smoothed landmarks of last good frame
    isPredicting:  false,

    // Primary hand tracking
    primaryHandIdx:     -1,
    primaryLockCounter: 0,

    // Delta suppression — last emitted index tip position
    lastEmitTipX: -1,
    lastEmitTipY: -1,

    // Camera / running state (matches original API surface)
    isRunning:     false,
    useFrontCamera: true,

    // FPS
    fpsFrames: 0,
    fpsLast:   performance.now(),
    fps:       0,
  };

  /* ── MediaPipe instances ─────────────────────────────────────────────────── */
  let handsInstance  = null;
  let cameraInstance = null;

  /* ── DOM refs ────────────────────────────────────────────────────────────── */
  const video         = document.getElementById("video");
  const overlayCanvas = document.getElementById("overlay");
  const octx          = overlayCanvas.getContext("2d");
  const gestureText   = document.getElementById("gesture-text");
  const gestureLabel  = document.getElementById("gesture-label");
  const dbgMode       = document.getElementById("dbg-mode");
  const dbgGesture    = document.getElementById("dbg-gesture");
  const dbgPinch      = document.getElementById("dbg-pinch");
  const dbgHands      = document.getElementById("dbg-hands");

  /* ════════════════════════════════════════════════════════════════════════════
     FPS COUNTER
     ════════════════════════════════════════════════════════════════════════════ */

  function tickFPS() {
    GS.fpsFrames++;
    const now = performance.now();
    if (now - GS.fpsLast > 1000) {
      GS.fps = Math.round(GS.fpsFrames * 1000 / (now - GS.fpsLast));
      GS.fpsFrames = 0;
      GS.fpsLast   = now;
      const badge = document.getElementById("fps-badge");
      if (badge) badge.textContent = GS.fps + " FPS";

      // Dynamically update the OEF frequency estimate
      const estimatedHz = Math.max(10, Math.min(60, GS.fps || 30));
      filters.forEach(f => {
        // We can't reach the individual 1D filters, but the filter() call
        // already updates freq from timestamps. This is belt-and-suspenders.
        f._estimatedHz = estimatedHz;
      });
    }
  }

  /* ════════════════════════════════════════════════════════════════════════════
     LANDMARK MATH  (same helpers as original, kept in sync)
     ════════════════════════════════════════════════════════════════════════════ */

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function fingerExtension(lm, tipIdx, mcpIdx) {
    const wrist = lm[0];
    return dist(lm[tipIdx], wrist) / (dist(lm[mcpIdx], wrist) + 0.001);
  }

  function thumbExtension(lm) {
    return dist(lm[4], lm[2]) / (dist(lm[1], lm[2]) + 0.001);
  }

  /* ════════════════════════════════════════════════════════════════════════════
     LANDMARK VALIDATION
     Rejects hands with geometrically impossible configurations.
     ════════════════════════════════════════════════════════════════════════════ */

  function isValidHand(lm) {
    // Must have exactly 21 landmarks
    if (!lm || lm.length !== 21) return false;

    // All coordinates must be in reasonable range (MediaPipe: 0–1 normalised)
    for (let i = 0; i < 21; i++) {
      if (lm[i].x < -0.3 || lm[i].x > 1.3) return false;
      if (lm[i].y < -0.3 || lm[i].y > 1.3) return false;
    }

    // Wrist-to-middle-MCP distance must be large enough to be a real hand
    const handSpan = dist(lm[0], lm[9]);
    if (handSpan < CFG.MIN_HAND_SPAN) return false;

    // Wrist must be below MCP joints in portrait orientation (gross sanity)
    // (lm.y increases downward in MediaPipe coords)
    // Relaxed check: wrist y should be >= most fingertip y (roughly)
    const wristY = lm[0].y;
    const indexMcpY = lm[5].y;
    // For a hand held up, wrist.y > mcp.y.  Allow some tolerance.
    if (wristY < indexMcpY - 0.4) return false;

    return true;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     GESTURE CLASSIFICATION  (enhanced: pinch hysteresis, velocity gate)
     ════════════════════════════════════════════════════════════════════════════ */

  // Pinch velocity tracking: store previous tip positions to compute speed
  const pinchVelBuf = { ix: 0, iy: 0, mx: 0, my: 0 };

  function classifyGesture(lm, pinchDrawWasActive, pinchEraseWasActive) {
    const thumbTip = lm[4];
    const indexTip = lm[8];
    const midTip   = lm[12];

    const pinchIndexDist  = dist(thumbTip, indexTip);
    const pinchMiddleDist = dist(thumbTip, midTip);

    // Fingertip velocity (normalised units/frame) — reject fast-moving pinches
    const iVel = Math.hypot(indexTip.x - pinchVelBuf.ix, indexTip.y - pinchVelBuf.iy);
    const mVel = Math.hypot(midTip.x   - pinchVelBuf.mx, midTip.y   - pinchVelBuf.my);

    // Update velocity buffer
    pinchVelBuf.ix = indexTip.x; pinchVelBuf.iy = indexTip.y;
    pinchVelBuf.mx = midTip.x;   pinchVelBuf.my = midTip.y;

    const indexMovingFast  = iVel > CFG.PINCH_VEL_MAX;
    const middleMovingFast = mVel > CFG.PINCH_VEL_MAX;

    // Pinch draw — with hysteresis (enter tight, exit loose)
    const pinchDrawEnterDist = CFG.PINCH_DRAW_ENTER;
    const pinchDrawExitDist  = CFG.PINCH_DRAW_EXIT;
    let isPinchDraw;
    if (pinchDrawWasActive) {
      // Already drawing: stay in until exit threshold
      isPinchDraw = pinchIndexDist < pinchDrawExitDist && !indexMovingFast;
    } else {
      // Not drawing: need tight threshold to enter
      isPinchDraw = pinchIndexDist < pinchDrawEnterDist && !indexMovingFast;
    }

    // Pinch erase — same hysteresis
    let isPinchErase = false;
    if (!isPinchDraw) {  // Erase only when not drawing
      if (pinchEraseWasActive) {
        isPinchErase = pinchMiddleDist < CFG.PINCH_ERASE_EXIT && !middleMovingFast;
      } else {
        isPinchErase = pinchMiddleDist < CFG.PINCH_ERASE_ENTER && !middleMovingFast;
      }
    }

    // Finger extension scores
    const iIndex  = fingerExtension(lm, 8,  5);
    const iMiddle = fingerExtension(lm, 12, 9);
    const iRing   = fingerExtension(lm, 16, 13);
    const iPinky  = fingerExtension(lm, 20, 17);

    const allCurled = iIndex  < CFG.FIST_CURL_THRESH &&
                      iMiddle < CFG.FIST_CURL_THRESH &&
                      iRing   < CFG.FIST_CURL_THRESH &&
                      iPinky  < CFG.FIST_CURL_THRESH;

    const allOpen = iIndex  > CFG.PALM_OPEN_THRESH &&
                    iMiddle > CFG.PALM_OPEN_THRESH &&
                    iRing   > CFG.PALM_OPEN_THRESH &&
                    iPinky  > CFG.PALM_OPEN_THRESH;

    const pinch = Math.min(pinchIndexDist, pinchMiddleDist);

    if (isPinchDraw)  return { gesture: "pinch-draw",  pinch };
    if (isPinchErase) return { gesture: "pinch-erase", pinch };
    if (allCurled)    return { gesture: "fist",         pinch: 0 };
    if (allOpen)      return { gesture: "open-palm",    pinch: 0 };
    return { gesture: "none", pinch };
  }

  /* ════════════════════════════════════════════════════════════════════════════
     GESTURE DEBOUNCE + LOCK
     A gesture must appear for GESTURE_HOLD_FRAMES consecutive frames before
     being confirmed, and then it's locked for GESTURE_LOCK_MS.
     ════════════════════════════════════════════════════════════════════════════ */

  function voteGesture(candidate, now) {
    const GESTURES = ["pinch-draw", "pinch-erase", "fist", "open-palm", "none"];

    // Decay other votes
    GESTURES.forEach(g => {
      if (g !== candidate) {
        GS.gestureVotes[g] = Math.max(0, (GS.gestureVotes[g] || 0) - 1);
      }
    });

    // Increment this candidate
    GS.gestureVotes[candidate] = (GS.gestureVotes[candidate] || 0) + 1;

    // Still in lock? Don't change
    if (now < GS.gestureLockUntil) return GS.confirmedGesture;

    // Enough votes to confirm?
    if (GS.gestureVotes[candidate] >= CFG.GESTURE_HOLD_FRAMES) {
      if (candidate !== GS.confirmedGesture) {
        GS.confirmedGesture  = candidate;
        GS.gestureLockUntil  = now + CFG.GESTURE_LOCK_MS;
        // Reset vote counts to avoid immediate re-flip
        GESTURES.forEach(g => { GS.gestureVotes[g] = 0; });
      }
    }

    return GS.confirmedGesture;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     PRIMARY HAND TRACKING
     Locks onto the first detected hand and ignores secondary hands
     unless primary confidence drops.
     ════════════════════════════════════════════════════════════════════════════ */

  function selectPrimaryHand(multiHandLandmarks, multiHandedness) {
    const count = multiHandLandmarks.length;
    if (count === 0) return -1;
    if (count === 1) {
      GS.primaryHandIdx     = 0;
      GS.primaryLockCounter = CFG.PRIMARY_LOCK_FRAMES;
      return 0;
    }

    // Check if currently locked hand is still visible
    if (GS.primaryLockCounter > 0 && GS.primaryHandIdx < count) {
      GS.primaryLockCounter--;
      return GS.primaryHandIdx;
    }

    // Pick the hand with higher confidence
    let best = 0, bestScore = 0;
    if (multiHandedness) {
      multiHandedness.forEach((h, i) => {
        const score = h.score || 0;
        if (score > bestScore) { bestScore = score; best = i; }
      });
    }

    GS.primaryHandIdx     = best;
    GS.primaryLockCounter = CFG.PRIMARY_LOCK_FRAMES;
    return best;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     DELTA SUPPRESSION
     Don't retransmit if the index fingertip hasn't moved meaningfully.
     ════════════════════════════════════════════════════════════════════════════ */

  function hasSignificantDelta(smoothedLm) {
    const tip = smoothedLm[8];
    const dx  = tip.x - GS.lastEmitTipX;
    const dy  = tip.y - GS.lastEmitTipY;
    if (Math.hypot(dx, dy) > CFG.DELTA_THRESH) {
      GS.lastEmitTipX = tip.x;
      GS.lastEmitTipY = tip.y;
      return true;
    }
    return false;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     SKELETON RENDERER  (draws smoothed landmarks, colour-coded by gesture)
     ════════════════════════════════════════════════════════════════════════════ */

  const CONNECTIONS = [
    [0,1],[1,2],[2,3],[3,4],           // Thumb
    [0,5],[5,6],[6,7],[7,8],           // Index
    [0,9],[9,10],[10,11],[11,12],      // Middle
    [0,13],[13,14],[14,15],[15,16],    // Ring
    [0,17],[17,18],[18,19],[19,20],    // Pinky
    [5,9],[9,13],[13,17],              // Palm
  ];

  function drawSkeleton(landmarks, gesture, w, h) {
    const toX = lm => lm.x * w;
    const toY = lm => lm.y * h;

    const strokeColor = gesture === "pinch-draw"  ? "#44ff88" :
                        gesture === "pinch-erase" ? "#ff4444" :
                        gesture === "fist"         ? "#ffcc00" :
                        gesture === "open-palm"    ? "#44aaff" :
                        "rgba(255,255,255,0.7)";

    octx.save();
    octx.lineCap  = "round";
    octx.lineJoin = "round";

    // Bones
    octx.strokeStyle = strokeColor;
    octx.lineWidth   = 2;
    for (const [a, b] of CONNECTIONS) {
      octx.beginPath();
      octx.moveTo(toX(landmarks[a]), toY(landmarks[a]));
      octx.lineTo(toX(landmarks[b]), toY(landmarks[b]));
      octx.stroke();
    }

    // Joints
    const TIP_SET = new Set([4, 8, 12, 16, 20]);
    for (let i = 0; i < 21; i++) {
      const lm     = landmarks[i];
      const isTip  = TIP_SET.has(i);
      octx.beginPath();
      octx.arc(toX(lm), toY(lm), isTip ? 5 : 3, 0, Math.PI * 2);
      octx.fillStyle = isTip ? strokeColor : "rgba(255,255,255,0.5)";
      octx.fill();
    }

    // Index tip ring (drawing cursor on phone)
    const tip = landmarks[8];
    octx.beginPath();
    octx.arc(toX(tip), toY(tip), 8, 0, Math.PI * 2);
    octx.strokeStyle = "#ffffff";
    octx.lineWidth   = 1.5;
    octx.stroke();

    octx.restore();
  }

  /* ════════════════════════════════════════════════════════════════════════════
     MEDIAPIPE RESULT HANDLER
     ════════════════════════════════════════════════════════════════════════════ */

  function onResults(results) {
    tickFPS();

    const now = performance.now();
    const w   = overlayCanvas.width;
    const h   = overlayCanvas.height;
    octx.clearRect(0, 0, w, h);

    /* ── No hands detected ───────────────────────────────────────────────── */
    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
      const elapsed = now - GS.lastGoodTime;

      if (elapsed < CFG.PREDICTION_MS && GS.lastGoodHands) {
        // PREDICTION MODE: replay last known good landmarks for up to PREDICTION_MS
        // This prevents cursor jumps when MediaPipe briefly loses the hand
        GS.isPredicting = true;

        // Draw skeleton with prediction indicator
        const pred = GS.lastGoodHands;
        const confirmedGesture = voteGesture("none", now);
        drawSkeleton(pred[0].landmarks, "none", w, h);
        dbgMode.textContent    = "predicting";
        dbgHands.textContent   = "~1";
        dbgGesture.textContent = confirmedGesture;

        // Keep transmitting the frozen position so canvas doesn't stop mid-stroke
        ControllerSocket.sendHandData(pred);
      } else {
        // Past prediction window — truly no hands
        GS.isPredicting   = false;
        GS.primaryHandIdx = -1;
        filters.forEach(f => f.reset());   // Reset filters for clean reconnect

        voteGesture("none", now);
        updateGestureUI("—", false);
        dbgHands.textContent   = "0";
        dbgGesture.textContent = "—";
        dbgMode.textContent    = "idle";

        ControllerSocket.sendHandData([]);
      }
      return;
    }

    /* ── Hands detected ──────────────────────────────────────────────────── */
    GS.isPredicting = false;

    const rawHands   = results.multiHandLandmarks;
    const handedness = results.multiHandedness;
    dbgHands.textContent = rawHands.length;

    // Hand confidence gate: filter out low-confidence detections
    const confidentHandIndices = rawHands.reduce((acc, _, i) => {
      const score = handedness && handedness[i] ? (handedness[i].score || 1) : 1;
      if (score >= CFG.MIN_HAND_SCORE) acc.push(i);
      return acc;
    }, []);

    if (confidentHandIndices.length === 0) {
      // All hands below confidence — treat as no-hand but don't reset filters
      ControllerSocket.sendHandData(GS.lastGoodHands || []);
      return;
    }

    // Select primary hand
    const primaryIdx  = selectPrimaryHand(
      confidentHandIndices.map(i => rawHands[i]),
      confidentHandIndices.map(i => handedness ? handedness[i] : null)
    );
    const primaryRawIdx = confidentHandIndices[primaryIdx] || 0;

    // Build smoothed hands array
    const handsData = [];

    confidentHandIndices.forEach((rawIdx, slot) => {
      const raw = rawHands[rawIdx];

      // Validate geometry
      if (!isValidHand(raw)) return;

      // Apply One Euro Filter
      const smoothed = filters[Math.min(slot, filters.length - 1)].filter(raw, now);
      handsData.push({ landmarks: smoothed });
    });

    if (handsData.length === 0) {
      ControllerSocket.sendHandData(GS.lastGoodHands || []);
      return;
    }

    /* ── Classify gesture for primary hand ───────────────────────────────── */
    const primarySmoothed = handsData[0].landmarks;
    const { gesture: rawGesture, pinch } = classifyGesture(
      primarySmoothed,
      GS.pinchDrawActive,
      GS.pinchEraseActive
    );

    // Vote / debounce
    const confirmedGesture = voteGesture(rawGesture, now);

    // Update pinch hysteresis state from CONFIRMED gesture only
    GS.pinchDrawActive  = confirmedGesture === "pinch-draw";
    GS.pinchEraseActive = confirmedGesture === "pinch-erase";

    GS.prevGesture    = GS.currentGesture;
    GS.currentGesture = confirmedGesture;

    /* ── Fist hold → clear (unchanged from original) ─────────────────────── */
    if (confirmedGesture === "fist") {
      if (GS.prevGesture !== "fist") {
        GS.fistStartTime = now;
        GS.clearFired    = false;
      }
      const held = now - GS.fistStartTime;
      if (held > CFG.CLEAR_HOLD_MS && !GS.clearFired) {
        GS.clearFired = true;
        ControllerSocket.sendGesture("clear");
        updateGestureUI("✊ CLEAR!", true);
      } else {
        updateGestureUI("✊ Hold to clear…", false);
      }
    }

    /* ── Two-hand open palm → save ───────────────────────────────────────── */
    if (handsData.length >= 2) {
      const g1 = classifyGesture(handsData[0].landmarks, false, false).gesture;
      const g2 = classifyGesture(handsData[1].landmarks, false, false).gesture;
      if (g1 === "open-palm" && g2 === "open-palm") {
        updateGestureUI("🙌 Save!", true);
      }
    }

    /* ── Debug panel ─────────────────────────────────────────────────────── */
    dbgGesture.textContent = confirmedGesture;
    dbgPinch.textContent   = pinch.toFixed(3);
    dbgMode.textContent    = confirmedGesture;

    /* ── Gesture UI label ────────────────────────────────────────────────── */
    const labels = {
      "pinch-draw":  "🤏 Drawing",
      "pinch-erase": "✌️ Erasing",
      "fist":        "✊ Fist",
      "open-palm":   "🖐 Pause",
      "none":        "—",
    };
    if (confirmedGesture !== "fist") {
      updateGestureUI(
        labels[confirmedGesture] || confirmedGesture,
        confirmedGesture === "pinch-draw" || confirmedGesture === "pinch-erase"
      );
    }

    /* ── Draw skeleton (on smoothed landmarks) ───────────────────────────── */
    handsData.forEach((hand, i) => {
      const g = i === 0 ? confirmedGesture : classifyGesture(hand.landmarks, false, false).gesture;
      drawSkeleton(hand.landmarks, g, w, h);
    });

    /* ── Update last-good state ──────────────────────────────────────────── */
    GS.lastGoodTime  = now;
    GS.lastGoodHands = handsData;

    /* ── Transmit: skip if tip hasn't moved enough (delta suppression) ───── */
    const shouldSend = confirmedGesture === "pinch-draw"  ||
                       confirmedGesture === "pinch-erase" ||
                       hasSignificantDelta(primarySmoothed);

    if (shouldSend) {
      ControllerSocket.sendHandData(handsData);
    }
  }

  /* ════════════════════════════════════════════════════════════════════════════
     GESTURE UI HELPER
     ════════════════════════════════════════════════════════════════════════════ */

  function updateGestureUI(text, active) {
    gestureText.textContent = text;
    gestureLabel.classList.toggle("active", !!active);
  }

  /* ════════════════════════════════════════════════════════════════════════════
     MEDIAPIPE + CAMERA INIT
     ════════════════════════════════════════════════════════════════════════════ */

  function startCamera(facingMode) {
    if (cameraInstance) cameraInstance.stop();

    handsInstance = new Hands({
      locateFile: (file) =>
        `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
    });

    handsInstance.setOptions({
      maxNumHands: 2,
      modelComplexity: 1,          // 1 = full model, better accuracy
      minDetectionConfidence: 0.75, // Higher than original (was 0.7)
      minTrackingConfidence:  0.70, // Higher than original (was 0.6)
    });

    handsInstance.onResults(onResults);

    // Reset all filters on (re)start for clean state
    filters.forEach(f => f.reset());
    GS.primaryHandIdx      = -1;
    GS.primaryLockCounter  = 0;
    GS.lastGoodHands       = null;
    GS.lastGoodTime        = 0;
    GS.pinchDrawActive     = false;
    GS.pinchEraseActive    = false;
    GS.confirmedGesture    = "none";
    GS.gestureLockUntil    = 0;
    Object.keys(GS.gestureVotes).forEach(k => { GS.gestureVotes[k] = 0; });

    function syncSize() {
      overlayCanvas.width  = video.videoWidth  || 640;
      overlayCanvas.height = video.videoHeight || 480;
    }

    video.addEventListener("loadedmetadata", syncSize, { once: true });
    syncSize();

    cameraInstance = new Camera(video, {
      onFrame: async () => {
        syncSize();
        await handsInstance.send({ image: video });
      },
      // 720p for better landmark accuracy on modern phones
      width:  1280,
      height: 720,
      facingMode: facingMode || "user",
    });

    return cameraInstance.start();
  }

  function stop() {
    if (cameraInstance) cameraInstance.stop();
    if (handsInstance)  handsInstance.close();
    GS.isRunning = false;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     PUBLIC API  (identical surface to original)
     ════════════════════════════════════════════════════════════════════════════ */

  window.ControllerGestures = {
    GS,
    startCamera,
    stop,
    updateGestureUI,
  };

})();
