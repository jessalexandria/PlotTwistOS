/* Invite to Join rooms: one durable object per shared high
   functioning window. the room code is 128 random bits in the
   link itself, that is the whole key, no accounts. the object
   only relays cursors, clicks and the tab list between the
   people in the room and remembers the last tab list so a
   late joiner opens the same window. it also relays webrtc
   signaling, addressed to one peer at a time: in PlotTwistOS
   the host streams the window itself and guests watch that
   instead of loading the tabs on their own machines. */

const COLORS = ['#8b5cf6', '#38bdf8', '#f472b6', '#4ade80', '#fbbf24', '#fb7185', '#2dd4bf', '#a3e635'];
const CODE = /^[A-Za-z0-9_-]{16,64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 0) return new Response('totl join\n', { headers: { 'content-type': 'text/plain' } });
    if (parts[0] !== 'room' || !CODE.test(parts[1] || '')) return new Response('not found', { status: 404 });
    if (request.headers.get('upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
    const id = env.ROOMS.idFromName(parts[1]);
    return env.ROOMS.get(id).fetch(request);
  }
};

export class JoinRoom {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const peers = this.state.getWebSockets();
    if (peers.length >= 12) return new Response('room full', { status: 429 });
    const me = {
      id: crypto.randomUUID().slice(0, 8),
      color: COLORS[peers.length % COLORS.length],
      host: url.searchParams.get('role') === 'host'
    };
    this.state.acceptWebSocket(server);
    server.serializeAttachment(me);
    const tabs = await this.state.storage.get('tabs');
    server.send(JSON.stringify({
      t: 'hello', me,
      peers: peers.map((ws) => ws.deserializeAttachment()).filter(Boolean),
      tabs: tabs || null
    }));
    this.broadcast(server, { t: 'join', peer: me });
    return new Response(null, { status: 101, webSocket: client });
  }

  broadcast(from, msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (ws === from) continue;
      try { ws.send(text); } catch (e) { /* gone, close will clean it up */ }
    }
  }

  sendTo(id, msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.id !== id) continue;
      try { ws.send(text); } catch (e) { /* gone, close will clean it up */ }
      return;
    }
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 65536) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    const me = ws.deserializeAttachment();
    if (!me || !m || typeof m.t !== 'string') return;
    /* only webrtc signaling gets the bigger allowance, an sdp
       offer is the one message that can need it. everything
       else keeps the small cap */
    if (m.t !== 'rtc' && raw.length > 32768) return;
    if (m.t === 'cursor') {
      this.broadcast(ws, { t: 'cursor', id: me.id, color: me.color, x: num(m.x), y: num(m.y), gone: !!m.gone });
    } else if (m.t === 'input') {
      /* clicks and scroll only, coordinates normalised to the
         window. the receiving client decides what they may hit,
         close and minimise are refused there, always */
      const kind = ['down', 'up', 'click', 'wheel'].includes(m.kind) ? m.kind : null;
      if (!kind) return;
      this.broadcast(ws, {
        t: 'input', id: me.id, kind, zone: m.zone === 'content' ? 'content' : 'shell',
        x: num(m.x), y: num(m.y), dx: clamp(m.dx, -2000, 2000), dy: clamp(m.dy, -2000, 2000)
      });
    } else if (m.t === 'tabs') {
      if (!m.tabs || !Array.isArray(m.tabs.list) || m.tabs.list.length > 24) return;
      await this.state.storage.put('tabs', m.tabs);
      this.broadcast(ws, { t: 'tabs', id: me.id, tabs: m.tabs });
    } else if (m.t === 'dock') {
      this.broadcast(ws, { t: 'dock', min: !!m.min, front: !!m.front });
    } else if (m.t === 'rtc') {
      /* signaling goes to the one peer it names, never the
         whole room, stamped with the sender's id so the
         answer and the ice find their way back */
      const kind = ['offer', 'answer', 'ice', 'bye'].includes(m.kind) ? m.kind : null;
      if (!kind || typeof m.to !== 'string') return;
      if (kind !== 'bye' && (m.data === undefined || m.data === null)) return;
      this.sendTo(m.to, { t: 'rtc', from: me.id, kind, data: m.data === undefined ? null : m.data });
    }
  }

  webSocketClose(ws) {
    const me = ws.deserializeAttachment();
    if (me) this.broadcast(ws, { t: 'leave', id: me.id });
  }

  webSocketError(ws) {
    const me = ws.deserializeAttachment();
    if (me) this.broadcast(ws, { t: 'leave', id: me.id });
  }
}

function num(v) { return clamp(v, 0, 1); }
function clamp(v, lo, hi) {
  v = Number(v);
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0;
}
