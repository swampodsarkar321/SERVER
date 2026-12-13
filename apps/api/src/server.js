import http from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { rankForRR, computeRRDelta, computeMMR } from './rank.js';

/**
 * ARENA X account/service API (Node stdlib only — no dependencies to audit).
 *
 * Security: passwords hashed with scrypt (per-user salt, timing-safe compare),
 * sessions are HMAC-SHA256 signed tokens, rank/MMR are computed HERE from
 * reported raw stats (clients can never submit RR directly), JSON body size is
 * capped, and auth endpoints are rate-limited per IP.
 *
 * Persistence: local JSON store at apps/api/data/db.json for zero-setup dev.
 * Set DATABASE_URL and apply database/schema.sql for PostgreSQL production —
 * see docs/DEPLOYMENT.md. The store interface (load/save below) is the seam.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.API_PORT ?? process.env.PORT ?? '3001', 10);
const SECRET = process.env.API_SECRET ?? 'dev-only-change-me-set-API_SECRET-in-production';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? 'arena-x-admin-dev';
if (SECRET === 'dev-only-change-me-set-API_SECRET-in-production' || ADMIN_TOKEN === 'arena-x-admin-dev') {
  console.warn('[api] WARNING: default API_SECRET/ADMIN_TOKEN in use — set real values via .env before any public deployment.');
}
const DB_PATH = process.env.API_DB ?? join(__dirname, '..', 'data', 'db.json');

function defaultDb() {
  return { users: {}, profiles: {}, matches: [], friendRequests: [], friends: {}, clans: [], tournaments: [], reports: [] };
}
function loadDb() {
  try {
    if (existsSync(DB_PATH)) return { ...defaultDb(), ...JSON.parse(readFileSync(DB_PATH, 'utf8')) };
  } catch (e) { console.error('[api] failed to load db, starting fresh:', e.message); }
  return defaultDb();
}
let db = loadDb();
function saveDb() {
  try {
    mkdirSync(dirname(DB_PATH), { recursive: true });
    writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
  } catch (e) { console.error('[api] failed to persist db:', e.message); }
}

// ------------------------------------------------------------------ crypto/auth
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
function signToken(username) {
  const payload = Buffer.from(JSON.stringify({ sub: username, exp: Date.now() + 7 * 24 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token) {
  if (!token) return null;
  const [payload, sig] = String(token).split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Date.now() || !data.sub) return null;
    return data.sub;
  } catch { return null; }
}
function authUser(req) {
  const m = (req.headers.authorization ?? '').match(/^Bearer (.+)$/);
  return m ? verifyToken(m[1]) : null;
}
function newProfile(username) {
  return {
    username, rankRR: 0, mmr: 1000, wins: 0, losses: 0, kills: 0, deaths: 0, headshots: 0,
    matchesPlayed: 0, placementMatches: 0, credits: 250,
    cosmetics: ['standard'], equippedCosmetic: 'standard',
    operator: 'BREACHER', primaryWeapon: 'AR-01', secondaryWeapon: 'P-01',
    createdAt: new Date().toISOString(),
  };
}
const keyOf = (u) => String(u).toLowerCase();
const VALID_NAME = /^[A-Za-z0-9 _-]{3,16}$/;
const VALID_OPERATORS = ['BREACHER', 'SENTINEL', 'SCOUT'];
const VALID_PRIMARY = ['AR-01', 'SMG-02', 'DMR-03', 'SR-04', 'SG-05'];
const VALID_SECONDARY = ['P-01'];

// ------------------------------------------------------------------ http helpers
const rateBuckets = new Map();
function rateLimited(req, path) {
  const key = `${req.socket.remoteAddress}:${path}`;
  const now = Date.now();
  const bucket = (rateBuckets.get(key) ?? []).filter((t) => now - t < 60000);
  bucket.push(now);
  rateBuckets.set(key, bucket);
  return bucket.length > 30;
}
function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PATCH,OPTIONS', 'access-control-allow-headers': 'content-type,authorization,x-admin-token' });
  res.end(text);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 65536) { reject(new Error('body-too-large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid-json')); }
    });
    req.on('error', reject);
  });
}
const publicProfile = (p) => p ? { ...p, rank: rankForRR(p.rankRR).name } : null;

// ------------------------------------------------------------------ routes
async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  const method = req.method ?? 'GET';
  if (method === 'OPTIONS') { sendJson(res, 204, {}); return; }

  try {
    if (path === '/health' && method === 'GET') return sendJson(res, 200, { ok: true, service: 'arena-x-api', time: new Date().toISOString() });
    if (path === '/' && method === 'GET') return sendJson(res, 200, { service: 'ARENA X API', status: 'ok', endpoints: ['/health', '/auth/register', '/auth/login', '/profile', '/matches/report', '/leaderboard', '/social/friends', '/clans', '/tournaments', '/admin'] });

    // Admin dashboard page (static) + stats API
    if (path === '/admin' && method === 'GET') {
      const adminPath = join(__dirname, '..', '..', 'admin', 'index.html');
      if (existsSync(adminPath)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(readFileSync(adminPath, 'utf8'));
        return;
      }
      return sendJson(res, 404, { error: 'admin dashboard not found' });
    }
    if (path === '/admin/stats' && method === 'GET') {
      if ((req.headers['x-admin-token'] ?? '') !== ADMIN_TOKEN) return sendJson(res, 401, { error: 'invalid admin token' });
      const users = Object.values(db.profiles).map((p) => publicProfile(p));
      return sendJson(res, 200, {
        users: users.length, matches: db.matches.length, tournaments: db.tournaments.length,
        clans: db.clans.length, openReports: db.reports.filter((r) => r.status === 'open').length,
        leaderboardTop: [...users].sort((a, b) => b.rankRR - a.rankRR).slice(0, 10),
        recentMatches: db.matches.slice(-10).reverse(),
        reports: db.reports.slice(-10).reverse(),
      });
    }

    // ---- Auth
    if (path === '/auth/register' && method === 'POST') {
      if (rateLimited(req, path)) return sendJson(res, 429, { error: 'too many attempts — try again shortly' });
      const { username, password } = await readBody(req).catch((e) => { throw Object.assign(new Error(e.message === 'body-too-large' ? 'Request too large' : 'Invalid JSON'), { status: 400 }); });
      if (!VALID_NAME.test(username ?? '')) return sendJson(res, 400, { error: 'Callsign must be 3-16 letters, numbers, spaces, _ or -' });
      if (!password || String(password).length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
      const key = keyOf(username);
      if (db.users[key]) return sendJson(res, 409, { error: 'Callsign already registered' });
      db.users[key] = { username, passHash: hashPassword(String(password)), createdAt: new Date().toISOString() };
      db.profiles[key] = newProfile(username);
      saveDb();
      return sendJson(res, 201, { ok: true, username, token: signToken(username), profile: publicProfile(db.profiles[key]) });
    }
    if (path === '/auth/login' && method === 'POST') {
      if (rateLimited(req, path)) return sendJson(res, 429, { error: 'too many attempts — try again shortly' });
      const { username, password } = await readBody(req).catch(() => ({}));
      const user = db.users[keyOf(username ?? '')];
      if (!user || !verifyPassword(String(password ?? ''), user.passHash)) return sendJson(res, 401, { error: 'Invalid callsign or password' });
      if (!db.profiles[keyOf(user.username)]) db.profiles[keyOf(user.username)] = newProfile(user.username);
      return sendJson(res, 200, { ok: true, username: user.username, token: signToken(user.username), profile: publicProfile(db.profiles[keyOf(user.username)]) });
    }

    // ---- Profile
    if (path === '/profile' && method === 'GET') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      return sendJson(res, 200, { profile: publicProfile(db.profiles[keyOf(sub)]) });
    }
    if (path === '/profile' && method === 'PATCH') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const body = await readBody(req).catch(() => ({}));
      const p = db.profiles[keyOf(sub)];
      if (!p) return sendJson(res, 404, { error: 'profile not found' });
      if (body.operator && VALID_OPERATORS.includes(body.operator)) p.operator = body.operator;
      if (body.primaryWeapon && VALID_PRIMARY.includes(body.primaryWeapon)) p.primaryWeapon = body.primaryWeapon;
      if (body.secondaryWeapon && VALID_SECONDARY.includes(body.secondaryWeapon)) p.secondaryWeapon = body.secondaryWeapon;
      if (body.equippedCosmetic && p.cosmetics.includes(body.equippedCosmetic)) p.equippedCosmetic = body.equippedCosmetic;
      saveDb();
      return sendJson(res, 200, { profile: publicProfile(p) });
    }

    // ---- Matches (RR computed server-side; client-sent rr fields are ignored)
    if (path === '/matches/report' && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const body = await readBody(req).catch(() => ({}));
      const p = db.profiles[keyOf(sub)];
      if (!p) return sendJson(res, 404, { error: 'profile not found' });
      const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : d);
      const stats = {
        won: body.won === true,
        roundsFor: num(body.roundsFor), roundsAgainst: num(body.roundsAgainst),
        kills: num(body.kills), deaths: num(body.deaths), headshots: num(body.headshots),
        objectivesDone: num(body.objectivesDone),
        mode: typeof body.mode === 'string' ? body.mode.slice(0, 32) : 'xcore',
      };
      const placement = p.placementMatches < 5;
      const rrDelta = computeRRDelta({ ...stats, playerRounds: stats.roundsFor + stats.roundsAgainst, placement });
      const opponentAvg = Number.isFinite(Number(body.opponentAvgRR)) ? Number(body.opponentAvgRR) : p.rankRR;
      const mmrDelta = computeMMR(p.mmr, stats.won, opponentAvg, p.rankRR) - p.mmr;
      p.rankRR = Math.max(0, p.rankRR + rrDelta);
      p.mmr = Math.max(100, p.mmr + mmrDelta);
      if (stats.won) p.wins++; else p.losses++;
      p.kills += stats.kills; p.deaths += stats.deaths; p.headshots += stats.headshots;
      p.matchesPlayed++;
      if (placement) p.placementMatches++;
      p.credits += (stats.won ? 120 : 60) + stats.kills * 5 + stats.objectivesDone * 25;
      const record = { id: crypto.randomUUID(), username: p.username, ...stats, rrDelta, mmrDelta, at: new Date().toISOString() };
      db.matches.push(record);
      saveDb();
      return sendJson(res, 201, { ok: true, rrDelta, mmrDelta, profile: publicProfile(p), match: record });
    }
    if (path === '/leaderboard' && method === 'GET') {
      const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') ?? '50', 10) || 50));
      const rows = Object.values(db.profiles)
        .map((p) => ({ username: p.username, rankRR: p.rankRR, rank: rankForRR(p.rankRR).name, wins: p.wins, losses: p.losses, kills: p.kills, deaths: p.deaths }))
        .sort((a, b) => b.rankRR - a.rankRR).slice(0, limit);
      return sendJson(res, 200, { leaderboard: rows });
    }
    if (path === '/matches' && method === 'GET') {
      const sub = authUser(req);
      const forUser = url.searchParams.get('username');
      if (!sub && !forUser) return sendJson(res, 401, { error: 'unauthorized' });
      const target = (forUser ?? sub).toLowerCase();
      return sendJson(res, 200, { matches: db.matches.filter((m) => m.username.toLowerCase() === target).slice(-25).reverse() });
    }

    // ---- Social: friends / report
    if (path === '/social/friends' && method === 'GET') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const key = keyOf(sub);
      return sendJson(res, 200, {
        friends: (db.friends[key] ?? []).map((n) => ({ username: n, status: 'offline (API presence via game server)' })),
        pending: db.friendRequests.filter((r) => r.to === key && r.status === 'pending'),
      });
    }
    if (path === '/social/friends/request' && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const { to } = await readBody(req).catch(() => ({}));
      const toKey = keyOf(to ?? '');
      if (!db.users[toKey]) return sendJson(res, 404, { error: 'user not found' });
      if (toKey === keyOf(sub)) return sendJson(res, 400, { error: 'cannot friend yourself' });
      db.friendRequests.push({ from: keyOf(sub), to: toKey, status: 'pending', at: new Date().toISOString() });
      saveDb();
      return sendJson(res, 201, { ok: true });
    }
    if (path === '/social/friends/respond' && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const { from, accept } = await readBody(req).catch(() => ({}));
      const reqEntry = db.friendRequests.find((r) => r.from === keyOf(from ?? '') && r.to === keyOf(sub) && r.status === 'pending');
      if (!reqEntry) return sendJson(res, 404, { error: 'no pending request' });
      reqEntry.status = accept ? 'accepted' : 'declined';
      if (accept) {
        db.friends[keyOf(sub)] = [...new Set([...(db.friends[keyOf(sub)] ?? []), from])];
        db.friends[keyOf(from)] = [...new Set([...(db.friends[keyOf(from)] ?? []), sub])];
      }
      saveDb();
      return sendJson(res, 200, { ok: true, status: reqEntry.status });
    }
    if (path === '/social/report' && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const { target, reason } = await readBody(req).catch(() => ({}));
      if (!target || !reason) return sendJson(res, 400, { error: 'target and reason are required' });
      db.reports.push({ id: crypto.randomUUID(), reporter: sub, target: String(target).slice(0, 32), reason: String(reason).slice(0, 280), status: 'open', at: new Date().toISOString() });
      saveDb();
      return sendJson(res, 201, { ok: true, note: 'Report received. Moderation reviews via the admin dashboard (/admin).' });
    }

    // ---- Clans
    if (path === '/clans' && method === 'GET') return sendJson(res, 200, { clans: db.clans });
    if (path === '/clans' && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const { name } = await readBody(req).catch(() => ({}));
      if (!VALID_NAME.test(name ?? '')) return sendJson(res, 400, { error: 'clan name must be 3-16 valid characters' });
      const clan = { id: crypto.randomUUID(), name, leader: sub, members: [sub], createdAt: new Date().toISOString() };
      db.clans.push(clan); saveDb();
      return sendJson(res, 201, { clan });
    }
    const clanJoin = path.match(/^\/clans\/([^/]+)\/join$/);
    if (clanJoin && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const clan = db.clans.find((c) => c.id === clanJoin[1]);
      if (!clan) return sendJson(res, 404, { error: 'clan not found' });
      if (!clan.members.includes(sub)) clan.members.push(sub);
      saveDb();
      return sendJson(res, 200, { clan });
    }

    // ---- Tournaments (host/admin-verified result reporting)
    if (path === '/tournaments' && method === 'GET') return sendJson(res, 200, { tournaments: db.tournaments });
    if (path === '/tournaments' && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const { name, format, size } = await readBody(req).catch(() => ({}));
      if (!name) return sendJson(res, 400, { error: 'name is required' });
      const t = {
        id: crypto.randomUUID(), name: String(name).slice(0, 64),
        format: format === 'double' ? 'double-elimination' : 'single-elimination',
        size: [4, 8, 16].includes(size) ? size : 8,
        host: sub, teams: [], matches: [], state: 'open', createdAt: new Date().toISOString(),
      };
      db.tournaments.push(t); saveDb();
      return sendJson(res, 201, { tournament: t });
    }
    const tJoin = path.match(/^\/tournaments\/([^/]+)\/join$/);
    if (tJoin && method === 'POST') {
      const sub = authUser(req);
      if (!sub) return sendJson(res, 401, { error: 'unauthorized' });
      const t = db.tournaments.find((x) => x.id === tJoin[1]);
      if (!t) return sendJson(res, 404, { error: 'tournament not found' });
      const { team } = await readBody(req).catch(() => ({}));
      const teamName = String(team ?? sub).slice(0, 32);
      if (!t.teams.includes(teamName)) t.teams.push(teamName);
      saveDb();
      return sendJson(res, 200, { tournament: t });
    }
    const tReport = path.match(/^\/tournaments\/([^/]+)\/report$/);
    if (tReport && method === 'POST') {
      const sub = authUser(req);
      const isAdmin = (req.headers['x-admin-token'] ?? '') === ADMIN_TOKEN;
      if (!sub && !isAdmin) return sendJson(res, 401, { error: 'unauthorized' });
      const t = db.tournaments.find((x) => x.id === tReport[1]);
      if (!t) return sendJson(res, 404, { error: 'tournament not found' });
      if (!isAdmin && t.host !== sub) return sendJson(res, 403, { error: 'only the tournament host or an admin can report results' });
      const { matchIndex, winner } = await readBody(req).catch(() => ({}));
      const m = t.matches[Number(matchIndex)];
      if (!m) return sendJson(res, 400, { error: 'matchIndex out of range' });
      if (winner !== m.a && winner !== m.b) return sendJson(res, 400, { error: 'winner must be one of the match teams' });
      m.winner = winner; m.verifiedBy = isAdmin ? 'admin' : sub; m.reportedAt = new Date().toISOString();
      saveDb();
      return sendJson(res, 200, { tournament: t });
    }

    return sendJson(res, 404, { error: 'not found', path });
  } catch (e) {
    const status = e.status ?? 400;
    return sendJson(res, status, { error: e.message ?? 'server error' });
  }
}

const server = http.createServer((req, res) => { void handle(req, res); });
server.listen(PORT, () => {
  console.log(`ARENA X API listening on http://localhost:${PORT}`);
  console.log('Endpoints: /health /auth/register /auth/login /profile /matches/report /leaderboard /admin');
});
