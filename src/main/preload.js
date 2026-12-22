// Preload script: intercept target=_blank and window.open, send URL to host
const { ipcRenderer } = require('electron');

// mark every guest page as running inside zinc, before its own
// scripts run: totl.us checks this (or the Zinc ua) and drops its
// own window margin, since zinc now supplies the margin itself.
window.isZincBrowser = true;

// Zinc XR tab cursor: host tells the guest to disable its own hand cursor
// while zinc's browser-level cursor is in charge (more than one tab open).
// Re-dispatched as a window event so page scripts (e.g. totl.us/app) can listen:
//   window.addEventListener('zinc-xr-cursor', (e) => { /* e.detail.active */ });
ipcRenderer.on('zinc-xr-cursor', function(e, data){
    try { window.dispatchEvent(new CustomEvent('zinc-xr-cursor', { detail: data || {} })); } catch(err){}
});
ipcRenderer.on('xr-cursor-pos', function(e, data){
    try { window.dispatchEvent(new CustomEvent('xr-cursor-pos', { detail: data || {} })); } catch(err){}
});
// Forward app open/close to host so it can toggle its cursor
// Forward XR toggle requests to host so it can toggle its cursor
window.addEventListener('zinc-xr-toggle-request', function(e) {
    try { ipcRenderer.sendToHost('zinc-xr-toggle'); } catch(err){}
});
window.addEventListener('zinc-app-open', function(e) {
    try { ipcRenderer.sendToHost('zinc-app-state', { appOpen: !!(e.detail && e.detail.open) }); } catch(err){}
});
// Forward desktop-app-launcher requests to the host: totl.us/app's
// top-right button asks zinc to open its full-screen apps overlay
// instead of the page's own xrOS module when it runs inside zinc.
window.addEventListener('zinc-apps-launcher-request', function(e) {
    try { ipcRenderer.sendToHost('zinc-apps-launcher'); } catch(err){}
});
/* =====================================================================
   cod4 verse page: zinc context + safe picker + automatic install.
   Scoped to the cod4 origin; every other page is untouched.

   The page's installer calls window.showDirectoryPicker, which in
   Electron escapes into a native File System Access picker that never
   settles (and takes the whole app down on macOS). The override
   replaces it, on this origin only, with a directory handle shim
   backed by the zinc-cod4:// protocol: the installer walks the shim,
   classifies files itself and streams them into its own OPFS exactly
   as if the user had picked the install folder by hand. With no
   install found, the shim rejects with AbortError, which the page
   treats like a cancelled dialog.

   window.__zincCod4 exposes the context to the page:
   { installPath, manifestUrl, fileBase, pickCalls, state }.

   Why a script element: webview preloads run in an isolated world, so
   assignments made here never reach the page's own scripts. The cod4
   code below is therefore serialised and injected as a <script> into
   the page, where it runs in the page's main world, ahead of (or, at
   the latest, alongside) the page's own code; the installer only ever
   touches the picker from its click handler, which cannot fire before
   this lands. The function must stay fully self-contained.
   ===================================================================== */
