// manual toggle only: the header button starts/stops xr mode.
// (auto-activation never returned; its interval below stays off.)
const ZINC_XR_DISABLED = false;
/* zinc xr tab cursor
   hand-tracked cursor for controlling zinc's browser ui (tab drawer, tabs, new tab).
   mirrors the totl.us/app xr cursor: same glass cursor styling, glitter trail,
   800ms dwell ring selection.

   behavior:
   - auto-activates when more than one browser tab is open.
   - while active, tells every webview to disable its own xr cursor via
     webview.send('zinc-xr-cursor', { active: true }). the guest preload
     re-dispatches it as a window CustomEvent of the same name; totl.us/app
     needs a listener (see note at bottom) to hide its cursor.
   - dwell targets: #tabNotch (opens tab drawer), #topTab (new tab),
     img[id^="idleTab"] (select that tab, via real click dispatch).

   totl-cyberdeck side (NOT implemented here): xros/home/index.html should add
     window.addEventListener('zinc-xr-cursor', (e) => {
       window.zincXrGuestActive = !!(e.detail && e.detail.active);
     });
   and skip its hand-tracking cursor/dwell work while window.zincXrGuestActive.
*/
// NOTE: the mediapipe bundle is deliberately NOT a top-level import.
// A static import would gate every line of this module — including
// creation of the header's XR toggle button — on a third-party CDN
// download finishing first (measured ~18s on a cold start; forever if
// the CDN is unreachable, and then the button simply never exists).
// initHand() lazy-imports it instead, the first time XR is toggled on.

const DWELL_MS = 950;
const EASE = 0.85;
const FADE_STEP = 0.08;

let xrOn = false;          // user/camera state
let xrWanted = false;      // user toggle (auto-set true on first >1 tab)
let handLandmarker = null;
let xrVideo = null;
let xrStream = null;
let lastVideoTime = -1;

let cursorX = window.innerWidth / 2, cursorY = window.innerHeight / 2;
let cursorTX = cursorX, cursorTY = cursorY;
let handActive = false;

let cursorEl = null;
let trailCanvas = null, trailCtx = null;
const trailPoints = [];
function ensureTrailCanvas() {
  if (trailCanvas) return trailCanvas;
  trailCanvas = document.createElement('canvas');
  trailCanvas.id = 'zincXrTrail';
  trailCanvas.style.cssText = 'position:fixed;inset:0;z-index:9998;pointer-events:none;';
  document.body.appendChild(trailCanvas);
  trailCtx = trailCanvas.getContext('2d');
  const rs = () => { trailCanvas.width = innerWidth; trailCanvas.height = innerHeight; };
  rs(); addEventListener('resize', rs);
  return trailCanvas;
}
function drawTrail() {
  ensureTrailCanvas();
  const now = performance.now();
  trailCtx.clearRect(0, 0, trailCanvas.width, trailCanvas.height);
  // Remove old points
  while (trailPoints.length && now - trailPoints[0].t > 500) trailPoints.shift();
  if (trailPoints.length < 2) return;
  // Smooth curved brush stroke (tapered, no jagged edges)
  const n = trailPoints.length;
  if (n >= 3) {
    trailCtx.lineCap = 'round';
    trailCtx.lineJoin = 'round';
    // Build smooth curve through points using quadratic segments
    const drawSmooth = (widthFn, styleFn) => {
      for (let i = 1; i < n - 1; i++) {
        const p0 = trailPoints[i-1], p1 = trailPoints[i], p2 = trailPoints[i+1];
        const t = i / n;
        // Midpoint smoothing
        const mx1 = (p0.x + p1.x) / 2, my1 = (p0.y + p1.y) / 2;
        const mx2 = (p1.x + p2.x) / 2, my2 = (p1.y + p2.y) / 2;
        trailCtx.strokeStyle = styleFn(t);
        trailCtx.lineWidth = widthFn(t);
        trailCtx.beginPath();
        trailCtx.moveTo(mx1, my1);
        trailCtx.quadraticCurveTo(p1.x, p1.y, mx2, my2);
        trailCtx.stroke();
      }
    };
    // White core
    drawSmooth(
      t => 3 + 20 * Math.pow(t, 2),
      t => `rgba(255,255,255,${0.35 * t})`
    );
    // Purple glow
    trailCtx.globalCompositeOperation = 'destination-over';
    drawSmooth(
      t => 6 + 28 * Math.pow(t, 2),
      t => `rgba(139,92,246,${0.18 * t})`
    );
    trailCtx.globalCompositeOperation = 'source-over';
  }
}
let dwellRingEl = null;
let dwellStart = 0;
let dwellDoneEl = null;
let lastWvClickX = 0, lastWvClickY = 0, lastWvClickTime = 0;
let lastHoverEl = null;

