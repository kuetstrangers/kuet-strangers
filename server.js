'use strict';
/**
 * KUET Strangers — real-time anonymous 1-to-1 text chat.
 *
 * Design notes
 * - No accounts, names, emails or profiles are collected.
 * - Normal chat messages live only in memory and are dropped when the chat ends.
 * - Only three things are persisted (hashed / minimal) in DATA_FILE:
 *   temporary bans, report/block pair-avoidance, friend-pair tokens, and
 *   reported chats (last 50 messages) for moderation review.
 * - For a large public launch, move the store to Postgres/Redis and run
 *   more than one instance behind a sticky load balancer. See README.md.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'store.json');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const MATCH_WAIT_MS = Number(process.env.MATCH_WAIT_MS || 8000);
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 20000);
const TALK_AGAIN_MS = 60_000;

const MOODS = new Set(['anything', 'small-talk', 'deep-talk', 'fun']);
const INTERESTS = new Set([
  'Coding', 'Robotics', 'Music', 'Football', 'Cricket', 'Movies', 'Anime',
  'Books', 'Gaming', 'Travel', 'Food', 'Photography', 'Poetry', 'Research',
  'Startups', 'Nature'
]);
const REPORT_CATEGORIES = new Set([
  'Abuse or harassment', 'Sexual content', 'Spam, ads or selling',
  'Bot or AI', 'Under 18', 'Danger or threats', 'Other'
]);
const OPENING_QUESTIONS = {
  'anything': [
    'Campus-er kon jayga-ta tomar sobcheye priyo, ar keno?',
    'Ajker diner sobcheye bhalo muhurto konta chilo?',
    'Ekta chhoto jinish bolo jeta tomake khushi kore.'
  ],
  'small-talk': [
    'Cha naki coffee — ar campus-e kothay boshe adda dite bhalo lage?',
    'Weekend-e Khulnay ghure ashar moto priyo jayga konta?',
    'Ekhon ki shuncho ba dekhcho?'
  ],
  'deep-talk': [
    'KUET life tomake nijer somporke ki shikhiyeche?',
    'Bhoi na thakle tumi ki try korte?',
    'Kon obhiggota-ta tomake bodle diyeche?'
  ],
  'fun': [
    'Hall-er khabar niye ekta unpopular opinion dao.',
    'Class-e ghumiye porar sera excuse ki hote pare?',
    'Tomar life ekta movie hole genre konta hoto?'
  ]
};

/* ---------------- persistent store (hashed, minimal) ---------------- */
const store = { bans: {}, banCounts: {}, avoidPairs: {}, reports: [], friendPairs: {} };
function loadStore() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    for (const k of Object.keys(store)) if (parsed[k]) store[k] = parsed[k];
  } catch { /* first run */ }
  pruneStore();
}
let saveTimer = null;
function saveStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(store));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error('store save failed:', e.message); }
  }, 250);
}
function pruneStore() {
  const now = Date.now();
  for (const [k, v] of Object.entries(store.bans)) if (v.until <= now) delete store.bans[k];
  for (const [k, v] of Object.entries(store.avoidPairs)) if (v <= now) delete store.avoidPairs[k];
  store.reports = store.reports.filter(r => now - r.createdAt < 90 * 24 * 3600 * 1000);
}
loadStore();
setInterval(() => { pruneStore(); saveStore(); }, 3600 * 1000).unref();

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const id = () => crypto.randomUUID();
const now = () => Date.now();
const pairKey = (a, b) => [a, b].sort().join(':');