function zincCod4MainWorld() {
    // the preload can be evaluated more than once for a guest document;
    // only the first instance may run
    if (window.__zincCod4) return;
    var MANIFEST_URL = 'zinc-cod4://install/manifest.json';
    var TREE_URL = 'zinc-cod4://install/tree.json';
    var FILE_BASE = 'zinc-cod4://install/file/';

    var ctx = {
        installPath: null,
        manifestUrl: MANIFEST_URL,
        fileBase: FILE_BASE,
        pickCalls: 0,
        state: 'init',
        stamps: []
    };
    function stamp(what) {
        try { ctx.stamps.push(what + '@' + Math.round(performance.now())); } catch (e) {}
    }
    window.__zincCod4 = ctx;

    /* ---------- file tree + handle shim ---------- */

    var treePromise = null;
    function loadTree() {
        if (!treePromise) {
            treePromise = fetch(TREE_URL, { cache: 'no-store' }).then(function(r){
                if (!r.ok) throw new Error('no cod4 install found in zinc');
                return r.json();
            }).then(function(data){
                if (data && data.install) ctx.installPath = data.install;
                return buildTree(data.files || []);
            });
        }
        return treePromise;
    }

    function buildTree(files) {
        var root = { name: '', dirs: new Map(), files: new Map() };
        files.forEach(function(f){
            var parts = String(f.path).split('/').filter(function(s){ return s.length; });
            if (!parts.length) return;
            var node = root;
            for (var i = 0; i < parts.length - 1; i++) {
                var d = node.dirs.get(parts[i]);
                if (!d) { d = { name: parts[i], dirs: new Map(), files: new Map() }; node.dirs.set(parts[i], d); }
                node = d;
            }
            node.files.set(parts[parts.length - 1], {
                name: parts[parts.length - 1], path: parts.join('/'), size: f.size || 0
            });
        });
        return root;
    }

    function fileUrl(path) {
        return FILE_BASE + path.split('/').map(encodeURIComponent).join('/');
    }

    function makeFileLike(node) {
        var cached = null;
        function blob() {
            if (!cached) {
                cached = fetch(fileUrl(node.path)).then(function(r){
                    if (!r.ok) throw new Error('zinc-cod4 file fetch failed: ' + node.path);
                    return r.blob();
                });
            }
            return cached;
        }
        function sliceLike(start, end) {
            var s = start || 0;
            var e = (end === undefined || end === null) ? node.size : end;
            return {
                size: Math.max(0, e - s),
                arrayBuffer: function(){ return blob().then(function(b){ return b.slice(s, e).arrayBuffer(); }); },
                text: function(){ return blob().then(function(b){ return b.slice(s, e).text(); }); },
                stream: function(){ return fetch(fileUrl(node.path)).then(function(r){ return r.body; }); }
            };
        }
        return {
            name: node.name,
            size: node.size,
            type: '',
            lastModified: 0,
            slice: function(start, end){ return sliceLike(start, end); },
            arrayBuffer: function(){ return blob().then(function(b){ return b.arrayBuffer(); }); },
            text: function(){ return blob().then(function(b){ return b.text(); }); },
            stream: function(){
                return new ReadableStream({
                    start: function(controller){
                        fetch(fileUrl(node.path)).then(function(r){
                            if (!r.ok || !r.body) throw new Error('zinc-cod4 stream failed: ' + node.path);
                            var reader = r.body.getReader();
                            (function pump(){
                                reader.read().then(function(part){
                                    if (part.done) { controller.close(); return; }
                                    controller.enqueue(part.value);
                                    pump();
                                }).catch(function(err){ controller.error(err); });
                            })();
                        }).catch(function(err){ controller.error(err); });
                    }
                });
            }
        };
    }

    function makeFileHandle(node) {
        return {
            kind: 'file',
            name: node.name,
            getFile: function(){ return Promise.resolve(makeFileLike(node)); },
            isSameEntry: function(){ return Promise.resolve(false); }
        };
    }

    function notFound(name) {
        var e = new Error('not found: ' + name);
        e.name = 'NotFoundError';
        return e;
    }

    function makeDirHandle(node, nameOverride) {
        function children() {
            var out = [];
            node.dirs.forEach(function(d){ out.push(makeDirHandle(d)); });
            node.files.forEach(function(f){ out.push(makeFileHandle(f)); });
            out.sort(function(a, b){ return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });
            return out;
        }
        function iterator(list) {
            var i = 0;
            var it = {
                next: function(){
                    if (i < list.length) return Promise.resolve({ done: false, value: list[i++] });
                    return Promise.resolve({ done: true, value: undefined });
                }
            };
            it[Symbol.asyncIterator] = function(){ return it; };
            return it;
        }
        return {
            kind: 'directory',
            name: nameOverride || node.name,
            values: function(){ return iterator(children()); },
            keys: function(){
                return iterator(children().map(function(h){
                    return { kind: h.kind, name: h.name };
                }));
            },
            entries: function(){
                return iterator(children().map(function(h){ return [h.name, h]; }));
            },
            getDirectoryHandle: function(name){
                var d = node.dirs.get(name);
                if (!d) return Promise.reject(notFound(name));
                return Promise.resolve(makeDirHandle(d));
            },
            getFileHandle: function(name){
                var f = node.files.get(name);
                if (!f) return Promise.reject(notFound(name));
                return Promise.resolve(makeFileHandle(f));
            },
            isSameEntry: function(){ return Promise.resolve(false); }
        };
    }

    /* ---------- the picker replacement ---------- */

    window.showDirectoryPicker = function(){
        ctx.pickCalls++;
        stamp('picker-call' + ctx.pickCalls);
        return loadTree().then(function(root){
            var base = ctx.installPath ? String(ctx.installPath).replace(/[\\/]+$/, '') : '';
            var rootName = base ? base.split(/[\\/]/).pop() : 'cod4';
            return makeDirHandle(root, rootName);
        }).catch(function(){
            // no install found: behave like a cancelled dialog so the
            // page resets its button instead of reaching the native
            // picker (which hangs/crashes the app). the message tells
            // her where to link the folder if she has one elsewhere.
            throw new DOMException('no cod4 install found. link your steam folder or cod4 folder in the zinc dashboard library section', 'AbortError');
        });
    };
    window.showDirectoryPicker.__zincShim = true;

    /* ---------- automatic install ---------- */

    function waitFor(fn, timeout) {
        return new Promise(function(resolve){
            var t0 = Date.now();
            (function poll(){
                var v = null;
                try { v = fn(); } catch (e) {}
                if (v) return resolve(v);
                if (Date.now() - t0 > timeout) return resolve(null);
                setTimeout(poll, 250);
            })();
        });
    }

    var takeoverStyle = null;
    var mirrorTimer = null;
    function takeOverUi() {
        if (takeoverStyle) return;
        takeoverStyle = document.createElement('style');
        takeoverStyle.id = 'zinc-cod4-takeover';
        takeoverStyle.textContent =
            '#installer-panel{visibility:hidden!important}' +
            '#totl-loader{display:flex!important}';
        (document.head || document.documentElement).appendChild(takeoverStyle);
        var status = document.querySelector('#totl-loader .totl-status');
        if (status) status.textContent = 'copying game files from your steam install...';
        // mirror the installer's own progress line into the loader
        mirrorTimer = setInterval(function(){
            var cs = document.getElementById('install-copy-size');
            var st = document.querySelector('#totl-loader .totl-status');
            if (cs && st && cs.textContent) st.textContent = cs.textContent;
        }, 500);
    }
    function releaseUi() {
        if (mirrorTimer) { clearInterval(mirrorTimer); mirrorTimer = null; }
        if (takeoverStyle) { takeoverStyle.remove(); takeoverStyle = null; }
    }

    async function autoInstall() {
        stamp('autoInstall');
        ctx.state = 'checking-opfs';
        // if the game already lives in OPFS the page boots it itself;
        // never fight that path
        try {
            var root = await navigator.storage.getDirectory();
            var dir = await root.getDirectoryHandle('cod4', { create: false });
            await dir.getFileHandle('localization.txt', { create: false });
            ctx.state = 'already-installed';
            return;
        } catch (e) { /* not installed: fall through */ }

        var tree = null;
        try { tree = await loadTree(); } catch (e) { tree = null; }
        stamp('tree:' + (tree ? 'ok' : 'null'));
        if (!tree) { ctx.state = 'no-install'; return; }

        ctx.state = 'installing';
        takeOverUi();

        // trigger the page's own folder picker (now the shim). the
        // installer wiring lands with the game module, so click
        // whenever the button sits idle until the installer reaches an
        // outcome. (watching pickCalls alone is not enough: any other
        // caller of the picker would fake engagement while the button
        // was never pressed.) note whatever the log already says (a
        // stale partial install can pre-write it): only new log text
        // counts as this pick being rejected.
        var logEl = document.getElementById('install-log');
        var logBefore = logEl ? logEl.textContent : '';
        var pickBtn = await waitFor(function(){ return document.getElementById('select-folder-button'); }, 45000);
        if (!pickBtn) { ctx.state = 'failed'; releaseUi(); return; }
        function stageOutcome() {
            var play = document.getElementById('play-button');
            if (play && !play.disabled && play.textContent.indexOf('Copy into OPFS') !== -1) return 'copy';
            var log = document.getElementById('install-log');
            if (log && log.textContent.trim() && log.textContent !== logBefore) return 'rejected';
            return null;
        }
        var stage = null;
        var deadline = Date.now() + 150000;
        while (!stage && Date.now() < deadline) {
            var b = document.getElementById('select-folder-button');
            if (b && !b.disabled && b.textContent.indexOf('Scanning') === -1) {
                try { b.click(); } catch (e) {}
                stamp('click');
            }
            stage = await waitFor(stageOutcome, 1500);
        }
        stamp('stage:' + stage);
        if (stage !== 'copy') { ctx.state = stage === 'rejected' ? 'rejected' : 'failed'; releaseUi(); return; }

        document.getElementById('play-button').click();
        ctx.state = 'copying';

        var done = await waitFor(function(){
            var play = document.getElementById('play-button');
            var ready = false;
            try { ready = localStorage.getItem('kisak_opfs_ready') === '1'; } catch (e) {}
            return (ready && play && !play.disabled && play.textContent.trim() === 'Play') ? true : null;
        }, 20 * 60 * 1000);
        if (!done) { ctx.state = 'failed'; releaseUi(); return; }

        document.getElementById('play-button').click();
        ctx.state = 'launching';
        // the page owns its UI from here (panel hides, engine boots);
        // hand the loader back after a beat
        setTimeout(releaseUi, 1500);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function(){ autoInstall(); });
    } else {
        autoInstall();
    }
}