function tabCount() {
  try {
    if (window.zincXR && typeof window.zincXR.tabCount === 'function') return window.zincXR.tabCount();
  } catch (e) {}
  return 0;
}

function ensureCursorEl() {
  if (cursorEl) return cursorEl;
  cursorEl = document.createElement('div');
  cursorEl.id = 'zincXrCursor';
  cursorEl.style.display = 'none';
  cursorEl.style.position = 'fixed';
  cursorEl.style.zIndex = '9999';
  cursorEl.style.pointerEvents = 'none';
  cursorEl.innerHTML = '<div class="zinc-xr-cursor-glass"></div><div class="zinc-xr-cursor-dot"></div>';
  document.body.appendChild(cursorEl);
  return cursorEl;
}

function ensureDwellRing() {
  if (dwellRingEl) return dwellRingEl;
  dwellRingEl = document.createElement('div');
  dwellRingEl.id = 'zincDwellRing';
  dwellRingEl.style.display = 'none';
  dwellRingEl.innerHTML = '<svg width="140" height="140"><circle cx="70" cy="70" r="62" fill="none" stroke="white" stroke-width="7" stroke-linecap="round" stroke-dasharray="390" stroke-dashoffset="390" transform="rotate(-90 70 70)"/></svg>';
  document.body.appendChild(dwellRingEl);
  return dwellRingEl;
}

async function initHand() {
  if (handLandmarker) return true;
  try {
    const { HandLandmarker, FilesetResolver } = await import(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'
    );
    const vision = await FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
    );
    handLandmarker = await HandLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
        delegate: 'GPU'
      },
      runningMode: 'VIDEO',
      numHands: 1
    });
    return true;
  } catch (e) {
    console.error('[zinc xr] hand tracker failed', e);
    return false;
  }
}

async function startXR() {
  if (ZINC_XR_DISABLED) return;
  if (xrOn || window._xrStarting) return;
  window._xrStarting = true;
  // Camera + MediaPipe load first
  try {
    xrStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: 'user' } });
  } catch (e) {
    console.error('[zinc xr] camera denied', e);
    window._xrStarting = false;
    return;
  }
  // Success: mark active and show cursor
  xrOn = true;
  window._xrStarting = false;
  document.body.classList.add('zinc-xr-active');
  ensureCursorEl().style.display = 'block';
  requestAnimationFrame(trackLoop);
  xrVideo = document.createElement('video');
  xrVideo.srcObject = xrStream;
  xrVideo.muted = true;
  xrVideo.playsInline = true;
  await xrVideo.play();
  const ok = await initHand();
  if (!ok) console.error('[zinc xr] hand tracker failed to load');
}

function stopXR() {
  if (!xrOn) return;
  xrOn = false;
  document.body.classList.remove('zinc-xr-active');
  if (xrStream) { xrStream.getTracks().forEach(t => t.stop()); xrStream = null; }
  if (xrVideo) { xrVideo.pause(); xrVideo = null; }
  if (cursorEl) cursorEl.style.display = 'none';
  hideDwellRing();
  clearHover();
  handActive = false;
  notifyWebviews(false);
}

function toggleXR() {
  if (ZINC_XR_DISABLED) return;
  xrWanted = !xrWanted;
  if (xrWanted) startXR(); else stopXR();
}

function notifyWebviews(active) {
  try {
    document.querySelectorAll('webview').forEach(wv => {
      try { wv.send('zinc-xr-cursor', { active }); } catch (e) {}
    });
  } catch (e) {}
}

function hideDwellRing() {
  dwellStart = 0;
  dwellDoneEl = null;
  if (dwellRingEl) dwellRingEl.style.display = 'none';
}

function clearHover() {
  if (lastHoverEl) { lastHoverEl.classList.remove('zinc-xr-hover'); lastHoverEl = null; }
}

