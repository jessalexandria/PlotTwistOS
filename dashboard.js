// Zinc dashboard: steam + rom library inside the totl-ring launcher.
// The launcher shell (open/close, search, dock, orb) and the desktop
// apps overlay (the apps grid moved out of the dashboard into its own
// full-screen surface) live in index.html; this file renders the steam
// shelf and the per-console 3d rom shelves, wires the folder settings,
// rescans every time the dashboard opens, and adds controller-ish
// arrow-key navigation.
(function () {
    var ipc = null;
    try { ipc = require('electron').ipcRenderer; } catch (e) {}

    var appLauncherEl = document.getElementById('appLauncher');
    var panelEl = document.getElementById('launcherPanel');
    var browserPlayShelfEl = document.getElementById('browserPlayShelf');
    var steamShelfEl = document.getElementById('steamShelf');
    var romSectionsEl = document.getElementById('romSections');
    var steamPathEl = document.getElementById('steamPathLabel');
    var romsPathEl = document.getElementById('romsPathLabel');
    var dashboardScrollEl = document.getElementById('dashboardScroll');
    var ambientEl = document.getElementById('dashAmbient');
    if (!appLauncherEl || !steamShelfEl || !romSectionsEl) return;

    var scanning = false;

    // per-console label colours for carts / disc rings
    var CONSOLE_COLORS = {
        n64: ['#7c3aed', '#dc2626'],
        snes: ['#6d28d9', '#9ca3af'],
        nes: ['#b91c1c', '#4b5563'],
        gb: ['#65a30d', '#3f6212'],
        gbc: ['#0891b2', '#7c3aed'],
        gba: ['#4338ca', '#7c3aed'],
        genesis: ['#1d4ed8', '#111827'],
        sms: ['#b91c1c', '#1f2937'],
        gg: ['#0e7490', '#111827'],
        psx: ['#6b7280', '#374151'],
        ps2: ['#1e3a8a', '#0ea5e9'],
        gamecube: ['#5b21b6', '#7c3aed'],
        xbox: ['#15803d', '#052e16'],
        dreamcast: ['#2563eb', '#f97316'],
        saturn: ['#334155', '#0f172a'],
        psp: ['#111827', '#6b7280'],
        wii: ['#0ea5e9', '#e5e7eb'],
        switch: ['#dc2626', '#2563eb'],
        nds: ['#4b5563', '#9ca3af'],
        '3ds': ['#b91c1c', '#111827'],
        arcade: ['#7c3aed', '#f59e0b']
    };

    // libretro thumbnail system names per console key, for best-effort
    // boxart / label art (404s fall back to styled covers, never
    // broken). these are the EXACT directory names on
    // thumbnails.libretro.com (verified against its index): the
    // service has no short names, so anything else 404s every time.
    // exception: switch has no libretro thumbnails directory at all,
    // so its entry has no real counterpart and stays a placeholder
    // that simply never resolves.
    var LIBRETRO_SYSTEMS = {
        n64: 'Nintendo - Nintendo 64',
        snes: 'Nintendo - Super Nintendo Entertainment System',
        nes: 'Nintendo - Nintendo Entertainment System',
        gb: 'Nintendo - Game Boy',
        gbc: 'Nintendo - Game Boy Color',
        gba: 'Nintendo - Game Boy Advance',
        genesis: 'Sega - Mega Drive - Genesis',
        sms: 'Sega - Master System - Mark III',
        gg: 'Sega - Game Gear',
        psx: 'Sony - PlayStation',
        ps2: 'Sony - PlayStation 2',
        gamecube: 'Nintendo - GameCube',
        xbox: 'Microsoft - Xbox',
        dreamcast: 'Sega - Dreamcast',
        saturn: 'Sega - Saturn',
        psp: 'Sony - PlayStation Portable',
        wii: 'Nintendo - Wii',
        switch: 'Nintendo Switch',
        nds: 'Nintendo - Nintendo DS',
        '3ds': 'Nintendo - Nintendo 3DS',
        arcade: 'MAME'
    };

    function romBaseName(p) {
        var base = String(p || '').split(/[\\/]/).pop() || '';
        return base.replace(/\.[^.]+$/, '');
    }

    // render-time guard (defence in depth): a game whose path carries
    // a dot-prefixed segment ("._" AppleDouble twins, hidden folders)
    // or an OS junk container is never rendered, even if a scan result
    // somehow contains it. the scanner excludes these already; this
    // makes the rendered list safe on its own.
    var JUNK_DIR_NAMES = ['$recycle.bin', 'recycler', 'system volume information',
        '__macosx', 'lost+found', 'recovery', '.appledouble', '.appledb', '.appledesktop'];
    function isJunkRomPath(p) {
        var segs = String(p || '').split(/[\\/]+/).filter(Boolean);
        for (var i = 0; i < segs.length; i++) {
            if (segs[i].charAt(0) === '.') return true;
            var n = segs[i].toLowerCase();
            if (JUNK_DIR_NAMES.indexOf(n) !== -1 || /^found\.\d{3}$/.test(n)) return true;
        }
        return false;
    }

    /* ---------------- cover art ----------------
       Art is resolved by the main process (art-resolver.js): steam
       CDN / libretro downloads land in a local cache and only file://
       urls ever reach this renderer. artCache maps game key -> file
       url and persists across renders; artEls maps key -> the img
       elements currently on screen so a resolution that lands
       mid-render swaps straight into its tile. Games with no art
       anywhere keep the styled fallback cover under the (hidden) img. */

    var artCache = {};
    var artInFlight = {};
    var artEls = new Map();
    var pendingArt = []; // descriptors collected during a render pass

    function artKeySteam(game) { return 'steam:' + game.appid; }
    function artKeyRom(game) { return 'rom:' + game.path; }

    // wire an img into the swap-in flow: a cached url applies now, a
    // later applyArt() for the key fills it in when resolution lands
    function trackArtImg(key, img) {
        if (!artEls.has(key)) artEls.set(key, []);
        artEls.get(key).push(img);
        var url = artCache[key];
        if (url) {
            img.src = url;
            img.style.display = 'block';
        }
    }

    function applyArt(key, url) {
        if (url) artCache[key] = url;
        var els = artEls.get(key) || [];
        for (var i = 0; i < els.length; i++) {
            if (url) {
                els[i].src = url;
                els[i].style.display = 'block';
            }
        }
        // freshly landed art can upgrade the ambient sample (a styled
        // gradient becoming the real cover) — re-evaluate, debounced
        if (url) noteArtChanged();
    }

    /* ---------------- ambient backdrop ----------------
       the dashboard background is lit by the list itself, youtube
       ambient-mode style: the cover art of the game nearest the
       centre of the scroll viewport glows full-bleed in #dashAmbient
       behind the list, crossfading between the two stacked layers
       whenever the dominant game changes. tiles whose art has not
       landed yet contribute their styled cover gradient instead, so
       the ambient is never blank. the sampler only runs while the
       dashboard is open.

       rendering is deliberately cheap: no full-screen css filter
       ever runs (a live blur(55px) over a window-sized layer was
       the old cost — it repainted the whole window on every scroll
       frame and crossfade). instead each unique sample is rendered
       ONCE into a tiny offscreen bitmap (<=64px on its long edge):
       the step-downscale itself softens the art, like a pre-blurred
       thumbnail, and the saturate/brightness shaping happens during
       that one small draw. the layer canvases then display the tiny
       bitmap stretched over the panel — the browser's image
       smoothing finishes the frosted look — so all that ever
       animates is an opacity crossfade between pre-rendered
       bitmaps. scroll re-picks are debounced to scroll settle, so
       the backdrop steps deliberately instead of churning. */

    var ambientLayers = ambientEl ? ambientEl.querySelectorAll('.dash-ambient-layer') : [];
    var ambientFront = 0;      // index of the layer currently faded in
    var ambientKey = null;     // identity of the sample on screen
    var ambientActive = false;
    var ambientRaf = 0;
    var ambientTimer = 0;
    var ambientSettleTimer = 0;
    var ambientSeq = 0;        // paint generation; stale paints drop

    var AMBIENT_MAX_EDGE = 64;
    var ambientBitmaps = {};   // sample id -> tiny prepared canvas
    var ambientCanvases = [];  // display canvas inside each layer

    if (ambientEl) {
        for (var ci = 0; ci < ambientLayers.length; ci++) {
            var disp = document.createElement('canvas');
            disp.className = 'dash-ambient-canvas';
            disp.width = 2;
            disp.height = 2;
            disp.setAttribute('aria-hidden', 'true');
            ambientLayers[ci].appendChild(disp);
            ambientCanvases.push(disp);
        }
    }

    function cacheAmbientBitmap(id, bmp) {
        // bound the cache: a bitmap is a few kb, and a fresh set
        // per library is plenty
        if (Object.keys(ambientBitmaps).length > 32) ambientBitmaps = {};
        ambientBitmaps[id] = bmp;
    }

    // draw an image down to a tiny canvas in halving steps: each
    // step averages the pixels further, so the result is genuinely
    // soft by the time it reaches the target size. the colour
    // shaping (the old layer filter's job) is applied once, on the
    // first and largest of these small draws.
    function downscaleImage(img) {
        var w = img.naturalWidth || img.width;
        var h = img.naturalHeight || img.height;
        if (!w || !h) return null;
        var firstScale = Math.min(1, 256 / Math.max(w, h));
        var step = document.createElement('canvas');
        step.width = Math.max(2, Math.round(w * firstScale));
        step.height = Math.max(2, Math.round(h * firstScale));
        var sctx = step.getContext('2d');
        if (!sctx) return null;
        try { sctx.filter = 'saturate(1.7) brightness(0.55)'; } catch (e) {}
        sctx.drawImage(img, 0, 0, step.width, step.height);
        try { sctx.filter = 'none'; } catch (e) {}
        while (Math.max(step.width, step.height) > AMBIENT_MAX_EDGE * 2) {
            var half = document.createElement('canvas');
            half.width = Math.max(2, Math.round(step.width / 2));
            half.height = Math.max(2, Math.round(step.height / 2));
            var hctx = half.getContext('2d');
            if (!hctx) break;
            hctx.drawImage(step, 0, 0, half.width, half.height);
            step = half;
        }
        var scale = Math.min(1, AMBIENT_MAX_EDGE / Math.max(step.width, step.height));
        var out = document.createElement('canvas');
        out.width = Math.max(2, Math.round(step.width * scale));
        out.height = Math.max(2, Math.round(step.height * scale));
        var octx = out.getContext('2d');
        if (!octx) return null;
        octx.drawImage(step, 0, 0, out.width, out.height);
        return out;
    }

    function rgbToHsl(r, g, b) {
        var max = Math.max(r, g, b), min = Math.min(r, g, b);
        var l = (max + min) / 2, h = 0, s = 0;
        if (max !== min) {
            var d = max - min;
            s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
            else if (max === g) h = (b - r) / d + 2;
            else h = (r - g) / d + 4;
            h /= 6;
        }
        return [h, s, l];
    }

    function hslToRgb(h, s, l) {
        function hue(p, q, t) {
            if (t < 0) t += 1;
            if (t > 1) t -= 1;
            if (t < 1 / 6) return p + (q - p) * 6 * t;
            if (t < 1 / 2) return q;
            if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
            return p;
        }
        if (s === 0) {
            var v = Math.round(l * 255);
            return [v, v, v];
        }
        var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        var p = 2 * l - q;
        return [Math.round(hue(p, q, h + 1 / 3) * 255),
                Math.round(hue(p, q, h) * 255),
                Math.round(hue(p, q, h - 1 / 3) * 255)];
    }

    // the gradient path's colour shaping: boost saturation, pull
    // lightness down — the same look the image path gets from its
    // one canvas filter, done per stop colour
    function shapeGradientColor(r, g, b) {
        var hsl = rgbToHsl(r / 255, g / 255, b / 255);
        var rgb = hslToRgb(hsl[0], Math.min(1, hsl[1] * 1.5), hsl[2] * 0.55);
        return 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
    }

    // render a css linear-gradient into the tiny bitmap at the same
    // angle, stops evenly spaced as the styled covers build them
    function renderGradientBitmap(css) {
        if (!css) return null;
        var colors = [];
        var re = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/g;
        var m;
        while ((m = re.exec(css)) !== null) {
            colors.push([parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])]);
        }
        if (!colors.length) return null;
        var angM = /(-?[\d.]+)deg/.exec(css);
        var ang = angM ? parseFloat(angM[1]) : 180;
        var c = document.createElement('canvas');
        c.width = 64;
        c.height = 36;
        var ctx = c.getContext('2d');
        if (!ctx) return null;
        // css gradient angles: 0deg points up, 90deg points right
        var rad = ang * Math.PI / 180;
        var ux = Math.sin(rad), uy = -Math.cos(rad);
        var cx = c.width / 2, cy = c.height / 2;
        var halfLen = (Math.abs(c.width * ux) + Math.abs(c.height * uy)) / 2;
        var grad = ctx.createLinearGradient(
            cx - ux * halfLen, cy - uy * halfLen, cx + ux * halfLen, cy + uy * halfLen);
        for (var i = 0; i < colors.length; i++) {
            var stop = colors.length === 1 ? 0 : i / (colors.length - 1);
            grad.addColorStop(stop, shapeGradientColor(colors[i][0], colors[i][1], colors[i][2]));
            if (colors.length === 1) grad.addColorStop(1, shapeGradientColor(colors[0][0], colors[0][1], colors[0][2]));
        }
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, c.width, c.height);
        return c;
    }

    // prepare the tiny bitmap for a sample, once per unique sample;
    // image samples prepare async (the cover has to load), gradient
    // samples and cache hits are synchronous
    function prepareAmbientBitmap(sample, done) {
        var hitBmp = ambientBitmaps[sample.id];
        if (hitBmp) { done(hitBmp); return; }
        if (sample.kind === 'grad') {
            var bmp = renderGradientBitmap(sample.css);
            if (bmp) cacheAmbientBitmap(sample.id, bmp);
            done(bmp);
            return;
        }
        var img = new Image();
        img.onload = function () {
            var b = downscaleImage(img);
            if (b) cacheAmbientBitmap(sample.id, b);
            done(b);
        };
        img.onerror = function () { done(null); };
        img.src = sample.src;
    }

    // the visual sample one tile contributes: its swapped-in art if
    // it has any, else its styled cover's gradient
    function tileSample(tile) {
        var img = tile.querySelector('.box-art, .cart-label-art');
        if (img) {
            var src = img.getAttribute('src');
            if (src && img.style.display !== 'none') {
                return { kind: 'img', id: 'img:' + src, src: src };
            }
        }
        var cover = tile.querySelector('.box-cover-fallback, .cart-label-big');
        if (cover) {
            var bg = '';
            try { bg = getComputedStyle(cover).backgroundImage || ''; } catch (e) {}
            if (bg && bg !== 'none') return { kind: 'grad', id: 'grad:' + bg, css: bg };
        }
        return null;
    }

    // the dominant tile: the one with the most of itself inside the
    // scroll viewport, ties broken by closeness to the viewport
    // centre. scored per frame on demand, so it follows scrolling
    // exactly without observer bookkeeping over re-rendered tiles.
    function pickAmbientSample() {
        if (!dashboardScrollEl || !panelEl) return null;
        var sr = dashboardScrollEl.getBoundingClientRect();
        var cx = sr.left + sr.width / 2;
        var cy = sr.top + sr.height / 2;
        var tiles = panelEl.querySelectorAll('.dash-item');
        var best = null;
        var bestScore = -Infinity;
        for (var i = 0; i < tiles.length; i++) {
            var r = tiles[i].getBoundingClientRect();
            if (!r.width || !r.height) continue;
            var visW = Math.min(r.right, sr.right) - Math.max(r.left, sr.left);
            var visH = Math.min(r.bottom, sr.bottom) - Math.max(r.top, sr.top);
            if (visW <= 0 || visH <= 0) continue;
            var ratio = (visW * visH) / (r.width * r.height);
            var dx = (r.left + r.width / 2) - cx;
            var dy = (r.top + r.height / 2) - cy;
            var score = ratio * 100000 - Math.sqrt(dx * dx + dy * dy);
            if (score > bestScore) { bestScore = score; best = tiles[i]; }
        }
        return best ? tileSample(best) : null;
    }

    function setAmbient(sample) {
        if (!ambientEl || !ambientLayers.length) return;
        if (!sample) {
            if (ambientKey !== null) {
                ambientKey = null;
                ambientSeq++; // drop any paint still preparing
                ambientEl.dataset.sample = '';
                ambientEl.dataset.kind = '';
                for (var i = 0; i < ambientLayers.length; i++) {
                    ambientLayers[i].classList.remove('on');
                }
            }
            return;
        }
        if (sample.id === ambientKey) return;
        ambientKey = sample.id;
        ambientEl.dataset.sample = sample.id;
        ambientEl.dataset.kind = sample.kind;
        var seq = ++ambientSeq;
        prepareAmbientBitmap(sample, function (bmp) {
            // a newer sample (or a dashboard close) supersedes a
            // paint that was still preparing when it was overtaken
            if (!bmp || seq !== ambientSeq || !ambientActive) return;
            paintAmbient(bmp);
        });
    }

    // put a prepared bitmap on the hidden layer, then crossfade to
    // it: the paint lands before the class flip in the same task, so
    // the fade never reveals an empty layer
    function paintAmbient(bmp) {
        var idx = 1 - ambientFront;
        var cv = ambientCanvases[idx];
        if (cv) {
            cv.width = bmp.width;
            cv.height = bmp.height;
            var ctx = cv.getContext('2d');
            if (ctx) ctx.drawImage(bmp, 0, 0);
        }
        ambientLayers[idx].classList.add('on');
        ambientLayers[ambientFront].classList.remove('on');
        ambientFront = idx;
    }

    function updateAmbient() {
        ambientRaf = 0;
        if (!ambientActive) return;
        setAmbient(pickAmbientSample());
    }

    // rAF-throttled immediate re-pick, used at open time and when
    // art lands; a no-op unless the dominant tile (or its art)
    // actually changed
    function scheduleAmbient() {
        if (!ambientActive || ambientRaf) return;
        ambientRaf = requestAnimationFrame(updateAmbient);
    }

    // scroll and resize do NOT re-pick per event or per frame: the
    // backdrop re-picks once, ~170ms after the scroll settles, so it
    // changes in deliberate steps instead of churning mid-gesture
    function scheduleAmbientSettle() {
        if (!ambientActive) return;
        clearTimeout(ambientSettleTimer);
        ambientSettleTimer = setTimeout(function () {
            ambientSettleTimer = 0;
            updateAmbient();
        }, 170);
    }

    function noteArtChanged() {
        if (!ambientActive) return;
        clearTimeout(ambientTimer);
        ambientTimer = setTimeout(scheduleAmbient, 120);
    }

    function ambientStart() {
        ambientActive = true;
        ambientKey = null; // force a fresh pick + crossfade on open
        scheduleAmbient();
        // the open-time rescan renders in stages; re-pick as it lands
        setTimeout(scheduleAmbient, 350);
        setTimeout(scheduleAmbient, 1000);
    }

    function ambientStop() {
        ambientActive = false;
        ambientSeq++; // drop any paint still preparing
        if (ambientRaf) { cancelAnimationFrame(ambientRaf); ambientRaf = 0; }
        clearTimeout(ambientTimer);
        clearTimeout(ambientSettleTimer);
        ambientSettleTimer = 0;
    }

    if (dashboardScrollEl) {
        dashboardScrollEl.addEventListener('scroll', scheduleAmbientSettle, { passive: true });
    }
    window.addEventListener('resize', scheduleAmbientSettle);

    if (ipc && ipc.on) {
        ipc.on('game-art-ready', function (e, msg) {
            if (!msg || !msg.key) return;
            delete artInFlight[msg.key];
            applyArt(msg.key, msg.artUrl || null);
        });
    }

    // ask the main process for every rendered game that is neither
    // cached nor already being resolved. Cache hits and fresh
    // negatives come back in the invoke result; downloads arrive one
    // by one as 'game-art-ready' events.
    async function resolvePendingArt() {
        if (!ipc || !pendingArt.length) return;
        var batch = pendingArt;
        pendingArt = [];
        var todo = batch.filter(function (d) {
            return !artCache[d.key] && !artInFlight[d.key];
        });
        if (!todo.length) return;
        todo.forEach(function (d) { artInFlight[d.key] = true; });
        try {
            var res = await ipc.invoke('get-game-art',
                todo.map(function (d) { return d.game; }));
            todo.forEach(function (d) {
                if (res && Object.prototype.hasOwnProperty.call(res, d.key)) {
                    delete artInFlight[d.key];
                    if (res[d.key]) applyArt(d.key, res[d.key]);
                }
            });
        } catch (e) {
            todo.forEach(function (d) { delete artInFlight[d.key]; });
        }
    }

    // styled cover that lives under the art and shows when art fails:
    // gradient in the console colours (or theme accent), big title, tag
    function styledCover(title, tag, c1, c2) {
        var cover = document.createElement('div');
        cover.className = 'box-cover-fallback';
        cover.style.background = 'linear-gradient(160deg,' + c1 + ',' + c2 + ')';
        var t = document.createElement('div');
        t.className = 'box-cover-title';
        t.textContent = title;
        var s = document.createElement('div');
        s.className = 'box-cover-tag';
        s.textContent = tag;
        cover.appendChild(t);
        cover.appendChild(s);
        return cover;
    }

    // a full 3d game box/case: cover art front, spine with the title,
    // top and side edges, dark back. opts: title, tag, c1, c2 (spine and
    // fallback colours), art (cached url), artKey (swap-in), delay
    function gameBox(opts) {
        var box = document.createElement('div');
        box.className = 'game-box';
        box.style.animationDelay = opts.delay || '0s';
        box.style.setProperty('--sp1', opts.c1);
        box.style.setProperty('--sp2', opts.c2);

        var back = document.createElement('div');
        back.className = 'box-face box-back';
        var spine = document.createElement('div');
        spine.className = 'box-face box-spine';
        var spineTitle = document.createElement('span');
        spineTitle.textContent = opts.title;
        spine.appendChild(spineTitle);
        var top = document.createElement('div');
        top.className = 'box-face box-top';
        var side = document.createElement('div');
        side.className = 'box-face box-side';
        var front = document.createElement('div');
        front.className = 'box-face box-front';
        front.appendChild(styledCover(opts.title, opts.tag, opts.c1, opts.c2));
        if (opts.art || opts.artKey) {
            var img = document.createElement('img');
            img.className = 'box-art';
            img.alt = opts.title;
            img.draggable = false;
            img.onerror = function () { img.style.display = 'none'; };
            if (opts.art) img.src = opts.art;
            else img.style.display = 'none';
            if (opts.artKey) trackArtImg(opts.artKey, img);
            front.appendChild(img);
        }
        box.appendChild(back);
        box.appendChild(spine);
        box.appendChild(top);
        box.appendChild(side);
        box.appendChild(front);
        return box;
    }

    // a full chunky cartridge: grip ridges, big label (boxart over a
    // styled title label), connector notch along the bottom edge
    function bigCart(group, game, colors, index) {
        var cart = document.createElement('div');
        cart.className = 'cart-big';
        cart.style.animationDelay = (index * -0.8) + 's';
        cart.style.setProperty('--c1', colors[0]);
        cart.style.setProperty('--c2', colors[1]);
        var grip = document.createElement('div');
        grip.className = 'cart-grip-big';
        var label = document.createElement('div');
        label.className = 'cart-label-big';
        var lt = document.createElement('div');
        lt.className = 'cart-label-title';
        lt.textContent = game.name;
        var lc = document.createElement('div');
        lc.className = 'cart-label-console';
        lc.textContent = group.console;
        label.appendChild(lt);
        label.appendChild(lc);
        var img = document.createElement('img');
        img.className = 'cart-label-art';
        img.alt = game.name;
        img.draggable = false;
        img.style.display = 'none';
        img.onerror = function () { img.style.display = 'none'; };
        label.appendChild(img);
        trackArtImg(artKeyRom(game), img);
        var notch = document.createElement('div');
        notch.className = 'cart-notch';
        var slot = document.createElement('div');
        slot.className = 'cart-notch-slot';
        notch.appendChild(slot);
        cart.appendChild(grip);
        cart.appendChild(label);
        cart.appendChild(notch);
        return cart;
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function isOpen() {
        return appLauncherEl.classList.contains('visible');
    }

    function closeDashboard() {
        if (typeof window.closeLauncher === 'function') window.closeLauncher();
    }

    /* ---------------- rendering ---------------- */

    function pathChips(container, paths, kind, autoText) {
        container.innerHTML = '';
        if (!paths || !paths.length) {
            if (autoText) {
                var note = document.createElement('span');
                note.className = 'dash-auto-note';
                note.textContent = autoText;
                note.title = autoText;
                container.appendChild(note);
            }
            return;
        }
        paths.forEach(function (p) {
            var chip = document.createElement('span');
            chip.className = 'dash-chip';
            chip.title = p;
            var label = document.createElement('span');
            label.className = 'dash-chip-path';
            label.textContent = p;
            var x = document.createElement('button');
            x.className = 'dash-chip-x';
            x.textContent = '×';
            x.title = 'unlink this folder';
            x.setAttribute('aria-label', 'unlink ' + p);
            x.addEventListener('click', function () { removeFolder(kind, p); });
            chip.appendChild(label);
            chip.appendChild(x);
            container.appendChild(chip);
        });
    }

    function renderPaths(res) {
        var cfg = res.config || {};
        pathChips(steamPathEl, cfg.steamPaths || [], 'steam',
            res.steam && res.steam.root ? 'auto-detected: ' + res.steam.root : '');
        pathChips(romsPathEl, cfg.romsPaths || [], 'roms', '');
    }

    // a steam game as a full 3d box: the whole capsule art on the front,
    // spine and edges, gentle sway that lifts and straightens on hover
    function steamBox(game, index) {
        var tile = document.createElement('div');
        tile.className = 'steam-tile dash-item';
        tile.tabIndex = 0;
        tile.setAttribute('role', 'button');
        tile.title = game.name;
        var glow = document.createElement('div');
        glow.className = 'box-glow';
        tile.appendChild(glow);
        var key = artKeySteam(game);
        pendingArt.push({
            key: key,
            game: { kind: 'steam', appid: game.appid, name: game.name }
        });
        tile.appendChild(gameBox({
            title: game.name,
            tag: 'steam',
            c1: 'var(--accent)',
            c2: 'var(--accent2)',
            art: artCache[key] || null,
            artKey: key,
            delay: (index * -0.9) + 's'
        }));
        var name = document.createElement('div');
        name.className = 'steam-name';
        name.textContent = game.name;
        tile.appendChild(name);
        tile.addEventListener('click', function () { launchSteam(game); });
        return tile;
    }

    function renderSteam(steam) {
        steamShelfEl.innerHTML = '';
        if (!steam || (!steam.root && !(steam.roots && steam.roots.length))) {
            steamShelfEl.innerHTML = '<div class="dash-empty">no steam library found — link your steam folder above</div>';
            return;
        }
        if (!steam.games.length) {
            steamShelfEl.innerHTML = '<div class="dash-empty">no installed steam games found</div>';
            return;
        }
        steam.games.forEach(function (g, i) { steamShelfEl.appendChild(steamBox(g, i)); });
    }

    function romItem(group, game, index) {
        var colors = CONSOLE_COLORS[group.key] || ['#8b5cf6', '#3b82f6'];
        var item = document.createElement('div');
        item.className = 'rom-item dash-item ' +
            (group.media === 'disc' ? 'rom-disc-item' : 'rom-cart-item');
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        item.title = game.name;
        var glow = document.createElement('div');
        glow.className = 'box-glow';
        item.appendChild(glow);
        var key = artKeyRom(game);
        pendingArt.push({
            key: key,
            game: {
                kind: 'rom',
                path: game.path,
                name: romBaseName(game.path),
                system: LIBRETRO_SYSTEMS[group.key] || ''
            }
        });
        if (group.media === 'disc') {
            // disc games get the full box treatment too, boxart from
            // the resolver over a styled cover underneath
            item.appendChild(gameBox({
                title: game.name,
                tag: group.console,
                c1: colors[0],
                c2: colors[1],
                art: artCache[key] || null,
                artKey: key,
                delay: (index * -0.9) + 's'
            }));
        } else {
            item.appendChild(bigCart(group, game, colors, index));
        }
        var name = document.createElement('div');
        name.className = 'rom-name';
        name.textContent = game.name;
        item.appendChild(name);
        item.addEventListener('click', function () { openRom(game.path); });
        return item;
    }

    function renderRoms(roms, config) {
        romSectionsEl.innerHTML = '';
        if (!config || !(config.romsPaths && config.romsPaths.length)) {
            romSectionsEl.innerHTML =
                '<section class="dash-section"><h2 class="dash-h">roms</h2>' +
                '<div class="dash-empty">link a roms folder above and your games show up here, sorted by console</div></section>';
            return;
        }
        if (!roms || !roms.groups.length) {
            romSectionsEl.innerHTML =
                '<section class="dash-section"><h2 class="dash-h">roms</h2>' +
                '<div class="dash-empty">no roms found in that folder yet</div></section>';
            return;
        }
        roms.groups.forEach(function (group) {
            var section = document.createElement('section');
            section.className = 'dash-section';
            var visible = group.games.filter(function (g) { return !isJunkRomPath(g.path); });
            var h = document.createElement('h2');
            h.className = 'dash-h';
            h.innerHTML = esc(group.console) + '<span class="dash-count">' + visible.length + '</span>';
            var shelf = document.createElement('div');
            shelf.className = 'dash-shelf';
            visible.forEach(function (g, i) { shelf.appendChild(romItem(group, g, i)); });
            section.appendChild(h);
            section.appendChild(shelf);
            romSectionsEl.appendChild(section);
        });
    }

    /* ---------------- browser play ----------------
       The totl games hosted on totl.us, featured above the local
       libraries. Static content, not a scan. Clicking opens the game
       in a new zinc tab — the browser version, inside the shell.
       This section, cod4 included, is the dashboard's
       browser-version entry; the steam tile for the same game
       launches steam instead.

       Cover art goes through the same resolver stack as every other
       tile (styled cover first, real art swaps over the face when
       the main process returns a cached file:// url). Each entry
       carries the art descriptor that maximises real hits:
       - cod4 reuses the steam descriptor (appid 7940), so it shares
         the steam tile's cache entry and pulls steam CDN art
       - sm64 online / diddy kong racing use libretro n64 boxart
         under their no-intro names (the libretro set keys dkr by
         "Diddy Kong Racing (USA) (En,Fr)"); dkr also keeps its
         page og:image as a later candidate
       - minecraft / skate / halo have no steam or libretro source,
         so their descriptors carry one explicit, verified direct
         art url each (microsoft store poster / wikimedia box art),
         still downloaded and cached by the resolver like any art */

    var BROWSER_PLAY = [
        { title: 'Super Mario 64 Online', url: 'https://totl.us/xrOS/verse/sm64coop/',
          game: { kind: 'rom', path: 'browser-play/super-mario-64.z64',
                  name: 'Super Mario 64 (USA)', system: 'Nintendo - Nintendo 64' } },
        { title: 'Diddy Kong Racing', url: 'https://totl.us/xrOS/verse/dkr/',
          game: { kind: 'rom', path: 'browser-play/diddy-kong-racing.z64',
                  name: 'Diddy Kong Racing (USA) (En,Fr)', system: 'Nintendo - Nintendo 64',
                  artUrls: ['https://akratch.github.io/totl-verse/assets/og.jpg'] } },
        { title: 'Minecraft', url: 'https://totl.us/xrOS/verse/minecraft/',
          game: { kind: 'rom', path: 'browser-play/minecraft', name: 'Minecraft',
                  artUrls: ['https://store-images.s-microsoft.com/image/apps.17382.13510798887677013.afcc99fc-bdcc-4b9c-8261-4b2cd93b8845.49beb011-7271-4f15-a78b-422c511871e4'] } },
        { title: 'Skate', url: 'https://totl.us/xrOS/verse/skate/',
          game: { kind: 'rom', path: 'browser-play/skate', name: 'Skate',
                  artUrls: ['https://upload.wikimedia.org/wikipedia/en/8/84/Skate-3-Boxart.jpg'] } },
        { title: 'Halo', url: 'https://totl.us/xrOS/verse/halo/',
          game: { kind: 'rom', path: 'browser-play/halo', name: 'Halo',
                  artUrls: ['https://upload.wikimedia.org/wikipedia/en/8/80/Halo_-_Combat_Evolved_%28XBox_version_-_box_art%29.jpg'] } },
        { title: 'Call of Duty 4', url: 'https://totl.us/xrOS/verse/cod4/',
          game: { kind: 'steam', appid: '7940', name: 'Call of Duty 4' } }
    ];

    // descriptors use the same key shapes as the library tiles
    function artKeyForDescriptor(d) {
        return d && d.kind === 'steam' ? artKeySteam(d) : artKeyRom(d);
    }

    // live browser-play art wiring: { key, game, img } per tile. the
    // tiles render once, but refresh() clears the art element map on
    // every dashboard open, so the queue function below re-registers
    // these imgs and re-queues their descriptors each refresh.
    var bpArtTiles = [];

    function browserPlayTile(entry, index) {
        var tile = document.createElement('div');
        tile.className = 'bp-tile dash-item';
        tile.tabIndex = 0;
        tile.setAttribute('role', 'button');
        tile.title = entry.title;
        tile.dataset.url = entry.url;
        var glow = document.createElement('div');
        glow.className = 'box-glow';
        tile.appendChild(glow);
        var key = artKeyForDescriptor(entry.game);
        tile.appendChild(gameBox({
            title: entry.title,
            tag: 'browser play',
            c1: 'var(--accent)',
            c2: 'var(--accent2)',
            art: artCache[key] || null,
            artKey: key,
            delay: (index * -0.9) + 's'
        }));
        var img = tile.querySelector('.box-art');
        if (img) bpArtTiles.push({ key: key, game: entry.game, img: img });
        var name = document.createElement('div');
        name.className = 'bp-name';
        name.textContent = entry.title;
        tile.appendChild(name);
        tile.addEventListener('click', function () {
            // browser games run one at a time: the shell decides
            // (fresh tab / focus the running game's tab / ask first
            // via its confirmation module) and closes the dashboard
            // itself whenever a launch happens
            if (typeof window.__zincLaunchBrowserGame === 'function') {
                window.__zincLaunchBrowserGame(entry.url, entry.title);
            } else if (typeof window.createNewTab === 'function') {
                window.createNewTab(entry.url);
                closeDashboard();
            }
        });
        return tile;
    }

    // re-register the browser-play art imgs (post artEls.clear()) and
    // queue their descriptors for this refresh pass; descriptors
    // already cached or in flight are filtered in resolvePendingArt
    function queueBrowserPlayArt() {
        bpArtTiles.forEach(function (t) {
            trackArtImg(t.key, t.img);
            pendingArt.push({ key: t.key, game: t.game });
        });
    }

    function renderBrowserPlay() {
        if (!browserPlayShelfEl) return;
        browserPlayShelfEl.innerHTML = '';
        bpArtTiles = [];
        BROWSER_PLAY.forEach(function (entry, i) {
            browserPlayShelfEl.appendChild(browserPlayTile(entry, i));
        });
    }

    // static section: render once, rescans never touch it
    renderBrowserPlay();

    /* ---------------- scanning ---------------- */

    async function refresh() {
        if (!ipc || scanning) return;
        scanning = true;
        artEls.clear(); // the render below rebuilds every tile
        pendingArt = [];
        try {
            var res = await ipc.invoke('library-scan');
            renderPaths(res);
            renderSteam(res.steam);
            renderRoms(res.roms, res.config);
            queueBrowserPlayArt();
        } catch (e) {
            steamShelfEl.innerHTML = '<div class="dash-empty">library scan failed</div>';
        }
        scanning = false;
        resolvePendingArt();
        scheduleAmbient();
    }

    // rescan every time the dashboard opens
    var wasOpen = false;
    new MutationObserver(function () {
        var open = isOpen();
        if (open && !wasOpen) { refresh(); ambientStart(); }
        if (!open && wasOpen) ambientStop();
        wasOpen = open;
    }).observe(appLauncherEl, { attributes: true, attributeFilter: ['class'] });

    /* ---------------- actions ---------------- */

    // every steam tile launches the steam version, cod4 (7940)
    // included. the browser version of cod4 lives on the browser
    // play section above, not on this tile.
    function launchSteam(game) {
        launchSteamApp(game.appid);
    }

    async function launchSteamApp(appid) {
        if (ipc) { try { await ipc.invoke('library-launch-steam', appid); } catch (e) {} }
        closeDashboard();
    }

    async function openRom(filePath) {
        if (ipc) { try { await ipc.invoke('library-open-rom', filePath); } catch (e) {} }
        closeDashboard();
    }

    async function pickFolder(kind) {
        if (!ipc) return;
        try {
            await ipc.invoke('library-pick-folder', kind);
            refresh();
        } catch (e) {}
    }

    async function removeFolder(kind, folderPath) {
        if (!ipc) return;
        try {
            await ipc.invoke('library-remove-folder', kind, folderPath);
            refresh();
        } catch (e) {}
    }

    var steamBtn = document.getElementById('btnSteamFolder');
    var romsBtn = document.getElementById('btnRomsFolder');
    var rescanBtn = document.getElementById('btnRescan');
    var closeBtn = document.getElementById('dashboardClose');
    if (steamBtn) steamBtn.addEventListener('click', function () { pickFolder('steam'); });
    if (romsBtn) romsBtn.addEventListener('click', function () { pickFolder('roms'); });
    if (rescanBtn) rescanBtn.addEventListener('click', refresh);
    if (closeBtn) closeBtn.addEventListener('click', closeDashboard);

    /* ---------------- keyboard / controller-ish nav ---------------- */

    document.addEventListener('keydown', function (e) {
        if (!isOpen()) return;
        var target = e.target;
        // enter / space activates a focused tile
        if ((e.key === 'Enter' || e.key === ' ') && target && target.closest) {
            var item = target.closest('.dash-item');
            if (item) {
                e.preventDefault();
                item.click();
                return;
            }
        }
        if (['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].indexOf(e.key) === -1) return;
        if (target && target.tagName === 'INPUT' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        var nodes = panelEl.querySelectorAll(
            '#dashboardClose, .dash-set-btn, .dash-chip-x, .bp-tile, .steam-tile, .rom-item, #launcherSearch');
        var focusables = [];
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].offsetParent !== null) focusables.push(nodes[i]);
        }
        if (!focusables.length) return;
        e.preventDefault();
        var idx = focusables.indexOf(document.activeElement);
        var forward = (e.key === 'ArrowRight' || e.key === 'ArrowDown');
        if (idx === -1) idx = forward ? -1 : 0;
        var next = forward
            ? (idx + 1) % focusables.length
            : (idx - 1 + focusables.length) % focusables.length;
        focusables[next].focus();
        if (focusables[next].scrollIntoView) {
            focusables[next].scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
    });
})();
