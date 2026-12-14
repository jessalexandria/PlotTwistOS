const fs = require('fs');
const path = require('path');
const os = require('os');

function getMacApps() {
  const dirs = ['/Applications', path.join(os.homedir(), 'Applications')];
  const apps = [];
  const seen = new Set();
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.endsWith('.app')) continue;
      const fullPath = path.join(dir, e.name);
      const key = e.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let name = e.name.replace(/\.app$/, '');
      try {
        const plistPath = path.join(fullPath, 'Contents', 'Info.plist');
        if (fs.existsSync(plistPath)) {
          const plist = fs.readFileSync(plistPath, 'utf8');
          const m = plist.match(/<key>CFBundleDisplayName<\/key>\s*<string>([^<]+)<\/string>/) ||
                    plist.match(/<key>CFBundleName<\/key>\s*<string>([^<]+)<\/string>/);
          if (m && m[1].trim()) name = m[1].trim();
        }
      } catch (e) {}
      apps.push({ name, path: fullPath });
    }
  }
  return apps;
}

function getWindowsApps() {
  const dirs = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.AppData || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  ];
  const apps = [];
  const seen = new Set();
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.name.toLowerCase().endsWith('.lnk')) continue;
      const name = e.name.replace(/\.lnk$/i, '');
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      apps.push({ name, path: full });
    }
  }
  dirs.forEach(walk);
  return apps;
}

function getLinuxApps() {
  const dirs = ['/usr/share/applications', path.join(os.homedir(), '.local', 'share', 'applications')];
  const apps = [];
  const seen = new Set();
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch (e) { continue; }
    for (const f of entries) {
      if (!f.endsWith('.desktop')) continue;
      const full = path.join(dir, f);
      let name = f.replace(/\.desktop$/, '');
      let noDisplay = false;
      let icon = '';
      try {
        const content = fs.readFileSync(full, 'utf8');
        const nm = content.match(/^Name=(.+)$/m);
        if (nm && nm[1].trim()) name = nm[1].trim();
        const ic = content.match(/^Icon=(.+)$/m);
        if (ic && ic[1].trim()) icon = ic[1].trim();
        noDisplay = /^NoDisplay=true$/m.test(content);
      } catch (e) {}
      if (noDisplay) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const app = { name, path: full };
      if (icon) app.icon = icon;
      apps.push(app);
    }
  }
  return apps;
}

function getInstalledApps() {
  const plat = process.platform;
  let apps = [];
  if (plat === 'darwin') apps = getMacApps();
  else if (plat === 'win32') apps = getWindowsApps();
  else apps = getLinuxApps();
  apps.sort((a, b) => a.name.localeCompare(b.name));
  return apps;
}

module.exports = { getInstalledApps };
