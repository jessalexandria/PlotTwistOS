'use strict';

/* plot-twist://totl/ serves the copy of totl.us/xrOS that ships
   with the app (src/local): the Plot Twist desktop, the xrOS
   window and the lifestyle wallet, with their assets, so the core
   runs from disk instead of the internet. The tree keeps the
   site's own paths (/xrOS/, /xrOS/home/, /xrOS/lifestyle-wallet/,
   /favicon.ico), and /xrOS-old/* maps onto the same copied files
   the way the server does, without a second copy on disk.

   Anything that was not copied (verse, games, apps, roms, the
   RetrOS art) still lives online: navigations redirect to
   https://totl.us so those pages keep their real origin, while
   subresource fetches (the rom list JSON, fonts, images) are
   proxied, because a cross-origin redirect without CORS headers
   would fail them. Core files always win over the online copy. */

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const LOCAL_ORIGIN = 'plot-twist://totl';
const ONLINE_ORIGIN = 'https://totl.us';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip'
};

function mimeType(file) {
  return MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/* Decode a url pathname into safe path segments, or null when it
   tries to climb out of the local tree. The URL parser already
   folds plain dot segments; this catches the encoded forms it
   leaves behind (%2f, %5c, %2e%2e after decoding). */
function safeSegments(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (e) {
    return null;
  }
  if (decoded.indexOf('\0') !== -1) return null;
  const segments = decoded.split(/[\\/]+/).filter(function (s) { return s.length && s !== '.'; });
  if (segments.some(function (s) { return s === '..'; })) return null;
  return segments;
}

/* Map url segments onto segments inside src/local, following the
   server's layout: /xrOS-old/home.html is the xrOS page itself and
   the rest of /xrOS-old/* is the same assets as /xrOS/*. */
function localSegments(segments) {
  if (segments[0] === 'xrOS-old') {
    if (segments.length === 1) return null; // redirect, handled by the caller
    if (segments.length === 2 && segments[1] === 'home.html') return ['xrOS', 'index.html'];
    return ['xrOS'].concat(segments.slice(1));
  }
  return segments;
}

async function statOrNull(file) {
  try {
    return await fs.promises.stat(file);
  } catch (e) {
    return null;
  }
}

/* Resolve a pathname to a file inside root. Returns one of:
   { file, stat }   a copied file (directories resolve to index.html)
   { redirect }     a same-origin path the caller should redirect to
   { forbidden }    a traversal attempt
   null             not copied; it still lives online */
async function resolveLocalPath(root, pathname) {
  const segments = safeSegments(pathname);
  if (!segments) return { forbidden: true };
  if (!segments.length) return { redirect: '/xrOS/' };
  if (segments.length === 1 && segments[0] === 'xrOS-old') return { redirect: '/xrOS/home/' };

  const mapped = localSegments(segments);
  if (!mapped) return { redirect: '/xrOS/home/' };
  const abs = path.join(root, ...mapped);
  if (abs !== root && abs.indexOf(root + path.sep) !== 0) return { forbidden: true };

  const st = await statOrNull(abs);
  if (!st) return null;
  if (st.isDirectory()) {
    // like the server: a directory url without its trailing slash
    // redirects first, so the page's relative assets resolve
    // inside it instead of beside it
    if (!pathname.endsWith('/')) return { redirect: pathname + '/' };
    const index = path.join(abs, 'index.html');
    const indexStat = await statOrNull(index);
    return indexStat && indexStat.isFile() ? { file: index, stat: indexStat } : null;
  }
  return st.isFile() ? { file: abs, stat: st } : null;
}

function fileResponse(request, file, stat) {
  const headers = {
    'content-type': mimeType(file),
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'accept-ranges': 'bytes'
  };
  const range = request.headers && request.headers.get && request.headers.get('range');
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : Math.max(0, stat.size - parseInt(m[2], 10));
    let end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      return new Response(null, {
        status: 416,
        headers: { 'content-range': 'bytes */' + stat.size }
      });
    }
    headers['content-range'] = 'bytes ' + start + '-' + end + '/' + stat.size;
    headers['content-length'] = String(end - start + 1);
    if (request.method === 'HEAD') return new Response(null, { status: 206, headers });
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: 206, headers });
  }
  headers['content-length'] = String(stat.size);
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers });
}

function isNavigation(request) {
  const headers = request.headers;
  if (!headers || !headers.get) return true;
  const mode = headers.get('sec-fetch-mode');
  const dest = headers.get('sec-fetch-dest');
  if (mode) return mode === 'navigate';
  if (dest) return dest === 'document' || dest === 'iframe' || dest === 'frame';
  // Electron does not pass Sec-Fetch headers to protocol handlers,
  // so fall back to Accept: navigations ask for html, while fetches,
  // fonts and images never do
  return (headers.get('accept') || '').indexOf('text/html') !== -1;
}

/* upstreamFetch is electron's net.fetch in the app; tests pass a
   stub. Without one, uncopied subresources redirect like the rest. */
function createLocalSiteHandler(root, upstreamFetch) {
  return async function localSiteHandler(request) {
    try {
      const u = new URL(request.url);
      if (u.host !== 'totl') return new Response('not found', { status: 404 });

      const resolved = await resolveLocalPath(root, u.pathname);
      if (resolved && resolved.forbidden) return new Response('forbidden', { status: 403 });
      if (resolved && resolved.redirect) {
        return new Response(null, {
          status: 302,
          headers: { location: LOCAL_ORIGIN + resolved.redirect + u.search }
        });
      }
      if (resolved && resolved.file) return fileResponse(request, resolved.file, resolved.stat);

      // not copied: it still lives on totl.us
      const online = ONLINE_ORIGIN + u.pathname + u.search;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 307, headers: { location: online } });
      }
      /* the dashboard stays on this origin instead of redirecting,
         so the file explorer can keep its app clicks inside its
         own inner window */
      const dashboard = u.pathname === '/dashboard' || u.pathname === '/dashboard/' || u.pathname === '/dashboard/index.html';
      if ((isNavigation(request) && !dashboard) || !upstreamFetch) {
        return new Response(null, { status: 302, headers: { location: online } });
      }
      const upstream = await upstreamFetch(online, {
        method: request.method,
        headers: {
          accept: (request.headers && request.headers.get('accept')) || '*/*',
          'user-agent': (request.headers && request.headers.get('user-agent')) || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      });
      const headers = new Headers(upstream.headers);
      headers.set('access-control-allow-origin', '*');
      headers.delete('content-encoding');
      headers.delete('content-length');
      headers.delete('x-frame-options');
      headers.delete('content-security-policy');
      if (dashboard && request.method === 'GET') {
        /* the dashboard tiles all say target=_blank, which electron
           turns into a whole new tab; without it they navigate the
           file explorer inner window they were clicked in */
        const html = (await upstream.text())
          .replace(/\s+target=("|')(?:_blank|_top)\1/gi, '')
          .replace('</head>', '<style id="ptDashPad">#container{ top:2.75vw !important; }</style></head>');
        return new Response(html, { status: upstream.status, headers });
      }
      return new Response(request.method === 'HEAD' ? null : upstream.body, {
        status: upstream.status,
        headers
      });
    } catch (e) {
      console.error('plot-twist local site handler failed:', e);
      return new Response(String((e && e.message) || e), { status: 500 });
    }
  };
}

module.exports = { createLocalSiteHandler, resolveLocalPath, safeSegments, mimeType, LOCAL_ORIGIN };