(function(){
    var COD4_PREFIX = 'https://totl.us/xrOS/verse/cod4';
    if (location.href.indexOf(COD4_PREFIX) !== 0) return;
    if (window.__zincCod4Injected) return;
    window.__zincCod4Injected = true;
    var code = '(' + zincCod4MainWorld.toString() + ')();';
    function inject() {
        if (!document.documentElement) return false;
        var s = document.createElement('script');
        s.textContent = code;
        document.documentElement.appendChild(s);
        s.remove();
        return true;
    }
    if (!inject()) {
        var obs = new MutationObserver(function(){
            if (inject()) obs.disconnect();
        });
        obs.observe(document, { childList: true });
        document.addEventListener('DOMContentLoaded', function(){
            inject();
            obs.disconnect();
        });
    }
})();

(function(){
    // the file explorer dashboard keeps its apps inside its own
    // inner window; never turn those clicks into tabs
    if (window !== window.top && location.pathname.indexOf('/dashboard') === 0) return;
    // Override window.open. an open with no user activation
    // behind it is a popup ad (they fire from timers and ad
    // frames, never from a click): it is swallowed whole, the
    // way a browser blocks it, instead of becoming a new tab.
    // a real click carries transient activation, so genuine
    // opens route exactly as before
    var origOpen = window.open;
    window.open = function(url){
        if (url) {
            var ua = navigator.userActivation;
            if (ua && !ua.isActive) return null;
            ipcRenderer.sendToHost('zinc-new-tab', url);
            return null;
        }
        return origOpen.apply(this, arguments);
    };

    // Intercept clicks on target=_blank links
    document.addEventListener('click', function(e){
        var a = e.target.closest('a[target="_blank"]');
        if (a && a.href) {
            e.preventDefault();
            e.stopPropagation();
            ipcRenderer.sendToHost('zinc-new-tab', a.href);
        }
    }, true);
})();

