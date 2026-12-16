// Library scanner: steam games + rom library for the zinc dashboard.
// Read-only, async fs, no dependencies. All functions fail soft (empty
// results instead of throwing) so a missing library never breaks the UI.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

/* ============================== steam ============================== */

function defaultSteamRoots() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'Steam')];
  }
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files (x86)\\Steam',
      'C:\\Program Files\\Steam'
    ];
  }
  return [
    path.join(home, '.steam', 'steam'),
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'root')
  ];
}

async function isDir(p) {
  try { return (await fsp.stat(p)).isDirectory(); } catch (e) { return false; }
}

// Every user-linked root that exists, in order. When none are linked (or
// none of them exist), fall back to the first platform default that does.
async function resolveSteamRoots(configured) {
  const wanted = Array.isArray(configured) ? configured : (configured ? [configured] : []);
  const roots = [];
  for (const c of wanted) {
    if (c && await isDir(c) && !roots.includes(c)) roots.push(c);
  }
  if (!roots.length) {
    for (const d of defaultSteamRoots()) {
      if (await isDir(d)) { roots.push(d); break; }
    }
  }
  return roots;
}

// First existing root wins: the user-set folder, then platform defaults.
async function resolveSteamRoot(configured) {
  const roots = await resolveSteamRoots(configured);
  return roots.length ? roots[0] : null;
}

function unescapeVdf(s) {
  return s.replace(/\\\\/g, '\\');
}

// Returns every library root (the steam install itself + libraryfolders.vdf).
async function steamLibraryPaths(steamRoot) {
  const libs = [steamRoot];
  const vdfPath = path.join(steamRoot, 'steamapps', 'libraryfolders.vdf');
  try {
    const vdf = await fsp.readFile(vdfPath, 'utf8');
    // modern format: "path"  "D:\\SteamLibrary"
    let m;
    const pathRe = /"path"\s*"([^"]+)"/g;
    while ((m = pathRe.exec(vdf)) !== null) libs.push(unescapeVdf(m[1]));
    // legacy format: "1"  "D:\\SteamLibrary"
    const legacyRe = /"\d+"\s*"([^"]+)"/g;
    while ((m = legacyRe.exec(vdf)) !== null) {
      const v = unescapeVdf(m[1]);
      if (v.indexOf('\\') !== -1 || v.indexOf('/') !== -1 || v.indexOf(':') !== -1) libs.push(v);
    }
  } catch (e) { /* no libraryfolders.vdf: just the main root */ }
  const seen = new Set();
  const out = [];
  for (const l of libs) {
    const key = l.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(l); }
  }
  return out;
}

function acfField(text, key) {
  const m = text.match(new RegExp('"' + key + '"\\s*"([^"]*)"'));
  return m ? m[1] : '';
}

// configured may be a single root string or a list of linked roots
// (multiple steam installs / external drives). Every root is scanned with
// its own libraryfolders.vdf; results merge, deduped by appid.
async function scanSteamGames(configured) {
  const roots = await resolveSteamRoots(configured);
  if (!roots.length) return { root: null, roots: [], games: [] };
  const byId = new Map();
  for (const root of roots) {
    const libs = await steamLibraryPaths(root);
    for (const lib of libs) {
      const appsDir = path.join(lib, 'steamapps');
      let entries;
      try { entries = await fsp.readdir(appsDir); } catch (e) { continue; }
      const manifests = entries.filter(f => /^appmanifest_\d+\.acf$/i.test(f));
      for (const file of manifests) {
        try {
          const text = await fsp.readFile(path.join(appsDir, file), 'utf8');
          const appid = acfField(text, 'appid');
          const name = acfField(text, 'name');
          if (!appid || !name) continue;
          if (appid === '228980') continue; // Steamworks Common Redistributables
          if (byId.has(appid)) continue;
          byId.set(appid, {
            appid,
            name,
            installdir: acfField(text, 'installdir'),
            library: lib
          });
        } catch (e) { /* unreadable manifest: skip */ }
      }
    }
  }
  const games = Array.from(byId.values());
  games.sort((a, b) => a.name.localeCompare(b.name));
  return { root: roots[0], roots, games };
}

/* ============================== roms ============================== */

