/**
 * Rider Team — Cloudflare Pages Worker (`_worker.js`, advanced mode).
 *
 * Same app, same 14 operations as the Vercel version, re-implemented on
 * standard Web APIs so it runs on Cloudflare Pages (free, no card):
 *   - Static frontend (index.html / app.js / style.css) is served from the
 *     Pages assets binding (env.ASSETS).
 *   - All data lives in ONE Workers KV namespace, binding RIDER_TEAM_KV.
 *     Keys are identical to the Vercel version (one JSON value per entity,
 *     so concurrent writes to different entities never conflict):
 *       user:<username>          rider account (PBKDF2-hashed password)
 *       session:<token>          login session (username + expiry)
 *       team:<ownerUsername>     team (owner, name, members, join requests)
 *       loc:<username>           latest location fix + delivery mode
 *       track:<username>:<date>  that day's GPS track points + total km
 *       notifs:<username>        notification list for that rider
 *   - Passwords: PBKDF2-SHA256 via WebCrypto (100,000 iterations, random
 *     16-byte salt). Plaintext is never stored or logged.
 *   - Sessions: random 32-byte hex tokens, server-side, 30-day expiry.
 *
 * NOTE: password hashes from the Vercel version used Node scrypt, which does
 * not exist in the Workers runtime — accounts created on the Vercel version
 * (there were none in production; it was never deployed) do not carry over.
 * Everyone signs up fresh on the Cloudflare URL.
 *
 * KV is eventually consistent across regions (usually seconds). For a small
 * rider team in one region this is fine; location reads use the latest fix,
 * which KV serves from the nearest data centre.
 */

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TRACK_MIN_DIST_M = 10;
const TRACK_MIN_TIME_MS = 45 * 1000;
const LIVE_MAX_AGE_MS = 10 * 60 * 1000;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const STOP_MIN_MS = 3 * 60 * 1000;
const STOP_RADIUS_M = 50;

/* ================= KV store ================= */

function kv(env) {
  if (!env.RIDER_TEAM_KV) throw new Error('KV binding RIDER_TEAM_KV is not configured.');
  return env.RIDER_TEAM_KV;
}

async function storeGet(env, key) {
  return await kv(env).get(key, 'json');
}

async function storePut(env, key, value) {
  await kv(env).put(key, JSON.stringify(value));
  return value;
}

async function storeDel(env, key) {
  await kv(env).delete(key);
}

/* ================= HTTP helpers ================= */

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function readBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : {};
  } catch (e) {
    return {};
  }
}

function getToken(request, body) {
  const h = request.headers.get('authorization') || request.headers.get('Authorization');
  if (h && h.startsWith('Bearer ')) return h.slice(7).trim();
  if (body && body.token) return body.token;
  const q = new URL(request.url).searchParams.get('token');
  return q || null;
}

/* ================= crypto (WebCrypto) ================= */

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomHex(nBytes) {
  const b = new Uint8Array(nBytes);
  crypto.getRandomValues(b);
  return bytesToHex(b);
}

async function deriveKey(password, saltBytes) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
    base, 256);
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await deriveKey(password, salt);
  return 'pbkdf2:' + bytesToHex(salt) + ':' + bytesToHex(hash);
}

async function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('pbkdf2:')) return false;
  const [, saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  const check = await deriveKey(password, hexToBytes(saltHex));
  const checkHex = bytesToHex(check);
  // Constant-time comparison.
  if (checkHex.length !== hashHex.length) return false;
  let diff = 0;
  for (let i = 0; i < checkHex.length; i++) diff |= checkHex.charCodeAt(i) ^ hashHex.charCodeAt(i);
  return diff === 0;
}

/* ================= auth ================= */

