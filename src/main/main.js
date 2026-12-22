const electron = require('electron')
// Module to control application life.
const app = electron.app
app.setName('Plot Twist OS')
// Module to create native browser window.
const BrowserWindow = electron.BrowserWindow

const path = require('path')
const url = require('url')
const fs = require('fs')
const { execFile } = require('child_process')
const { Readable } = require('stream')
const { getInstalledApps } = require('./services/app-scanner')
const { createIconService } = require('./services/app-icons')
const { scanSteamGames, scanXboxGames, scanRoms, normalizeLibraryConfig, findCod4Install, buildCod4Manifest, buildCod4FileTree, hasJunkSegment } = require('./services/library-scanner')
const { createArtService } = require('./services/art-resolver')
const { findNativeApp } = require('./services/open-router')
const { createLocalSiteHandler } = require('./services/local-site')

// zinc-cod4:// serves the local Call of Duty 4 steam install to the cod4
// verse page so it can seed its own OPFS (see registerCod4Protocol). The
// scheme must be marked privileged before the app is ready: standard +
// secure so the https page may fetch it, supportFetchAPI + corsEnabled
// so fetch() from the page works. plot-twist://totl/ is the copy of
// totl.us/xrOS that ships with the app (src/local, see
// services/local-site.js): standard + secure so it is a real origin
// with local storage, fetch and streamed media, exactly like the site.
try {
  electron.protocol.registerSchemesAsPrivileged([
    { scheme: 'zinc-cod4', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
    { scheme: 'plot-twist', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } }
  ]);
} catch (e) { console.error('scheme registration failed:', e); }

let localSiteRegistered = false;

/* the xrOS connect buttons: the local page asks here, the app reads
   the real steam and xbox libraries from disk. steam is found where
   it always lives; a folder is only asked for when nothing is found. */
async function libraryApi(request, u) {
  const json = (obj) => new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
  const steamGames = async (cfg) => (await scanSteamGames(cfg.steamPaths)).games.map(g => ({
    name: g.name,
    appid: g.appid,
    art: 'https://cdn.cloudflare.steamstatic.com/steam/apps/' + g.appid + '/library_600x900.jpg',
    artFallback: 'https://cdn.cloudflare.steamstatic.com/steam/apps/' + g.appid + '/header.jpg'
  }));
  const xboxGames = async (cfg) => (await scanXboxGames(cfg.xboxPaths)).games;
  const cfg = readLibraryConfig();
  const parts = u.pathname.split('/').filter(Boolean); // __library, action, lib
  if (parts[1] === 'games') {
    return json({
      steam: cfg.steamConnected ? await steamGames(cfg) : [],
      xbox: cfg.xboxConnected ? await xboxGames(cfg) : []
    });
  }
  const lib = parts[2];
  if (lib !== 'steam' && lib !== 'xbox') return new Response('not found', { status: 404 });
  if (parts[1] === 'disconnect') {
    cfg[lib + 'Connected'] = false;
    writeLibraryConfig(cfg);
    return json({ games: [] });
  }
  if (parts[1] !== 'connect') return new Response('not found', { status: 404 });
  let games = lib === 'steam' ? await steamGames(cfg) : await xboxGames(cfg);
  if (!games.length) {
    const opts = {
      title: lib === 'steam' ? 'link your steam folder' : 'link your xbox games folder',
      properties: ['openDirectory']
    };
    const result = (mainWindow && !mainWindow.isDestroyed())
      ? await electron.dialog.showOpenDialog(mainWindow, opts)
      : await electron.dialog.showOpenDialog(opts);
    if (!result.canceled && result.filePaths && result.filePaths[0]) {
      const list = lib === 'steam' ? cfg.steamPaths : cfg.xboxPaths;
      if (!list.includes(result.filePaths[0])) list.push(result.filePaths[0]);
      games = lib === 'steam' ? await steamGames(cfg) : await xboxGames(cfg);
    }
  }
  cfg[lib + 'Connected'] = games.length > 0;
  writeLibraryConfig(cfg);
  return json({ games });
}


/* the clock popup volume is the computer's own volume, so it
   covers every sound no matter which window or site made it */
function systemVolumeApi(request, u) {
  return new Promise(function (resolve) {
    const json = (obj) => resolve(new Response(JSON.stringify(obj), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    }));
    const v = u.searchParams.get('v');
    if (process.platform === 'darwin') {
      if (v === null) {
        execFile('osascript', ['-e', 'output volume of (get volume settings)'], function (e, out) {
          json({ volume: e ? null : parseInt(out, 10) });
        });
      } else {
        const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
        execFile('osascript', ['-e', 'set volume output volume ' + n], function () { json({ volume: n }); });
      }
    } else if (process.platform === 'linux' && v !== null) {
      const n = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
      execFile('pactl', ['set-sink-volume', '@DEFAULT_SINK@', n + '%'], function () { json({ volume: n }); });
    } else {
      json({ volume: null });
    }
  });
}

