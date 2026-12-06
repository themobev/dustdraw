// Networking for Dustdraw: the small server API and the browser-to-browser link.
//
// The server function (/api/duel) only pairs two players and passes their two connection
// descriptions between them. After that everything travels over a WebRTC data channel.
//
//   createApi(getId)            -> { online, call(body) }   POSTs to /api/duel; rejects with err.status
//   openLink({ api, room, role, tries, alive, pollMs }) -> Promise<link>
//   link = { send(obj) -> boolean, close(flushMs), open, onmessage(obj), onclose(), kind }
//   createLoopbackPair()        -> [link, link]             two links joined in memory (tests only)
//
// match.js only ever sees a `link` (or null for the practice bot), so it does not care what is
// on the other end. Messages are plain objects, sent as JSON; anything that is not a JSON object is dropped.
export const TUNE = {
  API_URL: '/api/duel',
  ICE_SERVERS: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }],
  ICE_GATHER_MS: 3000,       // do not wait longer than this for connection candidates
  CONNECT_GRACE_MS: 8000,    // extra time after the description exchange for the channel to open
  MAX_BUFFERED: 150000,      // bytes queued on the channel beyond which state updates are skipped
  MAX_MESSAGE: 4000,         // longer incoming messages are dropped
  DECLINED: 'declined',      // stands in for an answer when an invited player says no
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function createApi(getId) {
  const online = /^https?:$/.test(location.protocol);
  return {
    online,
    async call(body) {
      const r = await fetch(TUNE.API_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign({ id: getId() }, body)),
      });
      if (!r.ok) throw Object.assign(new Error('api ' + r.status), { status: r.status });
      return r.json();
    },
  };
}

function makeLink(kind) {
  const early = [];
  let handler = null;
  const link = {
    kind, open: false, onclose: null,
    // Messages that arrive before the match has attached its handler are kept and replayed.
    set onmessage(fn) { handler = fn; while (fn && early.length) fn(early.shift()); },
    get onmessage() { return handler; },
    _deliver(raw) {
      if (typeof raw !== 'string' || raw.length > TUNE.MAX_MESSAGE) return;
      let m; try { m = JSON.parse(raw); } catch (e) { return; }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return;
      if (handler) handler(m); else if (early.length < 50) early.push(m);
    },
    _closed() { if (!link.open) return; link.open = false; const fn = link.onclose; if (fn) fn(); },
  };
  return link;
}

// Connects to the other player in `room`. role is 'offer' or 'answer' as handed out by the server.
// alive() is polled so a cancelled attempt stops quietly (the promise then rejects with err.cancelled).
// Rejections carry err.reason: 'declined' | 'timeout' | 'failed' | 'cancelled', or err.status for server errors.
export async function openLink({ api, room, role, tries = 45, alive = () => true, pollMs = 700 }) {
  const fail = (reason) => Object.assign(new Error(reason), { reason, cancelled: reason === 'cancelled' });
  if (typeof RTCPeerConnection === 'undefined') throw fail('failed');
  const pc = new RTCPeerConnection({ iceServers: TUNE.ICE_SERVERS });
  const link = makeLink('webrtc');
  let ch = null, timer = 0;
  const opened = new Promise((res, rej) => {
    const hook = (c) => {
      ch = c;
      c.onopen = () => { link.open = true; res(); };
      c.onmessage = (e) => link._deliver(e.data);
      c.onclose = () => link._closed();
      if (c.readyState === 'open') { link.open = true; res(); }
    };
    if (role === 'offer') hook(pc.createDataChannel('g')); else pc.ondatachannel = (e) => hook(e.channel);
    timer = setTimeout(() => rej(fail('timeout')), tries * pollMs + TUNE.CONNECT_GRACE_MS);
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') { rej(fail('failed')); link._closed(); }
    });
  });
  opened.catch(() => {});
  const gathered = () => new Promise((r) => {
    if (pc.iceGatheringState === 'complete') return r();
    const t = setTimeout(r, TUNE.ICE_GATHER_MS);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); r(); } });
  });
  const poll = async (what) => {
    for (let i = 0; i < tries; i++) {
      if (!alive()) throw fail('cancelled');
      const g = await api.call({ op: 'get', room, what });
      if (g.sdp === TUNE.DECLINED) throw fail('declined');
      if (g.sdp) return g.sdp;
      await wait(pollMs);
    }
    throw fail('timeout');
  };
  try {
    if (role === 'offer') {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered();
      await api.call({ op: 'put', room, what: 'offer', sdp: pc.localDescription.sdp });
      await pc.setRemoteDescription({ type: 'answer', sdp: await poll('answer') });
    } else {
      await pc.setRemoteDescription({ type: 'offer', sdp: await poll('offer') });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered();
      await api.call({ op: 'put', room, what: 'answer', sdp: pc.localDescription.sdp });
    }
    await opened;
    if (!alive()) throw fail('cancelled');
  } catch (e) {
    clearTimeout(timer);
    try { if (ch) { ch.onclose = null; ch.close(); } } catch (e2) { /* already closed */ }
    try { pc.close(); } catch (e2) { /* already closed */ }
    throw e;
  }
  clearTimeout(timer);
  link.send = (obj) => {
    try {
      if (!ch || ch.readyState !== 'open') return false;
      if (obj && obj.k === 's' && ch.bufferedAmount > TUNE.MAX_BUFFERED) return false; // drop state updates, never events
      ch.send(JSON.stringify(obj));
      return true;
    } catch (e) { return false; }
  };
  // Closes quietly (onclose is not called for a close we asked for). flushMs gives a last message time to leave.
  link.close = (flushMs = 0) => {
    link.open = false; link.onclose = null;
    const c = ch, p = pc;
    if (c) c.onclose = null;
    const shut = () => { try { if (c) c.close(); } catch (e) { /* ignore */ } try { p.close(); } catch (e) { /* ignore */ } };
    if (flushMs > 0) setTimeout(shut, flushMs); else shut();
  };
  link.pc = pc; // for diagnostics and tests
  return link;
}

// Two links joined in memory, each delivering to the other asynchronously. For tests of match.js
// without a browser-to-browser connection; never used by the game itself.
export function createLoopbackPair(delayMs = 0) {
  const a = makeLink('loopback'), b = makeLink('loopback');
  const join = (from, to) => {
    from.open = true;
    from.send = (obj) => {
      if (!from.open) return false;
      const raw = JSON.stringify(obj);
      setTimeout(() => { if (to.open) to._deliver(raw); }, delayMs);
      return true;
    };
    from.close = () => { from.open = false; from.onclose = null; setTimeout(() => to._closed(), delayMs); };
  };
  join(a, b); join(b, a);
  return [a, b];
}