let tabDrawerOpenByXr = false;
// The room page is the local plot-twist://totl/xrOS (the old online
// address still counts). Match it exactly (after stripping query/hash
// and one trailing slash) so /xrOS/* subpages never count as the
// room page.
function isTotlHomeUrl(u) {
  if (!u) return false;
  var s = String(u).split('#')[0].split('?')[0];
  if (s.charAt(s.length - 1) === '/') s = s.slice(0, -1);
  return s === 'plot-twist://totl/xrOS' || s === 'https://totl.us/xrOS';
}
// Send XR cursor position to totl.us/xrOS webview via direct JS injection (reliable)
function sendCursorToTotlApp(x, y, handActive) {
  try {
    const views = document.querySelectorAll('webview');
    for (const wv of views) {
      if (wv.style.display === 'none') continue;
      let url = '';
      try { url = wv.getURL(); } catch (e) {}
      if (!url) url = wv.src || wv.getAttribute('src') || '';
      if (isTotlHomeUrl(url) || url.includes('xros-home/index.html') || url.includes('home/index.html')) {
        const r = wv.getBoundingClientRect();
        const lx = Math.round(x - r.left), ly = Math.round(y - r.top);
        wv.executeJavaScript(
          `window.zincCursorPos = {x:${lx}, y:${ly}, active:${handActive}}; true;`
        ).catch(()=>{});
        // Also try IPC as fallback
        try { wv.send('xr-cursor-pos', { x: lx, y: ly, active: handActive }); } catch (e) {}
        return;
      }
    }
  } catch (e) {}
}

// Forward XR cursor to the active webview like a mouse (totl.us enabled sites)
function forwardToWebview(x, y) {
  const container = document.getElementById('webviewContainer');
  if (!container) return null;
  const views = container.querySelectorAll('webview');
  for (const wv of views) {
    if (wv.style.display === 'none') continue;
    const r = wv.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      try {
        wv.sendInputEvent({ type: 'mouseMove', x: Math.round(x - r.left), y: Math.round(y - r.top) });
      } catch (e) {}
      return { wv, x: Math.round(x - r.left), y: Math.round(y - r.top) };
    }
  }
  return null;
}

// Send click to webview at cursor position
function clickWebviewAt(x, y) {
  const hit = forwardToWebview(x, y);
  if (!hit) return false;
  try {
    hit.wv.sendInputEvent({ type: 'mouseDown', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
    hit.wv.sendInputEvent({ type: 'mouseUp', x: hit.x, y: hit.y, button: 'left', clickCount: 1 });
    return true;
  } catch (e) {}
  return false;
}

function dwellTargetAt(x, y) {
  const el = document.elementFromPoint(x, y);
  // Edge zones (1.5vw) trigger drawers
  const EDGE = window.innerWidth * 0.015;
  const atLeft = x <= EDGE, atRight = x >= window.innerWidth - EDGE, atTop = y <= EDGE;
  if (atLeft || atRight || atTop) {
    if (!tabDrawerOpenByXr && typeof triggerTabOn === 'function') {
      triggerTabOn();
      tabDrawerOpenByXr = true;
    }
    return document.getElementById('tabNotch');
  }
  if (!el) return null;
  if (el.closest('#tabNotch')) {
    if (!tabDrawerOpenByXr && typeof triggerTabOn === 'function') {
      triggerTabOn();
      tabDrawerOpenByXr = true;
    }
    return null; // no dwell ring for drawer, opens on hover
  }
  const inDrawer = el.closest('#tabContainer,#tabTrigger');
  if (tabDrawerOpenByXr && !inDrawer) {
    if (typeof triggerTabOff === 'function') triggerTabOff();
    tabDrawerOpenByXr = false;
  }
  if (el.closest('#topTab')) return document.getElementById('topTab');
  // A tab's close button is its own dwell target: without this the
  // preview underneath it wins and a dwell on the X would switch
  // to the tab instead of closing it.
  const closeBtn = el.closest('.tab-close');
  if (closeBtn) return closeBtn;
  // Tab previews: check img or any element inside tabContainer
  let tab = el.closest('img[id^="idleTab"]');
  if (!tab) {
    const inTabContainer = el.closest('#tabContainer');
    if (inTabContainer) {
      // Find the tab img under the cursor
      const imgs = document.querySelectorAll('#tabContainer img[id^="idleTab"]');
      for (const img of imgs) {
        const r = img.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          tab = img;
          break;
        }
      }
    }
  }
  if (tab) return tab;
  // All actionable items are dwell targets
  const item = el.closest('button, a[href], input, select, textarea, [role="button"], [onclick], .clickable, .item, .card, li');
  if (item && item.offsetParent !== null) return item;
  return null;
}

function activateTarget(el) {
  if (!el) return;
  if (el.id === 'tabNotch') {
    return; // handled on hover, not dwell
  } else if (el.id === 'topTab') {
    if (typeof createNewTab === 'function') createNewTab();
  } else {
    // generic click for tabs, buttons, links, and other actionable items
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: cursorX, clientY: cursorY }));
  }
}