/* Invite to Join: a remote mouse in a shared high functioning
   window becomes real input here, so it lands inside real sites
   in the inner frame, which no page script could ever do. the
   shell has already refused close, minimise and anything outside
   the shared window; this end only takes the shell's own origin
   with its header, clicks and scroll, inside the window */
async function joinInputApi(request) {
  const no = () => new Response('no', { status: 403 });
  if (request.method !== 'POST' || request.headers.get('x-plot-twist-join') !== '1') return no();
  let m;
  try { m = JSON.parse(await request.text()); } catch (e) { return no(); }
  if (!['down', 'up', 'wheel'].includes(m.kind)) return no();
  const shell = electron.webContents.getAllWebContents().find(function (w) {
    try { return !w.isDestroyed() && w.getURL().indexOf('plot-twist://totl/xrOS') === 0; } catch (e) { return false; }
  });
  if (!shell) return no();
  /* the shell already refused anything outside the shared
     window; this is only a sane outer bound */
  const size = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow.getContentSize() : [10000, 10000];
  const x = Math.max(0, Math.min(size[0], Math.round(Number(m.x) || 0)));
  const y = Math.max(0, Math.min(size[1], Math.round(Number(m.y) || 0)));
  /* sendInputEvent stops at the iframe boundary: the shell
     saw the click, the site inside never did, which is why
     a guest's clicks went nowhere. the debugger protocol
     routes real trusted input into the frame under the
     point, cross origin included */
  /* a second press in the same spot straight after the
     first is a double click, and the release carries the
     same count as its press */
  if (m.kind === 'down') {
    const last = joinInputApi.last || {};
    const again = Date.now() - (last.t || 0) < 500 && Math.abs(x - last.x) < 7 && Math.abs(y - last.y) < 7;
    joinInputApi.last = { t: Date.now(), x, y, count: again ? Math.min(3, (last.count || 1) + 1) : 1 };
  }
  const clickCount = (joinInputApi.last && joinInputApi.last.count) || 1;
  try {
    if (!shell.isFocused()) shell.focus();
    if (!shell.debugger.isAttached()) shell.debugger.attach('1.3');
    const send = (params) => shell.debugger.sendCommand('Input.dispatchMouseEvent', params);
    if (m.kind === 'wheel') {
      await send({ type: 'mouseWheel', x, y, deltaX: Number(m.dx) || 0, deltaY: Number(m.dy) || 0 });
    } else {
      await send({ type: 'mouseMoved', x, y, buttons: m.kind === 'up' ? 1 : 0 });
      await send({ type: m.kind === 'down' ? 'mousePressed' : 'mouseReleased', x, y, button: 'left', buttons: m.kind === 'down' ? 1 : 0, clickCount });
    }
  } catch (e) {
    /* devtools holding the debugger, say: shell level input
       is still better than nothing */
    shell.sendInputEvent(m.kind === 'wheel'
      ? { type: 'mouseWheel', x, y, deltaX: -(Number(m.dx) || 0), deltaY: -(Number(m.dy) || 0), canScroll: true }
      : { type: m.kind === 'down' ? 'mouseDown' : 'mouseUp', x, y, button: 'left', clickCount });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/* each high functioning tab is a named frame. preloads do not
   run in iframes, so this reads the frames from the main
   process instead: real title, address, favicon, and whether
   any media element in the tab or its own subframes is playing
   unmuted sound, for the speaker on the tab. media elements
   only: pure web audio is not seen */
async function tabFramesApi(request, u) {
  const no = () => new Response('no', { status: 403 });
  if (request.headers.get('x-plot-twist-join') !== '1') return no();
  /* no referrer check: electron hands protocol handlers an
     empty referrer, so that check refused the shell itself
     every time and the mouse reporter was never put into a
     tab. the custom header is the gate: a cross origin site
     cannot send it without a preflight this handler refuses */
  const win = String(u.searchParams.get('win') || '');
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(win)) return no();
  const shell = electron.webContents.getAllWebContents().find(function (w) {
    try { return !w.isDestroyed() && w.getURL().indexOf('plot-twist://totl/xrOS') === 0; } catch (e) { return false; }
  });
  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  if (!shell) return json([]);
  const prefix = 'pt-tab-' + win + '-';
  const ask = function (frame, code) {
    return Promise.race([
      frame.executeJavaScript(code).catch(function () { return null; }),
      new Promise(function (r) { setTimeout(function () { r(null); }, 450); })
    ]);
  };
  const media = "[...document.querySelectorAll('video, audio')].some(m => !m.paused && !m.ended && !m.muted && m.volume > 0 && m.readyState > 2)";
  const meta = "({ title: document.title || '', icon: ([...document.querySelectorAll('link[rel~=icon]')].pop() || {}).href || '' })";
  let frames = [];
  try { frames = shell.mainFrame.frames.filter(f => String(f.name || '').indexOf(prefix) === 0); } catch (e) {}
  const out = await Promise.all(frames.map(async function (f) {
    let subtree = [f];
    try { subtree = f.framesInSubtree.slice(0, 40); } catch (e) {}
    const sounds = await Promise.all(subtree.map(x => ask(x, media)));
    /* preloads never run in iframes, so the mouse reporter
       for Invite to Join is put into the tab frame from here.
       it only posts fractions of itself to the shell */
    ask(f, "if (!window.__ptJoinMouse) { window.__ptJoinMouse = 1; [['pointermove','move'],['pointerdown','down'],['pointerup','up'],['wheel','wheel']].forEach(function (pair) { window.addEventListener(pair[0], function (e) { if (!e.isTrusted) return; if ((pair[1] === 'down' || pair[1] === 'up') && e.button !== 0) return; try { window.parent.postMessage({ ptJoinInput: { kind: pair[1], x: e.clientX / Math.max(1, document.documentElement.clientWidth), y: e.clientY / Math.max(1, document.documentElement.clientHeight), dx: e.deltaX || 0, dy: e.deltaY || 0 } }, '*'); } catch (err) {} }, { passive: true, capture: true }); }); }");
    const m = await ask(f, meta) || {};
    return { id: String(f.name).slice(prefix.length), url: f.url || '', title: m.title || '', icon: m.icon || '', audio: sounds.some(Boolean) };
  }));
  return json(out);
}

function registerLocalSite() {
  if (localSiteRegistered) return;
  localSiteRegistered = true;
  try {
    const localSite = createLocalSiteHandler(
      path.join(__dirname, '../local'),
      function (url, init) { return electron.net.fetch(url, init); }
    );
    electron.protocol.handle('plot-twist', async function (request) {
      const u = new URL(request.url);
      if (u.host === 'totl' && u.pathname.indexOf('/__library/') === 0) return libraryApi(request, u);
      if (u.host === 'totl' && u.pathname === '/__system-volume') return systemVolumeApi(request, u);
      if (u.host === 'totl' && u.pathname === '/__join-input') return joinInputApi(request);
      if (u.host === 'totl' && u.pathname === '/__tab-frames') return tabFramesApi(request, u);
      return localSite(request);
    });
  } catch (e) {
    console.error('plot-twist protocol registration failed:', e);
  }
}

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically when the JavaScript object is garbage collected.
var mainWindow

async function createWindow () {
    // Create the browser window.
    mainWindow = new BrowserWindow({width: 1200,
                                    height: 800,
                                    fullscreen: true,
                                    icon: path.join(__dirname, '../assets/images/favicon.png'),
                                    webPreferences: {
                                        nodeIntegration: true,
                                        webviewTag: true,
                                        contextIsolation: false
                                    },
                                    backgroundColor: '#000'
                                   })

    // PROTOTYPE (boot restructure, not for production yet):
    // the window loads the Plot Twist shell directly as its own
    // page instead of the old zinc tab host (src/renderer), which
    // held the shell inside a <webview> tab. a webview guest
    // cannot host webviews of its own in electron, so the
    // shell's windows were stuck with iframes for remote sites.
    // as the window's own page the shell is a window-hosted page
    // with webviewTag (see webPreferences above), and its
    // explorer frames can hold real webviews (build 1316 swap).
    // the plot-twist protocol is registered in app ready above
    // (registerLocalSite runs before createWindow).
    mainWindow.loadURL('plot-twist://totl/xrOS/')

    mainWindow.webContents.session.clearCache(function(){
        //some callback.
        console.log("cache cleared")
    });

    // Allow camera access for the zinc XR hand cursor (MediaPipe in renderer),
    // and fullscreen so a video's own fullscreen button (youtube in the
    // file explorer, live tv) works instead of being denied here
    mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback) => {
        if (permission === 'media' || permission === 'fullscreen') callback(true);
        else callback(false);
    });

    // Invite to Join: when the shell asks to capture for the host
    // stream there is no source picker, it gets this app's own
    // window. the page crops that track down to the one shared
    // window element, so guests never see the rest of the app
    mainWindow.webContents.session.setDisplayMediaRequestHandler((request, callback) => {
        electron.desktopCapturer.getSources({ types: ['window', 'screen'] }).then((sources) => {
            const own = sources.find((src) => mainWindow && src.name === mainWindow.getTitle())
                || sources.find((src) => src.name && src.name.indexOf('Plot Twist') !== -1)
                || sources[0];
            callback(own ? { video: own } : {});
        }).catch(() => callback({}));
    });

    // Open the DevTools.
    //mainWindow.webContents.openDevTools()


    // Emitted when the window is closed.
    mainWindow.on('closed', function () {
        // Dereference the window object, usually you would store windows
        // in an array if your app supports multi windows, this is the time
        // when you should delete the corresponding element.
        mainWindow = null
    })
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
/* apps clicked in the file explorer dashboard open inside its
   inner window: sites that refuse to be framed have only that
   refusal removed, and only for subframes */