async function createSession(env, username) {
  const token = randomHex(32);
  await storePut(env, 'session:' + token, {
    username, token, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return token;
}

async function authUser(env, request, body) {
  const token = getToken(request, body);
  if (!token) return null;
  const sess = await storeGet(env, 'session:' + token);
  if (!sess || sess.expiresAt < Date.now()) {
    if (sess) await storeDel(env, 'session:' + token);
    return null;
  }
  const user = await storeGet(env, 'user:' + sess.username);
  if (!user) return null;
  return { user, token, session: sess };
}

async function requireAuth(env, request, body) {
  const auth = await authUser(env, request, body);
  if (!auth) return { error: json(401, { ok: false, error: 'অনুগ্রহ করে আবার লগ ইন করুন।' }) };
  return { auth };
}

/* ================= geo ================= */

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function todayStr() {
  const t = new Date(); // Workers run on UTC; the Vercel version also ran on UTC.
  const y = t.getUTCFullYear();
  const m = String(t.getUTCMonth() + 1).padStart(2, '0');
  const day = String(t.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function isValidUsername(u) {
  return typeof u === 'string' && /^[a-zA-Z0-9_.]{3,20}$/.test(u);
}

function publicUser(user) {
  return { username: user.username, name: user.name, createdAt: user.createdAt };
}

async function pushNotif(env, username, item) {
  const key = 'notifs:' + username;
  const doc = (await storeGet(env, key)) || { username, items: [] };
  doc.items.unshift({
    id: randomHex(8),
    ts: Date.now(), read: false, ...item,
  });
  doc.items = doc.items.slice(0, 100); // keep last 100
  await storePut(env, key, doc);
  return doc;
}

function computeStops(points) {
  const stops = [];
  let i = 0;
  while (i < points.length) {
    let j = i;
    while (j + 1 < points.length &&
      haversineKm(points[i].lat, points[i].lng, points[j + 1].lat, points[j + 1].lng) * 1000 <= STOP_RADIUS_M) {
      j++;
    }
    const dur = points[j].ts - points[i].ts;
    if (dur >= STOP_MIN_MS && j > i) {
      stops.push({
        lat: points[i].lat, lng: points[i].lng,
        startTs: points[i].ts, endTs: points[j].ts,
        minutes: Math.round(dur / 60000),
      });
    }
    i = j + 1;
  }
  return stops;
}

/* ================= endpoints ================= */

async function handleSignup(env, request, body) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });
  const name = (body.name || '').trim();
  const username = (body.username || '').trim().toLowerCase();
  const password = body.password || '';
  if (!name) return json(400, { ok: false, error: 'নাম দিন।' });
  if (!isValidUsername(username)) {
    return json(400, { ok: false, error: 'ইউজারনেম ৩–২০ অক্ষরের হতে হবে (অক্ষর, সংখ্যা, _ .)।' });
  }
  if (typeof password !== 'string' || password.length < 6) {
    return json(400, { ok: false, error: 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।' });
  }
  const existing = await storeGet(env, 'user:' + username);
  if (existing) return json(409, { ok: false, error: 'এই ইউজারনেমটি ইতিমধ্যে নেওয়া হয়েছে।' });
  const user = {
    username, name,
    passwordHash: await hashPassword(password),
    createdAt: Date.now(),
    teams: [username],
    outgoing: [],
  };
  await storePut(env, 'user:' + username, user);
  await storePut(env, 'team:' + username, {
    owner: username,
    name: name + ' এর টিম',
    members: [username],
    requests: [],
    createdAt: Date.now(),
  });
  await storePut(env, 'notifs:' + username, { username, items: [] });
  const token = await createSession(env, username);
  return json(200, { ok: true, token, user: publicUser(user) });
}

async function handleLogin(env, request, body) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });
  const username = (body.username || '').trim().toLowerCase();
  const password = body.password || '';
  const user = await storeGet(env, 'user:' + username);
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    return json(401, { ok: false, error: 'ইউজারনেম বা পাসওয়ার্ড ভুল।' });
  }
  const token = await createSession(env, username);
  return json(200, { ok: true, token, user: publicUser(user) });
}

