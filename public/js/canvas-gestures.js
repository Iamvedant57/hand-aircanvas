/**
 * canvas-gestures.js
 * ───────────────────
 * Translates raw MediaPipe hand landmark data (received via WebSocket)
 * into canvas drawing commands.
 *
 * Landmark indices (MediaPipe Hands 21 points):
 *  0  = Wrist
 *  4  = Thumb tip
 *  8  = Index tip
 *  12 = Middle tip
 *  16 = Ring tip
 *  20 = Pinky tip
 *  MCP joints: 5 (index), 9 (middle), 13 (ring), 17 (pinky)
 *
 * Gestures detected server-side on the controller and relayed here,
 * OR re-detected from raw landmark data for lower latency.
 */

(function () {
  "use strict";

  /* ── Constants ───────────────────────────────────────────────────────────── */
  const PINCH_DRAW_THRESH   = 0.07;  // index+thumb pinch → draw
  const PINCH_ERASE_THRESH  = 0.08;  // middle+thumb pinch → erase
  const FIST_CURL_THRESH    = 0.5;   // all fingers curled → fist/clear
  const PALM_OPEN_THRESH    = 0.6;   // all fingers extended → open palm/pause
  const CLEAR_HOLD_MS       = 800;   // hold fist for this long to clear

  /* ── State ───────────────────────────────────────────────────────────────── */
  const GS = {
    currentGesture: "none",
    prevGesture: "none",
    isDrawing: false,
    isEraser: false,
    isPaused: false,
    fistStartTime: 0,
    clearFired: false,
    twoHandSaveArmed: false,
    twoHandSaveTimer: null,
    lastHandCount: 0,
  };

  /* ── Landmark utilities ──────────────────────────────────────────────────── */

  /** Euclidean distance between two landmarks (normalised 0-1 coords) */
  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  /**
   * Finger extension score (0=curled, 1=extended).
   * Compares tip-to-wrist distance vs MCP-to-wrist distance.
   */
  function fingerExtension(lm, tipIdx, mcpIdx) {
    const wrist = lm[0];
    return dist(lm[tipIdx], wrist) / (dist(lm[mcpIdx], wrist) + 0.001);
  }

  function thumbExtension(lm) {
    // Thumb: compare tip(4) vs IP(3) lateral spread from wrist(0)
    return dist(lm[4], lm[2]) / (dist(lm[1], lm[2]) + 0.001);
  }

  /** Returns object with each finger's extension score */
  function getFingerScores(lm) {
    return {
      thumb:  thumbExtension(lm),
      index:  fingerExtension(lm, 8, 5),
      middle: fingerExtension(lm, 12, 9),
      ring:   fingerExtension(lm, 16, 13),
      pinky:  fingerExtension(lm, 20, 17),
    };
  }

  /** Classify the dominant gesture from one hand's landmarks */
  function classifyGesture(lm) {
    const thumbTip  = lm[4];
    const indexTip  = lm[8];
    const midTip    = lm[12];
    const s = getFingerScores(lm);

    const pinchIndexDist  = dist(thumbTip, indexTip);
    const pinchMiddleDist = dist(thumbTip, midTip);

    const allFingersCurled = s.index < FIST_CURL_THRESH &&
                             s.middle < FIST_CURL_THRESH &&
                             s.ring   < FIST_CURL_THRESH &&
                             s.pinky  < FIST_CURL_THRESH;

    const allFingersOpen = s.index > PALM_OPEN_THRESH &&
                           s.middle > PALM_OPEN_THRESH &&
                           s.ring   > PALM_OPEN_THRESH &&
                           s.pinky  > PALM_OPEN_THRESH;

    if (pinchIndexDist < PINCH_DRAW_THRESH)  return "pinch-draw";
    if (pinchMiddleDist < PINCH_ERASE_THRESH) return "pinch-erase";
    if (allFingersCurled)                     return "fist";
    if (allFingersOpen)                        return "open-palm";
    return "none";
  }

  /* ── Map canvas coordinates ──────────────────────────────────────────────── */

  /**
   * Convert normalised MediaPipe [0,1] coords to canvas pixel coords.
   * MediaPipe mirrors x (front cam), so we un-mirror: canvasX = (1-lm.x) * W
   */
  function toCanvas(lm) {
    return {
      x: (1 - lm.x) * window.innerWidth,
      y: lm.y * window.innerHeight,
    };
  }

  /* ── Process incoming hand data ──────────────────────────────────────────── */
  function processHandData(data) {
    const { hands } = data; // Array of { landmarks: [...21 points] }

    if (!hands || hands.length === 0) {
      // No hands → stop drawing
      if (GS.isDrawing) {
        CanvasDraw.endStroke();
        GS.isDrawing = false;
      }
      GS.currentGesture = "none";
      GS.lastHandCount = 0;
      updateGestureUI("—");
      return;
    }

    const handCount = hands.length;
    const lm = hands[0].landmarks; // Primary hand
    const fingerPos = toCanvas(lm[8]); // Index fingertip

    // ── Two-hand open palm: save PNG ─────────────────────────────────────────
    if (handCount >= 2) {
      const lm2 = hands[1].landmarks;
      const g1 = classifyGesture(lm);
      const g2 = classifyGesture(lm2);

      if (g1 === "open-palm" && g2 === "open-palm") {
        if (!GS.twoHandSaveArmed) {
          GS.twoHandSaveArmed = true;
          GS.twoHandSaveTimer = setTimeout(() => {
            CanvasDraw.savePNG();
            GS.twoHandSaveArmed = false;
          }, 600);
        }
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        updateGestureUI("🙌 Save");
        updateCursorPosition(fingerPos, false);
        return;
      }
    }

    // Clear two-hand armed state if condition lost
    if (GS.twoHandSaveArmed) {
      clearTimeout(GS.twoHandSaveTimer);
      GS.twoHandSaveArmed = false;
    }

    // ── Single-hand gestures ─────────────────────────────────────────────────
    const gesture = classifyGesture(lm);
    GS.prevGesture = GS.currentGesture;
    GS.currentGesture = gesture;

    switch (gesture) {

      case "pinch-draw":
        // Resume drawing if we just entered from eraser or paused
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
        updateGestureUI("🤏 Drawing");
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
        updateGestureUI("✌️ Erasing");
        break;

      case "fist":
        // Stop any drawing
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }

        // Hold fist for CLEAR_HOLD_MS to clear canvas
        if (GS.prevGesture !== "fist") {
          GS.fistStartTime = performance.now();
          GS.clearFired = false;
        }

        const held = performance.now() - GS.fistStartTime;
        if (held > CLEAR_HOLD_MS && !GS.clearFired) {
          CanvasDraw.clearCanvas();
          GS.clearFired = true;
        }

        updateGestureUI(GS.clearFired ? "✊ Cleared!" : `✊ Hold to clear…`);
        break;

      case "open-palm":
        // Pause drawing
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        GS.isPaused = true;
        updateGestureUI("🖐 Paused");
        break;

      default:
        // Neutral / transitioning — stop current stroke
        if (GS.isDrawing) {
          CanvasDraw.endStroke();
          GS.isDrawing = false;
        }
        updateGestureUI("—");
        break;
    }

    updateCursorPosition(fingerPos, GS.isDrawing);
    GS.lastHandCount = handCount;
  }

  /* ── UI helpers ──────────────────────────────────────────────────────────── */
  function updateCursorPosition(pos, drawing) {
    CanvasDraw.updateCursorDot(pos.x, pos.y, drawing);
  }

  function updateGestureUI(label) {
    // Optionally show gesture in toolbar / toast — currently via toast only
    // Toolbar gesture status could be added here
  }

  /* ── Handle discrete gesture events from controller ─────────────────────── */
  function processGestureEvent(data) {
    switch (data.type) {
      case "clear":
        CanvasDraw.clearCanvas();
        break;
      case "save":
        CanvasDraw.savePNG();
        break;
      case "undo":
        CanvasDraw.undo();
        break;
      case "redo":
        CanvasDraw.redo();
        break;
    }
  }

  /* ── Public API ──────────────────────────────────────────────────────────── */
  window.CanvasGestures = {
    GS,
    processHandData,
    processGestureEvent,
  };

})();