function allowAppsInExplorer() {
    electron.session.defaultSession.webRequest.onHeadersReceived(function (details, callback) {
        if (details.resourceType !== 'subFrame') { callback({}); return; }
        var headers = Object.assign({}, details.responseHeaders);
        Object.keys(headers).forEach(function (name) {
            var lower = name.toLowerCase();
            if (lower === 'x-frame-options') delete headers[name];
            if (lower === 'content-security-policy') {
                headers[name] = headers[name].map(function (value) {
                    return value.split(';').filter(function (part) {
                        return part.trim().toLowerCase().indexOf('frame-ancestors') !== 0;
                    }).join(';');
                });
            }
        });
        callback({ responseHeaders: headers });
    });
    /* the meta sites also gate on the browser name:
       whatsapp web turns any user agent containing
       Electron away with an unsupported browser page,
       headers stripped or not. for meta hosts only,
       present as plain chrome, client hints included */
    electron.session.defaultSession.webRequest.onBeforeSendHeaders(function (details, callback) {
        var host = '';
        try { host = new URL(details.url).hostname; } catch (e) {}
        if (!/(^|\.)(facebook\.com|instagram\.com|whatsapp\.com)$/.test(host)) { callback({}); return; }
        var h = Object.assign({}, details.requestHeaders);
        h['User-Agent'] = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        h['sec-ch-ua'] = '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"';
        h['sec-ch-ua-mobile'] = '?0';
        h['sec-ch-ua-platform'] = '"macOS"';
        callback({ requestHeaders: h });
    });
}

