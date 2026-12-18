'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const INTERESTS = ['Coding','Robotics','Music','Football','Cricket','Movies','Anime','Books','Gaming','Travel','Food','Photography','Poetry','Research','Startups','Nature'];
const REPORTS = ['Abuse or harassment','Sexual content','Spam, ads or selling','Bot or AI','Under 18','Danger or threats','Other'];

/* ---------- persistent local state (this phone only) ---------- */
const store = {
  get(k, fallback) { try { return JSON.parse(localStorage.getItem('kuet:' + k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem('kuet:' + k, JSON.stringify(v)); } catch {} }
};
let deviceId = store.get('deviceId', null);
if (!deviceId) { deviceId = crypto.randomUUID() + crypto.randomUUID(); store.set('deviceId', deviceId); }
let sessionId = sessionStorage.getItem('kuet:sessionId');
if (!sessionId) { sessionId = crypto.randomUUID(); sessionStorage.setItem('kuet:sessionId', sessionId); }
let friends = store.get('friends', []);          // [{pairId, token, name, addedAt}]
let savedChats = store.get('savedChats', []);    // [{id, at, expiresAt, messages:[{mine,text,at}]}]
let prefs = store.get('prefs', { mood: 'anything', interests: [] });

/* ---------- theme ---------- */
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  $('#themeBtn').textContent = t === 'light' ? '☀️' : '🌙';
  store.set('theme', t);
}
applyTheme(store.get('theme', 'dark'));

/* ---------- app state ---------- */
let ws = null, wsReady = false, reconnectDelay = 800;
let view = 'home';
let currentChat = null;       // {chatId, messages:[], isFriend, friendPairId, sharedInterests}
let lastEndedChatId = null, talkAgainDeadline = 0, talkAgainTimer = null;
let nextConfirmUntil = 0, typingTimer = null, lastTypingSent = 0;
let pendingInvitePairId = null;
let friendOnline = new Set();
let searchStartedAt = 0, searchTicker = null;

function showView(name) {
  view = name;
  for (const v of ['home', 'search', 'chat', 'ended']) {
    $('#view-' + v).classList.toggle('hidden', v !== name);
  }
  window.scrollTo({ top: 0 });
  if (name === 'chat') setTimeout(() => $('#messageInput').focus(), 60);
}
function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = message;
  $('#toastWrap').appendChild(el);
  setTimeout(() => el.remove(), 5200);
}
function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  else toast('Connection nei — ektu opekkha koro, reconnect hocche…', 'warn');
}

/* ---------- websocket ---------- */
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => {
    wsReady = true; reconnectDelay = 800;
    ws.send(JSON.stringify({
      type: 'hello', sessionId, deviceId,
      friends: friends.map(f => ({ pairId: f.pairId, token: f.token }))
    }));
  };
  ws.onmessage = (ev) => { try { handle(JSON.parse(ev.data)); } catch {} };
  ws.onclose = () => {
    wsReady = false;
    if (view === 'chat') systemNote('Connection chole geche — reconnect korchi…');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.7, 10000);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}
setInterval(() => { if (wsReady) send({ type: 'ping' }); }, 25000);

function setStats(s) {
  if (typeof s.online === 'number') {
    $('#onlineCount').textContent = s.online;
    $('#statOnline').textContent = s.online;
    $('#statWaiting').textContent = s.waiting ?? '–';
    $('#statChatting').textContent = s.chatting ?? '–';
  }
}

