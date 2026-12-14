// App icon extraction for macOS, built after two crashes caused by the
// old in-process approach (Electron nativeImage / app.getFileIcon plus
// multi-megabyte data URLs sent to the renderer). This module replaces
// that path entirely:
//
//   - extraction runs OUT of process: qlmanage renders the bundle icon,
//     sips converts the bundle .icns as a fallback. every call is a
//     child process with a hard timeout, so a hang or garbage output
//     degrades to the placeholder tile for that one app and can never
//     throw into, or take down, the app.
//   - icons are FILES. the renderer only ever receives a file:// url
//     for a small png in the cache dir, never base64 / data urls.
//   - byte caps: a produced icon over 256KB gets exactly one downscale
//     attempt, then is rejected. the whole cache is capped at 32MB
//     with oldest-first eviction.
//   - cache writes are atomic (tmp file + rename) and the index is a
//     small metadata json; a corrupt index or a poisoned cache file is
//     ignored and rebuilt, never trusted.
//
// The module is electron-free: main.js passes the cache dir in. Tool
// locations can be overridden (opts.toolsDir or the ZINC_ICON_TOOLS env
// var pointing at a dir containing qlmanage / sips / plutil) so tests
// can substitute stub scripts on any platform. Extraction only runs on
// darwin, or when a tools dir override is present (the test hook).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');

const MAX_ICON_BYTES = 256 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_TOOL_TIMEOUT_MS = 6000;
const DEFAULT_MAX_CONCURRENT = 3;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPngFile(file) {
  let fd = null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 8) return false;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(8);
    if (fs.readSync(fd, buf, 0, 8, 0) !== 8) return false;
    return buf.equals(PNG_MAGIC);
  } catch (e) {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} }
  }
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (e) { return -1; }
}

function moveFile(src, dest) {
  try { fs.renameSync(src, dest); return; } catch (e) { /* cross-device */ }
  fs.copyFileSync(src, dest);
  try { fs.unlinkSync(src); } catch (e) {}
}

// run a tool, never reject: resolves { ok, code, stdout, timedOut }
function runTool(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = execFile(file, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      }, (err, stdout) => {
        if (!err) { resolve({ ok: true, code: 0, stdout: stdout || '' }); return; }
        const timedOut = !!(err.killed || err.code === 'ETIMEDOUT' ||
          (err.signal && err.signal !== 'SIGABRT'));
        resolve({
          ok: false,
          code: typeof err.code === 'number' ? err.code : -1,
          stdout: stdout || '',
          timedOut,
          error: String((err && err.message) || err)
        });
      });
    } catch (e) {
      resolve({ ok: false, code: -1, stdout: '', error: String((e && e.message) || e) });
    }
    if (child && child.on) child.on('error', () => {});
  });
}