/* a link that asks for a new window opens inside the
   shell's active window instead (her word 2026-12-21):
   the popup is denied and the url is handed to the
   shell document, which opens it in the front window.
   contents with no shell in them keep the old
   behaviour, a plain window of their own */
function routePopupsInside() {
    electron.app.on('web-contents-created', function (event, contents) {
        contents.setWindowOpenHandler(function (details) {
            var u = details.url;
            if (!u || !/^https?:\/\//i.test(u)) return { action: 'deny' };
            contents.executeJavaScript('window.__openExplorerTab ? (window.__openExplorerTab(' + JSON.stringify(u) + ', "", ""), true) : false')
                .then(function (handled) {
                    if (handled) return;
                    /* PROTOTYPE (boot restructure): the opener is
                       usually a remote page inside one of the
                       shell's webview frames, which has no
                       __openExplorerTab of its own. hand the url
                       to the shell page (the window's own page
                       now) and let its explorer machinery open
                       it in a Plot Twist window; a plain browser
                       window is only the last resort */
                    var shell = electron.webContents.getAllWebContents().find(function (w) {
                        try { return !w.isDestroyed() && w !== contents && w.getURL().indexOf('plot-twist://totl/xrOS') === 0; } catch (e) { return false; }
                    });
                    var viaShell = shell
                        ? shell.executeJavaScript('window.__openExplorerTab ? (window.__openExplorerTab(' + JSON.stringify(u) + ', "", ""), true) : false').catch(function () { return false; })
                        : Promise.resolve(false);
                    return viaShell.then(function (ok) {
                        if (!ok) {
                            var w = new BrowserWindow({ width: 1200, height: 800 });
                            w.loadURL(u);
                        }
                    });
                })
                .catch(function () {});
            return { action: 'deny' };
        });
    });
}

/* the shell page is itself a webview guest of the renderer,
   and since build 1316 it puts remote sites in webviews of
   its own so their logins hold. webviewTag is a per-contents
   preference that defaults off, and the BrowserWindow setting
   only covers the renderer, so enable it explicitly for the
   shell guest (our own plot-twist:// pages) and keep it off
   for every remote guest, which must never create webviews
   of its own. if the shell guest was already inheriting it,
   this changes nothing; if it was not, 1316 silently fell
   back to iframes and the meta apps kept dying in the frame */
function shellWebviews() {
    electron.app.on('web-contents-created', function (event, contents) {
        contents.on('will-attach-webview', function (e, prefs, params) {
            var src = String((params && params.src) || '');
            prefs.webviewTag = src.indexOf('plot-twist://totl/') === 0
                || src === 'https://totl.us/xrOS' || src.indexOf('https://totl.us/xrOS/') === 0;
            /* a webview hosted by the shell page itself gets
               the app preload, the same one the zinc tabs
               carried: its window.open gate swallows opens
               with no user activation behind them (popup ads)
               and hands real opens to the host as
               'zinc-new-tab', which the shell's frame swap
               routes into a new Plot Twist window */
            try {
                if (contents.getURL().indexOf('plot-twist://totl/') === 0) {
                    prefs.preload = path.join(__dirname, 'preload.js');
                    /* the preload must share the page's world:
                       guests default to an isolated preload
                       world where its window.open gate and its
                       isZincBrowser flag never reach page
                       scripts (its host forwards still work,
                       they ride dom events). the zinc window's
                       own pages run unisolated, match that */
                    prefs.contextIsolation = false;
                    prefs.nodeIntegrationInSubFrames = true;
                }
            } catch (err) {}
        });
    });
}

app.on('ready', function () {
    allowAppsInExplorer()
    routePopupsInside()
    shellWebviews()
    registerLocalSite()
    buildAppMenu()
    createWindow()
})

// Quit when all windows are closed.
app.on('window-all-closed', function () {
    // On OS X it is common for applications and their menu bar
    // to stay active until the user quits explicitly with Cmd + Q
    if (process.platform !== 'darwin') {
        app.quit()
    }
})

app.on('activate', function () {
    // On OS X it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open. When the
    // window does exist but is hidden or minimized, the dock click must
    // bring it back: restore, show and focus it.
    if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow()
    } else {
        if (mainWindow.isMinimized()) mainWindow.restore()
        if (!mainWindow.isVisible()) mainWindow.show()
        mainWindow.focus()
    }
})

