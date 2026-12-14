// Game cover art resolver: turns "a game in the library" into a local
// art file the dashboard can render, with an on-disk cache db under
// userData (zinc-art/). Built on the same discipline as app-icons.js:
//
//   - downloads happen here, in the main process, never in the
//     renderer and never as data urls. the renderer only ever receives
//     a file:// url for a validated image file in the cache dir.
//   - resolution order per game: (1) positive cache hit, (2) remote
//     candidates in order (steam CDN capsule then header; libretro
//     boxart under the exact rom name, then the tag-stripped name),
//     (3) nothing: the dashboard keeps its styled fallback cover.
//   - a game whose candidates all fail gets a NEGATIVE index entry
//     with a 30 day ttl, so missing art is not re-fetched on every
//     dashboard open. after the ttl the game is retried once.
//   - downloads are capped (2MB), time out, and must carry real image
//     magic bytes (png / jpeg / gif / webp) before they are cached.
//   - the index is a small json written atomically (tmp + rename); a
//     corrupt index or a poisoned cache file is ignored and rebuilt,
//     never trusted.
//   - at most 3 downloads run at once; repeat requests for the same
//     game share one download.
//
// The module is electron-free: main.js passes the cache dir in. The
// fetch implementation and the remote base can be overridden (opts
// or the ZINC_ART_BASE env var) so tests can point resolution at a
// local fixture server and never touch the real network.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const STEAM_CDN = 'https://cdn.cloudflare.steamstatic.com';
const LIBRETRO_BASE = 'https://thumbnails.libretro.com';
const MAX_ART_BYTES = 2 * 1024 * 1024;
const NEGATIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Negative entries carry a candidate-generation stamp. A negative is
// only a verdict on the candidate urls that produced it: when the
// candidate scheme changes (e.g. the libretro system names were
// corrected from short names that always 404ed to the real
// thumbnails directory names), negatives written by the older scheme
// must not suppress retries for their full ttl. storeNegative stamps
// each negative with the current generation; loadIndex drops any
// negative stamped with a different (or no) generation, treating it
// as already expired. Bump this whenever candidate generation
// changes meaningfully; positives are never affected.
const NEGATIVE_GEN = 1;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_CONCURRENT = 3;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// file extension for a buffer carrying real image magic, else null
function imageExtFor(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length >= 6 && buf.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}

function isImageFile(file) {
  let fd = null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 4) return false;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(12);
    const n = fs.readSync(fd, buf, 0, 12, 0);
    return imageExtFor(buf.subarray(0, n)) !== null;
  } catch (e) {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} }
  }
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (e) { return -1; }
}

// "Game Name (USA) (Rev 1) [!]" -> "Game Name": libretro boxart uses
// no-intro names, which often drop the parenthesised / bracketed tags
// the rom filename carries.
function normalizeRomName(name) {
  let out = String(name || '');
  let prev;
  do {
    prev = out;
    out = out.replace(/\s*\([^()]*\)/g, '').replace(/\s*\[[^\[\]]*\]/g, '');
  } while (out !== prev);
  return out.replace(/\s+/g, ' ').trim();
}

// Defence in depth: a rom whose path carries a junk segment (any
// dot-prefixed segment, which includes "._" AppleDouble twins and
// hidden folders, or a known OS junk container like $RECYCLE.BIN)
// must never cost a network fetch, no matter which caller queued it.
// The scanner already excludes these; this guard makes the art queue
// safe even against a stale or foreign game list.
const ART_JUNK_DIRS = new Set(['$recycle.bin', 'recycler', 'system volume information',
  '__macosx', 'lost+found', 'recovery', '.appledouble', '.appledb', '.appledesktop']);
function isJunkGamePath(p) {
  const segs = String(p || '').split(/[\\/]+/).filter(Boolean);
  for (const s of segs) {
    if (s.startsWith('.')) return true;
    const n = s.toLowerCase();
    if (ART_JUNK_DIRS.has(n) || /^found\.\d{3}$/.test(n)) return true;
  }
  return false;
}

// A game descriptor: { kind: 'steam', appid, name } or
// { kind: 'rom', path, name, system } (system = libretro system name,
// name = the rom filename stem the boxart set is keyed by). Either
// kind may add artUrls / artUrl (explicit direct cover-art urls, see
// candidateUrls). The dashboard's browser-play tiles use rom
// descriptors with synthetic 'browser-play/...' paths: the path is
// only a cache key, nothing ever reads it from disk.
function artKey(game) {
  if (!game) return null;
  if (game.kind === 'steam' && game.appid) return 'steam:' + String(game.appid);
  if (game.kind === 'rom' && game.path) return 'rom:' + String(game.path);
  return null;
}