/* ---------------- safety filter ---------------- */
const BANGLA_DIGITS = { '০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9' };
function normalize(text) {
  return text.replace(/[০-৯]/g, d => BANGLA_DIGITS[d]).toLowerCase();
}
const ABUSE = [
  'fuck you', 'bitch', 'whore', 'slut', 'khankir', 'khanki', 'magi', 'chod',
  'baler', 'haramjada', 'shala', 'kutta', 'sex chat', 'nude pic', 'nude dao',
  'video call e aso', 'kiss me', 'send nudes'
];
function checkMessage(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: 'Message khali rakha jabe na.' };
  if (text.length > 1000) return { ok: false, reason: 'Message onek lomba (max 1000 character).' };
  const n = normalize(text);
  const compact = n.replace(/[\s.\-()_]/g, '');
  if (/(?:\+?880|0)1[3-9]\d{8}/.test(compact))
    return { ok: false, code: 'contact', reason: 'Phone number share kora jabe na. Nijer safety-r jonno number, hall ba address dio na.' };
  if (/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/.test(n))
    return { ok: false, code: 'contact', reason: 'Email share kora jabe na.' };
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|bd|io|me|gg|xyz)\b/.test(n))
    return { ok: false, code: 'contact', reason: 'Link share kora jabe na.' };
  if (/(facebook|instagram|telegram|whatsapp|snapchat|discord|tiktok)\b/.test(n) || /(^|\s)@[a-z0-9_.]{3,}/.test(n))
    return { ok: false, code: 'contact', reason: 'Social media ID share kora jabe na.' };
  if (/\b(bkash|nagad|rocket)\b/.test(n) && /(taka|send|pathao|dao|lagbe|dhar)/.test(n))
    return { ok: false, code: 'money', reason: 'Taka chaowa/pathano niye kotha ekhane bondho. Stranger-ke kokhono taka dio na.' };
  const squashed = n.replace(/[^a-z\u0980-\u09ff ]/g, ' ').replace(/\s+/g, ' ');
  for (const w of ABUSE) {
    if (squashed.includes(w))
      return { ok: false, code: 'abuse', reason: 'Ei dhoroner kotha ekhane cholbe na. Bhodro bhabe bolo, nahole chat shesh hobe.' };
  }
  return { ok: true, text };
}

/* ---------------- live state ---------------- */
/** sessionId -> client record */
const clients = new Map();
const queue = [];           // client records waiting for a match
const chats = new Map();    // chatId -> chat
const endedChats = new Map(); // chatId -> {a,b,aWants,bWants,expires}
const connectionLog = new Map(); // ipHash -> [timestamps]