// key: [label, media] — media is 'cartridge' or 'disc' (drives the 3d shelf)
const CONSOLES = {
  n64:     { label: 'Nintendo 64',       media: 'cartridge' },
  snes:    { label: 'Super Nintendo',    media: 'cartridge' },
  nes:     { label: 'Nintendo',          media: 'cartridge' },
  gb:      { label: 'Game Boy',          media: 'cartridge' },
  gbc:     { label: 'Game Boy Color',    media: 'cartridge' },
  gba:     { label: 'Game Boy Advance',  media: 'cartridge' },
  genesis: { label: 'Sega Genesis',      media: 'cartridge' },
  sms:     { label: 'Sega Master System', media: 'cartridge' },
  gg:      { label: 'Game Gear',         media: 'cartridge' },
  psx:     { label: 'PlayStation',       media: 'disc' },
  ps2:     { label: 'PlayStation 2',     media: 'disc' },
  gamecube:{ label: 'GameCube',          media: 'disc' },
  xbox:    { label: 'Xbox',              media: 'disc' },
  dreamcast:{ label: 'Dreamcast',        media: 'disc' },
  saturn:  { label: 'Sega Saturn',       media: 'disc' },
  psp:     { label: 'PSP',               media: 'disc' },
  wii:     { label: 'Wii',               media: 'disc' },
  switch:  { label: 'Switch',            media: 'cartridge' },
  nds:     { label: 'Nintendo DS',       media: 'cartridge' },
  '3ds':   { label: 'Nintendo 3DS',      media: 'cartridge' },
  arcade:  { label: 'Arcade',            media: 'cartridge' }
};

const CONSOLE_ORDER = ['n64', 'snes', 'nes', 'gb', 'gbc', 'gba', 'nds', '3ds', 'genesis', 'sms', 'gg',
  'psx', 'ps2', 'psp', 'gamecube', 'wii', 'switch', 'xbox', 'dreamcast', 'saturn', 'arcade'];

const EXT_CONSOLE = {
  z64: 'n64', n64: 'n64', v64: 'n64',
  smc: 'snes', sfc: 'snes',
  nes: 'nes',
  gb: 'gb', gbc: 'gbc', gba: 'gba',
  // NOTE: no 'md' here. Mega Drive dumps also ship as .md, but .md is
  // markdown first: with 'md' in this table every README.md in a rom
  // folder listed as a game (reproduced: 27 readmes for 1 real rom).
  // Genesis is covered by gen / smd / bin below.
  gen: 'genesis', smd: 'genesis', sms: 'sms', gg: 'gg',
  // disc images: folder hint wins, these are just fallbacks
  iso: 'ps2', cso: 'psx', chd: 'psx', bin: 'psx', cue: 'psx'
};

// Folder-name hints, matched against path segments (lowercased, alnum only).
const FOLDER_HINTS = {
  n64: 'n64', nintendo64: 'n64',
  snes: 'snes', supernintendo: 'snes', sfc: 'snes',
  nes: 'nes', nintendo: 'nes', famicom: 'nes',
  gb: 'gb', gameboy: 'gb',
  gbc: 'gbc', gameboycolor: 'gbc',
  gba: 'gba', gameboyadvance: 'gba',
  genesis: 'genesis', megadrive: 'genesis', md: 'genesis',
  mastersystem: 'sms', sms: 'sms',
  gamegear: 'gg', gg: 'gg',
  psx: 'psx', ps1: 'psx', playstation: 'psx', psone: 'psx',
  ps2: 'ps2', playstation2: 'ps2',
  gamecube: 'gamecube', gc: 'gamecube', ngc: 'gamecube', gamecubegames: 'gamecube',
  xbox: 'xbox',
  dreamcast: 'dreamcast', dc: 'dreamcast',
  saturn: 'saturn', segasaturn: 'saturn',
  psp: 'psp',
  wii: 'wii',
  switch: 'switch', nintendoswitch: 'switch',
  nds: 'nds', ds: 'nds', nintendods: 'nds',
  nintendo3ds: '3ds',
  mame: 'arcade', arcade: 'arcade'
};

