# ✋ Hand AirCanvas

**Draw in the air using your hand.**  
Your phone tracks your hand with MediaPipe Hands and streams landmarks over WebSocket to a Node.js server. Your laptop receives the data and renders a fullscreen drawing canvas — controlled entirely by gestures.

---

## Architecture

```
Phone (MediaPipe Hands)
        ↓
    WebSocket
        ↓
  Node.js Server (Express + Socket.IO)
        ↓
    WebSocket
        ↓
Laptop Canvas (HTML5 Canvas)
```

Works over the internet:  
`Phone (Jio 4G) → Render → Laptop (Home WiFi)`

---

## Gesture Controls

| Gesture | Action |
|---------|--------|
| 🤏 Pinch Thumb + Index | Draw |
| Release pinch | Stop drawing |
| ✌️ Thumb + Middle | Eraser mode |
| ✊ Fist (hold) | Clear entire canvas |
| 🖐 Open Palm | Pause drawing |
| 🙌 Two-Hand Open Palm | Save canvas as PNG |

---

## Drawing Features

- Variable brush size (1–60px)
- Brush smoothing (Catmull-Rom spline)
- Color picker + 6 quick swatches
- Eraser tool
- Undo (Ctrl+Z) — 50 levels
- Redo (Ctrl+Y)
- Clear canvas
- Save as PNG (with black background)
- Draggable floating toolbar
- Fullscreen mode

---

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `Ctrl+Z` | Undo |
| `Ctrl+Y` | Redo |
| `Delete` | Clear canvas |
| `S` | Save PNG |
| `F` | Toggle fullscreen |
| `E` | Toggle eraser |

---

## Quick Start (Local)

### 1. Install

```bash
npm install
```

### 2. HTTPS for phone camera (required for MediaPipe)

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 \
  -keyout certs/key.pem \
  -out certs/cert.pem \
  -days 365 -nodes \
  -subj "/CN=localhost"
```

### 3. Run

```bash
npm start
```

### 4. Open

- **Laptop canvas:** `https://localhost:3000`
- **Phone controller:** `https://YOUR_LOCAL_IP:3000/controller`

> ⚠️ Accept the self-signed cert warning in the browser.  
> Find your local IP: `ipconfig` (Windows) or `ifconfig` / `ip a` (Mac/Linux)

---

## Deploy to Render

1. Push this project to a GitHub repo
2. Go to [render.com](https://render.com) → **New → Web Service**
3. Connect your repo
4. Render auto-detects `render.yaml` and deploys

URLs after deploy:
- **Canvas:** `https://your-app.onrender.com`
- **Controller:** `https://your-app.onrender.com/controller`

No environment variables needed. Render handles HTTPS automatically.

---

## Project Structure

```
hand-aircanvas/
│
├── public/
│   ├── index.html          ← Laptop canvas page
│   ├── controller.html     ← Phone controller page
│   ├── css/
│   │   ├── canvas.css      ← Canvas page styles
│   │   └── controller.css  ← Phone page styles
│   ├── js/
│   │   ├── canvas-socket.js    ← Canvas WebSocket client
│   │   ├── canvas-draw.js      ← Drawing engine (smoothing, undo/redo)
│   │   ├── canvas-gestures.js  ← Landmark → gesture → drawing actions
│   │   ├── canvas-ui.js        ← Toolbar UI + keyboard shortcuts
│   │   ├── canvas-main.js      ← Canvas page entry point
│   │   ├── controller-socket.js   ← Controller WebSocket client
│   │   ├── controller-gestures.js ← MediaPipe + skeleton overlay
│   │   └── controller-main.js     ← Phone page entry point
│   └── assets/
│
├── certs/                  ← Local HTTPS certs (git-ignored)
│   ├── key.pem
│   └── cert.pem
│
├── server.js               ← Express + Socket.IO relay server
├── package.json
├── render.yaml             ← Render deployment config
└── README.md
```

---

## Performance Notes

- Landmark streaming throttled to ~30 Hz (33ms interval)
- Canvas uses `requestAnimationFrame` for 60 FPS rendering
- Stroke smoothing via Catmull-Rom spline (eliminates jitter)
- Undo stack capped at 50 snapshots to control memory
- Auto-reconnect on WebSocket disconnect (infinite retries)

---

## Troubleshooting

**Camera not starting on phone?**  
→ Must be on HTTPS. Accept the self-signed cert or deploy to Render.

**No hand detected?**  
→ Ensure good lighting. Keep hand ~30–60cm from camera.

**Laggy drawing?**  
→ Use Render deploy for best cross-network performance.

**Canvas not updating?**  
→ Refresh both pages. Check server logs for connection errors.