function handle(msg) {
  switch (msg.type) {
    case 'welcome': setStats(msg); break;
    case 'stats': setStats(msg); break;
    case 'searching': {
      searchStartedAt = Date.now();
      $('#searchSub').textContent = msg.interests.length
        ? `Age ${msg.interests.slice(0, 3).join(', ')} pochonder kauke khujchi, na pele random stranger.`
        : 'Ek-i mood-er kauke pele age connect korbo, na pele random stranger.';
      showView('search');
      clearInterval(searchTicker);
      searchTicker = setInterval(() => {
        const sec = Math.floor((Date.now() - searchStartedAt) / 1000);
        $('#searchMeta').textContent = sec < 8
          ? `${sec}s dhore khujchi…`
          : `${sec}s — ekhon jekono online stranger pele-i connect korbo. Keu online na thakle ektu opekkha koro.`;
      }, 500);
      break;
    }
    case 'search_cancelled': clearInterval(searchTicker); showView('home'); break;
    case 'matched': {
      clearInterval(searchTicker);
      const friend = msg.friendPairId ? friends.find(f => f.pairId === msg.friendPairId) : null;
      if (!msg.resumed || !currentChat || currentChat.chatId !== msg.chatId) {
        currentChat = {
          chatId: msg.chatId, messages: [], isFriend: msg.isFriend,
          friendPairId: msg.friendPairId, sharedInterests: msg.sharedInterests || []
        };
        $('#messages').innerHTML = '';
        addSystemCard(msg);
      } else {
        systemNote('Reconnect hoyeche — chat abar cholche. 💚');
      }
      $('#strangerName').textContent = friend ? friend.name : 'Stranger';
      $('#strangerOrb').textContent = friend ? friend.name.slice(0, 1).toUpperCase() : '?';
      $('#strangerMeta').textContent = friend ? 'Bondhu • anonymous' : 'KUET • anonymous';
      const bar = $('#sharedBar');
      if (msg.sharedInterests && msg.sharedInterests.length) {
        bar.innerHTML = `Duijoner-i pochondo: <b>${msg.sharedInterests.join(', ')}</b> — ekhan thekei kotha shuru hote pare!`;
        bar.classList.remove('hidden');
      } else bar.classList.add('hidden');
      $('#friendOffer').classList.add('hidden');
      resetNextBtn();
      showView('chat');
      break;
    }
    case 'message': {
      if (!currentChat) break;
      currentChat.messages.push({ mine: msg.mine, text: msg.text, at: msg.at });
      addBubble(msg.mine, msg.text, msg.at);
      if (!msg.mine) hideTyping();
      break;
    }
    case 'typing': msg.typing ? showTyping() : hideTyping(); break;
    case 'message_blocked': toast(msg.reason, 'error'); break;
    case 'warning': toast(msg.message, 'warn'); break;
    case 'banned': {
      const until = new Date(msg.until).toLocaleString();
      toast(`Rules bhangar karone chat bondho ache ${until} porjonto.`, 'error');
      clearInterval(searchTicker);
      if (view !== 'home') showView('home');
      break;
    }
    case 'chat_ended': {
      hideTyping();
      lastEndedChatId = msg.chatId;
      const titles = {
        next: msg.byMe ? 'Notun stranger-er dike…' : 'Stranger chole geche',
        end: 'Chat shesh',
        report: 'Report pathano hoyeche',
        block: 'Block kora hoyeche',
        disconnect: 'Stranger-er connection chole geche',
        banned: 'Chat bondho'
      };
      $('#endedTitle').textContent = titles[msg.reason] || 'Chat shesh';
      $('#endedSub').textContent = msg.reason === 'report'
        ? 'Dhonnobad janano-r jonno. Amra review korbo — tumi nischinte notun chat shuru koro.'
        : 'Bhalo kotha hoyechilo? Chaile chat-ta ei phone-e save kore rakho.';
      const talkBtn = $('#talkAgainBtn');
      if (msg.canTalkAgain) {
        talkAgainDeadline = Date.now() + 60000;
        talkBtn.classList.remove('hidden');
        talkBtn.disabled = false;
        clearInterval(talkAgainTimer);
        talkAgainTimer = setInterval(() => {
          const left = Math.max(0, Math.ceil((talkAgainDeadline - Date.now()) / 1000));
          $('#talkAgainTimer').textContent = `(${left}s)`;
          if (left <= 0) { talkBtn.classList.add('hidden'); clearInterval(talkAgainTimer); }
        }, 500);
      } else talkBtn.classList.add('hidden');
      showView('ended');
      break;
    }
    case 'talk_again_waiting': toast('Stranger-o raji hole chat abar shuru hobe…'); $('#talkAgainBtn').disabled = true; break;
    case 'talk_again_requested': toast('Stranger abar kotha bolte chache! “Abar oi manushtari sathe” chap dao. 💚'); break;
    case 'talk_again_unavailable': toast('Somoy shesh — oi stranger ar pawa jacche na.', 'warn'); $('#talkAgainBtn').classList.add('hidden'); break;
    case 'report_received': break; // chat_ended already explains
    case 'blocked_done': break;
    case 'friend_offer':
      if (currentChat && !currentChat.isFriend) $('#friendOffer').classList.remove('hidden');
      break;
    case 'friend_added': {
      $('#friendOffer').classList.add('hidden');
      const name = prompt('Bondhu hoye gelo! 🎉 Take ekta naam dao (sudhu tomar phone-e thakbe):', 'Bondhu ' + (friends.length + 1));
      friends.push({ pairId: msg.pairId, token: msg.token, name: (name || 'Bondhu').trim().slice(0, 40), addedAt: Date.now() });
      store.set('friends', friends);
      if (currentChat) { currentChat.isFriend = true; currentChat.friendPairId = msg.pairId; }
      $('#strangerName').textContent = friends[friends.length - 1].name;
      $('#strangerMeta').textContent = 'Bondhu • anonymous';
      renderFriends();
      toast('Bondhu save hoyeche. Pore 👥 theke invite pathate parba.');
      break;
    }
    case 'friend_declined':
      $('#friendOffer').classList.add('hidden');
      toast('Thik ache — stranger hishebei thakuk. Kotha chaliye jao.');
      break;
    case 'friend_presence':
      friendOnline = new Set(msg.onlinePairs || []);
      renderFriends();
      break;
    case 'friend_invite': {
      pendingInvitePairId = msg.pairId;
      const f = friends.find(x => x.pairId === msg.pairId);
      $('#inviteText').textContent = `${f ? f.name : 'Tomar ek bondhu'} ekhon chat korte chache.`;
      openModal('#inviteModal');
      break;
    }
    case 'friend_invite_sent': toast('Invite pathano hoyeche — bondhu raji hole chat shuru hobe.'); break;
    case 'friend_invite_declined': toast('Bondhu ekhon chat korte parbe na.', 'warn'); break;
    case 'partner_disconnected':
      systemNote(`Stranger-er connection chole geche — ${msg.graceSeconds}s opekkha korchi…`);
      break;
    case 'partner_reconnected': systemNote('Stranger fire esheche. 💚'); break;
    case 'error': toast(msg.message, 'warn'); break;
  }
}