// Top-level subfolder aliases: for each linked roms root, the FIRST folder
// under the root decides the console for everything beneath it, at any
// depth (roms/n64/anything/game.z64 is Nintendo 64). Matched against the
// folder name lowercased with punctuation stripped, both as-is (spaces
// kept) and squashed (spaces removed).
const CONSOLE_FOLDER_ALIASES = {
  n64: 'n64', 'nintendo 64': 'n64', nintendo64: 'n64',
  ps1: 'psx', psx: 'psx', ps: 'psx', psone: 'psx', 'ps one': 'psx', playstation: 'psx',
  ps2: 'ps2', 'playstation 2': 'ps2', playstation2: 'ps2',
  snes: 'snes', 'super nintendo': 'snes', supernintendo: 'snes',
  nes: 'nes', nintendo: 'nes',
  gb: 'gb', gameboy: 'gb', 'game boy': 'gb',
  gbc: 'gbc', 'game boy color': 'gbc', gameboycolor: 'gbc', 'gameboy colour': 'gbc',
  gba: 'gba', 'gameboy advance': 'gba', 'game boy advance': 'gba',
  genesis: 'genesis', megadrive: 'genesis', 'mega drive': 'genesis', md: 'genesis',
  saturn: 'saturn',
  dreamcast: 'dreamcast', dc: 'dreamcast',
  gamecube: 'gamecube', gc: 'gamecube', gcn: 'gamecube',
  wii: 'wii',
  switch: 'switch', 'nintendo switch': 'switch', nintendoswitch: 'switch',
  psp: 'psp',
  mame: 'arcade', arcade: 'arcade',
  mastersystem: 'sms', 'master system': 'sms', sms: 'sms',
  nds: 'nds', ds: 'nds', 'nintendo ds': 'nds', nintendods: 'nds',
  '3ds': '3ds', 'nintendo 3ds': '3ds', nintendo3ds: '3ds'
};

function consoleFromTopFolder(name) {
  if (!name) return null;
  const key = String(name).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (CONSOLE_FOLDER_ALIASES[key]) return CONSOLE_FOLDER_ALIASES[key];
  const squashed = key.replace(/ /g, '');
  return CONSOLE_FOLDER_ALIASES[squashed] || null;
}

// THE game-file allowlist: the one and only extension gate, used by
// BOTH scan paths (folder-decides-console and extension fallback) so
// they can never diverge. A file becomes a game only if its extension
// is in this set. Everything else — readmes and sidecars (txt md nfo
// pdf jpg jpeg png gif ini cfg json xml log dat sav srm), packages
// (pkg), anything unlisted — never lists, by construction.
// Contents: every extension in EXT_CONSOLE above, plus the image/rom
// formats of the consoles the extension table cannot tell apart
// (gamecube and wii images, ds/3ds/switch dumps, psp packages, arcade
// zip sets, gamecube/wii homebrew executables).
const GAME_EXTS = new Set(Object.keys(EXT_CONSOLE).concat([
  'rvz', 'wbfs', 'wia', 'gcz', 'gdi', 'cdi', 'mdf', 'pbp',
  'nds', '3ds', 'cci', 'cia', 'xci', 'nsp', 'wad', 'zip', '7z',
  'elf', 'dol'
]));

function consoleFromFolder(dirPath) {
  const parts = dirPath.split(path.sep).filter(Boolean);
  // nearest folders first: immediate parent, then grandparent
  for (let i = parts.length - 1; i >= 0 && i >= parts.length - 2; i--) {
    const key = parts[i].toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
    if (FOLDER_HINTS[key]) return FOLDER_HINTS[key];
    const squashed = key.replace(/ /g, '');
    if (FOLDER_HINTS[squashed]) return FOLDER_HINTS[squashed];
  }
  return null;
}

function prettyRomName(file) {
  return file
    .replace(/\.[^.]+$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Junk that must never appear in the rom list, by exact (lowercased)
// name: macOS Finder metadata and the Windows shell equivalents.
// The dot-prefix rule in the walk already catches .DS_Store; these
// are named explicitly so the exclusion is structural, not a side
// effect of the extension tables.
const ROM_JUNK_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'ehthumbs.db', 'ehthumbs_vista.db']);

// Non-dot OS junk containers: folders Finder/explorer never surface as
// user content but a recursive walk happily descends into. The
// $RECYCLE.BIN case is reproduced, not hypothetical: a deleted
// "$RABC123.z64" inside it listed as a Nintendo 64 game and queued
// cover-art fetches. Matched lowercased, at any depth.
const ROM_JUNK_DIRS = new Set(['$recycle.bin', 'recycler', 'system volume information',
  '__macosx', 'lost+found', 'recovery', '.appledouble', '.appledb', '.appledesktop']);
