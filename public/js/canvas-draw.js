/**
 * canvas-draw.js
 * ───────────────
 * Core drawing engine for the Air Canvas.
 * Features:
 *  - Smooth strokes using Catmull-Rom spline interpolation
 *  - Undo / Redo via ImageData snapshot stack
 *  - Variable brush size + color
 *  - Eraser mode
 *  - Clear canvas
 *  - Save PNG
 */

(function () {
  "use strict";

  /* ── Canvas setup ────────────────────────────────────────────────────────── */
  const canvas = document.getElementById("air-canvas");
  const ctx = canvas.getContext("2d");

  // Separate overlay canvas for drawing-in-progress stroke (avoids stacking errors)
  const overlayCanvas = document.createElement("canvas");
  const octx = overlayCanvas.getContext("2d");
  overlayCanvas.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:10;";
  document.body.appendChild(overlayCanvas);

  /* ── State ───────────────────────────────────────────────────────────────── */
  const STATE = {
    isDrawing: false,
    isEraser: false,
    color: "#ffffff",
    brushSize: 6,
    smoothing: 8,     // how many points to average for Catmull-Rom
    points: [],       // current stroke point buffer
    undoStack: [],    // ImageData snapshots
    redoStack: [],
    MAX_UNDO: 50,
    cursorX: 0,
    cursorY: 0,
  };

  /* ── Resize ──────────────────────────────────────────────────────────────── */
  function resize() {
    // Preserve canvas content through resize
    const snapshot = canvas.width > 0 ? ctx.getImageData(0, 0, canvas.width, canvas.height) : null;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    overlayCanvas.width = canvas.width;
    overlayCanvas.height = canvas.height;
    if (snapshot) {
      ctx.putImageData(snapshot, 0, 0);
    }
    // Re-apply drawing defaults after resize (ctx resets on resize)
    applyCtxDefaults(ctx);
    applyCtxDefaults(octx);
  }

  function applyCtxDefaults(c) {
    c.lineCap = "round";
    c.lineJoin = "round";
    c.imageSmoothingEnabled = true;
  }

  window.addEventListener("resize", resize);
  resize();

  /* ── Snapshot (Undo stack) ───────────────────────────────────────────────── */
  function pushUndo() {
    STATE.undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    if (STATE.undoStack.length > STATE.MAX_UNDO) STATE.undoStack.shift();
    STATE.redoStack = []; // clear redo on new action
  }

  function undo() {
    if (STATE.undoStack.length === 0) return;
    STATE.redoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    const snap = STATE.undoStack.pop();
    ctx.putImageData(snap, 0, 0);
    showToast("↩ Undo");
  }

  function redo() {
    if (STATE.redoStack.length === 0) return;
    STATE.undoStack.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
    const snap = STATE.redoStack.pop();
    ctx.putImageData(snap, 0, 0);
    showToast("↪ Redo");
  }

  /* ── Stroke rendering ────────────────────────────────────────────────────── */

  /**
   * Catmull-Rom spline through a series of points.
   * Produces smooth curves without overshooting endpoints.
   */
  function catmullRomPoint(p0, p1, p2, p3, t) {
    const t2 = t * t;
    const t3 = t2 * t;
    return {
      x: 0.5 * (2*p1.x + (-p0.x+p2.x)*t + (2*p0.x-5*p1.x+4*p2.x-p3.x)*t2 + (-p0.x+3*p1.x-3*p2.x+p3.x)*t3),
      y: 0.5 * (2*p1.y + (-p0.y+p2.y)*t + (2*p0.y-5*p1.y+4*p2.y-p3.y)*t2 + (-p0.y+3*p1.y-3*p2.y+p3.y)*t3),
    };
  }

  function drawStrokeFromPoints(c, points, color, size, isEraser) {
    if (points.length < 2) return;

    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    c.lineWidth = size;

    if (isEraser) {
      c.globalCompositeOperation = "destination-out";
      c.strokeStyle = "rgba(0,0,0,1)";
    } else {
      c.globalCompositeOperation = "source-over";
      c.strokeStyle = color;
    }

    c.beginPath();

    if (points.length === 2) {
      // Simple line for 2 points
      c.moveTo(points[0].x, points[0].y);
      c.lineTo(points[1].x, points[1].y);
    } else {
      // Catmull-Rom through all points
      const steps = 12;
      c.moveTo(points[0].x, points[0].y);

      for (let i = 0; i < points.length - 1; i++) {
        const p0 = points[Math.max(0, i - 1)];
        const p1 = points[i];
        const p2 = points[i + 1];
        const p3 = points[Math.min(points.length - 1, i + 2)];

        for (let t = 0; t <= 1; t += 1 / steps) {
          const pt = catmullRomPoint(p0, p1, p2, p3, t);
          c.lineTo(pt.x, pt.y);
        }
      }
    }

    c.stroke();
    c.restore();
  }

  /* ── Stroke lifecycle ────────────────────────────────────────────────────── */
  function startStroke(x, y) {
    if (STATE.isDrawing) return;
    pushUndo();
    STATE.isDrawing = true;
    STATE.points = [{ x, y }];
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  }

  function addPoint(x, y) {
    if (!STATE.isDrawing) return;

    const last = STATE.points[STATE.points.length - 1];

    // Minimum distance threshold to reduce noise
    const dist = Math.hypot(x - last.x, y - last.y);
    if (dist < 2 && STATE.points.length > 1) return;

    STATE.points.push({ x, y });

    // Draw live on overlay (will be baked on stroke end)
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    drawStrokeFromPoints(octx, STATE.points, STATE.color, STATE.brushSize, STATE.isEraser);
  }

  function endStroke() {
    if (!STATE.isDrawing) return;
    STATE.isDrawing = false;

    // Bake overlay onto main canvas
    if (STATE.points.length >= 2) {
      drawStrokeFromPoints(ctx, STATE.points, STATE.color, STATE.brushSize, STATE.isEraser);
    } else if (STATE.points.length === 1) {
      // Single dot
      ctx.save();
      if (STATE.isEraser) {
        ctx.globalCompositeOperation = "destination-out";
        ctx.fillStyle = "rgba(0,0,0,1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = STATE.color;
      }
      ctx.beginPath();
      ctx.arc(STATE.points[0].x, STATE.points[0].y, STATE.brushSize / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    STATE.points = [];
  }

  /* ── Clear ───────────────────────────────────────────────────────────────── */
  function clearCanvas() {
    pushUndo();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    STATE.points = [];
    STATE.isDrawing = false;
    showToast("🗑 Canvas cleared");
  }

  /* ── Save PNG ────────────────────────────────────────────────────────────── */
  function savePNG() {
    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const tc = tmp.getContext("2d");
    // Black background + drawing
    tc.fillStyle = "#000000";
    tc.fillRect(0, 0, tmp.width, tmp.height);
    tc.drawImage(canvas, 0, 0);

    const link = document.createElement("a");
    link.download = `aircanvas-${Date.now()}.png`;
    link.href = tmp.toDataURL("image/png");
    link.click();
    showToast("💾 Saved as PNG");
  }

  /* ── Mouse/Touch drawing (laptop fallback) ───────────────────────────────── */
  canvas.addEventListener("mousedown", (e) => {
    startStroke(e.clientX, e.clientY);
  });

  canvas.addEventListener("mousemove", (e) => {
    STATE.cursorX = e.clientX;
    STATE.cursorY = e.clientY;
    addPoint(e.clientX, e.clientY);
  });

  canvas.addEventListener("mouseup", endStroke);
  canvas.addEventListener("mouseleave", endStroke);

  canvas.addEventListener("touchstart", (e) => {
    e.preventDefault();
    const t = e.touches[0];
    startStroke(t.clientX, t.clientY);
  }, { passive: false });

  canvas.addEventListener("touchmove", (e) => {
    e.preventDefault();
    const t = e.touches[0];
    addPoint(t.clientX, t.clientY);
  }, { passive: false });

  canvas.addEventListener("touchend", endStroke);

  /* ── Toast utility ───────────────────────────────────────────────────────── */
  let toastTimer;
  function showToast(msg) {
    const el = document.getElementById("gesture-toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
  }

  /* ── Cursor tracking ─────────────────────────────────────────────────────── */
  function updateCursorDot(x, y, drawing) {
    const dot = document.getElementById("cursor-dot");
    if (!dot) return;
    dot.style.left = x + "px";
    dot.style.top = y + "px";
    dot.classList.toggle("drawing", drawing);
    dot.classList.toggle("eraser-mode", STATE.isEraser && !drawing);
  }

  /* ── Public API ──────────────────────────────────────────────────────────── */
  window.CanvasDraw = {
    STATE,
    startStroke,
    addPoint,
    endStroke,
    clearCanvas,
    savePNG,
    undo,
    redo,
    showToast,
    updateCursorDot,

    // Setters
    setColor(c) { STATE.color = c; },
    setBrushSize(s) { STATE.brushSize = s; },
    setSmoothing(s) { STATE.smoothing = s; },
    setEraser(v) {
      STATE.isEraser = v;
      // If currently mid-stroke, end it cleanly
      if (STATE.isDrawing) endStroke();
    },
  };

})();
