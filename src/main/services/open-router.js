// Open router: decides what a "launch this url" from inside a zinc
// webview (window.open, target=_blank, an app icon on totl.us/app) does.
// Services with a desktop app installed on this computer launch natively;
// everything else opens as a new zinc tab.
//
// HOST_APP_MAP is the one place to teach zinc a new service -> app pair.
// Keys are hosts (subdomains match), values are the app's display name as
// the app scanner reports it (matched case-insensitively).

const HOST_APP_MAP = {
  'discord.com': 'Discord',
  'open.spotify.com': 'Spotify',
  'web.whatsapp.com': 'WhatsApp',
  'telegram.org': 'Telegram',
  'web.telegram.org': 'Telegram',
  'notion.so': 'Notion',
  'zoom.us': 'Zoom',
  'store.steampowered.com': 'Steam',
  'xbox.com': 'Xbox'
};

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase(); } catch (e) { return ''; }
}

function appNameForUrl(url) {
  const h = hostOf(url);
  if (!h) return null;
  for (const key of Object.keys(HOST_APP_MAP)) {
    if (h === key || h.endsWith('.' + key)) return HOST_APP_MAP[key];
  }
  return null;
}

// The installed app entry for a url, or null when the service has no map
// entry or the app is not installed. Names match exactly, or as a
// prefix followed by a separator ("Discord Canary", "Zoom Workplace").
function findNativeApp(url, apps) {
  const name = appNameForUrl(url);
  if (!name) return null;
  const want = name.toLowerCase();
  for (const a of (apps || [])) {
    const n = String(a && a.name || '').toLowerCase();
    if (n === want || n.startsWith(want + ' ') || n.startsWith(want + '-') || n.startsWith(want + '(')) {
      return a;
    }
  }
  return null;
}

module.exports = { HOST_APP_MAP, hostOf, appNameForUrl, findNativeApp };