const ROM_JUNK_DIR_RE = /^found\.\d{3}$/; // chkdsk FOUND.000, FOUND.001, ...

function isJunkDirName(name) {
  const n = String(name).toLowerCase();
  return ROM_JUNK_DIRS.has(n) || ROM_JUNK_DIR_RE.test(n);
}

// Structural guard: true when ANY segment of a path is dot-prefixed
// (which includes "._" AppleDouble names and hidden folders) or is a
// known junk container. Applied to scan results at the module boundary
// so junk cannot leave the scanner even if a future walk change or a
// different caller lets it through.
function hasJunkSegment(p) {
  const segs = String(p || '').split(/[\\/]+/).filter(Boolean);
  for (const s of segs) {
    if (s.startsWith('.')) return true;
    if (isJunkDirName(s)) return true;
  }
  return false;
}

async function scanRomsRoot(romsRoot) {
  if (!romsRoot || !(await isDir(romsRoot))) return { root: romsRoot || null, groups: [] };
  const byConsole = new Map();
  let visited = 0;
  const MAX_FILES = 20000;

  async function walk(dir, relSegs) {
    if (visited > MAX_FILES) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    // stems that have a .cue sheet: their .bin is the same game, listed once
    const cueStems = new Set();
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isFile() && /\.cue$/i.test(e.name)) cueStems.add(e.name.replace(/\.[^.]+$/, '').toLowerCase());
    }
    // the top-level subfolder under the root decides the console for the
    // whole subtree; files directly in the root have no top folder
    const topConsole = relSegs.length ? consoleFromTopFolder(relSegs[0]) : null;
    for (const e of entries) {
      if (visited > MAX_FILES) return;
      // junk never appears in the rom list, at any depth:
      // - any file or folder whose name starts with "." (dotfiles,
      //   .DS_Store, hidden volume folders like .Trashes,
      //   .Spotlight-V100, .fseventsd, .git)
      // - macOS AppleDouble shadow files ("._" + the real file's
      //   name), the invisible twin macOS writes next to every file
      //   on non-Mac volumes; covered by the dot rule, called out
      //   because they carry real rom extensions and would
      //   otherwise list as duplicate games
      // - the named OS junk files (.DS_Store / Thumbs.db /
      //   desktop.ini), excluded by name via ROM_JUNK_FILES
      if (e.name.startsWith('.')) continue;
      if (e.isFile() && ROM_JUNK_FILES.has(e.name.toLowerCase())) continue;
      if (e.isDirectory() && isJunkDirName(e.name)) continue; // $RECYCLE.BIN & friends
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, relSegs.concat(e.name));
      } else if (e.isFile()) {
        visited++;
        const ext = (e.name.split('.').pop() || '').toLowerCase();
        // one gate for both paths: only allowlisted game/rom/disc
        // extensions are ever listed. readmes, info files, images,
        // documents and save/data sidecars sitting in a rom folder
        // are not games, whichever path the file arrives by.
        if (!GAME_EXTS.has(ext)) continue;
        let consoleKey;
        if (topConsole) {
          // folder wins: the extension does not get a say about the console
          consoleKey = topConsole;
        } else {
          consoleKey = consoleFromFolder(dir) || EXT_CONSOLE[ext];
          if (!consoleKey) continue;
        }
        if (ext === 'bin' && cueStems.has(e.name.replace(/\.[^.]+$/, '').toLowerCase())) continue;
        if (!byConsole.has(consoleKey)) byConsole.set(consoleKey, []);
        byConsole.get(consoleKey).push({ name: prettyRomName(e.name), path: full });
      }
    }
  }

  await walk(romsRoot, []);

  const groups = [];
  for (const key of CONSOLE_ORDER) {
    if (!byConsole.has(key)) continue;
    // module-boundary guarantee: no game with a junk path segment
    // (dot-prefixed, "._" twin, junk container) ever leaves the scanner
    const games = byConsole.get(key).filter(g => !hasJunkSegment(g.path));
    games.sort((a, b) => a.name.localeCompare(b.name));
    groups.push({
      key,
      console: CONSOLES[key].label,
      media: CONSOLES[key].media,
      games
    });
  }
  return { root: romsRoot, groups };
}

