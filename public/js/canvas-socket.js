/**
 * canvas-socket.js
 * ─────────────────
 * Manages the Socket.IO connection on the laptop/canvas side.
 * Receives hand-data and gesture events from the phone controller.
 * Mirrors the relay architecture of HandBridge.
 */

(function () {
  "use strict";

  /* ── Public API ──────────────────────────────────────────────────────────── */
  window.CanvasSocket = {
    socket: null,
    isConnected: false,
    isControllerOnline: false,
    onHandData: null,     // callback(data)
    onGesture: null,      // callback(data)
    onConnected: null,
    onDisconnected: null,
    onControllerConnected: null,
    onControllerDisconnected: null,
    init,
    emit,
  };

  const RECONNECT_DELAY_MS = 2000;

  function init() {
    const socket = io({
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionDelay: RECONNECT_DELAY_MS,
      reconnectionAttempts: Infinity,
    });

    window.CanvasSocket.socket = socket;

    /* ── Connection lifecycle ─────────────────────────────────────────────── */
    socket.on("connect", () => {
      console.log("[Canvas] Socket connected:", socket.id);
      window.CanvasSocket.isConnected = true;

      // Register as a canvas client with the server
      socket.emit("register", "canvas");

      if (window.CanvasSocket.onConnected) window.CanvasSocket.onConnected();
    });

    socket.on("disconnect", (reason) => {
      console.log("[Canvas] Socket disconnected:", reason);
      window.CanvasSocket.isConnected = false;
      window.CanvasSocket.isControllerOnline = false;
      if (window.CanvasSocket.onDisconnected) window.CanvasSocket.onDisconnected(reason);
    });

    socket.on("connect_error", (err) => {
      console.warn("[Canvas] Connection error:", err.message);
    });

    /* ── Server ack: canvas is registered ────────────────────────────────── */
    socket.on("canvas-ready", ({ controllersOnline }) => {
      console.log("[Canvas] Ready. Controller online:", controllersOnline);
      window.CanvasSocket.isControllerOnline = controllersOnline;
      if (controllersOnline && window.CanvasSocket.onControllerConnected) {
        window.CanvasSocket.onControllerConnected();
      }
    });

    /* ── Controller presence ─────────────────────────────────────────────── */
    socket.on("controller-connected", (data) => {
      console.log("[Canvas] Controller joined:", data.id);
      window.CanvasSocket.isControllerOnline = true;
      if (window.CanvasSocket.onControllerConnected) window.CanvasSocket.onControllerConnected(data);
    });

    socket.on("controller-disconnected", (data) => {
      console.log("[Canvas] Controller left:", data.id);
      window.CanvasSocket.isControllerOnline = false;
      if (window.CanvasSocket.onControllerDisconnected) window.CanvasSocket.onControllerDisconnected(data);
    });

    /* ── Data relay from controller ──────────────────────────────────────── */
    socket.on("hand-data", (data) => {
      if (window.CanvasSocket.onHandData) window.CanvasSocket.onHandData(data);
    });

    socket.on("gesture", (data) => {
      if (window.CanvasSocket.onGesture) window.CanvasSocket.onGesture(data);
    });
  }

  function emit(event, data) {
    if (window.CanvasSocket.socket && window.CanvasSocket.isConnected) {
      window.CanvasSocket.socket.emit(event, data);
    }
  }

})();