function send(client, obj) {
  if (client && client.ws && client.ws.readyState === 1) {
    try { client.ws.send(JSON.stringify(obj)); } catch { /* socket closing */ }
  }
}
function stats() {
  let online = 0;
  for (const c of clients.values()) if (c.ws && c.ws.readyState === 1) online++;
  return { online, waiting: queue.length, chatting: chats.size * 2 };
}
let statsTimer = null;
function broadcastStats() {
  clearTimeout(statsTimer);
  statsTimer = setTimeout(() => {
    const s = { type: 'stats', ...stats() };
    for (const c of clients.values()) send(c, s);
  }, 300);
}
function isBanned(deviceHash) {
  const b = store.bans[deviceHash];
  return b && b.until > now() ? b : null;
}
function addStrike(client, code) {
  if (!code) return;
  client.strikes = (client.strikes || 0) + 1;
  if (client.strikes >= 3) {
    const count = (store.banCounts[client.deviceHash] || 0) + 1;
    store.banCounts[client.deviceHash] = count;
    const hours = [1, 6, 24, 24 * 7][Math.min(count - 1, 3)];
    store.bans[client.deviceHash] = { until: now() + hours * 3600 * 1000, reason: 'Repeated rule-breaking messages' };
    saveStore();
    send(client, { type: 'banned', until: store.bans[client.deviceHash].until, reason: store.bans[client.deviceHash].reason });
    endChat(client, 'banned', { offerTalkAgain: false });
    removeFromQueue(client);
  } else {
    send(client, { type: 'warning', strikes: client.strikes, message: `Warning ${client.strikes}/3 — abar hole temporary ban hobe.` });
  }
}
function removeFromQueue(client) {
  const i = queue.indexOf(client);
  if (i >= 0) queue.splice(i, 1);
  if (client.queueTimer) { clearTimeout(client.queueTimer); client.queueTimer = null; }
  client.queued = null;
  broadcastStats();
}
function sharedInterests(a, b) {
  return (a.queued?.interests || a.lastPrefs?.interests || [])
    .filter(x => (b.queued?.interests || b.lastPrefs?.interests || []).includes(x));
}
function canMatch(a, b) {
  if (a === b || a.chatId || b.chatId) return false;
  if (!a.ws || a.ws.readyState !== 1 || !b.ws || b.ws.readyState !== 1) return false;
  if (store.avoidPairs[pairKey(a.deviceHash, b.deviceHash)] > now()) return false;
  return true;
}
function matchScore(a, b) {
  let score = 0;
  if (a.queued.mood === b.queued.mood) score += 3;
  if (a.queued.mood === 'anything' || b.queued.mood === 'anything') score += 1;
  score += sharedInterests(a, b).length * 2;
  return score;
}
function tryMatch(client) {
  if (!client.queued || client.chatId) return;
  const waited = now() - client.queued.since;
  let best = null, bestScore = -1;
  for (const other of queue) {
    if (!canMatch(client, other)) continue;
    const otherWaited = now() - other.queued.since;
    const score = matchScore(client, other);
    const goodEnough = score >= 3 || waited >= MATCH_WAIT_MS || otherWaited >= MATCH_WAIT_MS;
    if (goodEnough && score > bestScore) { best = other; bestScore = score; }
  }
  if (best) startChat(client, best);
}
function startChat(a, b, opts = {}) {
  removeFromQueue(a); removeFromQueue(b);
  const chatId = id();
  const mood = a.lastPrefs?.mood === b.lastPrefs?.mood ? a.lastPrefs.mood : 'anything';
  const questions = OPENING_QUESTIONS[mood] || OPENING_QUESTIONS.anything;
  const chat = {
    id: chatId, a, b, startedAt: now(), messages: [],
    counts: { a: 0, b: 0 }, friendPairId: opts.friendPairId || null,
    friendOffer: { a: null, b: null, offered: false },
    opening: questions[Math.floor(Math.random() * questions.length)]
  };
  chats.set(chatId, chat);
  a.chatId = chatId; b.chatId = chatId;
  const shared = sharedInterests(a, b);
  for (const [me, other] of [[a, b], [b, a]]) {
    send(me, {
      type: 'matched', chatId, sharedInterests: shared, mood,
      opening: chat.opening, isFriend: Boolean(opts.friendPairId),
      friendPairId: opts.friendPairId || null, startedAt: chat.startedAt
    });
  }
  broadcastStats();
  return chat;
}
function partnerOf(client) {
  const chat = chats.get(client.chatId);
  if (!chat) return null;
  return chat.a === client ? chat.b : chat.a;
}
function endChat(client, reason, opts = {}) {
  const chat = chats.get(client.chatId);
  if (!chat) return null;
  const partner = chat.a === client ? chat.b : chat.a;
  chats.delete(chat.id);
  client.chatId = null; partner.chatId = null;
  const offer = opts.offerTalkAgain !== false && reason !== 'report' && reason !== 'block' && !chat.friendPairId;
  if (offer) {
    endedChats.set(chat.id, { a: chat.a, b: chat.b, aWants: false, bWants: false, expires: now() + TALK_AGAIN_MS });
    setTimeout(() => endedChats.delete(chat.id), TALK_AGAIN_MS).unref();
  }
  send(client, { type: 'chat_ended', chatId: chat.id, reason, byMe: true, canTalkAgain: offer });
  send(partner, { type: 'chat_ended', chatId: chat.id, reason, byMe: false, canTalkAgain: offer });
  broadcastStats();
  return chat;
}
function friendPresence(client) {
  // tell this client which of their friend pairs are currently online
  const onlinePairs = [];
  for (const pairId of client.friendPairIds || []) {
    for (const other of clients.values()) {
      if (other !== client && other.ws?.readyState === 1 && (other.friendPairIds || []).includes(pairId)) {
        onlinePairs.push(pairId); break;
      }
    }
  }
  send(client, { type: 'friend_presence', onlinePairs });
}
function notifyFriendPresence(pairId) {
  for (const c of clients.values()) {
    if ((c.friendPairIds || []).includes(pairId)) friendPresence(c);
  }
}