// configured may be one roms folder or a list of them; groups merge by
// console, games deduped by path.
async function scanRoms(configured) {
  const roots = Array.isArray(configured) ? configured : (configured ? [configured] : []);
  const byKey = new Map();
  const usedRoots = [];
  for (const r of roots) {
    const res = await scanRomsRoot(r);
    if (!res.root) continue;
    usedRoots.push(res.root);
    for (const g of res.groups) {
      if (!byKey.has(g.key)) byKey.set(g.key, new Map());
      const byPath = byKey.get(g.key);
      for (const game of g.games) {
        if (!byPath.has(game.path)) byPath.set(game.path, game);
      }
    }
  }
  const groups = [];
  for (const key of CONSOLE_ORDER) {
    if (!byKey.has(key)) continue;
    const games = Array.from(byKey.get(key).values());
    games.sort((a, b) => a.name.localeCompare(b.name));
    groups.push({ key, console: CONSOLES[key].label, media: CONSOLES[key].media, games });
  }
  return { root: usedRoots.length ? usedRoots[0] : null, roots: usedRoots, groups };
}

/* ============================== xbox ============================== */

function defaultXboxRoots() {
  if (process.platform !== 'win32') return [];
  const roots = [];
  for (let c = 67; c <= 90; c++) roots.push(String.fromCharCode(c) + ':\\XboxGames');
  return roots;
}

function xmlAttr(text, name) {
  const m = text.match(new RegExp(name + '\\s*=\\s*"([^"]+)"', 'i'));
  return m ? m[1] : '';
}

async function xboxArt(dir, configText) {
  const wanted = ['Square150x150Logo', 'SplashScreenImage', 'StoreLogo', 'Square44x44Logo']
    .map(k => xmlAttr(configText, k)).filter(Boolean);
  const candidates = [];
  for (const w of wanted) {
    candidates.push(path.join(dir, w.replace(/\\/g, '/')));
    candidates.push(path.join(dir, 'Content', w.replace(/\\/g, '/')));
  }
  for (const base of [dir, path.join(dir, 'Content')]) {
    try {
      for (const f of await fsp.readdir(base)) {
        if (/^(square150|store)?logo.*\.(png|jpe?g)$/i.test(f)) candidates.push(path.join(base, f));
      }
    } catch (e) {}
  }
  for (const file of candidates) {
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > 1500000) continue;
      const ext = path.extname(file).toLowerCase();
      if (!['.png', '.jpg', '.jpeg'].includes(ext)) continue;
      return 'data:' + (ext === '.png' ? 'image/png' : 'image/jpeg') + ';base64,' +
        (await fsp.readFile(file)).toString('base64');
    } catch (e) {}
  }
  return '';
}

/* The xbox pc library: an XboxGames folder (found on any drive on
   windows, or the folder the user picks), one folder per game, with
   the real name and cover art from its MicrosoftGame.config. */
async function scanXboxGames(configured) {
  let roots = [];
  for (const c of (Array.isArray(configured) ? configured : [])) {
    if (c && await isDir(c)) roots.push(c);
  }
  if (!roots.length) {
    for (const d of defaultXboxRoots()) if (await isDir(d)) roots.push(d);
  }
  const games = [];
  const seen = new Set();
  for (let root of roots) {
    if (await isDir(path.join(root, 'XboxGames'))) root = path.join(root, 'XboxGames');
    let entries = [];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || /^(game save|gamingroot)$/i.test(e.name)) continue;
      const dir = path.join(root, e.name);
      let config = '';
      for (const f of ['Content/MicrosoftGame.config', 'MicrosoftGame.config',
                       'Content/AppxManifest.xml', 'AppxManifest.xml']) {
        try { config = await fsp.readFile(path.join(dir, f), 'utf8'); break; } catch (err) {}
      }
      let name = xmlAttr(config, 'DefaultDisplayName') || xmlAttr(config, 'DisplayName') || e.name;
      if (/^ms-resource:/i.test(name)) name = e.name;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      games.push({ name, art: await xboxArt(dir, config) });
    }
  }
  games.sort((a, b) => a.name.localeCompare(b.name));
  return { roots, games };
}

/* ============================== config ============================== */