/* an inner page tells the shell what it is: its real title,
   favicon and address, again whenever they change, so a file
   explorer tab follows the page inside it (youtube into a
   video and back) instead of keeping the tile it came from.
   only the shell window holding that exact frame listens */
(function(){
    if (window === window.top) return;
    var last = '';
    function favicon(){
        var links = document.querySelectorAll('link[rel~="icon"], link[rel="shortcut icon"]');
        for (var i = links.length - 1; i >= 0; i--) {
            if (links[i].href) return links[i].href;
        }
        try { return location.origin + '/favicon.ico'; } catch (e) { return ''; }
    }
    function report(){
        var meta = { ptFrameMeta: 1, title: document.title || '', url: location.href, icon: favicon() };
        var sig = meta.title + '|' + meta.url + '|' + meta.icon;
        if (sig === last) return;
        last = sig;
        try { window.parent.postMessage(meta, '*'); } catch (e) {}
    }
    document.addEventListener('DOMContentLoaded', report);
    window.addEventListener('load', report);
    window.addEventListener('popstate', report);
    window.addEventListener('hashchange', report);
    setInterval(report, 800);
})();

/* Invite to Join: an inner page reports its own mouse to the
   shell holding it, in fractions of itself, so everyone sharing
   the window sees the cursor and the clicks. only the frame the
   shell actually holds, never a site's own inner frames */
