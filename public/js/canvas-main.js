/**
 * canvas-main.js
 * ───────────────
 * Entry point for the canvas (laptop) page.
 * Wires up Socket → Gestures → Draw → UI.
 * Handles connection status overlay.
 */

(function () {
  "use strict";

  /* ── Status overlay elements ─────────────────────────────────────────────── */
  const overlay   = document.getElementById("status-overlay");
  const statusTxt = document.getElementById("connection-status");
  const statusDot = overlay.querySelector(".dot");

  function setStatus(msg, state) {
    statusTxt.textContent = msg;
    statusDot.className = "dot pulse " + (state || "");
  }

  function showOverlay()  {
    overlay.classList.remove("hidden");
  }

  function hideOverlay() {
    overlay.classList.add("hidden");
  }

  /* ── Initialise Socket.IO connection ─────────────────────────────────────── */
  CanvasSocket.onConnected = () => {
    setStatus("Connected — waiting for phone…");
    statusDot.classList.add("pulse");
  };

  CanvasSocket.onDisconnected = () => {
    setStatus("Disconnected. Reconnecting…", "error");
    showOverlay();
  };

  CanvasSocket.onControllerConnected = () => {
    setStatus("Phone connected!", "connected");
    // Brief delay so user can read the message, then hide overlay
    setTimeout(hideOverlay, 900);
    CanvasDraw.showToast("✋ Phone connected — start drawing!");
  };

  CanvasSocket.onControllerDisconnected = () => {
    setStatus("Phone disconnected. Waiting…");
    showOverlay();
    CanvasDraw.showToast("📵 Phone disconnected");
  };

  /* ── Wire up data handlers ───────────────────────────────────────────────── */

  // Raw landmark data from phone → process through gesture engine
  CanvasSocket.onHandData = (data) => {
    CanvasGestures.processHandData(data);
  };

  // Discrete gesture events (e.g. "clear", "save")
  CanvasSocket.onGesture = (data) => {
    CanvasGestures.processGestureEvent(data);
  };

  /* ── Boot ────────────────────────────────────────────────────────────────── */
  setStatus("Connecting to server…");
  CanvasSocket.init();

  /* ── Performance: 60 FPS RAF loop (no-op but keeps compositor active) ────── */
  function rafLoop() {
    requestAnimationFrame(rafLoop);
  }
  requestAnimationFrame(rafLoop);

  console.log("[AirCanvas] Canvas page ready.");

})();