// Normalizes any saved library config to the current shape:
// { steamPaths: [...], romsPaths: [...] }. Legacy single-folder values
// (steamPath / romsPath strings) migrate into the lists.
function normalizeLibraryConfig(cfg) {
  cfg = cfg || {};
  const steamPaths = [];
  const romsPaths = [];
  const xboxPaths = [];
  const add = (list, v) => {
    if (typeof v === 'string' && v.trim() && !list.includes(v)) list.push(v);
  };
  if (Array.isArray(cfg.steamPaths)) cfg.steamPaths.forEach(v => add(steamPaths, v));
  add(steamPaths, cfg.steamPath);
  if (Array.isArray(cfg.romsPaths)) cfg.romsPaths.forEach(v => add(romsPaths, v));
  add(romsPaths, cfg.romsPath);
  if (Array.isArray(cfg.xboxPaths)) cfg.xboxPaths.forEach(v => add(xboxPaths, v));
  return { steamPaths, romsPaths, xboxPaths, steamConnected: !!cfg.steamConnected, xboxConnected: !!cfg.xboxConnected };
}

/* ============================== cod4 ============================== */
// The cod4 verse page copies a steam install into OPFS with its own
// installer (kisakcod-sp.js in the page). These are ports of that
// installer's file classification (its A()) and OPFS path normalization
// (its U()), so a zinc-side seed lands every file exactly where the page
// expects it, with the same inclusions/exclusions as a default copy:
// required files + audio + all maps in, executables/junk dirs and the
// (default-off) video files out.

const COD4_SKIP_EXT = /\.(exe|dll|pdb|so|dylib|lib|exp|ilk|log|dmp|tmp)$/i;
const COD4_SKIP_DIR = /^(miles|pb|bin|docs|directx|__macosx|\.git|redist)$/i;
const COD4_VIDEO_EXT = /\.(bik|bink|avi|ivf)$/i;
const COD4_AUDIO_EXT = /\.(mp3|wav|flac|ogg|wma)$/i;
const COD4_REQUIRED_ZONE = ['code_post_gfx', 'code_post_gfx_mp', 'code_pre_gfx',
  'code_pre_gfx_mp', 'common', 'common_mp', 'ui', 'ui_mp',
  'localized_code_post_gfx', 'localized_code_post_gfx_mp',
  'localized_common', 'localized_common_mp'];
const COD4_CAMPAIGN_MAPS = ['killhouse', 'cargoship', 'coup', 'blackout',
  'bog_a', 'bog_b', 'hunted', 'aftermath', 'airplane', 'village_assault',
  'scoutsniper', 'sniperescape', 'village', 'village_defend', 'icbm',
  'launch', 'ambush', 'wetwork', 'simplecredits'];
const COD4_TOP_LOWER = ['main', 'main_shared', 'raw', 'raw_shared'];

function cod4LowerPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

// 'skip' | 'video' | 'audio' | 'required' | 'map:<name>' — mirrors A()
function classifyCod4File(relPath) {
  const r = cod4LowerPath(relPath);
  const t = r.split('/');
  if (COD4_SKIP_EXT.test(r)) return 'skip';
  for (let i = 0; i < t.length - 1; i++) {
    if (COD4_SKIP_DIR.test(t[i])) return 'skip';
  }
  if (r === 'localization.txt') return 'required';
  if (COD4_VIDEO_EXT.test(r) || t.indexOf('video') !== -1) return 'video';
  if (COD4_AUDIO_EXT.test(r)) return 'audio';
  if (t.indexOf('sound') !== -1 || t.indexOf('voice') !== -1 ||
      /sound|voice|audio/.test(t[t.length - 1])) return 'audio';
  const zm = r.match(/^zone\/[^/]+\/([^/]+)\.(ff|iwd)$/);
  if (zm) {
    const name = zm[1];
    if (COD4_REQUIRED_ZONE.indexOf(name) !== -1) return 'required';
    if (name.indexOf('mp_') === 0 || COD4_CAMPAIGN_MAPS.indexOf(name) !== -1) return 'map:' + name;
    return 'required';
  }
  if (r.indexOf('main/') === 0 || r.indexOf('main_shared/') === 0 ||
      r.indexOf('raw/') === 0 || r.indexOf('raw_shared/') === 0 ||
      r.indexOf('zone/') === 0) return 'required';
  return 'skip';
}

// mirrors the path normalization in the page copier's U()
function normalizeCod4Path(relPath) {
  const p = String(relPath).replace(/\\/g, '/');
  const parts = p.split('/');
  const lower = parts.map(s => s.toLowerCase());
  if (lower[0] === 'zone') return lower.join('/');
  if (parts.length === 1) return lower[0] === 'localization.txt' ? 'localization.txt' : p;
  if (COD4_TOP_LOWER.indexOf(lower[0]) !== -1) {
    parts[0] = lower[0];
    const last = lower[lower.length - 1];
    if (/^localized_.*\.iwd$/.test(last)) parts[parts.length - 1] = last;
    return parts.join('/');
  }
  return p;
}

