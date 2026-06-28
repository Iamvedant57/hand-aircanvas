/**
 * controller-gestures.js
 * ───────────────────────
 * Runs MediaPipe Hands on the phone and:
 *  1. Draws the hand skeleton on the overlay canvas
 *  2. Classifies gestures locally for instant UI feedback
 *  3. Sends raw landmarks to server via ControllerSocket.sendHandData()
 *  4. Fires discrete gesture events for significant state changes
 */

(function () {
  "use strict";

  /* ── MediaPipe references ────────────────────────────────────────────────── */
  let handsInstance = null;
  let cameraInstance = null;

  /* ── DOM refs ────────────────────────────────────────────────────────────── */
  const video        = document.getElementById("video");
  const overlayCanvas = document.getElementById("overlay");
  const octx         = overlayCanvas.getContext("2d");
  const gestureText  = document.getElementById("gesture-text");
  const gestureLabel = document.getElementById("gesture-label");
  const dbgMode      = document.getElementById("dbg-mode");
  const dbgGesture   = document.getElementById("dbg-gesture");
  const dbgPinch     = document.getElementById("dbg-pinch");
  const dbgHands     = document.getElementById("dbg-hands");

  /* ── Constants ───────────────────────────────────────────────────────────── */
  const PINCH_DRAW_THRESH  = 0.07;
  const PINCH_ERASE_THRESH = 0.08;
  const FIST_CURL_THRESH   = 0.5;
  const PALM_OPEN_THRESH   = 0.6;
  const CLEAR_HOLD_MS      = 800;

  /* ── State ───────────────────────────────────────────────────────────────── */
  const GS = {
    currentGesture: "none",
    prevGesture: "none",
    fistStartTime: 0,
    clearFired: false,
    isRunning: false,
    useFrontCamera: true,
    fpsFrames: 0,
    fpsLast: performance.now(),
    fps: 0,
  };

  /* ── FPS counter ─────────────────────────────────────────────────────────── */
  function tickFPS() {
    GS.fpsFrames++;
    const now = performance.now();
    if (now - GS.fpsLast > 1000) {
      GS.fps = Math.round(GS.fpsFrames * 1000 / (now - GS.fpsLast));
      GS.fpsFrames = 0;
      GS.fpsLast = now;
      const fpsBadge = document.getElementById("fps-badge");
      if (fpsBadge) fpsBadge.textContent = GS.fps + " FPS";
    }
  }

  /* ── Landmark math ───────────────────────────────────────────────────────── */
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

  function classifyGesture(lm) {
    const thumbTip  = lm[4];
    const indexTip  = lm[8];
    const midTip    = lm[12];

    const pinchIndex  = dist(thumbTip, indexTip);
    const pinchMiddle = dist(thumbTip, midTip);

    const iIndex  = fingerExtension(lm, 8,  5);
    const iMiddle = fingerExtension(lm, 12, 9);
    const iRing   = fingerExtension(lm, 16, 13);
    const iPinky  = fingerExtension(lm, 20, 17);

    const allCurled = iIndex  < FIST_CURL_THRESH &&
                      iMiddle < FIST_CURL_THRESH &&
                      iRing   < FIST_CURL_THRESH &&
                      iPinky  < FIST_CURL_THRESH;

    const allOpen = iIndex  > PALM_OPEN_THRESH &&
                    iMiddle > PALM_OPEN_THRESH &&
                    iRing   > PALM_OPEN_THRESH &&
                    iPinky  > PALM_OPEN_THRESH;

    if (pinchIndex  < PINCH_DRAW_THRESH)  return { gesture: "pinch-draw",  pinch: pinchIndex };
    if (pinchMiddle < PINCH_ERASE_THRESH) return { gesture: "pinch-erase", pinch: pinchMiddle };
    if (allCurled)                         return { gesture: "fist",         pinch: 0 };
    if (allOpen)                           return { gesture: "open-palm",    pinch: 0 };
    return { gesture: "none", pinch: Math.min(pinchIndex, pinchMiddle) };
  }

  /* ── Draw hand skeleton on overlay ──────────────────────────────────────── */
  const CONNECTIONS = [
    // Thumb
    [0,1],[1,2],[2,3],[3,4],
    // Index
    [0,5],[5,6],[6,7],[7,8],
    // Middle
    [0,9],[9,10],[10,11],[11,12],
    // Ring
    [0,13],[13,14],[14,15],[15,16],
    // Pinky
    [0,17],[17,18],[18,19],[19,20],
    // Palm
    [5,9],[9,13],[13,17],
  ];

  function drawSkeleton(landmarks, gesture, w, h) {
    const toX = lm => lm.x * w;
    const toY = lm => lm.y * h;

    const strokeColor = gesture === "pinch-draw"  ? "#44ff88" :
                        gesture === "pinch-erase" ? "#ff4444" :
                        gesture === "fist"         ? "#ffcc00" :
                        gesture === "open-palm"    ? "#44aaff" :
                        "rgba(255,255,255,0.7)";

    // Draw bones
    octx.save();
    octx.strokeStyle = strokeColor;
    octx.lineWidth = 2;
    octx.lineCap = "round";

    for (const [a, b] of CONNECTIONS) {
      octx.beginPath();
      octx.moveTo(toX(landmarks[a]), toY(landmarks[a]));
      octx.lineTo(toX(landmarks[b]), toY(landmarks[b]));
      octx.stroke();
    }

    // Draw joint dots
    for (let i = 0; i < 21; i++) {
      const lm = landmarks[i];
      const isTip = [4, 8, 12, 16, 20].includes(i);
      octx.beginPath();
      octx.arc(toX(lm), toY(lm), isTip ? 5 : 3, 0, Math.PI * 2);
      octx.fillStyle = isTip ? strokeColor : "rgba(255,255,255,0.5)";
      octx.fill();
    }

    // Highlight index fingertip
    const tip = landmarks[8];
    octx.beginPath();
    octx.arc(toX(tip), toY(tip), 8, 0, Math.PI * 2);
    octx.strokeStyle = "#ffffff";
    octx.lineWidth = 1.5;
    octx.stroke();

    octx.restore();
  }

  /* ── MediaPipe result handler ────────────────────────────────────────────── */
  function onResults(results) {
    tickFPS();

    const w = overlayCanvas.width;
    const h = overlayCanvas.height;
    octx.clearRect(0, 0, w, h);

    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
      GS.currentGesture = "none";
      updateGestureUI("—", false);
      dbgHands.textContent = "0";

      // Send empty hands data to clear drawing on canvas
      ControllerSocket.sendHandData([]);
      return;
    }

    const handCount = results.multiHandLandmarks.length;
    dbgHands.textContent = handCount;

    const handsData = [];

    results.multiHandLandmarks.forEach((landmarks, i) => {
      const { gesture, pinch } = classifyGesture(landmarks);
      drawSkeleton(landmarks, gesture, w, h);

      handsData.push({ landmarks });

      // Update debug
      if (i === 0) {
        dbgGesture.textContent = gesture;
        dbgPinch.textContent   = pinch.toFixed(3);

        const prev = GS.currentGesture;
        GS.prevGesture    = prev;
        GS.currentGesture = gesture;

        // Fire discrete events on gesture change
        if (prev !== gesture) {
          handleGestureTransition(gesture, prev);
        }

        // Fist hold for clear
        if (gesture === "fist") {
          if (prev !== "fist") {
            GS.fistStartTime = performance.now();
            GS.clearFired = false;
          }
          const held = performance.now() - GS.fistStartTime;
          if (held > CLEAR_HOLD_MS && !GS.clearFired) {
            GS.clearFired = true;
            ControllerSocket.sendGesture("clear");
            updateGestureUI("✊ CLEAR!", true);
          } else {
            updateGestureUI("✊ Hold to clear…", false);
          }
        }

        // Map gesture to display string
        const labels = {
          "pinch-draw":  "🤏 Drawing",
          "pinch-erase": "✌️ Erasing",
          "fist":        "✊ Fist",
          "open-palm":   "🖐 Pause",
          "none":        "—",
        };

        if (gesture !== "fist") {
          updateGestureUI(labels[gesture] || gesture, gesture === "pinch-draw" || gesture === "pinch-erase");
        }

        dbgMode.textContent = gesture;
      }
    });

    // Two-hand open palm → save
    if (handsData.length >= 2) {
      const g1 = classifyGesture(handsData[0].landmarks).gesture;
      const g2 = classifyGesture(handsData[1].landmarks).gesture;
      if (g1 === "open-palm" && g2 === "open-palm") {
        updateGestureUI("🙌 Save!", true);
      }
    }

    // Stream raw landmarks to server
    ControllerSocket.sendHandData(handsData);
  }

  function handleGestureTransition(newGesture, prevGesture) {
    // Nothing special needed here — raw data carries all info.
    // Discrete events are fired from the canvas-gestures.js.
  }

  /* ── Gesture UI helpers ──────────────────────────────────────────────────── */
  function updateGestureUI(text, active) {
    gestureText.textContent = text;
    gestureLabel.classList.toggle("active", !!active);
  }

  /* ── Start MediaPipe Hands ───────────────────────────────────────────────── */
  function startCamera(facingMode) {
    if (cameraInstance) {
      cameraInstance.stop();
    }

    handsInstance = new Hands({
      locateFile: (file) =>
        `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
    });

    handsInstance.setOptions({
      maxNumHands: 2,
      modelComplexity: 1,
      minDetectionConfidence: 0.7,
      minTrackingConfidence: 0.6,
    });

    handsInstance.onResults(onResults);

    // Size overlay to match video
    function syncSize() {
      overlayCanvas.width  = video.videoWidth  || window.innerWidth;
      overlayCanvas.height = video.videoHeight || window.innerHeight;
    }

    video.addEventListener("loadedmetadata", syncSize, { once: true });
    syncSize();

    cameraInstance = new Camera(video, {
      onFrame: async () => {
        syncSize();
        await handsInstance.send({ image: video });
      },
      width: 640,
      height: 480,
      facingMode: facingMode || "user",
    });

    return cameraInstance.start();
  }

  function stop() {
    if (cameraInstance) cameraInstance.stop();
    if (handsInstance)  handsInstance.close();
    GS.isRunning = false;
  }

  /* ── Public API ──────────────────────────────────────────────────────────── */
  window.ControllerGestures = {
    GS,
    startCamera,
    stop,
    updateGestureUI,
  };

})();