/* ---------- chat rendering ---------- */
function addSystemCard(msg) {
  const el = document.createElement('div');
  el.className = 'system-card';
  el.innerHTML = msg.isFriend
    ? '💚 Bondhur sathe chat shuru holo.<br><small class="muted">Naam/number ekhono share hoy ni — ebhabei thakuk.</small>'
    : `🎭 Ekjon stranger connect hoyeche!<br><span class="q">“${escapeHtml(msg.opening || 'Hello!')}”</span><br><small class="muted">Ei proshno diye shuru korte paro, ba nijer moto hello bolo.</small>`;
  $('#messages').appendChild(el);
}
function systemNote(text) {
  if (view !== 'chat') return;
  const el = document.createElement('div');
  el.className = 'system-note';
  el.textContent = text;
  $('#messages').appendChild(el);
  scrollMessages();
}
function addBubble(mine, text, at) {
  const el = document.createElement('div');
  el.className = 'msg ' + (mine ? 'me' : 'them');
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  el.innerHTML = `${escapeHtml(text)}<time>${time}</time>`;
  $('#messages').appendChild(el);
  scrollMessages();
}
function scrollMessages() {
  const box = $('#messages');
  box.scrollTop = box.scrollHeight;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
let typingHideTimer = null;
function showTyping() {
  $('#typingRow').classList.remove('hidden');
  clearTimeout(typingHideTimer);
  typingHideTimer = setTimeout(hideTyping, 4000);
  scrollMessages();
}
function hideTyping() { $('#typingRow').classList.add('hidden'); }

/* ---------- home: mood + interests ---------- */
function renderPrefs() {
  $$('#moodGrid .mood').forEach(b => b.classList.toggle('selected', b.dataset.mood === prefs.mood));
  const wrap = $('#interestChips');
  wrap.innerHTML = '';
  for (const name of INTERESTS) {
    const b = document.createElement('button');
    b.className = 'chip' + (prefs.interests.includes(name) ? ' selected' : '');
    b.textContent = name;
    b.onclick = () => {
      if (prefs.interests.includes(name)) prefs.interests = prefs.interests.filter(x => x !== name);
      else if (prefs.interests.length >= 6) return toast('Max 6-ta interest bachai kora jabe.', 'warn');
      else prefs.interests.push(name);
      store.set('prefs', prefs);
      renderPrefs();
    };
    wrap.appendChild(b);
  }
  $('#interestCount').textContent = `${prefs.interests.length} / 6 selected` +
    (prefs.interests.length > 0 && prefs.interests.length < 3 ? ' — 3-ta hole match aro bhalo hobe' : '');
}
$$('#moodGrid .mood').forEach(b => b.onclick = () => {
  prefs.mood = b.dataset.mood;
  store.set('prefs', prefs);
  renderPrefs();
});

function startFinding() {
  if (!wsReady) return toast('Server-e connect hocche — ek second por abar try koro.', 'warn');
  send({ type: 'find', mood: prefs.mood, interests: prefs.interests });
}
$('#startBtn').onclick = () => {
  if (store.get('agreedRules', false)) startFinding();
  else { $('#ageCheck').checked = false; $('#confirmStartBtn').disabled = true; openModal('#rulesModal'); }
};
$('#ageCheck').onchange = (e) => { $('#confirmStartBtn').disabled = !e.target.checked; };
$('#confirmStartBtn').onclick = () => {
  store.set('agreedRules', true);
  closeAll();
  startFinding();
};
$('#cancelSearchBtn').onclick = () => send({ type: 'cancel_find' });
$('#newStrangerBtn').onclick = () => { clearInterval(talkAgainTimer); startFinding(); };
$('#homeBtn').onclick = () => showView('home');
$('#brandHome').onclick = (e) => { e.preventDefault(); if (view !== 'chat') showView('home'); };
$('#talkAgainBtn').onclick = () => {
  if (lastEndedChatId) send({ type: 'talk_again', chatId: lastEndedChatId });
};

/* ---------- composer ---------- */
const input = $('#messageInput');
function autoGrow() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 130) + 'px';
}
input.addEventListener('input', () => {
  autoGrow();
  const t = Date.now();
  if (t - lastTypingSent > 1800) { lastTypingSent = t; send({ type: 'typing', typing: true }); }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => send({ type: 'typing', typing: false }), 2200);
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#composer').requestSubmit(); }
});
$('#composer').onsubmit = (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  send({ type: 'message', text, clientId: crypto.randomUUID() });
  input.value = ''; autoGrow();
  send({ type: 'typing', typing: false });
};
function resetNextBtn() {
  nextConfirmUntil = 0;
  const b = $('#nextBtn');
  b.textContent = 'Next';
  b.classList.remove('confirm');
}
$('#nextBtn').onclick = () => {
  const t = Date.now();
  if (t < nextConfirmUntil) { resetNextBtn(); send({ type: 'next' }); }
  else {
    nextConfirmUntil = t + 3000;
    const b = $('#nextBtn');
    b.textContent = 'Sure? Abar chap dao';
    b.classList.add('confirm');
    setTimeout(() => { if (Date.now() >= nextConfirmUntil) resetNextBtn(); }, 3100);
  }
};

