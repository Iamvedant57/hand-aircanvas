/**
 * controller-main.js
 * ───────────────────
 * Entry point for the phone controller page.
 * Wires up Socket + MediaPipe camera + UI buttons.
 */

(function () {
  "use strict";

  /* ── DOM refs ────────────────────────────────────────────────────────────── */
  const btnStart  = document.getElementById("btn-start");
  const btnFlip   = document.getElementById("btn-flip");
  const btnDebug  = document.getElementById("btn-debug");
  const wsBadge   = document.getElementById("ws-badge");
  const debugPanel = document.querySelector(".debug-panel");

  /* ── State ───────────────────────────────────────────────────────────────── */
  let isRunning   = false;
  let facingMode  = "user";  // "user" = front cam (default for selfie drawing)
  let debugVisible = false;

  /* ── Socket lifecycle ────────────────────────────────────────────────────── */
  ControllerSocket.CS.onConnected = () => {
    wsBadge.textContent = "Live";
    wsBadge.className   = "badge badge--connected";
    console.log("[Controller] Connected to server");
  };

  ControllerSocket.CS.onDisconnected = () => {
    wsBadge.textContent = "No Signal";
    wsBadge.className   = "badge badge--disconnected";
    console.log("[Controller] Disconnected");
  };

  ControllerSocket.init();

  /* ── Start / Stop camera ─────────────────────────────────────────────────── */
  btnStart.addEventListener("click", async () => {
    if (!isRunning) {
      btnStart.textContent = "Starting…";
      btnStart.disabled = true;
      wsBadge.textContent = "Starting";
      wsBadge.className   = "badge badge--connecting";

      try {
        await ControllerGestures.startCamera(facingMode);
        isRunning = true;
        btnStart.textContent = "Stop Camera";
        btnStart.classList.add("running");
        btnStart.disabled = false;
      } catch (err) {
        console.error("[Controller] Camera error:", err);
        btnStart.textContent = "Retry";
        btnStart.disabled = false;
        alert("Camera error: " + err.message + "\n\nMake sure you're on HTTPS and have granted camera permission.");
      }
    } else {
      ControllerGestures.stop();
      isRunning = false;
      btnStart.textContent = "Start Camera";
      btnStart.classList.remove("running");
    }
  });

  /* ── Flip camera ──────────────────────────────────────────────────────────── */
  btnFlip.addEventListener("click", async () => {
    facingMode = facingMode === "user" ? "environment" : "user";
    btnFlip.textContent = facingMode === "user" ? "Flip Camera" : "Flip Front";
    if (isRunning) {
      ControllerGestures.stop();
      try {
        await ControllerGestures.startCamera(facingMode);
      } catch (err) {
        console.error("[Controller] Camera flip error:", err);
      }
    }
  });

  /* ── Debug panel toggle ──────────────────────────────────────────────────── */
  btnDebug.addEventListener("click", () => {
    debugVisible = !debugVisible;
    debugPanel.classList.toggle("visible", debugVisible);
    btnDebug.textContent = debugVisible ? "Hide Debug" : "Debug";
  });

  /* ── Prevent scroll on touch (camera container) ──────────────────────────── */
  document.querySelector(".camera-container").addEventListener("touchmove", (e) => {
    e.preventDefault();
  }, { passive: false });

  console.log("[AirCanvas] Controller page ready.");

})();