async function handleLogout(env, request, body) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });
  const auth = await authUser(env, request, body);
  if (auth) await storeDel(env, 'session:' + auth.token);
  return json(200, { ok: true });
}

async function handleSession(env, request, body) {
  const auth = await authUser(env, request, body);
  if (!auth) return json(401, { ok: false, error: 'সেশন শেষ। আবার লগ ইন করুন।' });
  const team = await storeGet(env, 'team:' + auth.user.username);
  return json(200, {
    ok: true,
    user: publicUser(auth.user),
    team: team ? { owner: team.owner, name: team.name } : null,
  });
}

async function teamView(env, ownerUsername) {
  const team = await storeGet(env, 'team:' + ownerUsername);
  if (!team) return null;
  const members = [];
  for (const u of team.members) {
    const mu = await storeGet(env, 'user:' + u);
    if (mu) members.push(publicUser(mu));
  }
  const requests = [];
  for (const r of team.requests || []) {
    const ru = await storeGet(env, 'user:' + r.from);
    requests.push({ ...r, name: ru ? ru.name : r.from });
  }
  return { owner: team.owner, name: team.name, members, requests, createdAt: team.createdAt };
}

async function handleTeam(env, request, body) {
  const { auth, error } = await requireAuth(env, request, body);
  if (error) return error;
  const me = auth.user;
  const action = body.action || 'getteamstate';

  if (action === 'getteamstate') {
    const ownTeam = await teamView(env, me.username);
    const joined = [];
    for (const owner of me.teams || [me.username]) {
      if (owner === me.username) continue;
      const t = await teamView(env, owner);
      if (t) joined.push(t);
    }
    const pendingCount = (ownTeam?.requests || []).filter((r) => r.status === 'pending').length;
    return json(200, { ok: true, ownTeam, joinedTeams: joined, outgoing: me.outgoing || [], pendingCount });
  }

  if (action === 'renameteam') {
    const name = (body.name || '').trim();
    if (!name || name.length > 60) return json(400, { ok: false, error: 'টিমের নাম দিন (সর্বোচ্চ ৬০ অক্ষর)।' });
    const team = await storeGet(env, 'team:' + me.username);
    team.name = name;
    await storePut(env, 'team:' + me.username, team);
    return json(200, { ok: true, team: await teamView(env, me.username) });
  }

  if (action === 'removemember') {
    const member = (body.member || '').trim().toLowerCase();
    if (member === me.username) return json(400, { ok: false, error: 'নিজেকে সরানো যাবে না।' });
    const team = await storeGet(env, 'team:' + me.username);
    if (!team.members.includes(member)) return json(404, { ok: false, error: 'এই সদস্য টিমে নেই।' });
    team.members = team.members.filter((m) => m !== member);
    team.requests = (team.requests || []).map((r) =>
      r.from === member && r.status === 'approved' ? { ...r, status: 'rejected' } : r);
    await storePut(env, 'team:' + me.username, team);
    const mu = await storeGet(env, 'user:' + member);
    if (mu) {
      mu.teams = (mu.teams || []).filter((t) => t !== me.username);
      await storePut(env, 'user:' + member, mu);
      await pushNotif(env, member, { type: 'removed', text: me.name + ' আপনাকে টিম থেকে সরিয়েছেন।', from: me.username });
    }
    return json(200, { ok: true, team: await teamView(env, me.username) });
  }

  if (action === 'leaveteam') {
    const owner = (body.owner || '').trim().toLowerCase();
    if (owner === me.username) return json(400, { ok: false, error: 'নিজের টিম ছাড়া যাবে না।' });
    const team = await storeGet(env, 'team:' + owner);
    if (!team || !team.members.includes(me.username)) {
      return json(404, { ok: false, error: 'আপনি এই টিমের সদস্য নন।' });
    }
    team.members = team.members.filter((m) => m !== me.username);
    await storePut(env, 'team:' + owner, team);
    me.teams = (me.teams || []).filter((t) => t !== owner);
    me.outgoing = (me.outgoing || []).filter((o) => o.to !== owner);
    await storePut(env, 'user:' + me.username, me);
    await pushNotif(env, owner, { type: 'left', text: me.name + ' টিম ছেড়েছেন।', from: me.username });
    return json(200, { ok: true });
  }

  return json(400, { ok: false, error: 'অজানা action।' });
}