/* ================= application menu =================
   This template mirrors Electron's default menu (roles kept, so
   edit shortcuts, reload and zoom behave exactly as before). */

function buildAppMenu() {
    const isMac = process.platform === 'darwin'
    const template = []

    if (isMac) {
        template.push({
            label: app.name,
            submenu: [
                { role: 'about' },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' }
            ]
        })
    } else {
        template.push({
            label: 'File',
            submenu: [{ role: 'quit' }]
        })
    }

    template.push({
        label: 'Edit',
        submenu: isMac ? [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'pasteAndMatchStyle' },
            { role: 'delete' },
            { role: 'selectAll' },
            { type: 'separator' },
            { label: 'Speech', submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] }
        ] : [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'delete' },
            { type: 'separator' },
            { role: 'selectAll' }
        ]
    })

    template.push({
        label: 'View',
        submenu: [
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
            { type: 'separator' },
            { role: 'resetZoom' },
            { role: 'zoomIn' },
            { role: 'zoomOut' },
            { type: 'separator' },
            { role: 'togglefullscreen' },
        ]
    })

    template.push({
        label: 'Window',
        submenu: isMac ? [
            { role: 'minimize' },
            { role: 'zoom' },
            { type: 'separator' },
            { role: 'front' }
        ] : [
            { role: 'minimize' },
            { role: 'close' }
        ]
    })

    electron.Menu.setApplicationMenu(electron.Menu.buildFromTemplate(template))
}

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.

electron.ipcMain.handle('getScreenshot', async (e, {h, w, s}) => {
    // screenshots read the main window only
    if (!mainWindow || mainWindow.isDestroyed()) return { 0: null };
    let rect = {x: Math.floor(.225*w), y: 1, width: Math.floor((.775*w) - (.0125*w)), height: Math.floor(.96*h)}
    //let rect = {x: Math.round(w/5), y: 1, width: 4 * Math.round(w/5), height: h}
    let img = {
        0: null,
    };
    if(s) {
        img[0] = await mainWindow.webContents.capturePage({x: Math.floor(.225*w), y: Math.floor(h*.02), width: Math.floor((.7625*w)/2), height: Math.floor(.48*h)});
        img[1] = await mainWindow.webContents.capturePage({x: Math.floor((.225*w) + ((.7625*w)/2)), y: Math.floor(h*.02), width: Math.floor((.7625*w)/2), height: Math.floor(.48*h)});
        img[2] = await mainWindow.webContents.capturePage({x: Math.floor(.225*w), y: Math.round(h/2), width: Math.floor((.7625*w)/2), height: Math.floor(.48*h)});
        img[3] = await mainWindow.webContents.capturePage({x: Math.floor((.225*w) + ((.7625*w)/2)), y: Math.round(h/2), width: Math.floor((.7625*w)/2), height: Math.floor(.48*h)});
    }
    else img[0] = await mainWindow.webContents.capturePage(rect);
    console.log(img)
    return img
  })

