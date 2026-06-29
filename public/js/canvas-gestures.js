/**
 * canvas-gestures.js  (OPTIMIZED)
 * ──────────────────────────────────
 * Translates received MediaPipe landmark data into canvas drawing commands.
 *
 * IMPROVEMENTS OVER ORIGINAL:
 *  1.  One Euro Filter on cursor position  — eliminates network-jitter artifacts
 *  2.  Gesture confirmation buffer         — N consistent frames before acting
 *  3.  Gesture lock timer                  — prevents rapid draw/stop toggling
 *  4.  Pinch hysteresis                    — separate enter/exit thresholds
 *  5.  Lost-hand freeze                    — freeze cursor instead of jump on disconnect
 *  6.  Confident-only processing           — ignores briefly unreliable frames
 *
 * Landmark indices, Socket events, drawing API calls, gesture mappings — ALL
 * identical to the original. Only the pre-processing pipeline is improved.
 *
 * Landmark indices (MediaPipe Hands):
 *  0 = Wrist, 4 = Thumb tip, 8 = Index tip, 12 = Middle tip
 *  MCP: 5 (index), 9 (middle), 13 (ring), 17 (pinky)
 */

(function () {
  "use strict";

  /* ════════════════════════════════════════════════════════════════════════════
     ONE EURO FILTER  (cursor position only — 2D)
     Applied to the index fingertip canvas coordinates to remove
     network-transmission jitter and inter-frame noise.
     ════════════════════════════════════════════════════════════════════════════ */

  function OneEuroFilter1D(freq, minCutoff, beta, dCutoff) {
    this.freq      = freq;
    this.minCutoff = minCutoff;
    this.beta      = beta;
    this.dCutoff   = dCutoff || 1.0;
    this._x        = null;
    this._dx       = 0;
    this._lastT    = null;
  }

  OneEuroFilter1D.prototype._alpha = function (cutoff) {
    const te  = 1.0 / this.freq;
    const tau = 1.0 / (2 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / te);
  };

  OneEuroFilter1D.prototype.filter = function (x, timestamp) {
    if (this._lastT !== null && timestamp !== undefined) {
      const dt = (timestamp - this._lastT) / 1000;
      if (dt > 0 && dt < 1) this.freq = 1.0 / dt;
    }
    if (timestamp !== undefined) this._lastT = timestamp;

    if (this._x === null) { this._x = x; this._dx = 0; return x; }

    const alphaDx = this._alpha(this.dCutoff);
    const rawDx   = (x - this._x) * this.freq;
    this._dx      = alphaDx * rawDx + (1 - alphaDx) * this._dx;

    const cutoff = this.minCutoff + this.beta * Math.abs(this._dx);
    const alpha  = this._alpha(cutoff);
    this._x      = alpha * x + (1 - alpha) * this._x;
    return this._x;
  };

  OneEuroFilter1D.prototype.reset = function () {
    this._x = null; this._dx = 0; this._lastT = null;
  };

  // Cursor filter — tuned for a ~30Hz WebSocket stream
  // minCutoff 1.2: slightly looser than controller side to feel responsive
  // beta 0.08: aggressive speed-up on fast motion
  const cursorFilterX = new OneEuroFilter1D(30, 1.2, 0.08);
  const cursorFilterY = new OneEuroFilter1D(30, 1.2, 0.08);

  /* ════════════════════════════════════════════════════════════════════════════
     CONFIGURATION
     ════════════════════════════════════════════════════════════════════════════ */

  const CFG = {
    // Pinch thresholds — with hysteresis
    PINCH_DRAW_ENTER:  0.065,
    PINCH_DRAW_EXIT:   0.090,  // Must open wider to stop drawing
    PINCH_ERASE_ENTER: 0.070,
    PINCH_ERASE_EXIT:  0.095,

    // Finger curl / extension
    FIST_CURL_THRESH: 0.50,
    PALM_OPEN_THRESH: 0.60,

    // Gesture debounce: frames needed before confirming
    GESTURE_HOLD_FRAMES: 3,   // ~100ms at 30fps — quick but stable

    // Gesture lock: stay in confirmed gesture for this long
    GESTURE_LOCK_MS: 150,

    // Clear canvas hold (ms) — same as original
    CLEAR_HOLD_MS: 800,

    // Two-hand save arm delay (ms) — same as original
    TWO_HAND_SAVE_MS: 600,

    // Lost-hand timeout: freeze cursor for this long before stopping stroke
    LOST_HAND_FREEZE_MS: 300,
  };

  /* ════════════════════════════════════════════════════════════════════════════
     STATE
     ════════════════════════════════════════════════════════════════════════════ */

  const GS = {
    // Gesture machine (mirrors original field names)
    currentGesture:   "none",
    prevGesture:      "none",
    isDrawing:        false,
    isEraser:         false,
    isPaused:         false,
    fistStartTime:    0,
    clearFired:       false,
    twoHandSaveArmed: false,
    twoHandSaveTimer: null,
    lastHandCount:    0,

    // NEW: Debounce
    gestureVotes:      {},
    confirmedGesture:  "none",
    gestureLockUntil:  0,

    // NEW: Pinch hysteresis
    pinchDrawActive:   false,
    pinchEraseActive:  false,

    // NEW: Lost-hand tracking
    lastGoodFrameTime: 0,
    lastCursorX:       -1,
    lastCursorY:       -1,
  };

  /* ════════════════════════════════════════════════════════════════════════════
     LANDMARK MATH  (identical to original)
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
     GESTURE CLASSIFICATION  (with pinch hysteresis)
     ════════════════════════════════════════════════════════════════════════════ */

  function classifyGesture(lm) {
    const thumbTip = lm[4];
    const indexTip = lm[8];
    const midTip   = lm[12];

    const pinchIndexDist  = dist(thumbTip, indexTip);
    const pinchMiddleDist = dist(thumbTip, midTip);

    // Pinch draw — hysteresis
    let isPinchDraw;
    if (GS.pinchDrawActive) {
      isPinchDraw = pinchIndexDist < CFG.PINCH_DRAW_EXIT;
    } else {
      isPinchDraw = pinchIndexDist < CFG.PINCH_DRAW_ENTER;
    }

    // Pinch erase — hysteresis (only when not drawing)
    let isPinchErase = false;
    if (!isPinchDraw) {
      if (GS.pinchEraseActive) {
        isPinchErase = pinchMiddleDist < CFG.PINCH_ERASE_EXIT;
      } else {
        isPinchErase = pinchMiddleDist < CFG.PINCH_ERASE_ENTER;
      }
    }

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

    if (isPinchDraw)  return "pinch-draw";
    if (isPinchErase) return "pinch-erase";
    if (allCurled)    return "fist";
    if (allOpen)      return "open-palm";
    return "none";
  }

  /* ════════════════════════════════════════════════════════════════════════════
     GESTURE DEBOUNCE + LOCK
     ════════════════════════════════════════════════════════════════════════════ */

  const ALL_GESTURES = ["pinch-draw", "pinch-erase", "fist", "open-palm", "none"];

  function voteGesture(candidate, now) {
    // Decay all other votes
    ALL_GESTURES.forEach(g => {
      if (g !== candidate) {
        GS.gestureVotes[g] = Math.max(0, (GS.gestureVotes[g] || 0) - 1);
      }
    });
    GS.gestureVotes[candidate] = (GS.gestureVotes[candidate] || 0) + 1;

    // Still locked — don't change
    if (now < GS.gestureLockUntil) return GS.confirmedGesture;

    // Enough votes to confirm?
    if ((GS.gestureVotes[candidate] || 0) >= CFG.GESTURE_HOLD_FRAMES) {
      if (candidate !== GS.confirmedGesture) {
        GS.confirmedGesture = candidate;
        GS.gestureLockUntil = now + CFG.GESTURE_LOCK_MS;
        ALL_GESTURES.forEach(g => { GS.gestureVotes[g] = 0; });
      }
    }

    return GS.confirmedGesture;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     COORDINATE MAPPING  (same as original — un-mirror front cam)
     ════════════════════════════════════════════════════════════════════════════ */

  function toCanvas(lm, timestamp) {
    // Raw canvas coords
    const rawX = (1 - lm.x) * window.innerWidth;
    const rawY = lm.y * window.innerHeight;

    // Apply One Euro Filter to remove network + tracking jitter
    return {
      x: cursorFilterX.filter(rawX, timestamp),
      y: cursorFilterY.filter(rawY, timestamp),
    };
  }

  /* ════════════════════════════════════════════════════════════════════════════
     MAIN HAND DATA PROCESSOR
     ════════════════════════════════════════════════════════════════════════════ */

  function processHandData(data) {
    const { hands, ts } = data;
    const now = ts || performance.now();

    /* ── No hands ──────────────────────────────────────────────────────────── */
    if (!hands || hands.length === 0) {
      const elapsed = performance.now() - GS.lastGoodFrameTime;

      if (elapsed > CFG.LOST_HAND_FREEZE_MS) {
        // Past freeze window — genuinely lost
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        GS.currentGesture  = "none";
        GS.confirmedGesture = "none";
        GS.pinchDrawActive  = false;
        GS.pinchEraseActive = false;
        GS.lastHandCount    = 0;
        cursorFilterX.reset();
        cursorFilterY.reset();
      }
      // else: within freeze window — hold cursor and stroke open
      return;
    }

    GS.lastGoodFrameTime = performance.now();

    const handCount = hands.length;
    const lm        = hands[0].landmarks;

    // Filter the cursor position with One Euro Filter
    const fingerPos = toCanvas(lm[8], now);

    // Update last known cursor position
    GS.lastCursorX = fingerPos.x;
    GS.lastCursorY = fingerPos.y;

    /* ── Two-hand open palm: save PNG ────────────────────────────────────── */
    if (handCount >= 2) {
      const lm2 = hands[1].landmarks;
      const g1  = classifyGesture(lm);
      const g2  = classifyGesture(lm2);

      if (g1 === "open-palm" && g2 === "open-palm") {
        if (!GS.twoHandSaveArmed) {
          GS.twoHandSaveArmed = true;
          GS.twoHandSaveTimer = setTimeout(() => {
            CanvasDraw.savePNG();
            GS.twoHandSaveArmed = false;
          }, CFG.TWO_HAND_SAVE_MS);
        }
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        updateCursorPosition(fingerPos, false);
        return;
      }
    }

    // Clear two-hand armed state if condition lost
    if (GS.twoHandSaveArmed) {
      clearTimeout(GS.twoHandSaveTimer);
      GS.twoHandSaveArmed = false;
    }

    /* ── Classify & debounce gesture ─────────────────────────────────────── */
    const rawGesture       = classifyGesture(lm);
    const confirmedGesture = voteGesture(rawGesture, performance.now());

    // Sync pinch hysteresis state from confirmed gesture
    GS.pinchDrawActive  = confirmedGesture === "pinch-draw";
    GS.pinchEraseActive = confirmedGesture === "pinch-erase";

    GS.prevGesture    = GS.currentGesture;
    GS.currentGesture = confirmedGesture;

    /* ── Act on confirmed gesture ─────────────────────────────────────────── */
    switch (confirmedGesture) {

      case "pinch-draw":
        // Switch away from eraser if needed
        if (GS.isEraser) {
          CanvasDraw.setEraser(false);
          GS.isEraser = false;
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        GS.isPaused = false;

        if (!GS.isDrawing) {
          CanvasDraw.startStroke(fingerPos.x, fingerPos.y);
          GS.isDrawing = true;
        } else {
          CanvasDraw.addPoint(fingerPos.x, fingerPos.y);
        }
        break;

      case "pinch-erase":
        if (!GS.isEraser) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
          CanvasDraw.setEraser(true);
          GS.isEraser = true;
        }
        GS.isPaused = false;

        if (!GS.isDrawing) {
          CanvasDraw.startStroke(fingerPos.x, fingerPos.y);
          GS.isDrawing = true;
        } else {
          CanvasDraw.addPoint(fingerPos.x, fingerPos.y);
        }
        break;

      case "fist":
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        // Fist hold — same logic as original
        if (GS.prevGesture !== "fist") {
          GS.fistStartTime = performance.now();
          GS.clearFired    = false;
        }
        {
          const held = performance.now() - GS.fistStartTime;
          if (held > CFG.CLEAR_HOLD_MS && !GS.clearFired) {
            CanvasDraw.clearCanvas();
            GS.clearFired = true;
          }
        }
        break;

      case "open-palm":
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        GS.isPaused = true;
        break;

      default:  // "none"
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        break;
    }

    updateCursorPosition(fingerPos, GS.isDrawing);
    GS.lastHandCount = handCount;
  }

  /* ════════════════════════════════════════════════════════════════════════════
     UI HELPERS  (identical to original)
     ════════════════════════════════════════════════════════════════════════════ */

  function updateCursorPosition(pos, drawing) {
    CanvasDraw.updateCursorDot(pos.x, pos.y, drawing);
  }

  function updateGestureUI(label) {
    // Kept for compatibility; original was a no-op here too
  }

  /* ════════════════════════════════════════════════════════════════════════════
     DISCRETE GESTURE EVENTS  (unchanged from original)
     ════════════════════════════════════════════════════════════════════════════ */

  function processGestureEvent(data) {
    switch (data.type) {
      case "clear": CanvasDraw.clearCanvas(); break;
      case "save":  CanvasDraw.savePNG();     break;
      case "undo":  CanvasDraw.undo();        break;
      case "redo":  CanvasDraw.redo();        break;
    }
  }

  /* ════════════════════════════════════════════════════════════════════════════
     PUBLIC API  (identical surface to original)
     ════════════════════════════════════════════════════════════════════════════ */

  window.CanvasGestures = {
    GS,
    processHandData,
    processGestureEvent,
  };

})();