/* ---------- chat menu / report / block ---------- */
$('#chatMenuBtn').onclick = (e) => { e.stopPropagation(); $('#chatMenu').classList.toggle('hidden'); };
document.addEventListener('click', () => $('#chatMenu').classList.add('hidden'));
$('#chatMenu').addEventListener('click', (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  if (action === 'save') saveCurrentChat();
  if (action === 'report') openReport();
  if (action === 'block') { if (confirm('Ei stranger-ke block korba? 30 din ar match hobe na.')) send({ type: 'block' }); }
  if (action === 'end') send({ type: 'end' });
});
function openReport() {
  const list = $('#reportList');
  list.innerHTML = '';
  for (const cat of REPORTS) {
    const b = document.createElement('button');
    b.textContent = cat;
    b.onclick = () => { closeAll(); send({ type: 'report', category: cat }); };
    list.appendChild(b);
  }
  openModal('#reportModal');
}
$('#friendYes').onclick = () => { send({ type: 'friend_answer', accept: true }); toast('Stranger-o raji hole bondhu hoye jabe…'); };
$('#friendNo').onclick = () => { $('#friendOffer').classList.add('hidden'); send({ type: 'friend_answer', accept: false }); };

/* ---------- save chat on this phone ---------- */
function pruneSaved() {
  savedChats = savedChats.filter(c => c.expiresAt > Date.now());
  store.set('savedChats', savedChats);
}
function saveCurrentChat() {
  pruneSaved();
  if (!currentChat || currentChat.messages.length === 0) return toast('Save korar moto message ekhono nei.', 'warn');
  const today = savedChats.filter(c => new Date(c.at).toDateString() === new Date().toDateString());
  if (today.length >= 5) return toast('Ajke 5-ta chat save hoye geche — kal abar parba.', 'warn');
  savedChats.unshift({
    id: crypto.randomUUID(), at: Date.now(), expiresAt: Date.now() + 24 * 3600 * 1000,
    messages: currentChat.messages.slice()
  });
  store.set('savedChats', savedChats);
  renderSaved();
  toast('Chat ei phone-e save holo. 24 ghonta por muche jabe. 🔖');
}
$('#saveChatBtn').onclick = saveCurrentChat;
$('#saveEndedBtn').onclick = saveCurrentChat;