// App icons: extracted out of process by app-icons.js (qlmanage / sips
// child processes on macOS), cached as small png files under userData.
// The renderer only ever sees file:// urls, never data urls, and no
// Electron native icon api is used anywhere in this path.
const iconService = createIconService({
  cacheDir: path.join(app.getPath('userData'), 'zinc-icons')
});

// App launcher: list installed applications. Cached icons ride along
// synchronously as iconUrl so later dashboard opens render them
// immediately; uncached apps resolve asynchronously (see get-app-icons).
electron.ipcMain.handle('get-installed-apps', async () => {
  try {
    return getInstalledApps().map((a) => {
      let iconUrl = null;
      try { iconUrl = iconService.cachedIconUrl(a.path); } catch (e) {}
      return iconUrl ? Object.assign({}, a, { iconUrl }) : a;
    });
  } catch (e) {
    console.error('get-installed-apps failed:', e);
    return [];
  }
});

// Resolve a freedesktop icon name (from a .desktop Icon= entry) to a file:
// absolute paths pass through, bare names search the icon theme dirs.
function resolveThemedIconFile(iconName) {
  if (!iconName) return null;
  if (path.isAbsolute(iconName)) {
    try { if (fs.statSync(iconName).isFile()) return iconName; } catch (e) {}
    return null;
  }
  const bases = [
    '/usr/share/icons',
    path.join(app.getPath('home'), '.local', 'share', 'icons'),
    '/usr/share/pixmaps'
  ];
  const sizes = ['256x256', '128x128', '96x96', '64x64', '48x48', '32x32', '24x24', '16x16'];
  for (const base of bases) {
    const candidates = [];
    for (const size of sizes) candidates.push(path.join(base, 'hicolor', size, 'apps', iconName + '.png'));
    candidates.push(path.join(base, 'hicolor', 'scalable', 'apps', iconName + '.svg'));
    candidates.push(path.join(base, iconName + '.png'));
    candidates.push(path.join(base, iconName + '.svg'));
    for (const c of candidates) {
      try { if (fs.statSync(c).isFile()) return c; } catch (e) {}
    }
  }
  return null;
}

// App launcher: fetch icons for a batch of apps (returns {path: fileUrl}).
// Accepts plain path strings or {path, icon} entries — the icon hint comes
// from the scanner (linux .desktop Icon=) and resolves to a themed icon
// file on linux. On macOS the icon service answers cache hits here and
// queues extractions for the misses; each finished extraction is pushed
// to the requesting renderer as an 'app-icon-ready' event so tiles swap
// in as their icons land. A miss that fails stays null (placeholder).
electron.ipcMain.handle('get-app-icons', async (event, apps) => {
  const out = {};
  const sender = event.sender;
  for (const entry of (apps || [])) {
    const p = typeof entry === 'string' ? entry : entry && entry.path;
    if (!p) continue;
    const hint = typeof entry === 'object' && entry ? entry.icon : '';
    out[p] = null;
    try {
      const cached = iconService.cachedIconUrl(p);
      if (cached) { out[p] = cached; continue; }
    } catch (e) {}
    if (iconService.enabled) {
      iconService.requestIcon(p, (iconUrl) => {
        if (!iconUrl) return;
        try {
          if (sender && !sender.isDestroyed()) {
            sender.send('app-icon-ready', { path: p, iconUrl });
          }
        } catch (e) {}
      });
      continue;
    }
    if (hint) {
      try {
        const file = resolveThemedIconFile(hint);
        if (file) out[p] = url.pathToFileURL(file).href;
      } catch (e) { out[p] = null; }
    }
  }
  return out;
});

// App launcher: open an application
electron.ipcMain.handle('launch-app', async (event, appPath) => {
  try {
    const err = await electron.shell.openPath(appPath);
    if (err) console.error('launch-app error:', err);
    return !err;
  } catch (e) {
    console.error('launch-app failed:', e);
    return false;
  }
});

/* ================= dashboard library (steam + roms) ================= */

function libraryConfigPath() {
  return path.join(app.getPath('userData'), 'zinc-library.json');
}

function readLibraryConfig() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(libraryConfigPath(), 'utf8'));
  } catch (e) { /* no config yet */ }
  const cfg = normalizeLibraryConfig(raw);
  // persist the migration once: legacy single-folder config on disk
  if (raw && (typeof raw.steamPath === 'string' || typeof raw.romsPath === 'string' ||
      !Array.isArray(raw.steamPaths) || !Array.isArray(raw.romsPaths))) {
    writeLibraryConfig(cfg);
  }
  return cfg;
}

function writeLibraryConfig(cfg) {
  try {
    fs.mkdirSync(path.dirname(libraryConfigPath()), { recursive: true });
    fs.writeFileSync(libraryConfigPath(), JSON.stringify(cfg, null, 2));
  } catch (e) {
    console.error('could not save library config:', e);
  }
}