async function handleJoin(env, request, body) {
  const { auth, error } = await requireAuth(env, request, body);
  if (error) return error;
  const me = auth.user;
  const action = body.action || 'requestjoinbyusername';

  if (action === 'requestjoinbyusername') {
    const target = (body.username || '').trim().toLowerCase();
    if (!target) return json(400, { ok: false, error: 'ইউজারনেম দিন।' });
    if (target === me.username) return json(400, { ok: false, error: 'নিজের টিমে যোগ দেওয়ার দরকার নেই — এটাই আপনার টিম।' });
    const targetUser = await storeGet(env, 'user:' + target);
    if (!targetUser) return json(404, { ok: false, error: 'এই ইউজারনেমের কোনো রাইডার পাওয়া যায়নি।' });
    const team = await storeGet(env, 'team:' + target);
    if (!team) return json(404, { ok: false, error: 'টিম পাওয়া যায়নি।' });
    if (team.members.includes(me.username)) {
      return json(400, { ok: false, error: 'আপনি ইতিমধ্যে এই টিমের সদস্য।' });
    }
    const existing = (team.requests || []).find((r) => r.from === me.username && r.status === 'pending');
    if (existing) return json(400, { ok: false, error: 'অনুরোধ ইতিমধ্যে অপেক্ষমাণ আছে।' });
    team.requests = team.requests || [];
    team.requests.push({ from: me.username, status: 'pending', ts: Date.now() });
    await storePut(env, 'team:' + target, team);
    me.outgoing = me.outgoing || [];
    me.outgoing = me.outgoing.filter((o) => o.to !== target);
    me.outgoing.push({ to: target, toName: targetUser.name, status: 'pending', ts: Date.now() });
    await storePut(env, 'user:' + me.username, me);
    await pushNotif(env, target, {
      type: 'join_request', from: me.username,
      text: me.name + ' (@' + me.username + ') আপনার টিমে যোগ দিতে চায়।',
    });
    return json(200, { ok: true, message: 'অনুরোধ পাঠানো হয়েছে। অনুমোদনের অপেক্ষায় আছে।' });
  }

  if (action === 'respondtorequest') {
    const from = (body.from || '').trim().toLowerCase();
    const approve = body.approve === true || body.decision === 'approve';
    const team = await storeGet(env, 'team:' + me.username);
    const reqItem = (team.requests || []).find((r) => r.from === from && r.status === 'pending');
    if (!reqItem) return json(404, { ok: false, error: 'এই অনুরোধটি অপেক্ষমাণ নেই।' });
    reqItem.status = approve ? 'approved' : 'rejected';
    reqItem.decidedAt = Date.now();
    if (approve && !team.members.includes(from)) team.members.push(from);
    await storePut(env, 'team:' + me.username, team);
    const ru = await storeGet(env, 'user:' + from);
    if (ru) {
      ru.outgoing = (ru.outgoing || []).map((o) =>
        o.to === me.username ? { ...o, status: approve ? 'approved' : 'rejected' } : o);
      if (approve && !(ru.teams || []).includes(me.username)) {
        ru.teams = [...(ru.teams || []), me.username];
      }
      await storePut(env, 'user:' + from, ru);
      await pushNotif(env, from, {
        type: approve ? 'join_approved' : 'join_rejected', from: me.username,
        text: approve
          ? me.name + ' আপনার টিমে যোগ দেওয়ার অনুরোধ অনুমোদন করেছেন।'
          : me.name + ' আপনার টিমে যোগ দেওয়ার অনুরোধ প্রত্যাখ্যান করেছেন।',
      });
    }
    return json(200, { ok: true, approved: approve });
  }

  return json(400, { ok: false, error: 'অজানা action।' });
}