async function isValidCod4Dir(dir) {
  try {
    const st = await fsp.stat(path.join(dir, 'localization.txt'));
    if (!st.isFile()) return false;
    return await isDir(path.join(dir, 'zone'));
  } catch (e) { return false; }
}

// Home dir the default cod4 candidate roots hang off. Injectable for
// tests via findCod4Install(paths, { home }) or the ZINC_TEST_HOME env.
function cod4HomeDir(homeOverride) {
  return homeOverride || process.env.ZINC_TEST_HOME || os.homedir();
}

// Candidate roots probed when the linked folders yield nothing (no link
// required): the steamcmd target she installed into, the mac steam
// root, and the steamcmd default folders.
function defaultCod4Roots(home) {
  const roots = [
    path.join(home, 'cod4win'),
    path.join(home, 'Library', 'Application Support', 'Steam'),
    path.join(home, 'steamcmd'),
    path.join(home, 'Steam')
  ];
  if (process.platform === 'win32') roots.push('C:\\Program Files (x86)\\Steam');
  return roots;
}

// Validates every folder under one common/ dir as a possible install:
// the appmanifest_7940.acf installdir first (when the manifest sits
// next to common/), then the usual folder names, then any other child.
async function cod4InCommonDir(commonDir, how, root) {
  const candidates = [];
  try {
    const text = await fsp.readFile(path.join(path.dirname(commonDir), 'appmanifest_7940.acf'), 'utf8');
    if (acfField(text, 'appid') === '7940') {
      const installdir = acfField(text, 'installdir');
      if (installdir) candidates.push(path.join(commonDir, installdir));
    }
  } catch (e) { /* no manifest: folder scan below still applies */ }
  candidates.push(path.join(commonDir, 'Call of Duty 4'));
  candidates.push(path.join(commonDir, 'Call of Duty 4 Modern Warfare'));
  try {
    const entries = await fsp.readdir(commonDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) candidates.push(path.join(commonDir, e.name));
    }
  } catch (e) { /* no common/ here */ }
  const seen = new Set();
  for (const dir of candidates) {
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (await isValidCod4Dir(dir)) {
      console.log('[zinc-cod4] install found (' + how + ', root ' + root + '): ' + dir);
      return dir;
    }
  }
  return null;
}

// Searches one candidate root for a CoD4 install. Interpretations, in
// order: (1) the root itself is the install; (2) each library the root
// names (itself plus libraryfolders.vdf entries, followed one level)
// holds it under steamapps/common/; (3) the root is a common/ parent,
// its children are installs; (4) the root itself is a steamapps
// folder, so common/ sits directly under it. A valid install contains
// localization.txt + zone/. Returns the path or null.
async function searchCod4Root(root, misses) {
  if (!(await isDir(root))) { misses.push(root + ' (not a folder)'); return null; }
  if (await isValidCod4Dir(root)) {
    console.log('[zinc-cod4] install found (root is the install): ' + root);
    return root;
  }
  let libs = await steamLibraryPaths(root);
  // one level of vdf recursion: libraries named by a named library
  const extra = [];
  for (const lib of libs) {
    if (lib.toLowerCase() === root.toLowerCase()) continue;
    for (const l2 of await steamLibraryPaths(lib)) {
      if (!libs.some(l => l.toLowerCase() === l2.toLowerCase()) &&
          !extra.some(l => l.toLowerCase() === l2.toLowerCase())) extra.push(l2);
    }
  }
  libs = libs.concat(extra);
  // a root that IS a steamapps folder: its parent is the library root
  if (path.basename(root).toLowerCase() === 'steamapps') {
    const parent = path.dirname(root);
    if (!libs.some(l => l.toLowerCase() === parent.toLowerCase())) libs.push(parent);
    const hit = await cod4InCommonDir(path.join(root, 'common'), 'root is a steamapps folder', root);
    if (hit) return hit;
  }
  for (const lib of libs) {
    const hit = await cod4InCommonDir(path.join(lib, 'steamapps', 'common'), 'steam library common', root);
    if (hit) return hit;
  }
  // the root is a common/ parent: its children are installs
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      if (await isValidCod4Dir(dir)) {
        console.log('[zinc-cod4] install found (root is a parent, root ' + root + '): ' + dir);
        return dir;
      }
    }
  } catch (e) { /* unreadable root */ }
  const hit = await cod4InCommonDir(path.join(root, 'common'), 'root holds common directly', root);
  if (hit) return hit;
  misses.push(root + ' (no cod4 install under it)');
  return null;
}