// Dashboard: current folder config
electron.ipcMain.handle('library-get-config', async () => readLibraryConfig());

// Dashboard: link another steam or roms folder (folders accumulate, so
// libraries on external drives can all be linked), return the new config
electron.ipcMain.handle('library-pick-folder', async (event, kind) => {
  const cfg = readLibraryConfig();
  const list = kind === 'steam' ? cfg.steamPaths : cfg.romsPaths;
  // the dialog parents to the main window when there is one, and
  // falls back to an unparented dialog when it is gone
  const dlgOpts = {
    title: kind === 'steam' ? 'link a steam folder' : 'link a roms folder',
    defaultPath: list.length ? list[list.length - 1] : undefined,
    properties: ['openDirectory']
  };
  const result = (mainWindow && !mainWindow.isDestroyed())
    ? await electron.dialog.showOpenDialog(mainWindow, dlgOpts)
    : await electron.dialog.showOpenDialog(dlgOpts);
  if (!result.canceled && result.filePaths && result.filePaths[0]) {
    if (!list.includes(result.filePaths[0])) list.push(result.filePaths[0]);
    writeLibraryConfig(cfg);
  }
  return cfg;
});

// Dashboard: unlink a steam or roms folder
electron.ipcMain.handle('library-remove-folder', async (event, kind, folderPath) => {
  const cfg = readLibraryConfig();
  if (kind === 'steam') cfg.steamPaths = cfg.steamPaths.filter(p => p !== folderPath);
  else cfg.romsPaths = cfg.romsPaths.filter(p => p !== folderPath);
  writeLibraryConfig(cfg);
  return cfg;
});

// Dashboard: scan steam + roms in one call
electron.ipcMain.handle('library-scan', async () => {
  const cfg = readLibraryConfig();
  try {
    const [steam, roms] = await Promise.all([
      scanSteamGames(cfg.steamPaths),
      scanRoms(cfg.romsPaths)
    ]);
    return { config: cfg, steam, roms };
  } catch (e) {
    console.error('library-scan failed:', e);
    return { config: cfg, steam: { root: null, roots: [], games: [] }, roms: { root: null, roots: [], groups: [] } };
  }
});

// Game cover art: resolved and downloaded by art-resolver.js in the
// main process (steam CDN / libretro thumbnails), cached as validated
// image files under userData/zinc-art. The renderer only ever sees
// file:// urls, never remote urls or data urls.
const artService = createArtService({
  cacheDir: path.join(app.getPath('userData'), 'zinc-art')
});

// Dashboard: art for a batch of games. Returns { key: fileUrl } for
// cache hits and { key: null } for games with a fresh negative entry
// (no art exists; do not expect an event). Games that still need a
// download are absent from the result and are queued; each finished
// resolution is pushed to the requesting renderer as a
// 'game-art-ready' event { key, artUrl } (artUrl null when the game
// has no art anywhere, so the tile keeps its styled fallback).
electron.ipcMain.handle('get-game-art', async (event, games) => {
  const out = {};
  const sender = event.sender;
  for (const game of (games || [])) {
    let key = null;
    try { key = artService.artKey(game); } catch (e) {}
    if (!key) continue;
    // junk paths (dot segments, "._" twins, $RECYCLE.BIN & friends)
    // never enter the art queue, whatever list the renderer was handed
    if (game.kind === 'rom' && hasJunkSegment(game.path)) continue;
    try {
      const cached = artService.cachedArtUrl(key);
      if (cached) { out[key] = cached; continue; }
      if (artService.isNegativeFresh(key, Date.now())) { out[key] = null; continue; }
    } catch (e) {}
    artService.requestArt(game, (artUrl) => {
      try {
        if (sender && !sender.isDestroyed()) {
          sender.send('game-art-ready', { key, artUrl });
        }
      } catch (e) {}
    });
  }
  return out;
});

// Dashboard: launch a steam game
electron.ipcMain.handle('library-launch-steam', async (event, appid) => {
  try {
    await electron.shell.openExternal('steam://rungameid/' + encodeURIComponent(String(appid)));
    return true;
  } catch (e) {
    console.error('library-launch-steam failed:', e);
    return false;
  }
});

// Dashboard: reveal a rom file in the os file manager
electron.ipcMain.handle('library-open-rom', async (event, filePath) => {
  try {
    electron.shell.showItemInFolder(filePath);
    return true;
  } catch (e) {
    console.error('library-open-rom failed:', e);
    return false;
  }
});

/* ================= guest open routing =================
   A launch from inside a webview (window.open, target=_blank, an app
   icon on totl.us/app) arrives here by one of two roads that both end
   at the same decision (open-router.js): the guest's native window-open
   (setWindowOpenHandler below) or the webview preload, which forwards
   to the shell renderer and comes back as the zinc-route-url invoke.
   If the service has a desktop app installed, launch it natively;
   otherwise the shell opens the url as a new zinc tab. */

