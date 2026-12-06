// Matchmaking for Dustdraw. Pairs two waiting players and passes the two
// connection descriptions between them; after that the browsers talk to each other directly.
import { getStore } from "@netlify/blobs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const WAIT_MS = 7000;   // a waiting player must have polled this recently to be matched
const MATCH_MS = 120000; // a made match, invite or connection description stays valid this long
const ONLINE_MS = 70000; // a player counts as online this long after their last check-in
const pubOf = async (id) => {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("lf:" + id)));
  return Array.from(d.slice(0, 6), (x) => x.toString(16).padStart(2, "0")).join("");
};
const cleanName = (v) => (typeof v === "string" ? v.trim().slice(0, 20) : "");

export async function handle(req, store, now = Date.now()) {
  if (req.method !== "POST") return json({ ok: false }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ ok: false }, 400); }
  const id = typeof b?.id === "string" && UUID.test(b.id) ? b.id.toLowerCase() : null;
  if (!id) return json({ ok: false }, 400);

  if (b.op === "queue") {
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 20) : "";
    const hero = Number.isInteger(b.hero) && b.hero >= 0 && b.hero < 20 ? b.hero : 0;
    if (!name) return json({ ok: false }, 400);
    if (b.fresh) await store.delete("m/" + id);
    else {
      const m = await store.get("m/" + id, { type: "json" });
      if (m && now - m.ts < MATCH_MS) return json({ room: m.room, role: m.role, peer: m.peer });
    }
    const w = await store.get("waiting", { type: "json" });
    if (w && w.id !== id && now - w.ts < WAIT_MS) {
      const room = crypto.randomUUID();
      await store.setJSON("room/" + room, { a: w.id, b: id, ts: now });
      await store.setJSON("m/" + w.id, { room, role: "offer", peer: { name, hero }, ts: now });
      await store.delete("waiting");
      return json({ room, role: "answer", peer: { name: w.name, hero: w.hero } });
    }
    await store.setJSON("waiting", { id, name, hero, ts: now });
    return json({ waiting: true });
  }

  if (b.op === "leave") {
    const w = await store.get("waiting", { type: "json" });
    if (w && w.id === id) await store.delete("waiting");
    await store.delete("m/" + id);
    return json({ ok: true });
  }

  // ---- lobby: who is online, chat, invites ----
  if (b.op === "hub") {
    const name = cleanName(b.name);
    if (!name) return json({ ok: false }, 400);
    const state = b.state === "duel" || b.state === "run" ? b.state : "camp";
    const pub = await pubOf(id);
    const pres = (await store.get("presence", { type: "json" })) || {};
    pres[id] = { name, state, pub, ts: now };
    for (const k of Object.keys(pres)) if (now - pres[k].ts > ONLINE_MS) delete pres[k];
    await store.setJSON("presence", pres);
    const chat = (await store.get("chat", { type: "json" })) || [];
    const since = Number.isFinite(+b.since) ? +b.since : 0;
    const inv = await store.get("inv/" + id, { type: "json" });
    return json({
      me: pub,
      online: Object.values(pres).map((u) => ({ pub: u.pub, name: u.name, state: u.state })),
      chat: chat.filter((c) => c.ts > since),
      invite: inv && now - inv.ts < 45000 ? { name: inv.name, room: inv.room } : null,
    });
  }
  if (b.op === "say") {
    const text = typeof b.text === "string" ? b.text.trim().slice(0, 140) : "";
    const name = cleanName(b.name);
    if (!text || !name) return json({ ok: false }, 400);
    const chat = (await store.get("chat", { type: "json" })) || [];
    chat.push({ n: name, t: text, ts: Math.max(now, (chat.length ? chat[chat.length - 1].ts : 0) + 1) });
    await store.setJSON("chat", chat.slice(-40));
    return json({ ok: true });
  }
  if (b.op === "invite") {
    const name = cleanName(b.name);
    const pres = (await store.get("presence", { type: "json" })) || {};
    const to = Object.keys(pres).find((k) => pres[k].pub === b.to && k !== id && now - pres[k].ts < ONLINE_MS);
    if (!to || !name) return json({ ok: false });
    const room = crypto.randomUUID();
    await store.setJSON("room/" + room, { a: id, b: to, ts: now });
    await store.setJSON("inv/" + to, { name, room, ts: now });
    return json({ ok: true, room });
  }
  if (b.op === "accept" || b.op === "decline") {
    await store.delete("inv/" + id);
    return json({ ok: true });
  }
  // ---- duel wins ----
  if (b.op === "board") {
    const wins = (await store.get("wins", { type: "json" })) || {};
    const rows = Object.entries(wins).map(([k, v]) => ({ name: v.name, w: v.w, l: v.l, me: k === id }));
    rows.sort((x, y) => y.w - x.w || x.l - y.l);
    return json({ rows: rows.slice(0, 50) });
  }
  if (b.op === "result") {
    const rm = typeof b.room === "string" && UUID.test(b.room) ? b.room.toLowerCase() : null;
    const rec = rm && (await store.get("room/" + rm, { type: "json" }));
    if (!rec || rec.done || (rec.a !== id && rec.b !== id)) return json({ ok: false });
    await store.setJSON("room/" + rm, { ...rec, done: true });
    const loser = rec.a === id ? rec.b : rec.a;
    const wins = (await store.get("wins", { type: "json" })) || {};
    const pres = (await store.get("presence", { type: "json" })) || {};
    const bump = (k, field, nm) => {
      const cur = wins[k] || { name: nm || "Someone", w: 0, l: 0 };
      wins[k] = { ...cur, name: nm || cur.name, [field]: cur[field] + 1 };
    };
    bump(id, "w", cleanName(b.name) || (pres[id] && pres[id].name));
    bump(loser, "l", pres[loser] && pres[loser].name);
    await store.setJSON("wins", wins);
    return json({ ok: true });
  }

  const room = typeof b.room === "string" && UUID.test(b.room) ? b.room.toLowerCase() : null;
  const what = b.what === "offer" || b.what === "answer" ? b.what : null;
  if (!room || !what) return json({ ok: false }, 400);
  const key = "r/" + room + "/" + what;
  if (b.op === "put") {
    if (typeof b.sdp !== "string" || b.sdp.length > 20000) return json({ ok: false }, 400);
    await store.setJSON(key, { sdp: b.sdp, ts: now });
    return json({ ok: true });
  }
  if (b.op === "get") {
    const v = await store.get(key, { type: "json" });
    return json({ sdp: v && now - v.ts < MATCH_MS ? v.sdp : null });
  }
  return json({ ok: false }, 400);
}

export default (req) => handle(req, getStore({ name: "dustdraw-duel", consistency: "strong" }));
export const config = { path: "/api/duel" };
