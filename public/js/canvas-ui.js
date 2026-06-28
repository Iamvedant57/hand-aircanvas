/**
 * canvas-ui.js
 * ─────────────
 * Manages the floating toolbar UI:
 *  - Color picker / swatches
 *  - Brush size slider
 *  - Smoothing slider
 *  - Tool buttons (pen, eraser, undo, redo, clear, save, fullscreen)
 *  - Draggable toolbar
 *  - Keyboard shortcuts
 *  - Fullscreen API
 *  - Auto-hide toolbar during drawing
 */

(function () {
  "use strict";

  /* ── Element refs ────────────────────────────────────────────────────────── */
  const toolbar       = document.getElementById("toolbar");
  const btnPen        = document.getElementById("btn-pen");
  const btnEraser     = document.getElementById("btn-eraser");
  const btnUndo       = document.getElementById("btn-undo");
  const btnRedo       = document.getElementById("btn-redo");
  const btnClear      = document.getElementById("btn-clear");
  const btnSave       = document.getElementById("btn-save");
  const btnFullscreen = document.getElementById("btn-fullscreen");
  const brushSlider   = document.getElementById("brush-size");
  const smoothSlider  = document.getElementById("brush-smooth");
  const sizeLabel     = document.getElementById("size-value");
  const smoothLabel   = document.getElementById("smooth-value");
  const colorPicker   = document.getElementById("color-picker");
  const swatches      = document.querySelectorAll(".swatch");

  /* ── Tool mode toggle ────────────────────────────────────────────────────── */
  function setEraserMode(active) {
    CanvasDraw.setEraser(active);
    btnEraser.classList.toggle("active", active);
    btnPen.classList.toggle("active", !active);
    document.getElementById("cursor-dot").classList.toggle("eraser-mode", active);
  }

  btnPen.addEventListener("click", () => setEraserMode(false));
  btnEraser.addEventListener("click", () => setEraserMode(true));

  /* ── Undo / Redo ─────────────────────────────────────────────────────────── */
  btnUndo.addEventListener("click", () => CanvasDraw.undo());
  btnRedo.addEventListener("click", () => CanvasDraw.redo());

  /* ── Clear ───────────────────────────────────────────────────────────────── */
  btnClear.addEventListener("click", () => {
    if (confirm("Clear the entire canvas?")) {
      CanvasDraw.clearCanvas();
    }
  });

  /* ── Save ────────────────────────────────────────────────────────────────── */
  btnSave.addEventListener("click", () => CanvasDraw.savePNG());

  /* ── Fullscreen ──────────────────────────────────────────────────────────── */
  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  btnFullscreen.addEventListener("click", toggleFullscreen);

  document.addEventListener("fullscreenchange", () => {
    const isFs = !!document.fullscreenElement;
    btnFullscreen.title = isFs ? "Exit Fullscreen (F)" : "Fullscreen (F)";
  });

  /* ── Brush size slider ───────────────────────────────────────────────────── */
  brushSlider.addEventListener("input", () => {
    const v = parseInt(brushSlider.value);
    sizeLabel.textContent = v;
    CanvasDraw.setBrushSize(v);
  });

  /* ── Smoothing slider ────────────────────────────────────────────────────── */
  smoothSlider.addEventListener("input", () => {
    const v = parseInt(smoothSlider.value);
    smoothLabel.textContent = v;
    CanvasDraw.setSmoothing(v);
  });

  /* ── Color swatches ──────────────────────────────────────────────────────── */
  swatches.forEach(swatch => {
    swatch.addEventListener("click", () => {
      swatches.forEach(s => s.classList.remove("active"));
      swatch.classList.add("active");
      const color = swatch.dataset.color;
      CanvasDraw.setColor(color);
      colorPicker.value = color;
      // Ensure pen mode is active when picking a color
      setEraserMode(false);
    });
  });

  colorPicker.addEventListener("input", () => {
    swatches.forEach(s => s.classList.remove("active"));
    CanvasDraw.setColor(colorPicker.value);
    setEraserMode(false);
  });

  /* ── Keyboard shortcuts ──────────────────────────────────────────────────── */
  document.addEventListener("keydown", (e) => {
    // Ignore if typing in an input
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;

    if (e.ctrlKey || e.metaKey) {
      if (e.key === "z" || e.key === "Z") { e.preventDefault(); CanvasDraw.undo(); return; }
      if (e.key === "y" || e.key === "Y") { e.preventDefault(); CanvasDraw.redo(); return; }
      if (e.key === "s" || e.key === "S") { e.preventDefault(); CanvasDraw.savePNG(); return; }
    }

    switch (e.key) {
      case "Delete":
      case "Backspace":
        if (!e.ctrlKey) { CanvasDraw.clearCanvas(); break; }
        break;
      case "s":
      case "S":
        CanvasDraw.savePNG();
        break;
      case "f":
      case "F":
        toggleFullscreen();
        break;
      case "e":
      case "E":
        setEraserMode(!CanvasDraw.STATE.isEraser);
        break;
      case "z":
      case "Z":
        CanvasDraw.undo();
        break;
    }
  });

  /* ── Draggable toolbar ───────────────────────────────────────────────────── */
  let dragState = null;

  function startDrag(e) {
    // Only drag from toolbar itself or handle, not from inputs
    if (e.target.tagName === "INPUT" || e.target.tagName === "BUTTON") return;
    e.preventDefault();

    const rect = toolbar.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;

    dragState = {
      startMouseX: clientX,
      startMouseY: clientY,
      startLeft: rect.left,
      startTop: rect.top,
    };

    toolbar.style.transition = "none";
    toolbar.style.transform = "none";
  }

  function onDrag(e) {
    if (!dragState) return;
    e.preventDefault();

    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;

    const dx = clientX - dragState.startMouseX;
    const dy = clientY - dragState.startMouseY;

    let newLeft = dragState.startLeft + dx;
    let newTop  = dragState.startTop  + dy;

    // Clamp to viewport
    const tw = toolbar.offsetWidth;
    const th = toolbar.offsetHeight;
    newLeft = Math.max(8, Math.min(window.innerWidth  - tw - 8, newLeft));
    newTop  = Math.max(8, Math.min(window.innerHeight - th - 8, newTop));

    toolbar.style.left   = newLeft + "px";
    toolbar.style.top    = newTop  + "px";
    toolbar.style.bottom = "auto";
    toolbar.style.right  = "auto";
  }

  function endDrag() {
    dragState = null;
    toolbar.style.transition = "";
  }

  toolbar.addEventListener("mousedown",  startDrag);
  window.addEventListener("mousemove",   onDrag);
  window.addEventListener("mouseup",     endDrag);
  toolbar.addEventListener("touchstart", startDrag, { passive: false });
  window.addEventListener("touchmove",   onDrag,    { passive: false });
  window.addEventListener("touchend",    endDrag);

  /* ── Auto-hide toolbar when drawing ─────────────────────────────────────── */
  let hideTimer;
  let isHidden = false;

  function showToolbar() {
    if (isHidden) {
      toolbar.classList.remove("hidden-ui");
      isHidden = false;
    }
    clearTimeout(hideTimer);
    // Auto-hide after 4 seconds of inactivity (only when hand controls active)
    hideTimer = setTimeout(() => {
      if (CanvasGestures && CanvasGestures.GS && CanvasGestures.GS.isDrawing) {
        toolbar.classList.add("hidden-ui");
        isHidden = true;
      }
    }, 4000);
  }

  document.addEventListener("mousemove", showToolbar);
  document.addEventListener("touchstart", showToolbar, { passive: true });

  /* ── Sync eraser state from gestures ────────────────────────────────────── */
  // Poll every 100ms and sync the toolbar active state with gesture-driven eraser
  setInterval(() => {
    if (!window.CanvasDraw) return;
    const isEraser = CanvasDraw.STATE.isEraser;
    btnEraser.classList.toggle("active", isEraser);
    btnPen.classList.toggle("active", !isEraser);
  }, 100);

  /* ── Public ──────────────────────────────────────────────────────────────── */
  window.CanvasUI = {
    setEraserMode,
    showToolbar,
  };

})();