/* ---------------- websocket protocol ---------------- */
function handleMessage(client, msg) {
  const type = msg && msg.type;
  switch (type) {
    case 'find': {
      if (client.chatId) return send(client, { type: 'error', message: 'Tumi ekhon ekta chat-e acho.' });
      const ban = isBanned(client.deviceHash);
      if (ban) return send(client, { type: 'banned', until: ban.until, reason: ban.reason });
      const mood = MOODS.has(msg.mood) ? msg.mood : 'anything';
      const interests = Array.isArray(msg.interests)
        ? [...new Set(msg.interests.filter(x => INTERESTS.has(x)))].slice(0, 6) : [];
      client.lastPrefs = { mood, interests };
      removeFromQueue(client);
      client.queued = { mood, interests, since: now() };
      queue.push(client);
      send(client, { type: 'searching', mood, interests, ...stats() });
      broadcastStats();
      tryMatch(client);
      if (client.queued) {
        client.queueTimer = setTimeout(() => tryMatch(client), MATCH_WAIT_MS + 50);
        client.queueTimer.unref?.();
      }
      break;
    }
    case 'cancel_find':
      removeFromQueue(client);
      send(client, { type: 'search_cancelled' });
      break;
    case 'message': {
      const chat = chats.get(client.chatId);
      if (!chat) return send(client, { type: 'error', message: 'Kono active chat nei.' });
      // rate limit: 12 messages / 10s
      const t = now();
      client.msgTimes = (client.msgTimes || []).filter(x => t - x < 10_000);
      if (client.msgTimes.length >= 12) {
        return send(client, { type: 'message_blocked', reason: 'Ektu aste likho — onek druto message jacche.' });
      }
      const check = checkMessage(msg.text);
      if (!check.ok) {
        send(client, { type: 'message_blocked', reason: check.reason });
        addStrike(client, check.code);
        return;
      }
      const hash = sha(check.text.toLowerCase());
      client.recentHashes = (client.recentHashes || []).filter(x => t - x.at < 60_000);
      if (client.recentHashes.filter(x => x.hash === hash).length >= 2) {
        send(client, { type: 'message_blocked', reason: 'Ek-i message bar bar pathano jabe na.' });
        addStrike(client, 'spam');
        return;
      }
      client.recentHashes.push({ hash, at: t });
      client.msgTimes.push(t);
      const side = chat.a === client ? 'a' : 'b';
      const entry = { from: side, text: check.text, at: t };
      chat.messages.push(entry);
      if (chat.messages.length > 200) chat.messages.splice(0, chat.messages.length - 200);
      chat.counts[side]++;
      const partner = partnerOf(client);
      send(client, { type: 'message', mine: true, text: check.text, at: t, clientId: msg.clientId || null });
      send(partner, { type: 'message', mine: false, text: check.text, at: t });
      // friend offer after both sides have really talked
      if (!chat.friendPairId && !chat.friendOffer.offered &&
          chat.counts.a >= 5 && chat.counts.b >= 5) {
        chat.friendOffer.offered = true;
        send(chat.a, { type: 'friend_offer' });
        send(chat.b, { type: 'friend_offer' });
      }
      break;
    }
    case 'typing': {
      const partner = partnerOf(client);
      if (partner) send(partner, { type: 'typing', typing: Boolean(msg.typing) });
      break;
    }
    case 'next':
    case 'end':
      removeFromQueue(client);
      endChat(client, type);
      break;
    case 'talk_again': {
      const ended = endedChats.get(msg.chatId);
      if (!ended || ended.expires < now()) {
        return send(client, { type: 'talk_again_unavailable' });
      }
      if (ended.a === client) ended.aWants = true;
      else if (ended.b === client) ended.bWants = true;
      else return;
      const partner = ended.a === client ? ended.b : ended.a;
      send(partner, { type: 'talk_again_requested', chatId: msg.chatId });
      if (ended.aWants && ended.bWants && !ended.a.chatId && !ended.b.chatId) {
        endedChats.delete(msg.chatId);
        startChat(ended.a, ended.b);
      } else {
        send(client, { type: 'talk_again_waiting', chatId: msg.chatId });
      }
      break;
    }
    case 'report': {
      const chat = chats.get(client.chatId);
      if (!chat) return;
      const partner = partnerOf(client);
      const category = REPORT_CATEGORIES.has(msg.category) ? msg.category : 'Other';
      store.reports.push({
        id: id(), category, createdAt: now(), resolved: false,
        reporterHash: client.deviceHash, reportedHash: partner.deviceHash,
        messages: chat.messages.slice(-50)
      });
      store.avoidPairs[pairKey(client.deviceHash, partner.deviceHash)] = now() + 365 * 24 * 3600 * 1000;
      saveStore();
      endChat(client, 'report', { offerTalkAgain: false });
      send(client, { type: 'report_received' });
      break;
    }
    case 'block': {
      const partner = partnerOf(client);
      if (!partner) return;
      store.avoidPairs[pairKey(client.deviceHash, partner.deviceHash)] = now() + 30 * 24 * 3600 * 1000;
      saveStore();
      endChat(client, 'block', { offerTalkAgain: false });
      send(client, { type: 'blocked_done' });
      break;
    }
    case 'friend_answer': {
      const chat = chats.get(client.chatId);
      if (!chat || chat.friendPairId) return;
      const side = chat.a === client ? 'a' : 'b';
      chat.friendOffer[side] = Boolean(msg.accept);
      if (chat.friendOffer.a === true && chat.friendOffer.b === true) {
        const pairId = id();
        const tokenA = crypto.randomBytes(24).toString('hex');
        const tokenB = crypto.randomBytes(24).toString('hex');
        store.friendPairs[pairId] = {
          aHash: sha(tokenA), bHash: sha(tokenB), createdAt: now()
        };
        saveStore();
        chat.friendPairId = pairId;
        chat.a.friendPairIds = [...new Set([...(chat.a.friendPairIds || []), pairId])];
        chat.b.friendPairIds = [...new Set([...(chat.b.friendPairIds || []), pairId])];
        send(chat.a, { type: 'friend_added', pairId, token: tokenA });
        send(chat.b, { type: 'friend_added', pairId, token: tokenB });
        notifyFriendPresence(pairId);
      } else if (chat.friendOffer.a === false || chat.friendOffer.b === false) {
        send(chat.a, { type: 'friend_declined' });
        send(chat.b, { type: 'friend_declined' });
        chat.friendOffer = { a: null, b: null, offered: true };
      }
      break;
    }
    case 'friend_invite': {
      const pairId = String(msg.pairId || '');
      if (!(client.friendPairIds || []).includes(pairId) || client.chatId) return;
      for (const other of clients.values()) {
        if (other !== client && other.ws?.readyState === 1 &&
            (other.friendPairIds || []).includes(pairId) && !other.chatId) {
          removeFromQueue(other);
          send(other, { type: 'friend_invite', pairId });
          send(client, { type: 'friend_invite_sent', pairId });
          client.pendingFriendInvite = pairId;
          return;
        }
      }
      send(client, { type: 'error', message: 'Bondhu ekhon online nei ba chat-e ache.' });
      break;
    }
    case 'friend_invite_answer': {
      const pairId = String(msg.pairId || '');
      if (!(client.friendPairIds || []).includes(pairId)) return;
      for (const other of clients.values()) {
        if (other !== client && other.pendingFriendInvite === pairId &&
            (other.friendPairIds || []).includes(pairId)) {
          other.pendingFriendInvite = null;
          if (msg.accept && !client.chatId && !other.chatId) {
            removeFromQueue(client); removeFromQueue(other);
            startChat(other, client, { friendPairId: pairId });
          } else {
            send(other, { type: 'friend_invite_declined', pairId });
          }
          return;
        }
      }
      break;
    }
    case 'ping':
      send(client, { type: 'pong', at: now() });
      break;
    default:
      send(client, { type: 'error', message: 'Unknown request.' });
  }
}