// Finds the Call of Duty 4 install. Linked folders are searched first,
// exactly as linked; when they yield nothing the default candidate
// roots (defaultCod4Roots) are probed too, so an install in a standard
// place (e.g. a steamcmd target folder) is found with nothing linked.
// Logs the winning root/interpretation/path, or why nothing matched.
async function findCod4Install(steamPaths, options) {
  const linked = Array.isArray(steamPaths) ? steamPaths : (steamPaths ? [steamPaths] : []);
  const misses = [];
  const searched = new Set();
  for (const root of linked) {
    if (!root || searched.has(root.toLowerCase())) continue;
    searched.add(root.toLowerCase());
    const hit = await searchCod4Root(root, misses);
    if (hit) return hit;
  }
  const home = cod4HomeDir(options && options.home);
  for (const root of defaultCod4Roots(home)) {
    if (searched.has(root.toLowerCase())) continue;
    searched.add(root.toLowerCase());
    if (!(await isDir(root))) continue;
    const hit = await searchCod4Root(root, misses);
    if (hit) return hit;
  }
  console.log('[zinc-cod4] no install found: ' +
    (misses.length ? misses.join('; ') : 'no linked folders and no default locations present'));
  return null;
}

// The full on-disk file tree of an install ({ files: [{path, size}],
// byPath: {path: absoluteDiskPath} }), paths in their original relative
// form. The cod4 page's own installer walks this tree through the
// directory-handle shim in preload.js and applies its own
// classification, so nothing is filtered out here. Cached per install
// dir for the life of the process.
const cod4TreeCache = new Map();
async function buildCod4FileTree(installDir) {
  if (cod4TreeCache.has(installDir)) return cod4TreeCache.get(installDir);
  const files = [];
  const byPath = {};
  async function walk(dir, rel) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        await walk(full, r);
      } else if (e.isFile()) {
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch (err) {}
        files.push({ path: r, size });
        byPath[r] = full;
      }
    }
  }
  await walk(installDir, '');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const tree = { install: installDir, files, byPath };
  cod4TreeCache.set(installDir, tree);
  return tree;
}

// Walks an install once and returns { files: [{path, size}], byPath:
// {normalizedPath: absoluteDiskPath} } for every file the page installer
// would copy with default options (video + skip excluded). Cached per
// install dir for the life of the process.
const cod4ManifestCache = new Map();
async function buildCod4Manifest(installDir) {
  if (cod4ManifestCache.has(installDir)) return cod4ManifestCache.get(installDir);
  const files = [];
  const byPath = {};
  async function walk(dir, rel) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (!COD4_SKIP_DIR.test(e.name)) await walk(full, r);
      } else if (e.isFile()) {
        const kind = classifyCod4File(r);
        if (kind === 'skip' || kind === 'video') continue;
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch (err) {}
        const norm = normalizeCod4Path(r);
        files.push({ path: norm, size });
        byPath[norm] = full;
      }
    }
  }
  await walk(installDir, '');
  // localization.txt goes last: it is the page's "installed" marker (its
  // auto-boot checks for cod4/localization.txt), so an interrupted seed
  // never looks installed — it just gets seeded again next visit.
  files.sort((a, b) =>
    (a.path === 'localization.txt' ? 1 : 0) - (b.path === 'localization.txt' ? 1 : 0));
  const manifest = { install: installDir, files, byPath };
  cod4ManifestCache.set(installDir, manifest);
  return manifest;
}

module.exports = {
  scanSteamGames, scanXboxGames, scanRoms, resolveSteamRoot, resolveSteamRoots,
  defaultSteamRoots, normalizeLibraryConfig, hasJunkSegment, isJunkDirName,
  GAME_EXTS,
  findCod4Install, defaultCod4Roots, buildCod4Manifest, buildCod4FileTree,
  classifyCod4File, normalizeCod4Path
};
