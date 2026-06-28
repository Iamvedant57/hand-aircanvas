/**
 * Hand AirCanvas — Server
 * ========================
 * Node.js + Express + Socket.IO server.
 * Relays hand landmark data from phone controller → laptop canvas.
 * Supports HTTPS for local dev (certs/) and HTTP for Render deployment.
 *
 * Architecture mirrors HandBridge:
 *   Phone (MediaPipe) → WebSocket → Server → Laptop Canvas
 */

const express = require("express");
const http = require("http");
const https = require("https");
const { Server } = require("socket.io");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// ─── HTTPS (local dev only) ───────────────────────────────────────────────────
let server;

if (!IS_PRODUCTION) {
  const certsDir = path.join(__dirname, "certs");
  const keyPath = path.join(certsDir, "key.pem");
  const certPath = path.join(certsDir, "cert.pem");

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    const credentials = {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
    server = https.createServer(credentials, app);
    console.log("🔒 HTTPS mode (local certs found)");
  } else {
    server = http.createServer(app);
    console.log("⚠️  HTTP mode (no certs found — camera may not work on phone)");
    console.log('   Run: openssl req -x509 -newkey rsa:2048 -keyout certs/key.pem -out certs/cert.pem -days 365 -nodes -subj "/CN=localhost"');
  }
} else {
  // Render provides HTTPS termination — use plain HTTP internally
  server = http.createServer(app);
  console.log("☁️  Production HTTP mode (Render handles HTTPS)");
}

// ─── SOCKET.IO ────────────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
  // Tune for low-latency landmark streaming
  pingTimeout: 10000,
  pingInterval: 5000,
  transports: ["websocket", "polling"],
});

// ─── STATIC FILES ────────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, "public")));

// ─── ROUTES ──────────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/controller", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "controller.html"));
});

app.get("/canvas", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Health-check for Render
app.get("/health", (req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
});

// ─── SOCKET RELAY ────────────────────────────────────────────────────────────
/**
 * Room architecture (same as HandBridge):
 *   - "controllers" room: phone clients
 *   - "canvases"    room: laptop canvas clients
 *
 * Server acts as a pure relay — no landmark processing happens here.
 * All gesture detection runs on the phone (controller.html).
 */

let controllerCount = 0;
let canvasCount = 0;

io.on("connection", (socket) => {
  console.log(`[+] Socket connected: ${socket.id}`);

  // ── Client registration ───────────────────────────────────────────────────
  socket.on("register", (role) => {
    if (role === "controller") {
      socket.join("controllers");
      controllerCount++;
      console.log(`[Controller] Registered: ${socket.id} (total: ${controllerCount})`);
      // Notify canvases that a controller connected
      io.to("canvases").emit("controller-connected", { id: socket.id });
    } else if (role === "canvas") {
      socket.join("canvases");
      canvasCount++;
      console.log(`[Canvas] Registered: ${socket.id} (total: ${canvasCount})`);
      // Notify the canvas whether a controller is already online
      socket.emit("canvas-ready", { controllersOnline: controllerCount > 0 });
    }
  });

  // ── Landmark relay ───────────────────────────────────────────────────────
  // Phone sends hand landmarks → server relays to all canvas clients
  socket.on("hand-data", (data) => {
    socket.to("canvases").emit("hand-data", data);
  });

  // ── Gesture events relay ─────────────────────────────────────────────────
  // Controller can emit discrete gesture events in addition to raw landmarks
  socket.on("gesture", (data) => {
    socket.to("canvases").emit("gesture", data);
  });

  // ── Canvas command relay (canvas → controller feedback) ──────────────────
  socket.on("canvas-cmd", (data) => {
    socket.to("controllers").emit("canvas-cmd", data);
  });

  // ── Disconnect ───────────────────────────────────────────────────────────
  socket.on("disconnect", (reason) => {
    console.log(`[-] Socket disconnected: ${socket.id} (${reason})`);

    // Determine which room this socket belonged to
    const rooms = Array.from(socket.rooms);
    if (rooms.includes("controllers")) {
      controllerCount = Math.max(0, controllerCount - 1);
      io.to("canvases").emit("controller-disconnected", { id: socket.id });
      console.log(`[Controller] Left: ${socket.id} (remaining: ${controllerCount})`);
    } else if (rooms.includes("canvases")) {
      canvasCount = Math.max(0, canvasCount - 1);
      console.log(`[Canvas] Left: ${socket.id} (remaining: ${canvasCount})`);
    }
  });
});

// ─── START ───────────────────────────────────────────────────────────────────
server.listen(PORT, "0.0.0.0", () => {
  const protocol = IS_PRODUCTION ? "https" : (server instanceof https.Server ? "https" : "http");
  console.log("\n╔══════════════════════════════════════════╗");
  console.log("║        ✋  Hand AirCanvas Server         ║");
  console.log("╠══════════════════════════════════════════╣");
  console.log(`║  Canvas  : ${protocol}://localhost:${PORT}/         `);
  console.log(`║  Phone   : ${protocol}://[your-ip]:${PORT}/controller`);
  console.log(`║  Health  : ${protocol}://localhost:${PORT}/health    `);
  console.log("╚══════════════════════════════════════════╝\n");
});