/* ---------------- http ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json'
};
function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'self'; form-action 'self'");
}
const server = http.createServer((req, res) => {
  securityHeaders(res);
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ...stats() }));
  }
  if (url.pathname === '/api/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(stats()));
  }
  if (url.pathname === '/api/admin/reports') {
    if (!ADMIN_TOKEN || req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
      res.writeHead(404); return res.end('Not found');
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(store.reports.filter(r => !r.resolved)));
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
      req.on('end', () => {
        try {
          const { reportId, banHours } = JSON.parse(body || '{}');
          const report = store.reports.find(r => r.id === reportId);
          if (!report) { res.writeHead(404); return res.end('{}'); }
          report.resolved = true;
          if (Number(banHours) > 0) {
            store.bans[report.reportedHash] = {
              until: now() + Number(banHours) * 3600 * 1000, reason: 'Report review: ' + report.category
            };
          }
          saveStore();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch { res.writeHead(400); res.end('{}'); }
      });
      return;
    }
  }
  // static files
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.normalize(path.join(PUBLIC_DIR, filePath));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // SPA fallback for /safety, /help etc.
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
        if (e2) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(html);
      });
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': filePath.endsWith('.html') ? 'no-cache' : 'public, max-age=3600'
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
wss.on('connection', (ws, req) => {
  const ip = (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for'])
    ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
    : req.socket.remoteAddress || 'unknown';
  const ipHash = sha(ip);
  const t = now();
  const recent = (connectionLog.get(ipHash) || []).filter(x => t - x < 60_000);
  recent.push(t); connectionLog.set(ipHash, recent);
  if (recent.length > 30) { ws.close(1013, 'Too many connections'); return; }

  let client = null;
  const helloTimer = setTimeout(() => { if (!client) ws.close(1008, 'Hello timeout'); }, 10_000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!client) {
      if (msg.type !== 'hello') return;
      clearTimeout(helloTimer);
      const sessionId = String(msg.sessionId || id()).slice(0, 80);
      const deviceHash = sha(String(msg.deviceId || sessionId).slice(0, 120));
      client = clients.get(sessionId);
      if (client && client.deviceHash !== deviceHash) client = null;
      if (!client) {
        client = {
          sessionId, deviceHash, ws: null, chatId: null, queued: null,
          lastPrefs: { mood: 'anything', interests: [] }, strikes: 0,
          friendPairIds: [], msgTimes: [], recentHashes: []
        };
        clients.set(sessionId, client);
      }
      if (client.disconnectTimer) { clearTimeout(client.disconnectTimer); client.disconnectTimer = null; }
      const wasInChat = Boolean(client.chatId);
      client.ws = ws;
      // validate friend tokens
      const pairs = Array.isArray(msg.friends) ? msg.friends.slice(0, 100) : [];
      client.friendPairIds = pairs.filter(f => {
        const rec = store.friendPairs[f.pairId];
        return rec && (rec.aHash === sha(f.token || '') || rec.bHash === sha(f.token || ''));
      }).map(f => f.pairId);
      const ban = isBanned(deviceHash);
      send(client, { type: 'welcome', sessionId, ...stats(), resumedChat: wasInChat });
      if (ban) send(client, { type: 'banned', until: ban.until, reason: ban.reason });
      if (wasInChat) {
        const chat = chats.get(client.chatId);
        const partner = partnerOf(client);
        if (chat && partner) {
          send(client, {
            type: 'matched', chatId: chat.id, resumed: true,
            sharedInterests: sharedInterests(client, partner),
            opening: chat.opening, isFriend: Boolean(chat.friendPairId),
            friendPairId: chat.friendPairId, startedAt: chat.startedAt
          });
          send(partner, { type: 'partner_reconnected' });
        }
      }
      friendPresence(client);
      for (const p of client.friendPairIds) notifyFriendPresence(p);
      broadcastStats();
      return;
    }
    try { handleMessage(client, msg); }
    catch (e) { console.error('handleMessage error:', e); send(client, { type: 'error', message: 'Kichu ekta bhul hoyeche, abar try koro.' }); }
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (!client || client.ws !== ws) return;
    client.ws = null;
    removeFromQueue(client);
    const partner = partnerOf(client);
    if (partner) send(partner, { type: 'partner_disconnected', graceSeconds: Math.round(RECONNECT_GRACE_MS / 1000) });
    for (const p of client.friendPairIds || []) notifyFriendPresence(p);
    broadcastStats();
    client.disconnectTimer = setTimeout(() => {
      if (client.ws) return;
      if (client.chatId) endChat(client, 'disconnect', { offerTalkAgain: false });
      clients.delete(client.sessionId);
      broadcastStats();
    }, RECONNECT_GRACE_MS);
    client.disconnectTimer.unref?.();
  });
  ws.on('error', () => { /* close handler cleans up */ });
});

// heartbeat
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, 30_000).unref();
wss.on('connection', (ws) => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`KUET Strangers listening on http://${HOST}:${PORT}`);
  });
}
module.exports = { server, checkMessage, stats };