function trackLoop() {
  if (!xrOn) return;
  if (xrVideo && handLandmarker && xrVideo.currentTime !== lastVideoTime) {
    lastVideoTime = xrVideo.currentTime;
    try {
      const res = handLandmarker.detectForVideo(xrVideo, performance.now());
      const cursor = ensureCursorEl();
      if (res.landmarks && res.landmarks.length > 0) {
        const hand = res.landmarks[0];
        const tip = hand[8];
        let minX = 1, maxX = 0, minY = 1, maxY = 0;
        hand.forEach(p => {
          if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
        });
        const handSize = Math.max(maxX - minX, maxY - minY);
        const distF = Math.max(0, Math.min(1, (0.35 - handSize) / 0.2));
        const sens = 1.4 + distF * 0.9;
        const sensY = 3.0 + distF * 1.5;
        const yOffset = -0.25;
        cursorTX = window.innerWidth / 2 + ((1 - tip.x) - 0.5) * window.innerWidth * sens;
        cursorTY = window.innerHeight / 2 + (tip.y - 0.5 + yOffset) * window.innerHeight * sensY;
        cursorTX = Math.max(0, Math.min(window.innerWidth, cursorTX));
        cursorTY = Math.max(0, Math.min(window.innerHeight, cursorTY));
        handActive = true;

        forwardToWebview(cursorX, cursorY);
        sendCursorToTotlApp(cursorX, cursorY, true);
        const target = dwellTargetAt(cursorX, cursorY);
        if (target !== lastHoverEl) {
          clearHover();
          lastHoverEl = target;
          if (target) target.classList.add('zinc-xr-hover');
          hideDwellRing();
        }
        if (target && dwellDoneEl !== target) {
          if (!dwellStart) dwellStart = performance.now();
          const progress = Math.min(1, (performance.now() - dwellStart) / DWELL_MS);
          const ring = ensureDwellRing();
          const r = target.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          ring.style.display = 'block';
          ring.style.left = cx + 'px';
          ring.style.top = cy + 'px';
          const circle = ring.querySelector('circle');
          if (circle) circle.style.strokeDashoffset = 390 * (1 - progress);
          if (progress >= 1) {
            dwellStart = 0;
            dwellDoneEl = target;
            ring.style.display = 'none';
            activateTarget(target);
          }
        } else if (!target) {
          // Not over Zinc UI - dwell to click in webview
          const wvHit = forwardToWebview(cursorX, cursorY);
          if (wvHit) {
            // Cooldown: after a webview click, require cursor to move before next click
            if (typeof lastWvClickX !== 'undefined' && lastWvClickTime) {
              const dx = cursorX - lastWvClickX, dy = cursorY - lastWvClickY;
              if (Math.hypot(dx, dy) < 60 && performance.now() - lastWvClickTime < 2000) {
                hideDwellRing();
                dwellStart = 0;
              } else {
                lastWvClickTime = 0; // moved enough, allow new dwell
              }
            }
            if (!dwellStart) dwellStart = performance.now();
            const progress = Math.min(1, (performance.now() - dwellStart) / DWELL_MS);
            const ring = ensureDwellRing();
            ring.style.display = 'block';
            ring.style.left = cursorX + 'px';
            ring.style.top = cursorY + 'px';
            const circle = ring.querySelector('circle');
            if (circle) circle.style.strokeDashoffset = 390 * (1 - progress);
            if (progress >= 1) {
              dwellStart = 0;
              ring.style.display = 'none';
              if (clickWebviewAt(cursorX, cursorY)) {
                lastWvClickX = cursorX; lastWvClickY = cursorY;
                lastWvClickTime = performance.now();
              }
            }
          } else {
            hideDwellRing();
            dwellStart = 0;
          }
        }
      } else {
        handActive = false;
        clearHover();
        hideDwellRing();
      }
    } catch (e) {}
  }
  // smooth cursor follow + trail + fade on hand loss
  const cursor = ensureCursorEl();
  if (handActive) {
    cursorX += (cursorTX - cursorX) * EASE;
    cursorY += (cursorTY - cursorY) * EASE;
    cursor.style.display = 'block';
    cursor.style.opacity = '1';
    cursor.style.transform = 'translate(' + cursorX + 'px,' + cursorY + 'px)';
    // Smooth jet stream trail via canvas
    trailPoints.push({ x: cursorX, y: cursorY, t: performance.now() });
    if (trailPoints.length > 18) trailPoints.shift();
    drawTrail();
  } else if (cursor.style.display !== 'none') {
    const op = parseFloat(cursor.style.opacity || '1');
    if (op > 0) cursor.style.opacity = Math.max(0, op - FADE_STEP);
    else cursor.style.display = 'none';
  }
  requestAnimationFrame(trackLoop);
}