let installedAppsCache = null;
let installedAppsCacheAt = 0;
async function getInstalledAppsCached() {
  if (installedAppsCache && (Date.now() - installedAppsCacheAt) < 60000) return installedAppsCache;
  try { installedAppsCache = getInstalledApps(); } catch (e) { installedAppsCache = []; }
  installedAppsCacheAt = Date.now();
  return installedAppsCache;
}

// Returns the installed app entry to launch for a url, or null to open a tab.
async function nativeAppForUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const apps = await getInstalledAppsCached();
  return findNativeApp(url, apps);
}

async function launchNativeApp(appEntry) {
  try {
    const err = await electron.shell.openPath(appEntry.path);
    if (err) console.error('launch native app error:', err);
    return !err;
  } catch (e) {
    console.error('launch native app failed:', e);
    return false;
  }
}

function sendUrlToShell(url) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('zinc-open-url', url);
  }
}

// Native window-open from any webview guest (pages that open windows
// without the preload intercepting first).
app.on('web-contents-created', (event, contents) => {
  if (contents.getType() !== 'webview') return;
  contents.setWindowOpenHandler(async ({ url }) => {
    const hit = await nativeAppForUrl(url);
    if (hit) await launchNativeApp(hit);
    else sendUrlToShell(url);
    return { action: 'deny' };
  });
});

// The preload road: the shell asks what to do with a guest url.
electron.ipcMain.handle('zinc-route-url', async (event, url) => {
  if (!url || !/^(https?:\/\/|plot-twist:\/\/totl\/)/i.test(String(url))) return { action: 'ignore' };
  const hit = await nativeAppForUrl(url);
  if (hit) {
    await launchNativeApp(hit);
    return { action: 'app', name: hit.name };
  }
  return { action: 'tab', url };
});

/* ================= cod4 auto-pull (zinc-cod4://) =================
   Serves the Call of Duty 4 install found under the linked folders (or, failing that, the default locations findCod4Install probes) to
   the cod4 verse page. The guest preload (preload.js) exposes the
   context as window.__zincCod4 and replaces the page's native
   showDirectoryPicker with a directory-handle shim backed by this
   protocol, so the page's own installer reads the install straight
   from disk: /tree.json is the full file tree the shim walks,
   /file/<path> streams one file, /manifest.json is the older
   classified list (kept for compatibility). With no install linked the
   routes 404 and the shim makes the picker reject like a cancelled
   dialog, leaving the page exactly as it was. */

function cod4JsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store'
    }
  });
}

async function cod4ProtocolHandler(request) {
  try {
    const u = new URL(request.url);
    if (u.pathname === '/tree.json' || u.pathname === '/manifest.json') {
      const install = await findCod4Install(readLibraryConfig().steamPaths);
      if (!install) return cod4JsonResponse({ error: 'no cod4 install found' }, 404);
      if (u.pathname === '/tree.json') {
        const tree = await buildCod4FileTree(install);
        return cod4JsonResponse({ install: tree.install, files: tree.files }, 200);
      }
      const manifest = await buildCod4Manifest(install);
      return cod4JsonResponse({ install: manifest.install, files: manifest.files }, 200);
    }
    const m = u.pathname.match(/^\/file\/(.+)$/);
    if (m) {
      const rel = decodeURIComponent(m[1]);
      const install = await findCod4Install(readLibraryConfig().steamPaths);
      if (!install) return cod4JsonResponse({ error: 'no cod4 install found' }, 404);
      const tree = await buildCod4FileTree(install);
      const manifest = await buildCod4Manifest(install);
      const abs = tree.byPath[rel] || manifest.byPath[rel];
      if (!abs) return cod4JsonResponse({ error: 'file not in the cod4 install' }, 404);
      const st = await fs.promises.stat(abs);
      return new Response(Readable.toWeb(fs.createReadStream(abs)), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(st.size),
          'access-control-allow-origin': '*',
          'cache-control': 'no-store'
        }
      });
    }
    return cod4JsonResponse({ error: 'unknown zinc-cod4 route' }, 404);
  } catch (e) {
    console.error('zinc-cod4 handler failed:', e);
    return cod4JsonResponse({ error: String((e && e.message) || e) }, 500);
  }
}

let cod4ProtocolRegistered = false;
function registerCod4Protocol() {
  if (cod4ProtocolRegistered) return;
  cod4ProtocolRegistered = true;
  try {
    electron.protocol.handle('zinc-cod4', cod4ProtocolHandler);
  } catch (e) {
    console.error('zinc-cod4 protocol registration failed:', e);
  }
}
app.whenReady().then(registerCod4Protocol).catch(() => {});