async function myTeamUsernames(env, me) {
  const owners = new Set(me.teams || [me.username]);
  owners.add(me.username);
  const users = new Set();
  for (const owner of owners) {
    const team = await storeGet(env, 'team:' + owner);
    if (team) for (const m of team.members) users.add(m);
  }
  return users;
}

async function todayKm(env, username, date) {
  const track = await storeGet(env, 'track:' + username + ':' + date);
  return track ? (track.totalKm || 0) : 0;
}

async function handleLocation(env, request, body) {
  const { auth, error } = await requireAuth(env, request, body);
  if (error) return error;
  const me = auth.user;
  const url = new URL(request.url);
  const action = body.action || url.searchParams.get('action') || 'getliveteam';

  if (action === 'updatelocation') {
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return json(400, { ok: false, error: 'অবৈধ অবস্থান।' });
    }
    const deliveryOn = body.deliveryOn === true;
    const now = Date.now();
    const date = todayStr();
    const prev = await storeGet(env, 'loc:' + me.username);
    const loc = {
      username: me.username, lat, lng,
      accuracy: Number(body.accuracy) || null,
      speed: Number(body.speed) || null,
      deliveryOn, updatedAt: now,
    };
    await storePut(env, 'loc:' + me.username, loc);
    const trackKey = 'track:' + me.username + ':' + date;
    let track = await storeGet(env, trackKey);
    if (!track) track = { username: me.username, date, points: [], totalKm: 0 };
    const last = track.points[track.points.length - 1];
    let appended = false;
    if (!last) {
      track.points.push({ lat, lng, ts: now, speed: loc.speed });
      appended = true;
    } else {
      const movedKm = haversineKm(last.lat, last.lng, lat, lng);
      if (movedKm * 1000 >= TRACK_MIN_DIST_M || now - last.ts >= TRACK_MIN_TIME_MS) {
        track.totalKm += movedKm;
        track.points.push({ lat, lng, ts: now, speed: loc.speed });
        appended = true;
      }
    }
    if (appended) await storePut(env, trackKey, track);
    loc.todayKm = track.totalKm;
    const nearby = [];
    if (deliveryOn) {
      const radiusM = Math.min(1000, Math.max(200, Number(body.alertRadius) || 500));
      const teammates = await myTeamUsernames(env, me);
      for (const other of teammates) {
        if (other === me.username) continue;
        const oLoc = await storeGet(env, 'loc:' + other);
        if (!oLoc || !oLoc.deliveryOn || now - oLoc.updatedAt > LIVE_MAX_AGE_MS) continue;
        const dKm = haversineKm(lat, lng, oLoc.lat, oLoc.lng);
        if (dKm * 1000 <= radiusM) {
          const otherUser = await storeGet(env, 'user:' + other);
          nearby.push({ username: other, name: otherUser ? otherUser.name : other, distanceM: Math.round(dKm * 1000) });
          for (const [who, whom, whomName] of [
            [me.username, other, otherUser ? otherUser.name : other],
            [other, me.username, me.name],
          ]) {
            const nDoc = await storeGet(env, 'notifs:' + who);
            const recent = (nDoc?.items || []).some((n) =>
              n.type === 'nearby' && n.from === whom && now - n.ts < ALERT_COOLDOWN_MS);
            if (!recent) {
              await pushNotif(env, who, {
                type: 'nearby', from: whom,
                text: whomName + ' তোমার কাছে আছে',
              });
            }
          }
        }
      }
    }
    return json(200, { ok: true, appended, todayKm: track.totalKm, nearby });
  }

  if (action === 'getliveteam') {
    const now = Date.now();
    const date = todayStr();
    const teammates = await myTeamUsernames(env, me);
    const riders = [];
    for (const u of teammates) {
      const loc = await storeGet(env, 'loc:' + u);
      if (!loc || !loc.deliveryOn || now - loc.updatedAt > LIVE_MAX_AGE_MS) continue;
      const uDoc = await storeGet(env, 'user:' + u);
      riders.push({
        username: u,
        name: uDoc ? uDoc.name : u,
        lat: loc.lat, lng: loc.lng,
        accuracy: loc.accuracy, speed: loc.speed,
        updatedAt: loc.updatedAt,
        isMe: u === me.username,
        todayKm: await todayKm(env, u, date),
      });
    }
    riders.sort((a, b) => (a.isMe ? -1 : b.isMe ? 1 : a.name.localeCompare(b.name)));
    const ownTeam = await storeGet(env, 'team:' + me.username);
    const pendingCount = (ownTeam?.requests || []).filter((r) => r.status === 'pending').length;
    const myLoc = await storeGet(env, 'loc:' + me.username);
    return json(200, { ok: true, riders, pendingCount, me: publicUser(me), myLocation: myLoc || null });
  }

  return json(400, { ok: false, error: 'অজানা action।' });
}

