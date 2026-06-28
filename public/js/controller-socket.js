/**
 * controller-socket.js
 * ─────────────────────
 * Manages the Socket.IO connection on the phone/controller side.
 * Sends hand landmark data and gesture events to the server.
 * Mirrors the HandBridge controller socket module.
 */

(function () {
  "use strict";

  /* ── State ───────────────────────────────────────────────────────────────── */
  const CS = {
    socket: null,
    isConnected: false,
    onConnected: null,
    onDisconnected: null,
    onCmd: null, // optional: receive commands from canvas
  };

  /* ── Performance throttle ────────────────────────────────────────────────── */
  // Target ~30Hz for landmark streaming (server+network overhead balanced)
  const STREAM_INTERVAL_MS = 33;
  let lastSendTime = 0;

  /* ── Init ────────────────────────────────────────────────────────────────── */
  function init() {
    const socket = io({
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionAttempts: Infinity,
    });

    CS.socket = socket;

    socket.on("connect", () => {
      console.log("[Controller] Socket connected:", socket.id);
      CS.isConnected = true;
      socket.emit("register", "controller");
      if (CS.onConnected) CS.onConnected();
    });

    socket.on("disconnect", (reason) => {
      console.log("[Controller] Disconnected:", reason);
      CS.isConnected = false;
      if (CS.onDisconnected) CS.onDisconnected(reason);
    });

    socket.on("connect_error", (err) => {
      console.warn("[Controller] Connection error:", err.message);
    });

    // Receive commands from the canvas side (optional feedback)
    socket.on("canvas-cmd", (data) => {
      if (CS.onCmd) CS.onCmd(data);
    });
  }

  /**
   * Send hand landmark data.
   * Throttled to STREAM_INTERVAL_MS for bandwidth efficiency.
   * @param {Array} handsData - Array of { landmarks: [...21 points] }
   */
  function sendHandData(handsData) {
    if (!CS.isConnected) return;

    const now = performance.now();
    if (now - lastSendTime < STREAM_INTERVAL_MS) return;
    lastSendTime = now;

    CS.socket.emit("hand-data", { hands: handsData, ts: now });
  }

  /**
   * Send a discrete gesture event (alternative/supplementary to raw landmarks).
   * @param {string} type - Gesture type e.g. "clear", "save", "undo", "redo"
   */
  function sendGesture(type, extra) {
    if (!CS.isConnected) return;
    CS.socket.emit("gesture", { type, ...extra });
  }

  /* ── Public API ──────────────────────────────────────────────────────────── */
  window.ControllerSocket = {
    CS,
    init,
    sendHandData,
    sendGesture,
  };

})();