// Returns true if the visible webview is totl.us/xrOS
function isTotlAppActive() {
  try {
    // Use the session's openTab index to find the active webview
    // This is the single source of truth - no fallback that could match background tabs
    if (typeof sessions !== 'undefined' && sessions[activeSession]) {
      const openIdx = sessions[activeSession].openTab;
      const tabs = sessions[activeSession].tabs;
      if (tabs && tabs[openIdx] && tabs[openIdx].url) {
        return isTotlHomeUrl(tabs[openIdx].url);
      }
      // Fallback to webview element if tab data missing
      const wv = document.getElementById('webview' + openIdx);
      if (wv) {
        let url = '';
        try { url = wv.getURL(); } catch (e) {}
        if (!url) url = wv.src || wv.getAttribute('src') || '';
        return isTotlHomeUrl(url);
      }
    }
  } catch (e) {}
  return false;
}

// Sync guest cursors based on active tab.
// The zinc cursor overlay is manually toggled; this only syncs webviews.
// Check if an app iframe is open in the totl.us/xrOS webview
async function isAppOpenInWebview() {
  try {
    const views = document.querySelectorAll('webview');
    for (const wv of views) {
      if (wv.style.display === 'none') continue;
      let url = '';
      try { url = wv.getURL(); } catch (e) {}
      if (!url) url = wv.src || wv.getAttribute('src') || '';
      if (isTotlHomeUrl(url)) {
        const res = await wv.executeJavaScript(`
          (() => {
            const wrap = document.getElementById('fsFrameWrap');
            return wrap && wrap.style.display !== 'none';
          })()
        `).catch(() => false);
        if (res) return true;
      }
    }
  } catch (e) {}
  return false;
}

// Manual xrmode only - automatic tab switching disabled per user request
// setInterval disabled
if (false) setInterval(async () => {
  const onTotlApp = isTotlAppActive();
  const appOpen = onTotlApp ? await isAppOpenInWebview() : false;
  const webviewXrActive = onTotlApp && !appOpen;
  if (webviewXrActive) {
    // On home tab (no app open): zinc cursor fully disabled, webview handles its own XR
    if (cursorEl) cursorEl.style.display = 'none';
    if (trailCanvas) trailCanvas.style.display = 'none';
    if (dwellRingEl) dwellRingEl.style.display = 'none';
    if (xrOn) stopXR();
  } else {
    // On other tabs, or when an app is open: zinc cursor active, webview XR paused
    if (trailCanvas) trailCanvas.style.display = 'block';
    if (!xrOn) startXR();
  }
  // Directly pause/resume webview XR via JS (reliable, no preload dependency)
  try {
    document.querySelectorAll('webview').forEach(wv => {
      try {
        const shouldPause = !webviewXrActive;
        wv.executeJavaScript(
          `window.zincXrGuestActive = ${shouldPause}; ` +
          `if (${shouldPause}) { const c = document.getElementById('xrCursor'); if (c) c.style.display = 'none'; } ` +
          `true;`
        ).catch(()=>{});
        // Also try IPC as backup
        try { wv.send('zinc-xr-cursor', { active: shouldPause }); } catch (e) {}
      } catch (e) {}
    });
  } catch (e) {}
}, 1000);

// xrmode is toggled through window.zincXR.xrCursor below (the shell
// header button was removed at her request)

window.zincXR = window.zincXR || {};
window.zincXR.xrCursor = {
  toggle: toggleXR,
  start: () => { xrWanted = true; startXR(); },
  stop: () => { xrWanted = false; stopXR(); },
  isActive: () => xrOn
};
