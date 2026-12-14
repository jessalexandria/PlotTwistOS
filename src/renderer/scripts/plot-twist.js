/* pt-shell.js — Plot Twist shell behaviour, standalone for zinc.
 *
 * Adapted (read-only) from the room page:
 *   ~/workspace/repos/totl-cyberdeck/xros/home/index.html
 *   (os-theme script, picker script, universal-window script,
 *    theme-panel script, widget/datetime tick code)
 *
 * Single self-contained classic script: no modules, no imports.
 * Assumes the shell DOM already exists in the page (ids #ptShell,
 * #shellBar, #shAvatar, #shRingBtn, #shMuteBtn, #shFsBtn, #shTime,
 * #shDate, #shellDeskIcons, #deskWidgets, #profileSelect,
 * #uniWindow, #themePanel).
 *
 * Exposes window.__ptShell = { openAvatarPicker, closeAvatarPicker,
 *   openUniWindow, closeUniWindow, openThemePanel, closeThemePanel }.
 *
 * Deliberate limits vs the room page:
 * - Never fetches totl.us, never touches an iframe or any room-page
 *   global (no applyTheme, no psXrosFrame, no shPushTitle, no
 *   openXrosWindowMini, no setThemeAvatar).
 * - Desktop icons call window.__ptOpenApp(data-app) if defined and
 *   otherwise do nothing.
 * - Theme picks only mark the item active and close the panel.
 * - The avatar centre is FLAT: no three.js, no GLB. The centre shows
 *   the avatar's ring icon (inline SVG, as in the source) enlarged,
 *   or its flat PNG where one exists (only Spider-Gwen has one:
 *   gwen-standing.png), on the glowing platform disc, with the big
 *   bold name underneath.
 * - Weather (open-meteo, Brescia) is fully guarded: offline or a
 *   failed fetch leaves the cached / placeholder text and never
 *   throws, never blanks the widgets.
 */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function on(el, ev, fn) { if (el && el.addEventListener) el.addEventListener(ev, fn); }

  /* ============================================================
   * 1. Dock datetime tick — Europe/Rome, #shTime / #shDate.
   *    Verbatim logic from the room page's shTick().
   * ============================================================ */
  function romeNow() {
    try {
      return new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Rome' }));
    } catch (e) {
      return new Date();
    }
  }
  function shTick() {
    var n = romeNow();
    var t = $('shTime');
    if (t) {
      var hh = n.getHours();
      var ap = hh >= 12 ? 'PM' : 'AM';
      hh = hh % 12; if (hh === 0) hh = 12;
      t.textContent = hh + ':' + ('0' + n.getMinutes()).slice(-2) + ' ' + ap;
    }
    var dt = $('shDate');
    if (dt) dt.textContent = (n.getMonth() + 1) + '/' + n.getDate() + '/' + n.getFullYear();
  }

  /* ============================================================
   * 2. Desktop widgets — transparent clock, calendar (month view,
   *    Brescia / Europe-Rome time), weather (open-meteo, Brescia).
   *    Clock/calendar logic verbatim from the room page (dwNow,
   *    dwRenderCal, dwTick). Weather is the same endpoint and the
   *    same WMO-code map, but every step is guarded so offline
   *    never throws and never blanks the widgets.
   * ============================================================ */
  var DW_WX = {
    0: ['\u2600', 'clear'], 1: ['\uD83C\uDF24', 'mostly clear'],
    2: ['\u26C5', 'partly cloudy'], 3: ['\u2601', 'overcast'],
    45: ['\uD83C\uDF2B', 'fog'], 48: ['\uD83C\uDF2B', 'fog'],
    51: ['\uD83C\uDF26', 'light drizzle'], 53: ['\uD83C\uDF26', 'drizzle'],
    55: ['\uD83C\uDF26', 'drizzle'], 61: ['\uD83C\uDF27', 'light rain'],
    63: ['\uD83C\uDF27', 'rain'], 65: ['\uD83C\uDF27', 'heavy rain'],
    71: ['\uD83C\uDF28', 'light snow'], 73: ['\uD83C\uDF28', 'snow'],
    75: ['\uD83C\uDF28', 'heavy snow'], 77: ['\uD83C\uDF28', 'snow grains'],
    80: ['\uD83C\uDF26', 'showers'], 81: ['\uD83C\uDF27', 'showers'],
    82: ['\uD83C\uDF27', 'heavy showers'], 85: ['\uD83C\uDF28', 'snow showers'],
    86: ['\uD83C\uDF28', 'snow showers'], 95: ['\u26C8', 'thunderstorm'],
    96: ['\u26C8', 'thunderstorm'], 99: ['\u26C8', 'thunderstorm']
  };
  var DW_LAT = 45.5416, DW_LON = 10.2118; /* Brescia, her word */
  var dwWxCache = null; /* last good weather, in memory only */

  function dwWxPaint(icon, temp, sub) {
    var ic = $('dwWxIcon'); if (ic && icon) ic.textContent = icon;
    var tp = $('dwWxTemp'); if (tp && temp) tp.textContent = temp;
    var sb = $('dwWxSub'); if (sb && sub) sb.textContent = sub;
  }
  function dwWxRestoreCache() {
    if (dwWxCache) { dwWxPaint(dwWxCache[0], dwWxCache[1], dwWxCache[2]); return; }
    try {
      var raw = window.localStorage && window.localStorage.getItem('ptWxCache');
      if (raw) {
        var c = JSON.parse(raw);
        if (c && c.length === 3) { dwWxCache = c; dwWxPaint(c[0], c[1], c[2]); }
      }
    } catch (e) { /* storage unavailable: keep the placeholder text */ }
  }
  function dwWxLoad() {
    /* Offline / no fetch / bad response: leave whatever is showing
       (cached value or the placeholder) untouched. Never throws. */
    dwWxRestoreCache();
    if (typeof fetch !== 'function') return;
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + DW_LAT +
      '&longitude=' + DW_LON +
      '&current=temperature_2m,weather_code' +
      '&daily=temperature_2m_max,temperature_2m_min' +
      '&temperature_unit=celsius&timezone=Europe%2FRome';
    try {
      fetch(url).then(function (r) {
        if (!r || !r.ok) throw new Error('weather http ' + (r && r.status));
        return r.json();
      }).then(function (j) {
        if (!j || !j.current || typeof j.current.temperature_2m !== 'number') return;
        var w = DW_WX[j.current.weather_code] || ['\u2600', ''];
        var temp = Math.round(j.current.temperature_2m) + '\u00B0C';
        var sub = 'Brescia';
        if (j.daily && j.daily.temperature_2m_max && j.daily.temperature_2m_min) {
          sub = 'Brescia \u00B7 ' + w[1] + ' \u00B7 H ' +
            Math.round(j.daily.temperature_2m_max[0]) + '\u00B0 L ' +
            Math.round(j.daily.temperature_2m_min[0]) + '\u00B0';
        } else if (w[1]) {
          sub = 'Brescia \u00B7 ' + w[1];
        }
        dwWxCache = [w[0], temp, sub];
        dwWxPaint(w[0], temp, sub);
        try {
          if (window.localStorage) window.localStorage.setItem('ptWxCache', JSON.stringify(dwWxCache));
        } catch (e) { /* storage unavailable: memory cache still stands */ }
      }).catch(function () { /* failed fetch: keep cached / placeholder */ });
    } catch (e) { /* fetch threw synchronously: keep cached / placeholder */ }
  }
  function dwRenderCal() {
    var cal = $('dwCal'); if (!cal) return;
    var now = romeNow(), y = now.getFullYear(), m = now.getMonth();
    cal._dwM = m; cal._dwY = y;
    var first = new Date(y, m, 1).getDay();
    var days = new Date(y, m + 1, 0).getDate();
    var html = '<div class="dw-cal-head">' +
      now.toLocaleDateString(undefined, { month: 'long' }) + ' ' + y +
      '</div><div class="dw-cal-grid">';
    ['S', 'M', 'T', 'W', 'T', 'F', 'S'].forEach(function (d) {
      html += '<span class="dw-cal-dow">' + d + '</span>';
    });
    for (var i = 0; i < first; i++) html += '<span></span>';
    for (var d = 1; d <= days; d++) {
      html += '<span class="dw-cal-day' + (d === now.getDate() ? ' today' : '') + '">' + d + '</span>';
    }
    cal.innerHTML = html + '</div>';
  }
  function dwTick() {
    var now = romeNow();
    var t = $('dwTime');
    if (t) {
      var hh = now.getHours() % 12 || 12;
      var mm = ('0' + now.getMinutes()).slice(-2);
      t.textContent = hh + ':' + mm + ' ' + (now.getHours() >= 12 ? 'PM' : 'AM');
    }
    var dt = $('dwDate');
    if (dt) dt.textContent = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    var cal = $('dwCal');
    if (cal && (cal._dwM !== now.getMonth() || cal._dwY !== now.getFullYear())) dwRenderCal();
  }

  /* ============================================================
   * 3. Desktop files — the Plot Twist desktop shows the user's own
   *    computer files (macOS ~/Desktop), like a real desktop OS.
   *    No app icons or tiles. Clicking a file opens it with the OS
   *    default app (Electron shell.openPath). Everything is guarded:
   *    no Desktop folder, no fs access, or an empty Desktop just
   *    leaves the desktop clean instead of throwing.
   * ============================================================ */
  function fileIconFor(name, isDir) {
    if (isDir) return '\uD83D\uDCC1';
    var ext = (name.split('.').pop() || '').toLowerCase();
    if (['png','jpg','jpeg','gif','webp','heic','svg','bmp','tiff'].indexOf(ext) !== -1) return '\uD83D\uDDBC\uFE0F';
    if (['mp3','wav','flac','m4a','aac','ogg'].indexOf(ext) !== -1) return '\uD83C\uDFB5';
    if (['mp4','mov','mkv','avi','webm','m4v'].indexOf(ext) !== -1) return '\uD83C\uDFAC';
    return '\uD83D\uDCC4';
  }
  function wireDeskIcons() {
    var wrap = $('shellDeskIcons');
    if (!wrap) return;
    var entries = [];
    try {
      var fs = (typeof require === 'function') ? require('fs') : null;
      var os = (typeof require === 'function') ? require('os') : null;
      var path = (typeof require === 'function') ? require('path') : null;
      if (!fs || !os || !path) return;
      var dir = path.join(os.homedir(), 'Desktop');
      var names = fs.readdirSync(dir);
      for (var i = 0; i < names.length; i++) {
        var n = names[i];
        if (!n || n.charAt(0) === '.') continue;
        var full = path.join(dir, n);
        var isDir = false;
        try { isDir = fs.statSync(full).isDirectory(); } catch (e) { isDir = false; }
        entries.push({ name: n, full: full, isDir: isDir });
      }
    } catch (e) { return; }
    entries.sort(function (a, b) {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    wrap.innerHTML = '';
    for (var j = 0; j < entries.length; j++) {
      (function (en) {
        var b = document.createElement('button');
        b.className = 'sh-desk-ic';
        b.setAttribute('data-path', en.full);
        b.title = en.full;
        var ic = document.createElement('span');
        ic.className = 'pt-file-ic';
        ic.textContent = fileIconFor(en.name, en.isDir);
        var lb = document.createElement('span');
        lb.textContent = en.name;
        b.appendChild(ic);
        b.appendChild(lb);
        b.addEventListener('click', function () {
          try {
            var shell = null;
            try { shell = require('electron').shell; } catch (e) { shell = null; }
            if (shell && shell.openPath) shell.openPath(en.full);
          } catch (e) { /* open failure: swallow */ }
        });
        wrap.appendChild(b);
      })(entries[j]);
    }
  }

  /* ============================================================
   * 4. Avatar picker module — Sonic Adventure ring layout.
   *    Source: AVATARS + ICONS + the psRow build loop + setHot /
   *    psPickAvatar / openAvatarSelect / Escape handling.
   *
   *    FINDING (report this back): the room page has NO per-avatar
   *    PNG icon files for the ring. The ring icons are inline SVG
   *    strings (ICONS map below, copied verbatim: fox, owl, dove,
   *    turtle, cat, frog, deer). The only flat avatar image file in
   *    the room-page folder is gwen-standing.png (Spider-Gwen's
   *    fallback/sprite). The other five avatars exist there only as
   *    GLB files (spidey.glb, tikal.glb, solomon.glb, fury.glb,
   *    zuck-running.glb), which this script deliberately never
   *    loads. So each avatar carries `img` = its flat file where
   *    one exists, else null, and the centre falls back to the same
   *    inline SVG the ring uses, enlarged.
   * ============================================================ */
  var ANON = 'fill="none" stroke="#c9c9cd" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"';
  var ICONS = {
    fox: '<svg viewBox="0 0 64 64" ' + ANON + '><path d="M13 12l13 9c2-1.4 10-1.4 12 0l13-9-3.4 19C45.8 41 39.5 48.5 32 53 24.5 48.5 18.2 41 16.4 31z"/><circle cx="24.5" cy="33" r="1.5" fill="#b9b9bf" stroke="none"/><circle cx="39.5" cy="33" r="1.5" fill="#b9b9bf" stroke="none"/><path d="M28.5 44.5h7l-3.5 4.2z"/></svg>',
    owl: '<svg viewBox="0 0 64 64" ' + ANON + '><path d="M20 52V27c0-9 5.4-15 12-15s12 6 12 15v25"/><path d="M14 55h36"/><circle cx="26.5" cy="27" r="3.4"/><circle cx="37.5" cy="27" r="3.4"/><path d="M29 38.5c1 1.6 5 1.6 6 0"/><path d="M21 19l-4.5-4.5M43 19l4.5-4.5"/></svg>',
    dove: '<svg viewBox="0 0 64 64" ' + ANON + '><path d="M12 38c8 5 20 4 27-3l9-11-8 4c3-3 7-4 10-3-3 1.6-4.6 4-5 7.4C44.4 42 36 50 25 48l-9 4 3-7c-1-1.4-5.6-3.8-7-7z"/><path d="M18 30c4-1 8 0 11 3"/><circle cx="44" cy="27" r="1.5" fill="#b9b9bf" stroke="none"/><path d="M24 50.4L23 56M30.5 50.8L30.5 56"/></svg>',
    turtle: '<svg viewBox="0 0 64 64" ' + ANON + '><ellipse cx="32" cy="39" rx="16" ry="11"/><circle cx="32" cy="20" r="5"/><path d="M18.5 33L12 29.5M45.5 33L52 29.5M20.5 46.5L15 51M43.5 46.5L49 51"/><path d="M32 28v22M21.5 34.5c3 2 6.8 3 10.5 3s7.5-1 10.5-3M22.5 44c3-2 6.2-2.8 9.5-2.8s6.5.8 9.5 2.8"/></svg>',
    cat: '<svg viewBox="0 0 64 64" ' + ANON + '><path d="M15.5 13.5L25 20c2.8-1.3 11.2-1.3 14 0l9.5-6.5L47 28c1 2.2 1.5 4.6 1.5 7.2C48.5 45.5 41.2 53 32 53S15.5 45.5 15.5 35.2c0-2.6.5-5 1.5-7.2z"/><path d="M7 35.5h8.5M8.5 42l7.5-1.2M57 35.5h-8.5M55.5 42L48 40.8"/><circle cx="25.5" cy="33" r="1.5" fill="#b9b9bf" stroke="none"/><circle cx="38.5" cy="33" r="1.5" fill="#b9b9bf" stroke="none"/><path d="M29.5 43h5l-2.5 3z"/></svg>',
    frog: '<svg viewBox="0 0 64 64" ' + ANON + '><circle cx="21" cy="17" r="5.5"/><circle cx="43" cy="17" r="5.5"/><path d="M14 30c0-3 1-5.6 2.8-7.6C20 19.4 25.6 17 32 17s12 2.4 15.2 5.4C49 24.4 50 27 50 30c0 12-8 21-18 21S14 42 14 30z"/><circle cx="26" cy="33" r="1.5" fill="#b9b9bf" stroke="none"/><circle cx="38" cy="33" r="1.5" fill="#b9b9bf" stroke="none"/><path d="M24 42c2.4 2.4 5.2 3.6 8 3.6s5.6-1.2 8-3.6"/></svg>',
    deer: '<svg viewBox="0 0 64 64" ' + ANON + '><path d="M22.5 23C17.5 22 13.5 18 12.5 12c4 0 7 1.4 9 4-1-4 0-8 3-11 1 5 2 8.5 4 11.5M41.5 23c5-1 9-5 10-11-4 0-7 1.4-9 4 1-4 0-8-3-11-1 5-2 8.5-4 11.5"/><ellipse cx="32" cy="39" rx="11" ry="14"/><circle cx="27.5" cy="36" r="1.5" fill="#b9b9bf" stroke="none"/><circle cx="36.5" cy="36" r="1.5" fill="#b9b9bf" stroke="none"/><path d="M29 47h6l-3 3.4z"/></svg>'
  };
  /* img: flat image file in the room-page folder, where one exists.
     Only Spider-Gwen has one (gwen-standing.png). The rest are
     null by design — no PNG exists for them, only their .glb. */
  var AVATARS = [
    { name: 'Spider-Man', icon: 'fox', glb: 'spidey', img: null },
    { name: 'Tikal', icon: 'owl', glb: 'tikal', img: null },
    { name: 'Solomon', icon: 'dove', glb: 'solomon', img: null },
    { name: 'Spider-Gwen', icon: 'turtle', glb: 'gwen', img: '../assets/images/gwen-standing.png' },
    { name: 'Fury', icon: 'cat', glb: 'fury', img: null },
    { name: 'Zuck', icon: 'deer', glb: 'zuck-running', img: null }
  ];

  var psRow = null, psCenter = null, psCenterIc = null, psCenterSvg = null,
    psCenterImg = null, psCenterName = null, psBtns = [], psHotAvatar = null;

  /* Centre DOM: use the shell's if present (#psCenter etc. inside
     #profileSelect), otherwise build it inside #psRow so the module
     still works standalone. The glowing platform disc is the
     .ps-center-ic::after rule from the shell CSS (as in the source);
     when we build the centre ourselves we add an inline disc div
     as well so the glow is present even without that rule. */
  function psEnsureCentre() {
    psRow = $('psRow');
    var sel = $('profileSelect');
    if (!sel) return false;
    psCenter = $('psCenter');
    psCenterIc = $('psCenterIc');
    psCenterSvg = $('psCenterSvg');
    psCenterName = $('psCenterName');
    var builtCentre = false;
    if (!psRow) {
      psRow = document.createElement('div');
      psRow.className = 'ps-ring';
      psRow.id = 'psRow';
      sel.appendChild(psRow);
    }
    if (!psCenter) {
      builtCentre = true;
      psCenter = document.createElement('div');
      psCenter.className = 'ps-center';
      psCenter.id = 'psCenter';
      psRow.appendChild(psCenter);
    }
    if (!psCenterIc) {
      psCenterIc = document.createElement('div');
      psCenterIc.className = 'ps-center-ic';
      psCenterIc.id = 'psCenterIc';
      psCenter.appendChild(psCenterIc);
    }
    if (!psCenterSvg) {
      psCenterSvg = document.createElement('div');
      psCenterSvg.className = 'ps-center-svg';
      psCenterSvg.id = 'psCenterSvg';
      psCenterIc.appendChild(psCenterSvg);
    }
    if (builtCentre) {
      /* glowing platform disc under the centre avatar */
      var disc = document.createElement('div');
      disc.className = 'ps-center-disc';
      disc.setAttribute('aria-hidden', 'true');
      disc.style.cssText = 'position:absolute;left:50%;bottom:6%;transform:translateX(-50%);' +
        'width:58%;height:6%;border-radius:50%;pointer-events:none;' +
        'background:radial-gradient(ellipse at center, rgba(255,255,255,.30), rgba(255,255,255,.06) 55%, transparent 75%);' +
        'box-shadow:0 0 24px rgba(160,200,255,.25);';
      psCenterIc.appendChild(disc);
    }
    psCenterImg = $('psCenterImg');
    if (!psCenterImg) {
      psCenterImg = document.createElement('img');
      psCenterImg.className = 'ps-center-img';
      psCenterImg.id = 'psCenterImg';
      psCenterImg.alt = '';
      psCenterImg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;' +
        'object-fit:contain;display:none;';
      psCenterIc.appendChild(psCenterImg);
    }
    if (!psCenterName) {
      psCenterName = document.createElement('div');
      psCenterName.className = 'ps-center-name';
      psCenterName.id = 'psCenterName';
      psCenter.appendChild(psCenterName);
    }
    return true;
  }

  /* FLAT centre (no three.js / GLB): the selected avatar's flat
     image — its PNG where one exists, else its ring SVG enlarged —
     on the glowing platform disc, big bold name underneath. */
  function setHot(p) {
    if (!p) return;
    psHotAvatar = p;
    if (psCenterSvg) {
      psCenterSvg.innerHTML = ICONS[p.icon] || '';
      psCenterSvg.style.display = p.img ? 'none' : '';
    }
    if (psCenterImg) {
      if (p.img) {
        psCenterImg.src = p.img;
        psCenterImg.style.display = '';
      } else {
        psCenterImg.removeAttribute('src');
        psCenterImg.style.display = 'none';
      }
    }
    if (psCenterIc) psCenterIc.classList.toggle('has-flat', !!p.img);
    if (psCenterName) psCenterName.textContent = p.name;
    psBtns.forEach(function (x) { x.classList.toggle('hot', x === p._btn); });
    if (psCenter) {
      psCenter.classList.remove('pop');
      void psCenter.offsetWidth;
      psCenter.classList.add('pop');
    }
  }
  function currentAvatar() {
    var pick = null;
    try { pick = window.__ptAvatar || window.localStorage.getItem('totlAvatar'); } catch (e) {}
    for (var i = 0; i < AVATARS.length; i++) {
      if (AVATARS[i].glb === pick) return AVATARS[i];
    }
    return AVATARS[0]; /* Plot Twist default is Spider-Man (theme0: spidey) */
  }
  function psBuildRing() {
    if (!psEnsureCentre()) return;
    if (psBtns.length) return; /* already built */
    AVATARS.forEach(function (p, i) {
      var b = document.createElement('button');
      b.className = 'ps-prof';
      b.type = 'button';
      b.innerHTML = '<span class="ps-ic">' + (ICONS[p.icon] || '') +
        '</span><span class="ps-name">' + p.name + '</span>';
      /* ring position, verbatim from the source: six avatars evenly
         spaced around the centre, starting at the top (-90 deg) */
      var a = (-90 + i * (360 / AVATARS.length)) * Math.PI / 180;
      b.style.left = (50 + 42 * Math.cos(a)) + '%';
      b.style.top = (50 + 42 * Math.sin(a)) + '%';
      b.addEventListener('mouseenter', function () { setHot(p); });
      b.addEventListener('focus', function () { setHot(p); });
      b.addEventListener('click', function () { psPickAvatar(p); });
      p._btn = b; psBtns.push(b);
      psRow.appendChild(b);
    });
  }
  function psPickAvatar(a) {
    if (!a) return;
    psHotAvatar = a;
    window.__ptAvatar = a.glb;
    try { if (window.localStorage) window.localStorage.setItem('totlAvatar', a.glb); } catch (e) {}
    closeAvatarPicker();
  }
  function openAvatarPicker() {
    psBuildRing();
    var sel = $('profileSelect');
    if (sel) sel.classList.add('open');
    document.body.classList.add('ps-avatars');
    document.body.classList.remove('profile-done');
    setHot(currentAvatar());
  }
  function closeAvatarPicker() {
    var sel = $('profileSelect');
    if (sel) sel.classList.remove('open');
    document.body.classList.remove('ps-avatars');
    document.body.classList.add('profile-done');
  }

  /* ============================================================
   * 5. Universal window (#uniWindow) — open/close/minimize/
   *    maximize, drag by header, nav switches active state only,
   *    player controls visual only. No network content inside.
   *    Simplified vs source: minimize just hides the window (the
   *    source shrank it into the #shHome button, which does not
   *    exist in the zinc shell DOM); reopening restores it.
   * ============================================================ */
  var uni = null, uniQuery = null, uniSavedGeo = null;
  function openUniWindow(q) {
    uni = uni || $('uniWindow');
    if (!uni) return;
    uniQuery = uniQuery || $('uniQuery');
    if (uniQuery) uniQuery.textContent = q ? '\u201C' + q + '\u201D' : '';
    uni.classList.remove('minimized');
    uni.classList.add('open');
    document.body.classList.add('uni-active');
  }
  function closeUniWindow() {
    uni = uni || $('uniWindow');
    if (!uni) return;
    uni.classList.remove('open');
    uni.classList.remove('minimized');
    uni.classList.remove('full');
    uni.style.left = ''; uni.style.top = ''; uni.style.transform = '';
    uni.style.width = ''; uni.style.height = '';
    uniSavedGeo = null;
    document.body.classList.remove('uni-active');
  }
  function wireUniWindow() {
    uni = $('uniWindow');
    if (!uni) return;
    on($('uniClose'), 'click', closeUniWindow);
    on($('uniFull'), 'click', function () {
      uni.classList.remove('mini');
      if (!uni.classList.contains('full')) {
        uniSavedGeo = { left: uni.style.left, top: uni.style.top, transform: uni.style.transform };
        uni.classList.add('full');
        uni.style.left = ''; uni.style.top = ''; uni.style.transform = '';
      } else {
        uni.classList.remove('full');
        if (uniSavedGeo) {
          uni.style.left = uniSavedGeo.left;
          uni.style.top = uniSavedGeo.top;
          uni.style.transform = uniSavedGeo.transform;
          uniSavedGeo = null;
        }
      }
    });
    on($('uniMini'), 'click', function () {
      uni.classList.add('minimized');
      uni.classList.remove('open');
      document.body.classList.remove('uni-active');
    });
    /* drag by the header; first drag pins it to real coordinates */
    var head = $('uniHead');
    if (head) head.addEventListener('pointerdown', function (e) {
      if ((e.target.closest && e.target.closest('button')) || uni.classList.contains('full')) return;
      var r = uni.getBoundingClientRect();
      uni.style.left = r.left + 'px';
      uni.style.top = r.top + 'px';
      uni.style.transform = 'none';
      var dx = e.clientX - r.left, dy = e.clientY - r.top;
      function mv(ev) {
        uni.style.left = (ev.clientX - dx) + 'px';
        uni.style.top = (ev.clientY - dy) + 'px';
      }
      function up() {
        document.removeEventListener('pointermove', mv);
        document.removeEventListener('pointerup', up);
      }
      document.addEventListener('pointermove', mv);
      document.addEventListener('pointerup', up);
    });
    /* left nav switches the active state only (source's uniRender
       is a no-op: the collage is the fixed stage backdrop) */
    var nav = $('uniNav');
    if (nav) nav.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button') : null;
      if (!b) return;
      var btns = nav.querySelectorAll('button');
      for (var i = 0; i < btns.length; i++) btns[i].classList.remove('on');
      b.classList.add('on');
    });
    /* player controls are visual only (source: only play toggles) */
    var play = $('uniPlay');
    if (play) play.addEventListener('click', function () {
      play.textContent = play.textContent === '\u25B6' ? '\u275A\u275A' : '\u25B6';
    });
    /* prev / next intentionally have no handler: visual only */
  }

  /* ============================================================
   * 6. Winterboard theme module (#themePanel) — open/close, list
   *    the themes. Clicking a theme in zinc offline just marks it
   *    active and closes the panel (no applyTheme, no network).
   *    Theme list verbatim from the source panel markup.
   * ============================================================ */
  var THEMES = [
    { id: 'theme5', label: 'xrOS Default' },
    { id: 'theme1', label: 'Windows 7' },
    { id: 'theme2', label: 'Mac OSX Snow Leopard' },
    { id: 'theme3', label: 'Xbox Dashboard' },
    { id: 'theme4', label: 'PS3 Home' }
  ];
  function openThemePanel() {
    var panel = $('themePanel');
    if (!panel) return;
    panel.style.display = 'flex';
  }
  function closeThemePanel() {
    var panel = $('themePanel');
    if (!panel) return;
    panel.style.display = 'none';
  }
  function wireThemePanel() {
    var panel = $('themePanel');
    if (!panel) return;
    /* build the list from THEMES if the shell DOM has no items yet */
    var items = panel.querySelectorAll('.tt-opt[data-theme], .tp-item[data-theme]');
    if (!items.length) {
      var card = panel.querySelector('.tp-card') || panel;
      THEMES.forEach(function (th) {
        var s = document.createElement('span');
        s.className = 'tt-opt tp-item';
        s.setAttribute('data-theme', th.id);
        s.textContent = th.label;
        card.appendChild(s);
      });
      items = panel.querySelectorAll('.tt-opt[data-theme], .tp-item[data-theme]');
    }
    /* default active: xrOS Default, unless one is already marked */
    var anyActive = false;
    for (var i = 0; i < items.length; i++) {
      if (items[i].classList.contains('active')) { anyActive = true; break; }
    }
    if (!anyActive && items.length) items[0].classList.add('active');
    on($('themePanelClose'), 'click', closeThemePanel);
    panel.addEventListener('click', function (e) {
      if (e.target === panel) { closeThemePanel(); return; }
      var it = e.target.closest ? e.target.closest('.tt-opt[data-theme], .tp-item[data-theme]') : null;
      if (it) {
        for (var j = 0; j < items.length; j++) items[j].classList.remove('active');
        it.classList.add('active');
        window.__ptTheme = it.getAttribute('data-theme');
        closeThemePanel();
      }
    });
  }

  /* Escape: picker first, then theme panel, then universal window
     (the source had three separate Escape listeners; one
     consolidated handler keeps the priority explicit). */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var sel = $('profileSelect');
    if (sel && sel.classList.contains('open')) { closeAvatarPicker(); return; }
    var panel = $('themePanel');
    if (panel && panel.style.display === 'flex') { closeThemePanel(); return; }
    if (uni && uni.classList.contains('open')) closeUniWindow();
  });

  /* Dock avatar button opens the picker (source: shAvatar click). */
  on($('shAvatar'), 'click', openAvatarPicker);

  /* ---- init ---- */
  function init() {
    shTick(); setInterval(shTick, 1000);
    dwRenderCal(); dwTick(); setInterval(dwTick, 1000);
    dwWxLoad(); setInterval(dwWxLoad, 1800000); /* 30 min, as in source */
    wireDeskIcons();
    psBuildRing();
    wireUniWindow();
    wireThemePanel();
    setHot(currentAvatar());
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.__ptShell = {
    openAvatarPicker: openAvatarPicker,
    closeAvatarPicker: closeAvatarPicker,
    openUniWindow: openUniWindow,
    closeUniWindow: closeUniWindow,
    openThemePanel: openThemePanel,
    closeThemePanel: closeThemePanel
  };
})();