function createIconService(opts) {
  opts = opts || {};
  const cacheDir = opts.cacheDir || null;
  const platform = opts.platform || process.platform;
  const toolTimeoutMs = opts.toolTimeoutMs || DEFAULT_TOOL_TIMEOUT_MS;
  const maxConcurrent = Math.max(1, opts.maxConcurrent || DEFAULT_MAX_CONCURRENT);
  const log = typeof opts.log === 'function' ? opts.log : function (msg) { console.log(msg); };

  const toolsDir = opts.toolsDir || process.env.ZINC_ICON_TOOLS || null;
  const tools = toolsDir
    ? {
        qlmanage: path.join(toolsDir, 'qlmanage'),
        sips: path.join(toolsDir, 'sips'),
        plutil: path.join(toolsDir, 'plutil')
      }
    : { qlmanage: '/usr/bin/qlmanage', sips: '/usr/bin/sips', plutil: '/usr/bin/plutil' };
  const toolOk = {};
  for (const k of Object.keys(tools)) {
    try { toolOk[k] = fs.statSync(tools[k]).isFile(); } catch (e) { toolOk[k] = false; }
  }
  // extraction runs on darwin; a tools-dir override (tests) also enables it
  const enabled = !!cacheDir && (platform === 'darwin' || !!toolsDir) &&
    (toolOk.qlmanage || toolOk.sips);

  /* ---------------- cache index ----------------
     <cacheDir>/index.json: { v: 1, entries: { <sha1(appPath)>:
       { f: <png filename>, m: <bundle mtimeMs>, s: <bytes>, a: <last use ms> } } }
     Loaded lazily; anything unreadable is treated as an empty index
     and rebuilt by later extractions. */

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
          if (e && typeof e.f === 'string' && typeof e.m === 'number' &&
              typeof e.s === 'number') {
            index.set(k, { f: e.f, m: e.m, s: e.s, a: typeof e.a === 'number' ? e.a : 0 });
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
    } catch (e) { /* cache is best-effort; a failed write only costs a re-extract */ }
  }

  function keyFor(appPath) {
    return crypto.createHash('sha1').update(String(appPath)).digest('hex');
  }

  function bundleMtime(appPath) {
    try { return fs.statSync(appPath).mtimeMs; } catch (e) { return 0; }
  }

  function dropEntry(key) {
    const idx = loadIndex();
    const e = idx.get(key);
    if (e) {
      idx.delete(key);
      try { fs.unlinkSync(path.join(cacheDir, e.f)); } catch (err) {}
      persistIndex();
    }
  }

  // Synchronous cache lookup: file url only when the entry matches the
  // bundle's current mtime and the cached file still validates (exists,
  // within the byte cap, real png magic). Anything off: entry dropped,
  // null returned, extraction will rebuild it.
  function cachedIconUrl(appPath) {
    if (!cacheDir || !appPath) return null;
    const idx = loadIndex();
    const key = keyFor(appPath);
    const e = idx.get(key);
    if (!e) return null;
    if (e.m !== bundleMtime(appPath) || e.s > MAX_ICON_BYTES) { dropEntry(key); return null; }
    const file = path.join(cacheDir, e.f);
    if (fileSize(file) !== e.s || !isPngFile(file)) { dropEntry(key); return null; }
    e.a = Date.now();
    return pathToFileURL(file).href;
  }

  function storeInCache(key, appPath, srcFile, mtime) {
    const dest = path.join(cacheDir, key + '.png');
    fs.mkdirSync(cacheDir, { recursive: true });
    moveFile(srcFile, dest);
    const size = fileSize(dest);
    const idx = loadIndex();
    idx.set(key, { f: key + '.png', m: mtime, s: size, a: Date.now() });
    // enforce the total cache cap, oldest first, never evicting the
    // entry just stored
    let total = 0;
    for (const e of idx.values()) total += e.s;
    if (total > MAX_CACHE_BYTES) {
      const sorted = Array.from(idx.entries()).sort((x, y) => x[1].a - y[1].a);
      for (const [k, e] of sorted) {
        if (total <= MAX_CACHE_BYTES) break;
        if (k === key) continue;
        idx.delete(k);
        total -= e.s;
        try { fs.unlinkSync(path.join(cacheDir, e.f)); } catch (err) {}
      }
    }
    persistIndex();
    return pathToFileURL(dest).href;
  }

  /* ---------------- extraction ---------------- */

  // Validate a produced png; if oversized, give it exactly one sips
  // downscale attempt. Returns the usable file path or null.
  async function acceptCandidate(file, tmpDir) {
    if (!isPngFile(file)) return null;
    let size = fileSize(file);
    if (size >= 0 && size <= MAX_ICON_BYTES) return file;
    if (!toolOk.sips) return null;
    const down = path.join(tmpDir, 'downscaled.png');
    const res = await runTool(tools.sips, ['-Z', '128', file, '--out', down], toolTimeoutMs);
    if (!res.ok || !isPngFile(down)) return null;
    size = fileSize(down);
    return (size >= 0 && size <= MAX_ICON_BYTES) ? down : null;
  }

  async function extractWithQlmanage(appPath, tmpDir) {
    const res = await runTool(tools.qlmanage,
      ['-t', '-s', '128', '-o', tmpDir, appPath], toolTimeoutMs);
    if (!res.ok) return { file: null, reason: res.timedOut ? 'qlmanage timed out' : 'qlmanage failed (code ' + res.code + ')' };
    let names = [];
    try { names = fs.readdirSync(tmpDir).filter(n => /\.png$/i.test(n)); } catch (e) {}
    if (!names.length) return { file: null, reason: 'qlmanage produced no png' };
    const good = await acceptCandidate(path.join(tmpDir, names[0]), tmpDir);
    return good
      ? { file: good, reason: '' }
      : { file: null, reason: 'qlmanage output was not a usable png within the size cap' };
  }

  async function iconNameFromPlist(plistPath) {
    if (toolOk.plutil) {
      const res = await runTool(tools.plutil,
        ['-extract', 'CFBundleIconFile', 'raw', '-o', '-', plistPath], toolTimeoutMs);
      if (res.ok) {
        const name = String(res.stdout || '').trim();
        if (name) return name;
      }
    }
    try {
      const xml = fs.readFileSync(plistPath, 'utf8');
      const m = xml.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/);
      if (m && m[1].trim()) return m[1].trim();
    } catch (e) {}
    return null;
  }

  async function extractWithSips(appPath, tmpDir) {
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    if (!fs.existsSync(plistPath)) return { file: null, reason: 'no Contents/Info.plist' };
    const iconName = await iconNameFromPlist(plistPath);
    if (!iconName) return { file: null, reason: 'no CFBundleIconFile in plist' };
    const candidates = [iconName];
    if (!/\.(icns|png)$/i.test(iconName)) candidates.push(iconName + '.icns');
    for (const cand of candidates) {
      const icns = path.join(appPath, 'Contents', 'Resources', cand);
      if (!fs.existsSync(icns)) continue;
      const out = path.join(tmpDir, 'sips-converted.png');
      const res = await runTool(tools.sips,
        ['-s', 'format', 'png', icns, '--out', out], toolTimeoutMs);
      if (!res.ok) {
        return { file: null, reason: res.timedOut ? 'sips timed out' : 'sips convert failed (code ' + res.code + ')' };
      }
      const good = await acceptCandidate(out, tmpDir);
      return good
        ? { file: good, reason: '' }
        : { file: null, reason: 'sips output was not a usable png within the size cap' };
    }
    return { file: null, reason: 'icon resource ' + iconName + ' not found in bundle' };
  }

  // One extraction attempt. Never throws, never rejects: resolves a
  // file url on success, null on any failure.
  async function extract(appPath, mtime) {
    const key = keyFor(appPath);
    let tmpDir = null;
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zinc-icon-'));
      let got = { file: null, reason: 'no extractor available' };
      if (toolOk.qlmanage) got = await extractWithQlmanage(appPath, tmpDir);
      if (!got.file && toolOk.sips) {
        const viaSips = await extractWithSips(appPath, tmpDir);
        if (viaSips.file) got = viaSips;
        else if (got.reason) got = { file: null, reason: got.reason + '; ' + viaSips.reason };
      }
      if (!got.file) {
        log('[zinc-icons] no icon for ' + appPath + ': ' + got.reason);
        return null;
      }
      return storeInCache(key, appPath, got.file, mtime);
    } catch (e) {
      try { log('[zinc-icons] no icon for ' + appPath + ': ' + String((e && e.message) || e)); } catch (err) {}
      return null;
    } finally {
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} }
    }
  }

  /* ---------------- queue (max concurrent, deduped) ---------------- */

  const queue = [];
  const inflight = new Map(); // appPath -> { cbs: [] }
  let active = 0;

  function pump() {
    while (active < maxConcurrent && queue.length) {
      const job = queue.shift();
      active++;
      extract(job.appPath, job.mtime).then((iconUrl) => {
        active--;
        inflight.delete(job.appPath);
        for (const cb of job.cbs) { try { cb(iconUrl); } catch (e) {} }
        pump();
      }, () => { // extract() never rejects; belt and braces
        active--;
        inflight.delete(job.appPath);
        for (const cb of job.cbs) { try { cb(null); } catch (e) {} }
        pump();
      });
    }
  }

  // Ask for an app's icon. cb receives a file url or null, exactly
  // once, always asynchronously. Cache hits answer immediately; misses
  // queue an extraction; repeat requests for the same app share it.
  function requestIcon(appPath, cb) {
    if (typeof cb !== 'function') return;
    if (!appPath) { setImmediate(() => cb(null)); return; }
    const hit = cachedIconUrl(appPath);
    if (hit) { setImmediate(() => cb(hit)); return; }
    if (!enabled) { setImmediate(() => cb(null)); return; }
    const existing = inflight.get(appPath);
    if (existing) { existing.cbs.push(cb); return; }
    const job = { appPath, mtime: bundleMtime(appPath), cbs: [cb] };
    inflight.set(appPath, job);
    queue.push(job);
    pump();
  }

  return {
    enabled,
    tools,
    cachedIconUrl,
    requestIcon,
    // exposed for tests / diagnostics
    _limits: { MAX_ICON_BYTES, MAX_CACHE_BYTES }
  };
}

module.exports = { createIconService, MAX_ICON_BYTES, MAX_CACHE_BYTES };