async function handleHistory(env, request, body) {
  const { auth, error } = await requireAuth(env, request, body);
  if (error) return error;
  const me = auth.user;
  const url = new URL(request.url);
  const date = (body.date || url.searchParams.get('date') || todayStr()).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return json(400, { ok: false, error: 'তারিখ YYYY-MM-DD হতে হবে।' });
  }
  const who = ((body.username || url.searchParams.get('username') || me.username) + '').trim().toLowerCase();
  if (who !== me.username) {
    const owners = new Set(me.teams || [me.username]);
    let shared = false;
    for (const owner of owners) {
      const team = await storeGet(env, 'team:' + owner);
      if (team && team.members.includes(who)) { shared = true; break; }
    }
    if (!shared) return json(403, { ok: false, error: 'এই রাইডারের ইতিহাস দেখার অনুমতি নেই।' });
  }
  const track = await storeGet(env, 'track:' + who + ':' + date);
  const points = track ? track.points : [];
  let totalKm = 0;
  for (let i = 1; i < points.length; i++) {
    totalKm += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  const stops = computeStops(points);
  const whoDoc = await storeGet(env, 'user:' + who);
  return json(200, {
    ok: true,
    username: who,
    name: whoDoc ? whoDoc.name : who,
    date,
    totalKm: Math.round(totalKm * 100) / 100,
    stopCount: stops.length,
    stops,
    points,
    pointCount: points.length,
  });
}

async function handleNotifications(env, request, body) {
  const { auth, error } = await requireAuth(env, request, body);
  if (error) return error;
  const me = auth.user;
  const action = body.action || 'getnotifications';
  const key = 'notifs:' + me.username;
  if (action === 'markread') {
    const doc = (await storeGet(env, key)) || { username: me.username, items: [] };
    doc.items = doc.items.map((n) => ({ ...n, read: true }));
    await storePut(env, key, doc);
    return json(200, { ok: true, unread: 0, items: doc.items });
  }
  const doc = (await storeGet(env, key)) || { username: me.username, items: [] };
  const unread = doc.items.filter((n) => !n.read).length;
  return json(200, { ok: true, unread, items: doc.items });
}

/* ================= router ================= */

const ROUTES = {
  '/api/signup': handleSignup,
  '/api/login': handleLogin,
  '/api/logout': handleLogout,
  '/api/session': handleSession,
  '/api/team': handleTeam,
  '/api/join': handleJoin,
  '/api/location': handleLocation,
  '/api/history': handleHistory,
  '/api/notifications': handleNotifications,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const handler = ROUTES[url.pathname];
    if (handler) {
      try {
        const body = request.method === 'POST' ? await readBody(request) : {};
        return await handler(env, request, body);
      } catch (e) {
        return json(500, { ok: false, error: 'সার্ভার ত্রুটি: ' + (e && e.message ? e.message : 'অজানা') });
      }
    }
    // Static frontend via the Pages ASSETS binding.
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
};