(function(){
    if (window === window.top || window.parent !== window.top) return;
    [['pointermove', 'move'], ['pointerdown', 'down'], ['pointerup', 'up'], ['wheel', 'wheel']].forEach(function(pair){
        document.addEventListener(pair[0], function(e){
            try {
                window.parent.postMessage({ ptJoinInput: {
                    kind: pair[1],
                    x: e.clientX / Math.max(1, document.documentElement.clientWidth),
                    y: e.clientY / Math.max(1, document.documentElement.clientHeight),
                    dx: e.deltaX || 0, dy: e.deltaY || 0
                } }, '*');
            } catch (err) {}
        }, { passive: true, capture: true });
    });
})();

/* window guests (remote pages inside Plot Twist windows,
   build 1436) and any other guest carrying this preload: keep video fullscreen inside the
   webview. a guest's native requestFullscreen expands the guest to
   the whole app window and drives the app itself in and out of
   fullscreen, and there is no api to constrain it to the webview
   rect, so the page gets a shim instead: the element expands to
   fill the webview viewport only, fullscreenchange fires as
   usual, exit and escape restore it, the app window is never
   touched. the shim is injected into the page's own world (a
   preload's assignments do not reach page scripts) and this
   preload runs in every frame of the guest, so players living
   in subframes (embeds) are covered too. */
(function(){
    function ptFsShim(){
        if (window.__ptFsShim) return;
        window.__ptFsShim = true;
        var cur = null, prevStyle = null;
        function setFsEl(el){
            try { Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: function(){ return cur; } }); } catch (e) {}
            try { Object.defineProperty(document, 'webkitFullscreenElement', { configurable: true, get: function(){ return cur; } }); } catch (e) {}
        }
        function fire(){
            document.dispatchEvent(new Event('fullscreenchange'));
            document.dispatchEvent(new Event('webkitfullscreenchange'));
        }
        function enter(el){
            if (cur === el) return Promise.resolve();
            if (cur) exitFs(true);
            cur = el; prevStyle = el.getAttribute('style');
            el.style.setProperty('position', 'fixed', 'important');
            el.style.setProperty('inset', '0', 'important');
            el.style.setProperty('width', '100%', 'important');
            el.style.setProperty('height', '100%', 'important');
            el.style.setProperty('max-width', 'none', 'important');
            el.style.setProperty('max-height', 'none', 'important');
            el.style.setProperty('margin', '0', 'important');
            el.style.setProperty('z-index', '2147483647', 'important');
            el.style.setProperty('background', '#000', 'important');
            setFsEl(el); fire();
            return Promise.resolve();
        }
        function exitFs(silent){
            if (!cur) return Promise.resolve();
            var el = cur; cur = null;
            if (prevStyle === null) el.removeAttribute('style'); else el.setAttribute('style', prevStyle);
            prevStyle = null; setFsEl(null);
            if (!silent) fire();
            return Promise.resolve();
        }
        Element.prototype.requestFullscreen = function(){ return enter(this); };
        Element.prototype.webkitRequestFullscreen = function(){ enter(this); };
        Element.prototype.webkitRequestFullScreen = Element.prototype.webkitRequestFullscreen;
        if (window.HTMLVideoElement) HTMLVideoElement.prototype.webkitEnterFullscreen = function(){ enter(this); };
        document.exitFullscreen = function(){ return exitFs(false); };
        document.webkitExitFullscreen = function(){ exitFs(false); };
        document.webkitCancelFullScreen = document.webkitExitFullscreen;
        try { Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: function(){ return true; } }); } catch (e) {}
        try { Object.defineProperty(document, 'webkitFullscreenEnabled', { configurable: true, get: function(){ return true; } }); } catch (e) {}
        document.addEventListener('keydown', function(e){ if (e.key === 'Escape' && cur) exitFs(false); }, true);
        setFsEl(null);
    }
    try {
        var s = document.createElement('script');
        s.textContent = '(' + ptFsShim.toString() + ')();';
        (document.documentElement || document).appendChild(s);
        s.remove();
    } catch (e) {
        try { ptFsShim(); } catch (e2) {}
    }
})();