// Ordered remote candidates for a game (best first). Empty when the
// game carries nothing fetchable (a rom with no libretro system and
// no explicit art urls).
//
// A descriptor may also carry explicit direct art urls (game.artUrls,
// or a single game.artUrl): verified cover-art locations for games
// the standard sources cannot serve (the dashboard's browser-play
// tiles). They are appended AFTER the standard steam/libretro
// candidates, so a descriptor with both tries the canonical source
// first; a descriptor with only explicit urls resolves from those
// alone. Either way the winning download lands in the same on-disk
// cache and under the same negative-cache discipline as any other art.
function candidateUrls(game, base) {
  const root = base || '';
  if (!game) return [];
  const urls = [];
  if (game.kind === 'steam' && game.appid) {
    const b = (root || STEAM_CDN) + '/steam/apps/' + encodeURIComponent(String(game.appid));
    urls.push(b + '/library_600x900.jpg', b + '/header.jpg');
  } else if (game.kind === 'rom' && game.system && game.name) {
    const b = (root || LIBRETRO_BASE) + '/' + encodeURIComponent(game.system) + '/Named_Boxarts/';
    const names = [String(game.name)];
    const norm = normalizeRomName(game.name);
    if (norm && norm !== game.name) names.push(norm);
    for (const n of names) urls.push(b + encodeURIComponent(n) + '.png');
  }
  const explicit = Array.isArray(game.artUrls) ? game.artUrls : (game.artUrl ? [game.artUrl] : []);
  for (const u of explicit) {
    if (typeof u === 'string' && /^https?:\/\//i.test(u) && urls.indexOf(u) === -1) urls.push(u);
  }
  return urls;
}

// Default download: resolves { ok, status, buffer } and never throws.
async function defaultFetch(urlStr, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
  try {
    const res = await fetch(urlStr, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) return { ok: false, status: res.status };
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared && declared > MAX_ART_BYTES) return { ok: false, status: res.status, tooBig: true };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_ART_BYTES) return { ok: false, status: res.status, tooBig: true };
    return { ok: true, status: res.status, buffer: buf };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

function createArtService(opts) {
  opts = opts || {};
  const cacheDir = opts.cacheDir || null;
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : defaultFetch;
  const artBase = opts.artBase || process.env.ZINC_ART_BASE || null;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxConcurrent = Math.max(1, opts.maxConcurrent || DEFAULT_MAX_CONCURRENT);
  const negativeTtlMs = typeof opts.negativeTtlMs === 'number' ? opts.negativeTtlMs : NEGATIVE_TTL_MS;
  const log = typeof opts.log === 'function' ? opts.log : function (msg) { console.log(msg); };

  /* ---------------- cache index ----------------
     <cacheDir>/index.json: { v: 1, entries: { <game key>:
       { f: <filename>, s: <bytes>, a: <last use ms> }        positive
       { neg: 1, t: <when it failed, ms>, v: <generation> }   negative
     } }
     Negatives are honoured only while their generation stamp
     matches NEGATIVE_GEN (see above); older negatives are dropped
     on load so a candidate-scheme fix takes effect immediately
     instead of 30 days later.
     Loaded lazily; anything unreadable is treated as an empty index
     and rebuilt by later resolutions. */

  let index = null; // Map key -> entry

  function indexPath() { return path.join(cacheDir, 'index.json'); }

  function loadIndex() {
    if (index) return index;
    index = new Map();
    if (!cacheDir) return index;
    try {
      const raw = JSON.parse(fs.readFileSync(indexPath(), 'utf8'));
      const entries = raw && raw.entries;
      if (entries && typeof entries === 'object') {
        for (const k of Object.keys(entries)) {
          const e = entries[k];
          if (!e || typeof e !== 'object') continue;
          if (e.neg === 1 && typeof e.t === 'number' && e.v === NEGATIVE_GEN) {
            index.set(k, { neg: 1, t: e.t, v: e.v });
          }
          else if (typeof e.f === 'string' && typeof e.s === 'number') {
            index.set(k, { f: e.f, s: e.s, a: typeof e.a === 'number' ? e.a : 0 });
          }
        }
      }
    } catch (e) { /* corrupt or missing: start empty, rebuild on demand */ }
    return index;
  }

  function persistIndex() {
    if (!cacheDir || !index) return;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const obj = { v: 1, entries: {} };
      for (const [k, e] of index) obj.entries[k] = e;
      const tmp = indexPath() + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, indexPath());
    } catch (e) { /* cache is best-effort; a failed write only costs a re-fetch */ }
  }

  function dropEntry(key) {
    const idx = loadIndex();
    const e = idx.get(key);
    if (!e) return;
    idx.delete(key);
    if (e.f) { try { fs.unlinkSync(path.join(cacheDir, e.f)); } catch (err) {} }
    persistIndex();
  }

  function isNegativeFresh(key, now) {
    const e = loadIndex().get(key);
    return !!(e && e.neg === 1 && (now - e.t) < negativeTtlMs);
  }

  // Synchronous cache lookup: file url only when a positive entry's
  // file still validates (exists, size matches the index, real image
  // magic). Anything off: entry dropped, null returned.
  function cachedArtUrl(key) {
    if (!cacheDir || !key) return null;
    const idx = loadIndex();
    const e = idx.get(key);
    if (!e || e.neg === 1 || !e.f) return null;
    const file = path.join(cacheDir, e.f);
    if (fileSize(file) !== e.s || !isImageFile(file)) { dropEntry(key); return null; }
    e.a = Date.now();
    return pathToFileURL(file).href;
  }

  /* ---------------- resolution ---------------- */

  function storeArt(key, buffer, ext) {
    const name = crypto.createHash('sha1').update(key).digest('hex') + ext;
    fs.mkdirSync(cacheDir, { recursive: true });
    const dest = path.join(cacheDir, name);
    const tmp = dest + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, dest);
    const idx = loadIndex();
    const old = idx.get(key);
    if (old && old.f && old.f !== name) {
      try { fs.unlinkSync(path.join(cacheDir, old.f)); } catch (e) {}
    }
    idx.set(key, { f: name, s: buffer.length, a: Date.now() });
    persistIndex();
    return pathToFileURL(dest).href;
  }

  function storeNegative(key) {
    const idx = loadIndex();
    idx.set(key, { neg: 1, t: Date.now(), v: NEGATIVE_GEN });
    persistIndex();
  }

  // One resolution attempt. Never throws, never rejects: resolves a
  // file url on success, null when every candidate failed (recorded
  // as a negative entry) or when there is nothing to fetch.
  async function resolve(game, key) {
    const urls = candidateUrls(game, artBase);
    if (!urls.length) return null;
    for (const u of urls) {
      let res = null;
      try { res = await fetchImpl(u, timeoutMs); } catch (e) { res = null; }
      if (!res || !res.ok || !res.buffer) continue;
      if (res.buffer.length > MAX_ART_BYTES) {
        log('[zinc-art] oversized download (' + res.buffer.length + ' bytes) from ' + u + ' for ' + key);
        continue;
      }
      const ext = imageExtFor(res.buffer);
      if (!ext) {
        log('[zinc-art] not an image from ' + u + ' for ' + key);
        continue;
      }
      try {
        return storeArt(key, res.buffer, ext);
      } catch (e) {
        log('[zinc-art] could not cache art for ' + key + ': ' + String((e && e.message) || e));
        return null;
      }
    }
    storeNegative(key);
    log('[zinc-art] no art found for ' + key + ' (' + urls.length + ' candidate' +
      (urls.length === 1 ? '' : 's') + ' tried)');
    return null;
  }

  /* ---------------- queue (max concurrent, deduped) ---------------- */

  const queue = [];
  const inflight = new Map(); // key -> { game, cbs: [] }
  let active = 0;

  function pump() {
    while (active < maxConcurrent && queue.length) {
      const job = queue.shift();
      active++;
      resolve(job.game, job.key).then((artUrl) => {
        active--;
        inflight.delete(job.key);
        for (const cb of job.cbs) { try { cb(artUrl); } catch (e) {} }
        pump();
      }, () => { // resolve() never rejects; belt and braces
        active--;
        inflight.delete(job.key);
        for (const cb of job.cbs) { try { cb(null); } catch (e) {} }
        pump();
      });
    }
  }

  // Ask for a game's art. cb receives a file url or null, exactly
  // once, always asynchronously. Cache hits and fresh negatives
  // answer immediately; other misses queue a download; repeat
  // requests for the same game share it.
  function requestArt(game, cb) {
    if (typeof cb !== 'function') return;
    const key = artKey(game);
    if (!key || !cacheDir) { setImmediate(() => cb(null)); return; }
    if (game.kind === 'rom' && isJunkGamePath(game.path)) {
      log('[zinc-art] refusing junk path (no fetch): ' + game.path);
      setImmediate(() => cb(null));
      return;
    }
    const hit = cachedArtUrl(key);
    if (hit) { setImmediate(() => cb(hit)); return; }
    if (isNegativeFresh(key, Date.now())) { setImmediate(() => cb(null)); return; }
    const existing = inflight.get(key);
    if (existing) { existing.cbs.push(cb); return; }
    const job = { key, game, cbs: [cb] };
    inflight.set(key, job);
    queue.push(job);
    pump();
  }

  return {
    artKey,
    candidateUrls: (game) => candidateUrls(game, artBase),
    cachedArtUrl,
    isNegativeFresh,
    requestArt,
    // exposed for tests / diagnostics
    _limits: { MAX_ART_BYTES, NEGATIVE_TTL_MS }
  };
}

module.exports = { createArtService, artKey, candidateUrls, normalizeRomName, isJunkGamePath, MAX_ART_BYTES, NEGATIVE_TTL_MS };