let viewingSavedId = null;
function renderSaved() {
  pruneSaved();
  const list = $('#savedList');
  list.innerHTML = '';
  if (!savedChats.length) {
    list.innerHTML = '<div class="empty">Ekhono kichu save koro ni.<br>Chat-er modhye 🔖 Save chaplei ekhane thakbe.</div>';
    return;
  }
  for (const c of savedChats) {
    const hoursLeft = Math.max(0, Math.round((c.expiresAt - Date.now()) / 3600000));
    const row = document.createElement('div');
    row.className = 'list-item';
    row.innerHTML = `<span style="font-size:24px">💬</span>
      <div class="grow"><b>${new Date(c.at).toLocaleString()}</b>
      <small>${c.messages.length} message • aro ~${hoursLeft} ghonta thakbe</small></div>`;
    const viewBtn = document.createElement('button');
    viewBtn.className = 'ghost-btn'; viewBtn.textContent = 'Dekho';
    viewBtn.onclick = () => viewSaved(c.id);
    const delBtn = document.createElement('button');
    delBtn.className = 'icon-btn'; delBtn.textContent = '🗑';
    delBtn.onclick = () => { savedChats = savedChats.filter(x => x.id !== c.id); store.set('savedChats', savedChats); renderSaved(); };
    row.append(viewBtn, delBtn);
    list.appendChild(row);
  }
}
function viewSaved(chatId) {
  const c = savedChats.find(x => x.id === chatId);
  if (!c) return;
  viewingSavedId = chatId;
  const body = $('#savedViewBody');
  body.innerHTML = '';
  for (const m of c.messages) {
    const el = document.createElement('div');
    el.className = 'msg ' + (m.mine ? 'me' : 'them');
    el.textContent = m.text;
    body.appendChild(el);
  }
  openModal('#savedViewModal');
}
$('#downloadSavedBtn').onclick = () => {
  const c = savedChats.find(x => x.id === viewingSavedId);
  if (!c) return;
  const text = c.messages.map(m => `${m.mine ? 'Ami' : 'Stranger'}: ${m.text}`).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'kuet-strangers-chat.txt';
  a.click();
  URL.revokeObjectURL(a.href);
};

/* ---------- friends ---------- */
function renderFriends() {
  const list = $('#friendsList');
  if (!list) return;
  list.innerHTML = '';
  const onlineCount = friends.filter(f => friendOnline.has(f.pairId)).length;
  const badge = $('#friendBadge');
  badge.textContent = onlineCount;
  badge.classList.toggle('hidden', onlineCount === 0);
  if (!friends.length) {
    list.innerHTML = '<div class="empty">Ekhono kono bondhu nai.<br>Bhalo chat hole duijonei raji hole bondhu save hobe. 💚</div>';
    return;
  }
  for (const f of friends) {
    const online = friendOnline.has(f.pairId);
    const row = document.createElement('div');
    row.className = 'list-item';
    row.innerHTML = `<span class="avatar-orb" style="width:42px;height:42px;font-size:17px">${escapeHtml(f.name.slice(0, 1).toUpperCase())}</span>
      <div class="grow"><b>${escapeHtml(f.name)}</b><small>${online ? '🟢 Online ache' : '⚪ Offline'}</small></div>`;
    const invite = document.createElement('button');
    invite.className = 'mini-cta'; invite.textContent = 'Chat';
    invite.disabled = !online;
    invite.style.opacity = online ? 1 : .45;
    invite.onclick = () => { closeAll(); send({ type: 'friend_invite', pairId: f.pairId }); };
    const rename = document.createElement('button');
    rename.className = 'icon-btn'; rename.textContent = '✏️'; rename.title = 'Naam bodlao';
    rename.onclick = () => {
      const name = prompt('Notun naam:', f.name);
      if (name && name.trim()) { f.name = name.trim().slice(0, 40); store.set('friends', friends); renderFriends(); }
    };
    const remove = document.createElement('button');
    remove.className = 'icon-btn'; remove.textContent = '🗑'; remove.title = 'Muche felo';
    remove.onclick = () => {
      if (confirm(`${f.name}-ke bondhu list theke muche felba?`)) {
        friends = friends.filter(x => x.pairId !== f.pairId);
        store.set('friends', friends); renderFriends();
      }
    };
    row.append(invite, rename, remove);
    list.appendChild(row);
  }
}
$('#exportFriendsBtn').onclick = async () => {
  const code = btoa(unescape(encodeURIComponent(JSON.stringify(friends))));
  try { await navigator.clipboard.writeText(code); toast('Backup code copy hoyeche. Gopone rekho! 🔐'); }
  catch { prompt('Ei code-ta copy kore gopone rekho:', code); }
};
$('#importFriendsBtn').onclick = () => {
  try {
    const parsed = JSON.parse(decodeURIComponent(escape(atob($('#importFriendsText').value.trim()))));
    if (!Array.isArray(parsed)) throw new Error('bad');
    const known = new Set(friends.map(f => f.pairId));
    let added = 0;
    for (const f of parsed) {
      if (f.pairId && f.token && !known.has(f.pairId)) { friends.push(f); added++; }
    }
    store.set('friends', friends);
    renderFriends();
    toast(added ? `${added} jon bondhu ferot esheche. Page reload korle online status dekhabe.` : 'Notun bondhu pawa jay ni code-e.');
    if (added) setTimeout(() => location.reload(), 1600);
  } catch { toast('Code-ta thik mone hocche na — abar check koro.', 'error'); }
};
$('#inviteAcceptBtn').onclick = () => {
  closeAll();
  if (pendingInvitePairId) send({ type: 'friend_invite_answer', pairId: pendingInvitePairId, accept: true });
  pendingInvitePairId = null;
};
$('#inviteDeclineBtn').onclick = () => {
  closeAll();
  if (pendingInvitePairId) send({ type: 'friend_invite_answer', pairId: pendingInvitePairId, accept: false });
  pendingInvitePairId = null;
};

/* ---------- modals / drawers ---------- */
function openModal(sel) {
  closeAll(true);
  $('#overlay').classList.remove('hidden');
  $(sel).classList.remove('hidden');
}
function closeAll(keepOverlay = false) {
  $$('.modal, .drawer').forEach(el => el.classList.add('hidden'));
  if (!keepOverlay) $('#overlay').classList.add('hidden');
}
$('#overlay').onclick = () => closeAll();
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) closeAll();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAll(); });
$('#friendsBtn').onclick = () => { renderFriends(); openModal('#friendsDrawer'); };
$('#savedBtn').onclick = () => { renderSaved(); openModal('#savedDrawer'); };
$('#helpBtn').onclick = () => openModal('#helpModal');
$('#themeBtn').onclick = () => applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');

/* ---------- boot ---------- */
renderPrefs();
renderFriends();
renderSaved();
showView('home');
connect();
