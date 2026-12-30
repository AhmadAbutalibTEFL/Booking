'use strict';
const $ = id => document.getElementById(id);
const api = '/api/team-chat';
// A cached copy of an older script can outlive the markup it was written for, and the
// room then sits on "Checking room access…" forever with nothing to tap. Say so instead.
let booted = false;
let bootTimer = 0;
function stuck(message, detail = '') {
  if (booted || !$('room') || $('room').hidden === false) return;
  try {
    if ($('welcome')) $('welcome').hidden = false;
    if ($('room')) $('room').hidden = true;
    if ($('gateCopy')) $('gateCopy').textContent = message;
    const box = $('gateError');
    if (box) { box.textContent = detail ? `${detail} ` : ''; box.append(button('Reload','subtle',() => location.reload(),'Reload the room')); }
  } catch {}
}
addEventListener('error', () => stuck('The room could not start on this device.','Reload to pick up the newest version.'));
addEventListener('unhandledrejection', () => stuck('The room could not start on this device.','Reload to pick up the newest version.'));
const choices = [['👍','Thumbs up'],['❤️','Heart'],['😂','Laugh'],['🎉','Celebrate'],['👏','Applause'],['👀','Eyes']];
const stamp = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',hour12:true});
const day = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',year:'numeric'});
const full = new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
const zone = new Intl.DateTimeFormat('en-US',{timeZoneName:'short'});
// Some browsers return "12/31/2026, GMT+3" for a zone-only format, so take just the zone name.
function zoneName(value) {
  const part = zone.formatToParts(new Date(value)).find(entry => entry.type === 'timeZoneName');
  return part ? part.value : '';
}
const historyPane = $('history');
const messageList = $('messages');
const composer = $('text');
const modal = $('dialog');
const toastNode = el('div','toast');
toastNode.id = 'toast'; toastNode.setAttribute('role','status'); toastNode.setAttribute('aria-live','polite'); toastNode.hidden = true;
document.body.append(toastNode);
let installPrompt = null;
let installWanted = false;
window.addEventListener('beforeinstallprompt',event => {
  event.preventDefault();
  installPrompt = event;
  installWanted = true;
  const button = document.getElementById('installButton');
  if (button) button.hidden = false;
  const banner = document.getElementById('installBar');
  if (banner) banner.hidden = localStorage.getItem('bmc.install.dismissed') === '1';
});
let invite = /^#invite=([\w-]{43})$/.exec(location.hash)?.[1] || '';
if (location.hash) history.replaceState(null,'',location.pathname);
let mode = 'register', me = 0, profile = null, groups = [], group = null;
let pendingJoin = '';
let members = new Map(), messages = new Map(), votes = new Map(), replyIndex = {};
let older = false, pinned = true, rangePaused = false, requestedAnchor = 0;
let timer, busy = false, rerun = false, heartbeat = 0, typingSent = 0, reading = 0, savingRead = false, readWanted = 0;
let messageMarks = new Map(), groupMark = '', peopleMark = '', activeId = 0, replyTarget = null;
let searchTerm = '', searchTimer = 0, pending = null, groupInvite = '', pushKey = null;

function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function button(text, cls, click, label = text) {
  const b = el('button',cls,text); b.type = 'button'; b.setAttribute('aria-label',label); b.addEventListener('click',click); return b;
}
let toastTimer = 0;
function toast(text) {
  toastNode.textContent = text; toastNode.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastNode.hidden = true; }, 2600);
}
function timeNode(value, cls = '') {
  const date = new Date(value);
  const node = el('time',cls,stamp.format(date));
  node.dateTime = date.toISOString();
  node.title = full.format(date);
  return node;
}
function icon(paths) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
  for (const d of paths) { const p = document.createElementNS('http://www.w3.org/2000/svg','path'); p.setAttribute('d',d); svg.append(p); }
  return svg;
}
async function call(action, payload, params) {
  const url = api + (params ? `?${params}` : '');
  let response;
  try {
    response = await fetch(url, action ? {method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...payload})}
      : {cache:'no-store',credentials:'same-origin'});
  } catch { throw new Error('Offline. Reconnecting…'); }
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(value.error || 'Unable to reach the room.'),{status:response.status});
  return value;
}
function gate(message, error = '') {
  if (modal.open) modal.close();
  me = 0; profile = null; groups = []; group = null; activeId = 0; clearTimeout(timer); heartbeat = 0; busy = false; rerun = false;
  messages = new Map(); members = new Map(); votes = new Map(); replyIndex = {}; messageMarks = new Map(); groupMark = ''; peopleMark = '';
  rangePaused = false; requestedAnchor = 0; reading = 0; readWanted = 0; savingRead = false; pinned = true; replyTarget = null;
  messageList.replaceChildren(); $('groups').replaceChildren(); composer.value = ''; if (typeof composerState === 'function') composerState(); $('pin').value = '';
  $('room').hidden = true; $('welcome').hidden = false; $('entry').hidden = false;
  // Without an invitation this is the way back in: name and PIN, nothing else.
  if (!invite) selectMode('login');
  $('gateCopy').textContent = message; $('gateError').textContent = error;
  document.title = 'Team Room · BookMyClass';
}
window.addEventListener('hashchange',() => {
  const nextInvite = /^#invite=([\w-]{43})$/.exec(location.hash)?.[1] || '';
  if (location.hash) history.replaceState(null,'',location.pathname);
  if (!nextInvite) return;
  invite = nextInvite;
  if (!me) gate('Pick a username and PIN, or return to your existing profile.');
  else joinInvite();
});
function fail(error) {
  if (error.status === 401 && me) return gate(invite ? 'Use the new invitation to return to your profile.' : 'Open the current invitation link to continue.',error.message);
  if (error.status === 403) { $('status').textContent = error.message; refreshSoon(); return; }
  $('status').textContent = error.message;
}
function selectMode(value) {
  if (!invite) value = 'login';
  mode = value;
  const modeSwitch = $('newMode')?.parentElement;
  if (modeSwitch) modeSwitch.hidden = !invite;
  $('newMode').setAttribute('aria-pressed',String(value === 'register'));
  $('returnMode').setAttribute('aria-pressed',String(value === 'login'));
  $('joinButton').textContent = value === 'register' ? 'Create profile' : 'Return to room';
  $('pin').autocomplete = value === 'register' ? 'new-password' : 'current-password';
  $('gateError').textContent = '';
}
$('newMode').addEventListener('click',() => selectMode('register'));
$('returnMode').addEventListener('click',() => selectMode('login'));
$('join').addEventListener('submit', async e => {
  e.preventDefault();
  // A returning member signs in with their name and PIN and no invitation at all;
  // only a brand new profile needs the link.
  if ($('joinButton').disabled) return;
  if (!invite && mode === 'register') { $('gateError').textContent = 'Open the invitation link to create a profile.'; return; }
  $('joinButton').disabled = true; $('gateError').textContent = '';
  try {
    const result = await call(mode,{...(invite ? {invite} : {}),username:$('username').value,pin:$('pin').value});
    pendingJoin = result.pending ? 'Request sent. An admin of that group will approve you.' : '';
    invite = ''; $('pin').value = '';
    const data = await call(); bump(); absorb(data,true);
    $('welcome').hidden = true; $('room').hidden = false;
    if (groups.length) await openGroup(groups[0].id);
    else { render(); if (pendingJoin) $('status').textContent = pendingJoin; }
  } catch (error) { $('gateError').textContent = error.message; if (!invite && error.status === 400) gate('Return with your username and PIN.',error.message); }
  finally { $('joinButton').disabled = false; }
});

function initialsOf(name) { return (name || '?').split(/[\s._-]+/u).slice(0,2).map(s => [...s][0] || '').join('').toLocaleUpperCase(); }
function avatar(member, online = false) {
  const username = member?.username || '?';
  const a = el('span',`avatar${online && member.online ? ' avatar-online' : ''}`);
  a.setAttribute('aria-hidden','true');
  const initials = el('span','',initialsOf(username));
  a.append(initials);
  if (member?.hasAvatar) {
    const img = el('img'); img.alt = ''; img.width = 36; img.height = 36; img.decoding = 'async';
    img.addEventListener('load',() => { initials.hidden = true; });
    img.addEventListener('error',() => { img.removeAttribute('src'); initials.hidden = false; });
    img.src = `${api}?avatar=${member.id}&v=${member.avatarRev}`; a.append(img);
  }
  return a;
}
function groupAvatar(item) {
  const a = el('span','group-avatar');
  a.setAttribute('aria-hidden','true');
  const initials = el('span','',initialsOf(item.name));
  a.append(initials);
  if (item.hasAvatar) {
    const img = el('img'); img.alt = ''; img.width = 44; img.height = 44; img.decoding = 'async';
    img.addEventListener('load',() => { initials.hidden = true; });
    img.addEventListener('error',() => { img.removeAttribute('src'); initials.hidden = false; });
    img.src = `${api}?gavatar=${item.id}&v=${item.avatarRev}`; a.append(img);
  }
  return a;
}
function shortTime(value) {
  const date = new Date(value);
  const same = new Date().toDateString() === date.toDateString();
  return same ? stamp.format(date) : day.format(date).replace(/,?\s*\d{4}$/,'');
}
function groupRow(item) {
  const row = el('li',`group-row${item.id === activeId ? ' current' : ''}`);
  const open = el('button','group-open');
  open.type = 'button';
  open.setAttribute('aria-label',`Open ${item.name}${item.unread ? `, ${item.unread} unread` : ''}`);
  open.addEventListener('click',() => openGroup(item.id));
  const copy = el('div','group-copy');
  const top = el('div','group-top');
  const name = el('span','group-title',item.name); name.dir = 'auto';
  top.append(name);
  if (item.last) top.append(el('span','group-time',shortTime(item.last.sentAt)));
  const bottom = el('div','group-bottom');
  const kindLabel = { voice: 'Voice note', image: 'Photo', video: 'Video' };
  const last = item.last;
  const preview = last
    ? `${last.memberId === me ? 'You: ' : ''}${last.body ? (kindLabel[last.kind] || last.body.slice(0,60)) : 'Message deleted'}`
    : 'No messages yet';
  bottom.append(el('span','group-preview',preview));
  if (item.muted) bottom.append(el('span','mute-mark','🔇'));
  if (item.unread) bottom.append(el('span','badge',item.unread > 99 ? '99+' : String(item.unread)));
  copy.append(top,bottom);
  open.append(groupAvatar(item),copy);
  row.append(open);
  return row;
}
function groupsView() {
  const list = groups.filter(g => !searchTerm || g.name.toLowerCase().includes(searchTerm.toLowerCase()));
  $('groupCount').textContent = String(groups.length);
  $('noGroups').hidden = groups.length > 0;
  const mark = JSON.stringify(groups.map(g => [g.id,g.name,g.unread,g.muted,g.hasAvatar,g.avatarRev,g.role,g.last?.id,g.last?.body,g.memberCount]));
  if (mark !== groupMark) { $('groups').replaceChildren(...list.map(groupRow)); groupMark = mark; }
  const unread = groups.filter(g => !g.muted).reduce((sum,g) => sum + g.unread,0);
  document.title = unread ? `(${unread}) Team Room · BookMyClass` : 'Team Room · BookMyClass';
}
function membersView() {
  if (!group) return;
  const people = [...members.values()];
  const online = people.filter(p => p.online).length;
  $('groupName').textContent = group.name;
  $('groupSub').textContent = `${people.length} ${people.length === 1 ? 'member' : 'members'}${online ? ` · ${online} online` : ''}`;
  const stampKey = JSON.stringify(people.map(p => [p.id,p.username,p.online,p.avatarRev,p.role]));
  if (peopleMark !== stampKey) { $('groupAvatar').replaceChildren(groupAvatar(group)); peopleMark = stampKey; }
  const pin = group.pins && group.pins[0];
  $('pinBar').hidden = !pin;
  if (pin) {
    $('pinBar').dataset.id = String(pin.id);
    $('pinText').textContent = `${pin.username}: ${(pin.body || 'Message').slice(0, 90)}`;
  }
  const active = people.filter(p => p.id !== me && p.typing).map(p => p.username);
  const typing = $('typing');
  typing.textContent = active.length === 1 ? `${active[0]} is typing` : active.length ? `${active.length} people are typing` : '';
  if (active.length) {
    const dots = el('span','typing-dots'); dots.setAttribute('aria-hidden','true');
    dots.append(el('i'),el('i'),el('i'));
    typing.append(dots);
  }
}
modal.addEventListener('click', event => { if (event.target === modal) modal.close(); });
function dialog(title, content) {
  $('dialogTitle').textContent = title; $('dialogBody').replaceChildren(content);
  if (!modal.open) modal.showModal();
}
function readBy(message) { return [...members.values()].filter(u => u.id !== message.memberId && u.lastRead >= message.id); }
function readDialog(message) {
  const list = el('ul','member-list');
  list.append(...readBy(message).map(memberRow)); dialog('Seen by',list);
}
async function react(message, emoji) {
  try { await call('react',{message:message.id,emoji}); modal.close(); refreshSoon(); }
  catch (error) { fail(error); if (modal.open) modal.close(); }
}
function reactionDialog(message) {
  const box = el('div');
  box.append(el('p','secondary','Choose a reaction. Tap yours again to remove it.'));
  const panel = el('div','dialog-emoji');
  const mine = (votes.get(message.id) || []).find(r => r.memberId === me)?.emoji;
  for (const [emoji,label] of choices) {
    const b = button(emoji,'subtle',() => react(message,mine === emoji ? null : emoji),label);
    b.setAttribute('aria-pressed',String(mine === emoji)); panel.append(b);
  }
  box.append(panel); dialog('React to message',box);
}
function canDo(key) {
  if (!group) return false;
  if (group.role === 'owner') return true;
  const rule = (group.permissions && group.permissions[key]) || 'admins';
  return rule === 'all' || group.role === 'admin';
}
function quoteFor(message) {
  if (message.replyTo) {
    const source = messages.get(message.replyTo) || replyIndex[message.replyTo];
    const who = members.get(source?.memberId)?.username || source?.username || 'Member';
    return { who, text: source ? (source.body === null || source.deletedAt ? 'Message deleted' : source.body) : 'Message' };
  }
  return null;
}
// One tick sent, two ticks read, the way every other messenger does it. The
// reader list is still one tap away instead of written out in the bubble.
const SVGNS = 'http://www.w3.org/2000/svg';
function tickNode(message, readers) {
  const seen = readers.length > 0;
  const node = seen ? button('','ticks read',() => readDialog(message),`Seen by ${readers.length}`) : el('span','ticks');
  if (!seen) node.setAttribute('aria-label','Sent');
  const svg = document.createElementNS(SVGNS,'svg');
  svg.setAttribute('viewBox','0 0 18 12'); svg.setAttribute('aria-hidden','true');
  const first = document.createElementNS(SVGNS,'path'); first.setAttribute('d','M1.2 6.6 4.4 9.8 10.6 2.4'); svg.append(first);
  if (seen) { const second = document.createElementNS(SVGNS,'path'); second.setAttribute('d','M6.6 8.6 8.2 10.2 15.4 2.4'); svg.append(second); }
  node.append(svg);
  return node;
}
function messageNode(message, previous) {
  const user = members.get(message.memberId), own = message.memberId === me;
  const li = el('li','message' + (own ? ' own' : '')); li.dataset.message = String(message.id);
  const groupBox = el('div','bubble-group');
  const bubble = el('div','bubble');
  if (!own) {
    const name = el('b','message-name',user?.username || 'Member'); name.dir='auto'; bubble.append(name);
  }
  if (message.forwarded) bubble.append(el('div','forwarded','Forwarded'));
  if (message.replyTo) {
    const quoted = quoteFor(message);
    const quote = el('div','quoted');
    quote.append(el('b','',quoted?.who || 'Member'));
    const line = el('span','',quoted?.text || 'Message'); line.dir='auto'; quote.append(line);
    bubble.append(quote);
  }
  if (message.ballot) bubble.append(ballotNode(message));
  if (message.deletedAt) {
    bubble.append(el('p','message-text deleted-text','This message was deleted'));
  } else if (!message.ballot) {
    if (message.file) bubble.append(fileNode(message));
    if (!message.file || (message.body && message.body !== message.file.name)) {
      const text = el('p','message-text'); text.dir='auto'; appendText(text, message.body || '');
      if (isJumboEmoji(message.body)) text.classList.add('jumbo');
      bubble.append(text);
    }
  }
  const foot = el('div','foot'); foot.append(timeNode(message.sentAt));
  if (message.editedAt && !message.deletedAt) foot.append(el('span','edited','edited'));
  const readers = own ? readBy(message) : [];
  if (own) foot.append(tickNode(message, readers));
  bubble.append(foot); groupBox.append(bubble);
  const active = votes.get(message.id) || [];
  if (active.length) {
    const strip = el('div','reactions');
    for (const [emoji,label] of choices) {
      const at = active.filter(r => r.emoji === emoji);
      if (!at.length) continue;
      const mine = at.some(r => r.memberId === me);
      const pill = button(`${emoji} ${at.length}`,`reaction${mine ? ' mine' : ''}`,() => react(message,mine ? null : emoji),`${label}: ${at.length} ${at.length === 1 ? 'reaction' : 'reactions'}`);
      pill.title = at.map(v => members.get(v.memberId)?.username || 'Member').join(', ');
      pill.setAttribute('aria-pressed',String(mine)); strip.append(pill);
    }
    groupBox.append(strip);
  }
  if (!own) li.append(avatar(user));
  li.append(groupBox);
  const tools = el('div','bubble-tools');
  if (!message.deletedAt) tools.append(button('☺','react-button',() => reactionDialog(message),'React to message'));
  tools.append(button('⋯','react-button',() => actionsDialog(message),`Actions for message from ${user?.username || 'Member'}`));
  groupBox.append(tools);
  const date = day.format(new Date(message.sentAt));
  if (!previous || day.format(new Date(previous.sentAt)) !== date) {
    const dateLi = el('li','message-date'); dateLi.append(el('span','date-label',date)); dateLi.dataset.day = String(message.id);
    return [dateLi,li];
  }
  return [li];
}
function isJumboEmoji(body) {
  const value = String(body || '').trim();
  if (!value || [...value].length > 12) return false;
  if (!/^(?:\p{Extended_Pictographic}|\uFE0F|\u200D|\s)+$/u.test(value)) return false;
  return [...value.replace(/\s/gu,'')].length <= 6;
}
function appendText(node, body) {
  const names = new Set([...members.values()].map(m => m.username.toLowerCase()));
  for (const part of String(body).split(/(@[\p{L}\p{N}_.-]{2,24})/gu)) {
    if (/^@/.test(part) && names.has(part.slice(1).toLowerCase())) node.append(el('b','mention',part));
    else if (part) node.append(document.createTextNode(part));
  }
}
// [emoji, search words] so the panel can be searched the way Telegram's can.
const emojiData = [
  ['😀','grin happy smile'],['😃','smile happy'],['😄','smile happy laugh'],['😁','grin teeth'],['😆','laugh lol'],['😂','laugh cry tears'],
  ['🙂','smile'],['😉','wink'],['😊','blush happy'],['😍','love heart eyes'],['😘','kiss love'],['😎','cool sunglasses'],
  ['🤔','think hmm'],['😐','neutral'],['😴','sleep tired'],['😮','wow surprise'],['😢','sad cry'],['😭','cry sob'],['😅','sweat laugh'],['🙃','upside down'],
  ['😤','huff angry'],['😡','angry mad'],['🥺','please puppy'],['🤗','hug'],['🤩','star struck'],['😇','angel'],
  ['👍','yes thumbs up ok'],['👎','no thumbs down'],['👏','clap bravo'],['🙌','raise hands hooray'],['🙏','please thanks pray'],['🤝','deal handshake'],
  ['💪','strong'],['✌️','peace victory'],['👀','eyes look'],['🤞','fingers crossed luck'],
  ['❤️','love heart red'],['🧡','orange heart'],['💛','yellow heart'],['💚','green heart'],['💙','blue heart'],['💜','purple heart'],
  ['🔥','fire hot'],['✨','sparkles shine'],['🎉','party tada celebrate'],['🎊','confetti party'],['🥳','party face'],['💯','hundred perfect'],
  ['⭐','star'],['✅','done check yes'],['❌','no cross'],['⚠️','warning'],['📌','pin'],['📚','books study'],['📝','note write'],['⏰','alarm time'],
  ['💡','idea light'],['☕','coffee tea'],['🍵','tea'],['🎯','target goal'],['💬','chat message'],['📎','clip attach'],['📷','camera photo'],
  ['🎵','music note'],['🏫','school'],['🌙','moon night'],['☀️','sun'],['🌹','rose flower'],['🎁','gift'],['🏆','trophy win'],['📅','calendar date'],
  ['🚀','rocket launch'],['💻','laptop work'],['📱','phone'],['🖐️','hand stop'],['🤲','palms'],['👋','wave hello bye'],['🫶','heart hands'],
  ['😌','relaxed'],['🤯','mind blown'],['🤐','zip quiet'],['🙈','see no evil'],['🫡','salute'],['🤙','call me'],['👌','ok perfect'],
  ['🍕','pizza food'],['🎂','cake birthday'],['⚽','football'],['🎮','game'],['🎧','headphones'],['🌈','rainbow']
];
const emojiSet = emojiData.map(([emoji]) => emoji);
const emojiGroups = {
  Recent: [],
  Smileys: emojiData.slice(0,26).map(([e]) => e),
  People: emojiData.slice(26,40).map(([e]) => e),
  Hearts: emojiData.slice(40,60).map(([e]) => e),
  Things: emojiData.slice(60).map(([e]) => e)
};
function recentEmoji() { try { return JSON.parse(localStorage.getItem('bmc.emoji') || '[]').slice(0,16); } catch { return []; } }
function rememberEmoji(emoji) {
  const list = [emoji,...recentEmoji().filter(item => item !== emoji)].slice(0,16);
  try { localStorage.setItem('bmc.emoji',JSON.stringify(list)); } catch {}
  emojiGroups.Recent = list;
}
function buildEmojiPanel() {
  const panel = $('emojiPanel');
  const head = el('div','emoji-head');
  head.append(el('span','emoji-title','Emoji'));
  head.append(button('×','icon-button',() => closeEmoji(),'Close emoji'));
  const search = el('input','emoji-search'); search.type = 'search'; search.placeholder = 'Search emoji'; search.setAttribute('aria-label','Search emoji');
  const tabs = el('div','emoji-tabs');
  const grid = el('div','emoji-grid');
  let active = 'Recent';
  const draw = () => {
    const term = search.value.trim().toLowerCase();
    const source = term
      ? emojiData.filter(([emoji,words]) => words.includes(term) || emoji === term).map(([emoji]) => emoji)
      : (active === 'Recent' && !emojiGroups.Recent.length ? emojiSet : emojiGroups[active]);
    grid.replaceChildren(...source.map(emoji => {
      const b = el('button','emoji',emoji); b.type = 'button'; b.setAttribute('aria-label',`Insert ${emoji}`);
      b.addEventListener('click',() => { insertAtCaret(composer,emoji); rememberEmoji(emoji); composer.focus(); saveDraft(); });
      return b;
    }));
    if (!source.length) grid.append(el('p','hint','No emoji match that.'));
  };
  for (const name of Object.keys(emojiGroups)) {
    const tab = button(name,'emoji-tab',() => { active = name; search.value = ''; for (const other of tabs.children) other.setAttribute('aria-pressed',String(other.textContent === name)); draw(); },`${name} emoji`);
    tab.setAttribute('aria-pressed',String(name === active));
    tabs.append(tab);
  }
  search.addEventListener('input',draw);
  emojiGroups.Recent = recentEmoji();
  panel.append(head,search,grid,tabs);
  draw();
}
function closeEmoji() { $('emojiPanel').hidden = true; $('emojiButton').setAttribute('aria-expanded','false'); }
function toggleEmoji() {
  const panel = $('emojiPanel');
  panel.hidden = !panel.hidden;
  $('emojiButton').setAttribute('aria-expanded',String(!panel.hidden));
  if (!panel.hidden) composer.focus();
}
document.addEventListener('click',event => {
  const panel = $('emojiPanel');
  if (panel.hidden) return;
  if (panel.contains(event.target) || event.target.closest('#emojiButton') || event.target.closest('.actions')) return;
  closeEmoji();
});
document.addEventListener('keydown',event => { if (event.key === 'Escape' && !$('emojiPanel').hidden) closeEmoji(); });
function insertAtCaret(field, text) {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? field.value.length;
  field.value = field.value.slice(0,start) + text + field.value.slice(end);
  field.selectionStart = field.selectionEnd = start + text.length;
}
function draftKey(id) { return `bmc.draft.${id}`; }
function saveDraft() { try { if (activeId) localStorage.setItem(draftKey(activeId),composer.value); } catch {} }
function loadDraft() { try { composer.value = (activeId && localStorage.getItem(draftKey(activeId))) || ''; } catch { composer.value = ''; } composerState(); }
function clearDraft() { try { if (activeId) localStorage.removeItem(draftKey(activeId)); } catch {} }
function ballotNode(message) {
  const ballot = message.ballot;
  const box = el('div','ballot');
  // An event that has already started keeps its result visible but stops taking votes.
  const past = Boolean(ballot.startsAt) && new Date(ballot.startsAt) < new Date();
  if (past) box.classList.add('past');
  if (ballot.kind === 'event' && ballot.startsAt) {
    const when = new Date(ballot.startsAt);
    const line = el('div','ballot-when',`${day.format(when)} · ${stamp.format(when)} · ${zoneName(when)}${ballot.place ? ` · ${ballot.place}` : ''}`);
    line.title = full.format(when);
    box.append(line);
  }
  box.append(el('strong','ballot-q',ballot.question));
  if (past) box.append(el('div','ballot-note','This event has already started.'));
  const total = ballot.options.reduce((sum, option) => sum + option.votes, 0);
  for (const option of ballot.options) {
    const percent = total ? Math.round(option.votes / total * 100) : 0;
    const row = el(past ? 'div' : 'button',`ballot-option${option.mine ? ' mine' : ''}${past ? ' closed' : ''}`);
    row.setAttribute('aria-label',`${option.label}, ${option.votes} ${option.votes === 1 ? 'vote' : 'votes'}`);
    if (!past) {
      row.type = 'button';
      row.addEventListener('click',async () => {
        try { await call('vote',{poll:ballot.id,option:option.id}); refreshSoon(); }
        catch (error) { fail(error); }
      });
    }
    const fill = el('span','ballot-fill'); fill.style.width = `${percent}%`; fill.setAttribute('aria-hidden','true');
    row.append(fill,el('span','ballot-label',option.label),el('span','ballot-count',String(option.votes)));
    if (total) row.append(el('span','ballot-pct',`${percent}%`));
    box.append(row);
  }
  return box;
}
function fileUrl(file) { return `${api}?file=${file.id}`; }
function openPicture(file) {
  document.querySelector('.lightbox')?.remove();
  const box = el('div','lightbox');
  box.setAttribute('role','dialog'); box.setAttribute('aria-label',file.name);
  const image = el('img','lightbox-image'); image.src = fileUrl(file); image.alt = file.name;
  const close = button('×','lightbox-close',() => closePicture(),'Close picture');
  const link = el('a','lightbox-download','Download'); link.href = fileUrl(file); link.download = file.name;
  box.append(image,close,link);
  box.addEventListener('click',event => { if (event.target === box) closePicture(); });
  let startY = 0, moved = 0;
  box.addEventListener('touchstart',event => { startY = event.touches[0].clientY; moved = 0; },{passive:true});
  box.addEventListener('touchmove',event => {
    const dy = event.touches[0].clientY - startY;
    if (dy <= 0) return;
    moved = dy;
    image.style.transform = `translateY(${Math.min(dy,320)}px) scale(${1 - Math.min(dy / 900,0.18)})`;
  },{passive:true});
  box.addEventListener('touchend',() => {
    if (moved > 90) closePicture();
    else image.style.transform = '';
  });
  document.body.append(box);
  requestAnimationFrame(() => box.classList.add('open'));
}
function closePicture() {
  const box = document.querySelector('.lightbox');
  if (box) box.remove();
}
document.addEventListener('keydown',event => { if (event.key === 'Escape') closePicture(); });
function voiceNode(file) {
  const wrap = el('div','voice');
  const audio = el('audio'); audio.preload = 'metadata'; audio.src = fileUrl(file);
  const play = button('▶','voice-play',() => { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); },'Play voice note');
  const bars = el('div','voice-bars');
  const total = Math.max(1,Math.round((file.duration || 0) / 1000));
  const count = 26;
  const heights = Array.from({length:count},(_,index) => 30 + Math.round(60 * Math.abs(Math.sin((index + 1) * (total % 7 + 1) * 0.7))));
  heights.forEach(height => { const bar = el('span','voice-bar'); bar.style.height = `${height}%`; bars.append(bar); });
  const time = el('span','voice-time',file.duration > 0 ? clockText(file.duration) : '--:--');
  const progress = el('span','voice-progress');
  bars.append(progress);
  bars.addEventListener('click',event => {
    const rect = bars.getBoundingClientRect();
    const share = Math.min(Math.max((event.clientX - rect.left) / rect.width,0),1);
    if (Number.isFinite(audio.duration)) audio.currentTime = share * audio.duration;
  });
  audio.addEventListener('loadedmetadata',() => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) time.textContent = clockText(audio.duration * 1000);
  });
  audio.addEventListener('play',() => { play.textContent = '❚❚'; play.setAttribute('aria-label','Pause voice note'); });
  audio.addEventListener('pause',() => { play.textContent = '▶'; play.setAttribute('aria-label','Play voice note'); });
  audio.addEventListener('timeupdate',() => {
    const share = audio.duration ? audio.currentTime / audio.duration : 0;
    progress.style.width = `${Math.round(share * 100)}%`;
    time.textContent = clockText((audio.duration ? audio.currentTime : 0) * 1000);
  });
  audio.addEventListener('ended',() => { progress.style.width = '0%'; time.textContent = clockText((audio.duration || 0) * 1000); });
  wrap.append(play,bars,time,audio);
  return wrap;
}
function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024*1024) return `${Math.round(bytes/1024)} KB`;
  return `${(bytes/1024/1024).toFixed(1)} MB`;
}
function fileNode(message) {
  const file = message.file;
  if (file.removed) {
    const card = el('div','file-card removed');
    card.append(el('span','file-name',file.name),el('span','file-size','Removed to save space'));
    return card;
  }
  if (/^image\//.test(file.mime)) {
    const button = el('button','image-open'); button.type = 'button';
    button.setAttribute('aria-label',`Open picture ${file.name}`);
    const img = el('img','msg-image'); img.alt = file.name; img.loading = 'lazy';
    img.width = file.width || 320; img.height = file.height || 240;
    img.src = fileUrl(file);
    button.append(img);
    button.addEventListener('click',() => openPicture(file));
    return button;
  }
  if (/^video\//.test(file.mime)) {
    const video = el('video','msg-video');
    video.controls = true; video.preload = 'metadata'; video.src = fileUrl(file);
    video.setAttribute('aria-label', file.name);
    return video;
  }
  if (/^audio\//.test(file.mime)) return voiceNode(file);
  const card = el('a','file-card'); card.href = fileUrl(file); card.download = file.name;
  card.append(el('span','file-name',file.name),el('span','file-size',sizeText(file.size)));
  return card;
}
let pressTimer = 0, pressStart = null, reactionBar = null, reactionOpenedAt = 0, reactionFor = 0;
function closeReactionBar() { if (reactionBar) { reactionBar.remove(); reactionBar = null; reactionFor = 0; } }
function placeBar(bar, rect) {
  const width = bar.offsetWidth || 280, height = bar.offsetHeight || 48;
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 8);
  const top = rect.top - height - 10 < 8 ? Math.min(rect.bottom + 10, window.innerHeight - height - 8) : rect.top - height - 10;
  bar.style.left = `${Math.round(left)}px`;
  bar.style.top = `${Math.round(top)}px`;
}
// Keeps the bar over its message when the room scrolls itself to a new one.
function followBar() {
  if (!reactionBar) return;
  const node = messageList.querySelector(`[data-message="${reactionFor}"]`);
  if (!node) { closeReactionBar(); return; }
  placeBar(reactionBar, (node.querySelector('.bubble') || node).getBoundingClientRect());
}
function openReactionBar(message, anchor) {
  // A phone long-press fires pointerdown first and the browser's contextmenu about 80ms later.
  // The second one must not rebuild the bar, or it looks like it pops twice.
  if (reactionBar && reactionFor === message.id && Date.now() - reactionOpenedAt < 900) return;
  closeReactionBar();
  const bar = el('div','reaction-bar');
  bar.setAttribute('role','menu');
  bar.setAttribute('aria-label','React to message');
  for (const [emoji,label] of choices) {
    const pick = button(emoji,'reaction-choice',() => { closeReactionBar(); react(message,emoji); },label);
    pick.setAttribute('aria-pressed',String((votes.get(message.id) || []).some(r => r.memberId === me && r.emoji === emoji)));
    bar.append(pick);
  }
  bar.append(button('⋯','reaction-choice more',() => { closeReactionBar(); actionsDialog(message); },'More actions'));
  bar.style.visibility = 'hidden';
  document.body.append(bar);
  placeBar(bar, anchor.getBoundingClientRect());
  bar.style.visibility = 'visible';
  bar.dataset.opened = String(Date.now());
  reactionBar = bar; reactionOpenedAt = Date.now(); reactionFor = message.id;
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch {} }
}
function messageFromNode(node) { return node ? messages.get(Number(node.dataset.message)) : null; }
messageList.addEventListener('pointerdown', event => {
  const node = event.target.closest('.message');
  const message = messageFromNode(node);
  if (!message || event.button === 2) return;
  pressStart = { x: event.clientX, y: event.clientY, message, node };
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    if (!pressStart) return;
    openReactionBar(pressStart.message, pressStart.node.querySelector('.bubble') || pressStart.node);
    pressStart = null;
  },420);
});
messageList.addEventListener('pointermove', event => {
  if (!pressStart) return;
  if (Math.hypot(event.clientX - pressStart.x,event.clientY - pressStart.y) > 10) { clearTimeout(pressTimer); pressStart = null; }
});
for (const type of ['pointerup','pointercancel','pointerleave']) messageList.addEventListener(type,() => { clearTimeout(pressTimer); pressStart = null; });
messageList.addEventListener('contextmenu', event => {
  const node = event.target.closest('.message');
  const message = messageFromNode(node);
  if (!message) return;
  event.preventDefault();
  clearTimeout(pressTimer); pressStart = null;
  // If the long-press timer already opened it for this message, leave that one alone.
  if (reactionBar && reactionFor === message.id && Date.now() - reactionOpenedAt < 900) return;
  openReactionBar(message,node.querySelector('.bubble') || node);
});
document.addEventListener('pointerdown', event => { if (reactionBar && !reactionBar.contains(event.target)) closeReactionBar(); });
window.addEventListener('resize',closeReactionBar);
// New messages keep scrolling the room; only a real scroll after the bar settles closes it.
// Only a real scroll of the finger or wheel dismisses the bar. The room scrolls itself when a
// new message arrives, and that used to take the open bar away mid-tap.
let userScrolled = 0;
for (const kind of ['wheel','touchmove']) historyPane.addEventListener(kind, () => { userScrolled = Date.now(); },{passive:true});
historyPane.addEventListener('scroll',() => {
  if (!reactionBar || Date.now() - reactionOpenedAt < 700) return;
  if (Date.now() - userScrolled < 600) closeReactionBar(); else followBar();
 },{passive:true});
function actionsDialog(message) {
  const box = el('div','actions');
  const own = message.memberId === me;
  if (!message.deletedAt) {
    box.append(button('Reply','action',() => { startReply(message); modal.close(); }));
    box.append(button('React','action',() => reactionDialog(message)));
    box.append(button('Copy text','action',async () => {
      try { await navigator.clipboard.writeText(message.body || ''); toast('Message copied'); }
      catch { toast('Copy is not available here.'); }
      modal.close();
    }));
    if (own) box.append(button('Edit message','action',() => editDialog(message)));
  }
  if (!message.deletedAt) {
    const pinned = (group?.pins || []).some(p => p.id === message.id);
    if (canDo('pin')) box.append(button(pinned ? 'Unpin message' : 'Pin message','action',async () => {
      try {
        await call('pin',{message:message.id,on:!pinned}); modal.close(); refreshSoon();
        toast(pinned ? 'Unpinned' : 'Pinned at the top of the room');
      } catch (error) { fail(error); modal.close(); }
    }));
    box.append(button(message.starred ? 'Remove star' : 'Star message','action',async () => {
      try {
        await call('star',{message:message.id,on:!message.starred});
        message.starred = !message.starred; modal.close(); refreshSoon();
        toast(message.starred ? 'Starred. Open Search, then Starred.' : 'Star removed');
      } catch (error) { fail(error); modal.close(); }
    }));
    if (groups.length > 1) box.append(button('Forward','action',() => forwardDialog(message)));
  }
  box.append(button('Delete for me','action danger',async () => {
    try { await call('delete',{message:message.id,scope:'me'}); messages.delete(message.id); modal.close(); render(); }
    catch (error) { fail(error); modal.close(); }
  }));
  if (!message.deletedAt && (own || canDo('delete_others'))) {
    box.append(button('Delete for everyone','action danger',async () => {
      try { await call('delete',{message:message.id,scope:'all'}); modal.close(); refreshSoon(); toast('Message deleted for everyone'); }
      catch (error) { fail(error); modal.close(); }
    }));
  }
  dialog('Message',box);
}
$('moreButton').addEventListener('click',() => {
  if (!group) return;
  const box = el('div','actions');
  box.append(button('My profile','action',() => { modal.close(); profileDialog(); }));
  box.append(button('Create a poll','action',() => pollDialog()));
  box.append(button('Create an event','action',() => eventDialog()));
  box.append(button('Install the app','action',() => { modal.close(); installApp(); }));
  box.append(el('p','hint','Photos, PDF, Word, Excel, PowerPoint and text files up to 3 MB. Drag a file onto the chat to send it.'));
  dialog('More',box);
});
function pollDialog() {
  const box = el('div');
  const question = el('input'); question.id = 'pollQuestion'; question.maxLength = 200; question.setAttribute('aria-label','Poll question');
  const fields = el('div','poll-fields');
  const options = [];
  const add = button('Add a choice','subtle',() => addChoice());
  const addChoice = () => {
    if (options.length >= 10) return;
    const line = el('div','poll-field');
    const field = el('input'); field.maxLength = 80;
    field.setAttribute('aria-label',`Choice ${options.length + 1}`); field.placeholder = `Choice ${options.length + 1}`;
    const remove = button('×','icon-button',() => {
      if (options.length <= 2) { field.value = ''; return; }
      options.splice(options.indexOf(field),1); line.remove(); relabel();
    },`Remove choice ${options.length + 1}`);
    options.push(field);
    line.append(field,remove); fields.append(line);
    relabel();
  };
  const relabel = () => {
    options.forEach((field,index) => {
      field.setAttribute('aria-label',`Choice ${index + 1}`); field.placeholder = `Choice ${index + 1}`;
    });
    add.disabled = options.length >= 10;
    add.textContent = options.length >= 10 ? '10 choices is the maximum' : 'Add a choice';
  };
  addChoice(); addChoice();
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const row = el('div','dialog-actions');
  const create = button('Send poll','primary',async () => {
    const labels = options.map(o => o.value.trim()).filter(Boolean);
    if (!question.value.trim() || labels.length < 2) { feedback.textContent = 'Add a question and at least two choices.'; return; }
    create.disabled = true;
    try { await call('poll',{group:activeId,question:question.value,options:labels,clientId:crypto.randomUUID()}); modal.close(); pinned = true; refreshSoon(); }
    catch (error) { feedback.textContent = error.message; }
    finally { create.disabled = false; }
  });
  row.append(create,button('Cancel','subtle',() => modal.close()));
  const cap = el('p','hint','Up to 10 choices.');
  box.append(el('label','field-label','Question'),question,el('label','field-label','Choices'),fields,add,cap,feedback,row);
  dialog('New poll',box); question.focus();
}
function eventDialog() {
  const box = el('div');
  const title = el('input'); title.id = 'eventTitle'; title.maxLength = 200; title.setAttribute('aria-label','Event name');
  const when = el('input'); when.type = 'datetime-local'; when.id = 'eventWhen'; when.setAttribute('aria-label','Event starts');
  const place = el('input'); place.id = 'eventPlace'; place.maxLength = 120; place.setAttribute('aria-label','Event place');
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const row = el('div','dialog-actions');
  const create = button('Send event','primary',async () => {
    if (!title.value.trim() || !when.value) { feedback.textContent = 'Add a name and a time.'; return; }
    create.disabled = true;
    try {
      await call('event',{group:activeId,question:title.value,startsAt:new Date(when.value).toISOString(),place:place.value,clientId:crypto.randomUUID()});
      modal.close(); pinned = true; refreshSoon();
    } catch (error) { feedback.textContent = error.message; }
    finally { create.disabled = false; }
  });
  row.append(create,button('Cancel','subtle',() => modal.close()));
  box.append(el('label','field-label','Event name'),title,el('label','field-label','Starts'),when,
    el('p','hint','Everyone sees this in their own time zone.'),el('label','field-label','Place (optional)'),place,feedback,row);
  dialog('New event',box); title.focus();
}
function forwardDialog(message) {
  const box = el('div');
  box.append(el('p','secondary','Send a copy of this message to another group you are in.'));
  for (const item of groups.filter(g => g.id !== activeId)) {
    box.append(button(`Forward to ${item.name}`,'action',async () => {
      try {
        await call('forward',{message:message.id,group:item.id,clientId:crypto.randomUUID()});
        modal.close(); $('status').textContent = `Forwarded to ${item.name}`;
      } catch (error) { $('status').textContent = error.message; }
    }));
  }
  dialog('Forward message',box);
}
function editDialog(message) {
  const box = el('div');
  const field = el('textarea'); field.id = 'editText'; field.value = message.body; field.maxLength = 2000; field.rows = 4; field.dir = 'auto';
  field.setAttribute('aria-label','Edit message');
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const row = el('div','dialog-actions');
  const save = button('Save changes','primary',async () => {
    const text = field.value.trim();
    if (!text) { feedback.textContent = 'Write a message first.'; return; }
    save.disabled = true;
    try { await call('edit',{message:message.id,text}); modal.close(); refreshSoon(); }
    catch (error) { feedback.textContent = error.message; }
    finally { save.disabled = false; }
  });
  row.append(save,button('Cancel','subtle',() => modal.close()));
  box.append(field,feedback,row); dialog('Edit message',box);
  field.focus();
}
function startReply(message) {
  replyTarget = { id: message.id };
  $('replyWho').textContent = members.get(message.memberId)?.username || 'Member';
  $('replyText').textContent = message.deletedAt ? 'Message deleted' : (message.body || '').slice(0,120);
  $('replyBar').hidden = false; composer.focus();
}
function clearReply() { replyTarget = null; $('replyBar').hidden = true; }
$('replyCancel').addEventListener('click',clearReply);

function ordered() { return [...messages.values()].sort((a,b) => a.id-b.id); }
function nearEnd() { return historyPane.scrollHeight - historyPane.clientHeight - historyPane.scrollTop < 48; }
function visibleNodes() {
  const rect = historyPane.getBoundingClientRect();
  return [...messageList.querySelectorAll('[data-message]')].filter(n => { const r=n.getBoundingClientRect(); return r.top < rect.bottom && r.bottom > rect.top; });
}
function render({scroll = false, center = 0} = {}) {
  membersView(); groupsView(); notifyBar(); pushBar(); installBar();
  const hasGroup = Boolean(group);
  $('chatPane').classList.toggle('empty-chat',!hasGroup);
  $('noGroup').hidden = hasGroup;
  for (const id of ['history','composer','navigation']) $(id).hidden = !hasGroup;
  if (!hasGroup) return;
  const sorted = ordered();
  $('empty').hidden = sorted.length > 0; $('older').hidden = !older;
  const top = visibleNodes()[0];
  const offset = top?.getBoundingClientRect().top ?? 0;
  const old = new Map([...messageList.children].map(n => [n.dataset.day ? 'day'+n.dataset.day : n.dataset.message,n]));
  const next = [];
  const marks = new Map();
  for (let i=0;i<sorted.length;i++) {
    const m = sorted[i], prev = sorted[i-1], p = members.get(m.memberId);
    const divider = !prev || day.format(new Date(prev.sentAt)) !== day.format(new Date(m.sentAt));
    const mark = JSON.stringify([divider,p?.avatarRev,votes.get(m.id),m.memberId === me ? readBy(m).map(u => u.id) : null,m.body,m.editedAt,m.deletedAt,m.replyTo,m.ballot]);
    marks.set(m.id,mark);
    if (messageMarks.get(m.id) === mark && old.has(String(m.id))) {
      if (divider && old.has('day'+m.id)) next.push(old.get('day'+m.id));
      next.push(old.get(String(m.id)));
    } else next.push(...messageNode(m,prev));
  }
  messageMarks = marks;
  // Change only nodes that differ, keeping focus and loaded profile pictures in place.
  const keep = new Set(next);
  for (const node of [...messageList.children]) if (!keep.has(node)) node.remove();
  let cursor = messageList.firstChild;
  for (const item of next) {
    if (item === cursor) cursor = cursor.nextSibling;
    else messageList.insertBefore(item,cursor);
  }
  if (center) messageList.querySelector(`[data-message="${center}"]`)?.scrollIntoView({block:'start'});
  else if (scroll && !rangePaused) historyPane.scrollTop = historyPane.scrollHeight;
  else if (top) {
    const same = messageList.querySelector(`[data-message="${top.dataset.message}"]`);
    if (same) historyPane.scrollTop += same.getBoundingClientRect().top-offset;
  }
  const hasNew = (sorted.at(-1)?.id || 0) > (group?.lastRead || 0);
  $('navigation').hidden = !rangePaused && nearEnd();
  $('next').hidden = !rangePaused;
  $('jump').textContent = rangePaused ? '↓ Back to latest' : hasNew ? '↓ New messages' : '↓ Latest';
  requestAnimationFrame(markVisibleRead);
}
let groupSeen = new Map();
function watchGroups() {
  for (const item of groups) {
    const previous = groupSeen.get(item.id);
    if (previous !== undefined && item.last && item.last.id > previous && item.last.memberId !== me) {
      const message = { memberId: item.last.memberId, body: item.last.body, kind: item.last.kind, groupId: item.id };
      if (wantsNotice(message)) announce(message);
    }
    groupSeen.set(item.id, item.last?.id || 0);
  }
}
function absorb(data, replace = false, voteIds = []) {
  booted = true; if (bootTimer) clearTimeout(bootTimer);
  if (data.profile) profile = data.profile;
  if (data.pushKey !== undefined) pushKey = data.pushKey;
  me = data.me;
  if (Array.isArray(data.groups)) { groups = data.groups; watchGroups(); }
  if (data.group) { group = data.group; activeId = data.group.id; }
  members = new Map((data.members || []).map(m => [m.id,m]));
  if (data.replyTo) replyIndex = replace ? data.replyTo : {...replyIndex,...data.replyTo};
  if (replace) { messages.clear(); votes.clear(); }
  if (replace) older = data.older;
  for (const m of data.messages || []) messages.set(m.id,m);
  for (const id of new Set([...voteIds,...(data.messages || []).map(m=>m.id)])) votes.set(id,[]);
  for (const v of data.votes || []) {
    if (!votes.has(v.messageId)) votes.set(v.messageId,[]);
    votes.get(v.messageId).push(v);
  }
  if (data.ballots) {
    for (const [key, ballot] of Object.entries(data.ballots)) {
      const existing = messages.get(Number(key));
      if (existing) existing.ballot = ballot;
    }
  }
  if (replace) {
    const lastRead = data.group?.lastRead || 0;
    reading = lastRead; readWanted = lastRead;
    const latest = ordered().at(-1)?.id || 0;
    if (latest > lastRead && document.hasFocus() && !document.hidden) readWanted = latest;
  }
}
let generation = 0;
function bump() { return ++generation; }
async function openGroup(id, first = false) {
  if (!id) return;
  activeId = id; group = groups.find(g => g.id === id) || group;
  messages = new Map(); votes = new Map(); replyIndex = {}; messageMarks = new Map(); older = false; rangePaused = false; pinned = true; clearReply();
  document.body.classList.add('rooming');
  try { localStorage.setItem('bmc.group',String(id)); } catch {}
  const current = bump();
  try {
    const page = await call(null,null,new URLSearchParams({group:String(id)}));
    if (generation !== current) return;
    absorb(page,true);
    const list = ordered();
    const lastRead = page.group?.lastRead || 0;
    let unreadStart = 0;
    if (!first && lastRead && list.length && list.at(-1).id > lastRead) {
      if (list[0].id <= lastRead) unreadStart = list.find(m => m.id > lastRead).id;
      else {
        const ahead = await call(null,null,new URLSearchParams({group:String(id),after:String(lastRead)}));
        if (generation !== current) return;
        if (ahead.messages.length) { absorb(ahead,true); rangePaused = ahead.moreNew; unreadStart = ordered()[0].id; }
      }
    }
    render({scroll:!unreadStart,center:unreadStart}); $('status').textContent = '';
    loadDraft(); $('emojiPanel').hidden = true;
    sendPresence(); schedule(1200);
  } catch (error) { fail(error); }
}
function notificationsOn() { return 'Notification' in window && Notification.permission === 'granted'; }
function keyBytes(value) {
  const padded = (value + '='.repeat((4 - value.length % 4) % 4)).replace(/-/g,'+').replace(/_/g,'/');
  const raw = atob(padded);
  return Uint8Array.from([...raw].map(character => character.charCodeAt(0)));
}
// Registers this device with the room so alerts arrive while the app is closed.
async function enablePush() {
  if (!pushKey || !('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  try {
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    const subscription = existing || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) });
    await call('push-subscribe',{subscription: subscription.toJSON()});
    return true;
  } catch { return false; }
}
function wantsNotice(message) {
  const g = (message.groupId && groups.find(x => x.id === message.groupId)) || group;
  if (!g) return false;
  if (g.muted || g.notify === 'mute') return false;
  if (g.notify === 'mentions') {
    const name = members.get(me)?.username || profile?.username || '';
    return Boolean(name) && new RegExp(`@${name}(?![\\p{L}\\p{N}_.-])`,'iu').test(message.body || '');
  }
  return true;
}
function announce(message) {
  const who = members.get(message.memberId)?.username || 'Member';
  const where = groups.find(g => g.id === message.groupId)?.name || group?.name || 'Team Room';
  const body = (message.body || (message.kind === 'voice' ? 'Voice note' : 'New message')).slice(0,120);
  if (notificationsOn() && (document.hidden || !document.hasFocus())) {
    try { new Notification(`${who} · ${where}`, { body, tag: `bmc-${message.groupId || activeId}`, icon: '/icons/icon-192.png' }); } catch {}
  } else if (message.groupId && message.groupId !== activeId) {
    toast(`${who} in ${where}: ${body}`);
  }
}
function notifyBar() {
  let bar = $('notifyBar');
  if (!bar) {
    bar = el('button','notify-bar'); bar.id = 'notifyBar'; bar.type = 'button'; bar.hidden = true;
    bar.textContent = 'Turn on notifications for new messages';
    bar.addEventListener('click',async () => {
      try { await Notification.requestPermission(); } catch {}
      bar.hidden = true;
      if (notificationsOn()) { const pushed = await enablePush(); toast(pushed ? 'Notifications are on, even when the app is closed.' : 'Notifications are on while the room is open.'); }
      else toast('Your browser blocked notifications.');
    });
    $('chatPane').insertBefore(bar,$('history'));
  }
  bar.hidden = !('Notification' in window) || Notification.permission !== 'default'
    || localStorage.getItem('bmc.notify.dismissed') === '1' || !group;
  return bar;
}
function schedule(delay = 1800) {
  clearTimeout(timer);
  if (me && (!document.hidden || notificationsOn())) timer = setTimeout(sync,delay);
}
function refreshSoon() { if (busy) rerun = true; else schedule(0); }
async function sync() {
  if (busy || !me || (document.hidden && !notificationsOn())) return;
  busy = true;
  const current = generation;
  const beforeMax = ordered().at(-1)?.id || 0;
  try {
    const ids = visibleNodes().slice(-75).map(n => Number(n.dataset.message));
    const params = new URLSearchParams({visible:ids.join(',')});
    if (activeId) params.set('group',String(activeId));
    const last = ordered().at(-1)?.id;
    if (!rangePaused && last) params.set('after',String(last));
    else if (rangePaused && ids[0]) params.set('before',String(ids[0]));
    const data = await call(null,null,params);
    if (generation !== current) return;
    if (rangePaused) data.messages = [];
    const follow = pinned && !rangePaused;
    absorb(data,false,ids);
    render({scroll:follow}); $('status').textContent = '';
    const fresh = ordered().filter(m => m.id > beforeMax && m.memberId !== me && !m.deletedAt);
    const loud = fresh.filter(wantsNotice);
    if (loud.length) announce(loud.at(-1));
    if (data.moreNew && !rangePaused) rerun = true;
    if (Date.now()-heartbeat > 10000) sendPresence();
  } catch(error) { if (generation === current) fail(error); }
  finally { if (generation === current) { busy = false; const again = rerun; rerun = false; schedule(again ? 30 : 1800); } }
}
function markVisibleRead() {
  if (!me || !group || document.hidden || !document.hasFocus()) return;
  const max = Math.max(0,...visibleNodes().map(n => Number(n.dataset.message)));
  if (max > readWanted) readWanted = max;
  if (readWanted > reading && !savingRead) sendPresence();
}
async function sendPresence(typing) {
  if (!me || !activeId || document.hidden) return;
  const current = generation, read = readWanted;
  const carryingRead = read > reading && !savingRead;
  if (carryingRead) savingRead = true;
  heartbeat = Date.now();
  try {
    await call('presence',{group:activeId,typing,read:carryingRead ? read : undefined});
    if (generation === current && carryingRead) reading = Math.max(reading,read);
  } catch(error) { if (generation === current) fail(error); }
  finally { if (generation === current && carryingRead) savingRead = false; }
}
$('composer').addEventListener('submit',async e => {
  e.preventDefault(); const text = composer.value.trim();
  if (!text || !group || $('send').disabled) return;
  const current = generation;
  if (!pending || pending.text !== text || pending.group !== activeId || pending.replyTo !== (replyTarget?.id || 0)) {
    pending = {text,group:activeId,clientId:crypto.randomUUID(),...(replyTarget ? {replyTo:replyTarget.id} : {})};
  }
  $('send').disabled = true;
  try {
    await call('send',pending);
    if (generation !== current) return;
    if (composer.value.trim() === text) { composer.value = ''; composerState(); }
    mentionList().hidden = true; mentionPick = null;
    clearDraft();
    pending = null; pinned = true; clearReply();
    if (rangePaused) await latest(); else refreshSoon();
  } catch(error) { if (generation === current) fail(error); }
  finally { $('send').disabled = false; }
});
$('emojiButton').addEventListener('click',() => toggleEmoji());
buildEmojiPanel();
let mentionPick = null;
function mentionList() {
  let box = $('mentionList');
  if (!box) {
    box = el('ul','mention-list'); box.id = 'mentionList'; box.hidden = true; box.setAttribute('role','listbox');
    $('composer').prepend(box);
  }
  return box;
}
function mentionState() {
  const pos = composer.selectionStart ?? 0;
  const match = /(^|[\s(])@([\p{L}\p{N}_.-]{0,24})$/u.exec(composer.value.slice(0,pos));
  return match ? { start: pos - match[2].length - 1, term: match[2].toLowerCase() } : null;
}
function updateMentions() {
  const box = mentionList();
  const state = mentionState();
  const people = state ? [...members.values()].filter(m => m.id !== me && m.username.toLowerCase().startsWith(state.term)).slice(0,5) : [];
  if (!people.length) { box.hidden = true; mentionPick = null; return; }
  mentionPick = { state, people };
  box.replaceChildren(...people.map(person => {
    const item = el('li');
    const pick = el('button','mention-hit','@' + person.username); pick.type = 'button';
    pick.addEventListener('mousedown',event => { event.preventDefault(); applyMention(person.username); });
    item.append(pick); return item;
  }));
  box.hidden = false;
}
function applyMention(username) {
  if (!mentionPick) return;
  const { start } = mentionPick.state;
  const pos = composer.selectionStart ?? composer.value.length;
  composer.value = composer.value.slice(0,start) + '@' + username + ' ' + composer.value.slice(pos);
  const caret = start + username.length + 2;
  composer.selectionStart = composer.selectionEnd = caret;
  mentionList().hidden = true; mentionPick = null; composer.focus(); saveDraft();
}
function composerState() {
  const row = $('composer').querySelector('.compose-row');
  if (row) row.classList.toggle('has-text', composer.value.trim().length > 0);
}
composer.addEventListener('input',() => {
  composerState();
  saveDraft();
  updateMentions();
  const now = Date.now();
  if (composer.value && now - typingSent > 2800) { typingSent = now; sendPresence(true); }
  if (!composer.value && typingSent) { typingSent = 0; sendPresence(false); }
});
composer.addEventListener('keydown',e => {
  if (mentionPick && (e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { e.preventDefault(); applyMention(mentionPick.people[0].username); return; }
  if (mentionPick && e.key === 'Escape') { mentionList().hidden = true; mentionPick = null; return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer:fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
});
$('older').addEventListener('click',async () => {
  const first = ordered()[0]?.id;
  if (!first) return;
  const current = generation; $('older').disabled = true;
  try {
    const page = await call(null,null,new URLSearchParams({group:String(activeId),before:String(first)}));
    if (generation !== current) return;
    older = page.older; absorb(page); render();
  } catch(error) { if (generation === current) fail(error); }
  finally { $('older').disabled = false; }
});
async function latest() {
  const current = generation;
  try {
    const page = await call(null,null,new URLSearchParams({group:String(activeId)}));
    if (generation !== current) return;
    rangePaused = false; pinned = true; absorb(page,true); render({scroll:true});
  } catch(error) { if (generation === current) fail(error); }
}
$('next').addEventListener('click',async () => {
  const high = ordered().at(-1)?.id;
  if (!high) return;
  const current = generation; $('next').disabled = true;
  try {
    const page = await call(null,null,new URLSearchParams({group:String(activeId),after:String(high)}));
    if (generation !== current) return;
    rangePaused = page.moreNew; pinned = false; absorb(page);
    render({center:ordered()[0]?.id});
  } catch(error) { if (generation === current) fail(error); }
  finally { $('next').disabled = false; }
});
$('jump').addEventListener('click',() => {
  if (rangePaused) latest();
  else { historyPane.scrollTop = historyPane.scrollHeight; pinned = true; $('navigation').hidden = true; markVisibleRead(); }
});
historyPane.addEventListener('scroll',() => { pinned = nearEnd(); $('navigation').hidden = !rangePaused && pinned; requestAnimationFrame(markVisibleRead); },{passive:true});
window.addEventListener('focus',() => { if (me) { markVisibleRead(); refreshSoon(); sendPresence(); } });
window.addEventListener('online',refreshSoon);
document.addEventListener('visibilitychange',() => {
  if (document.hidden) clearTimeout(timer);
  else if (me) { markVisibleRead(); refreshSoon(); sendPresence(); }
});
$('pinBar').addEventListener('click',() => {
  const id = Number($('pinBar').dataset.id);
  if (id) jumpTo(id);
});
$('backButton').addEventListener('click',() => document.body.classList.remove('rooming'));

function memberRow(user) {
  const row = el('li',`member-row${user.id === me ? ' current' : ''}`);
  const detail = el('div');
  const name = el('span','name',user.username);
  const role = user.role === 'owner' ? ' · Owner' : user.role === 'admin' ? ' · Admin' : '';
  detail.append(name,el('span','meta',`${user.id === me ? 'You' : user.online ? 'Online' : 'Offline'}${role}`));
  row.append(avatar(user,true),detail); return row;
}
$('groupInfoButton').addEventListener('click',() => groupInfo());
async function groupInfo() {
  if (!group) return;
  groupInvite = '';
  if (canDo('invite')) {
    try { groupInvite = (await call('invite',{group:activeId})).invite || ''; } catch { groupInvite = ''; }
  }
  const box = el('div');
  const head = el('div','group-head');
  const picture = el('label','group-picture');
  picture.append(groupAvatar(group));
  if (canDo('edit_info')) {
    const input = el('input'); input.type='file'; input.id='groupAvatarInput'; input.accept='image/jpeg,image/png,image/webp';
    input.addEventListener('change',async () => {
      try { await call('gavatar',{group:activeId,image:await avatarData(input.files[0])}); modal.close(); await openGroup(activeId); groupInfo(); }
      catch (error) { $('status').textContent = error.message; }
      finally { input.value = ''; }
    });
    picture.append(input,el('span','picture-hint','Change picture'));
  }
  const words = el('div');
  const title = el('strong','',group.name); title.dir='auto';
  words.append(title,el('p','secondary',group.description || 'No description yet.'));
  head.append(picture,words);
  box.append(head);
  if (canDo('edit_info')) {
    box.append(button('Edit group details','subtle',() => {
      const form = el('div');
      const nameField = el('input'); nameField.id='groupNameInput'; nameField.value=group.name; nameField.maxLength=60; nameField.setAttribute('aria-label','Group name');
      const descField = el('textarea'); descField.id='groupDescInput'; descField.value=group.description||''; descField.maxLength=300; descField.rows=3; descField.setAttribute('aria-label','Group description');
      const feedback = el('p','error'); feedback.setAttribute('role','status');
      const row = el('div','dialog-actions');
      const save = button('Save details','primary',async () => {
        save.disabled = true;
        try { await call('update',{group:activeId,name:nameField.value,description:descField.value}); modal.close(); await openGroup(activeId); groupInfo(); }
        catch (error) { feedback.textContent = error.message; }
        finally { save.disabled = false; }
      });
      row.append(save,button('Cancel','subtle',() => modal.close()));
      form.append(el('label','field-label','Group name'),nameField,el('label','field-label','Description'),descField,feedback,row);
      dialog('Edit group',form);
    }));
  }
  // Only admins manage the invitation link, so only they see it.
  if (canDo('invite')) {
    const link = group.invite || {};
    const inviteSection = el('section','info-section');
    inviteSection.append(el('h3','','Invitation'));
    const inviteLine = el('div','invite-line');
    const inviteText = el('input'); inviteText.readOnly = true; inviteText.id='inviteLink'; inviteText.setAttribute('aria-label','Invitation link');
    inviteText.value = groupInvite ? `${location.origin}/team-chat/#invite=${groupInvite}` : '';
    inviteText.placeholder = 'Create a link to invite someone';
    const status = el('p','hint');
    const sayStatus = () => {
      if (!groupInvite) { status.textContent = 'No link yet. Create one to invite someone new.'; return; }
      const joins = link.maxUses ? `${link.uses || 0} of ${link.maxUses} joins used` : 'unlimited joins';
      const expiry = link.expiresAt ? `expires ${day.format(new Date(link.expiresAt))}` : 'never expires';
      status.textContent = `Anyone with this link can join this group · ${joins} · ${expiry}`;
    };
    sayStatus();
    const expiry = el('select'); expiry.setAttribute('aria-label','Link expires');
    for (const [value,text] of [[24,'In 24 hours'],[168,'In 7 days'],[720,'In 30 days'],[0,'Never']]) {
      const option = el('option','',text); option.value = String(value); option.selected = value === 168; expiry.append(option);
    }
    const uses = el('select'); uses.setAttribute('aria-label','Joins allowed');
    for (const [value,text] of [[5,'5 joins'],[25,'25 joins'],[100,'100 joins'],[0,'No limit']]) {
      const option = el('option','',text); option.value = String(value); option.selected = value === 25; uses.append(option);
    }
    const copy = button('Copy link','subtle',async () => {
      if (!groupInvite) return;
      try { await navigator.clipboard.writeText(inviteText.value); toast('Invitation link copied'); }
      catch { inviteText.select(); toast('Press Ctrl+C to copy the link.'); }
    });
    const create = button(groupInvite ? 'New link' : 'Create link','subtle',async () => {
      if (groupInvite && !confirm('Replace the current link? Anyone who has not joined yet will need the new one.')) return;
      create.disabled = true;
      try {
        const result = await call('invite',{group:activeId,rotate:true,expiresHours:Number(expiry.value),maxUses:Number(uses.value)});
        groupInvite = result.invite;
        link.expiresAt = result.expiresAt; link.maxUses = result.maxUses; link.uses = result.uses || 0;
        inviteText.value = `${location.origin}/team-chat/#invite=${groupInvite}`;
        sayStatus(); toast('New link created. Older links no longer work.'); copy.focus();
      } catch (error) { toast(error.message); }
      finally { create.disabled = false; }
    });
    inviteLine.append(inviteText,copy,create);
    const choices = el('div','invite-limits');
    const expiryRow = el('label','perm-row'); expiryRow.append(el('span','','Link expires'),expiry);
    const usesRow = el('label','perm-row'); usesRow.append(el('span','','Joins allowed'),uses);
    choices.append(expiryRow,usesRow);
    inviteSection.append(inviteLine,status,choices);
    if (groupInvite && typeof qrcode === 'function') {
      try {
        const qr = qrcode(0,'M'); qr.addData(inviteText.value); qr.make();
        const count = qr.getModuleCount(), size = 168, cell = size / count;
        const canvas = el('canvas','qr'); canvas.width = size; canvas.height = size;
        canvas.setAttribute('aria-label','Invitation QR code'); canvas.setAttribute('role','img');
        const paint = canvas.getContext('2d');
        paint.fillStyle = '#ffffff'; paint.fillRect(0,0,size,size);
        paint.fillStyle = '#143644';
        for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r,c)) paint.fillRect(Math.floor(c*cell),Math.floor(r*cell),Math.ceil(cell),Math.ceil(cell));
        inviteSection.append(canvas,el('p','hint','Scan this with a phone camera to join.'));
      } catch {}
    }
    box.append(inviteSection);
  }

  const notifySection = el('section','info-section');
  notifySection.append(el('h3','','Notifications'));
  const notifyRow = el('div','segmented');
  for (const [value,label] of [['all','All messages'],['mentions','Mentions'],['mute','Muted']]) {
    const b = button(label,'',async () => {
      try { await call('notify',{group:activeId,notify:value}); group.notify = value; group.muted = value === 'mute'; groups = groups.map(g => g.id === activeId ? {...g,muted:group.muted,notify:value} : g); modal.close(); render(); groupInfo(); }
      catch (error) { $('status').textContent = error.message; }
    });
    b.setAttribute('aria-pressed',String((group.notify || 'all') === value));
    notifyRow.append(b);
  }
  notifySection.append(notifyRow);
  box.append(notifySection);

  if (canDo('manage_admins')) {
    const permSection = el('section','info-section');
    permSection.append(el('h3','','Who can'));
    // Pinning and the invite link are always admin decisions, so they are not offered here.
    const rows = [['send','send messages'],['add','add people'],['edit_info','edit group info'],['remove','remove people']];
    for (const [key,label] of rows) {
      const line = el('label','perm-row');
      line.append(el('span','',label));
      const select = el('select'); select.setAttribute('aria-label',`Who can ${label}`);
      for (const [value,text] of [['all','Everyone'],['admins','Admins']]) {
        const opt = el('option','',text); opt.value = value;
        opt.selected = ((group.permissions && group.permissions[key]) || 'admins') === value;
        select.append(opt);
      }
      select.addEventListener('change',async () => {
        try {
          await call('permissions',{group:activeId,permissions:{[key]:select.value}});
          group.permissions = {...(group.permissions || {}),[key]:select.value};
          $('status').textContent = 'Saved';
        } catch (error) { $('status').textContent = error.message; }
      });
      line.append(select);
      permSection.append(line);
    }
    box.append(permSection);
  }
  const memberSection = el('section','info-section');
  memberSection.append(el('h3','',`Members (${members.size})`));
  const list = el('ul','member-list');
  for (const user of [...members.values()]) {
    const row = memberRow(user);
    const tools = el('div','member-tools');
    if (user.id !== me && canDo('manage_admins') && group.role === 'owner') {
      tools.append(button(user.role === 'admin' ? 'Make member' : 'Make admin','subtle',async () => {
        try { await call('role',{group:activeId,member:user.id,role:user.role === 'admin' ? 'member' : 'admin'}); modal.close(); await openGroup(activeId); groupInfo(); }
        catch (error) { $('status').textContent = error.message; }
      },user.role === 'admin' ? `Make ${user.username} a member` : `Make ${user.username} an admin`));
    }
    if (user.id !== me && canDo('remove') && user.role !== 'owner' && !(group.role !== 'owner' && user.role === 'admin')) {
      tools.append(button('Remove','subtle danger',async () => {
        try { await call('remove',{group:activeId,member:user.id}); modal.close(); await openGroup(activeId); groupInfo(); }
        catch (error) { $('status').textContent = error.message; }
      },`Remove ${user.username}`));
    }
    if (user.id !== me && group.role === 'owner' && user.role !== 'owner') {
      tools.append(button('Reset PIN','subtle',() => resetPinDialog(user),`Reset ${user.username}'s PIN`));
    }
    if (user.id !== me && group.role === 'owner') {
      tools.append(button('Make owner','subtle',async () => {
        try { await call('owner',{group:activeId,member:user.id}); modal.close(); await openGroup(activeId); groupInfo(); }
        catch (error) { $('status').textContent = error.message; }
      },`Make ${user.username} the owner`));
    }
    if (tools.childElementCount) row.append(tools);
    list.append(row);
  }
  memberSection.append(list);
  box.append(memberSection);

  if (canDo('manage_admins')) {
    const settings = el('section','info-section');
    settings.append(el('h3','','Group settings'));
    const disappearRow = el('label','perm-row');
    disappearRow.append(el('span','','Disappearing messages'));
    const disappear = el('select'); disappear.setAttribute('aria-label','Disappearing messages');
    for (const [value,text] of [[0,'Off'],[86400,'24 hours'],[604800,'7 days'],[2592000,'30 days']]) {
      const opt = el('option','',text); opt.value = String(value); opt.selected = (group.disappear || 0) === value; disappear.append(opt);
    }
    disappear.addEventListener('change',async () => {
      try {
        await call('disappear',{group:activeId,seconds:Number(disappear.value)});
        group.disappear = Number(disappear.value); $('status').textContent = 'Saved';
      } catch (error) { $('status').textContent = error.message; }
    });
    disappearRow.append(disappear);
    const joinRow = el('label','perm-row');
    joinRow.append(el('span','','Who can join'));
    const joinRule = el('select'); joinRule.setAttribute('aria-label','Who can join');
    for (const [value,text] of [['open','Anyone with the link'],['approval','Ask an admin']]) {
      const opt = el('option','',text); opt.value = value; opt.selected = (group.joinRule || 'open') === value; joinRule.append(opt);
    }
    joinRule.addEventListener('change',async () => {
      try {
        await call('joinrule',{group:activeId,rule:joinRule.value});
        group.joinRule = joinRule.value; $('status').textContent = 'Saved';
      } catch (error) { $('status').textContent = error.message; }
    });
    joinRow.append(joinRule);
    settings.append(disappearRow,joinRow);
    box.append(settings);
    if ((group.requests || []).length) {
      const requestSection = el('section','info-section');
      requestSection.append(el('h3','',`Waiting to join (${group.requests.length})`));
      const list = el('ul','member-list');
      for (const request of group.requests) {
        const row = el('li','member-row');
        const words = el('div'); words.append(el('span','name',request.username),el('span','meta','Asked to join'));
        const tools = el('div','member-tools');
        tools.append(button('Approve','subtle',async () => {
          try { await call('approve',{group:activeId,member:request.id,on:true}); modal.close(); await openGroup(activeId); groupInfo(); }
          catch (error) { $('status').textContent = error.message; }
        },`Approve ${request.username}`));
        tools.append(button('Decline','subtle danger',async () => {
          try { await call('approve',{group:activeId,member:request.id,on:false}); modal.close(); await openGroup(activeId); groupInfo(); }
          catch (error) { $('status').textContent = error.message; }
        },`Decline ${request.username}`));
        row.append(words,tools); list.append(row);
      }
      requestSection.append(list);
      box.append(requestSection);
    }
  }
  if (group.role === 'owner' || group.role === 'admin') {
    const section = el('section','info-section');
    section.append(el('h3','','Recent activity'));
    const list = el('ul','log-list');
    try {
      const { entries } = await call(null,null,new URLSearchParams({log:String(activeId)}));
      const words = { 'group.create':'created the group','group.update':'edited the group details','group.avatar':'changed the group picture',
        'group.permissions':'changed who can do what','invite.create':'created an invite link','invite.rotate':'replaced the invite link',
        'member.add':'added a member','member.remove':'removed a member','member.promote':'made someone an admin','member.demote':'made someone a member',
        'owner.transfer':'handed over the group','member.leave':'left the group','member.join':'joined the group',
        'message.pin':'pinned a message','message.unpin':'unpinned a message','message.forward':'forwarded a message','group.destroy':'deleted the group' };
      if (!entries.length) list.append(el('li','secondary','Nothing yet.'));
      for (const entry of entries) {
        const row = el('li','log-row');
        row.append(el('span','log-text',`${entry.actor} ${words[entry.action] || entry.action}`),
          el('span','log-time',shortTime(entry.at)));
        list.append(row);
      }
    } catch { list.append(el('li','secondary','The activity log is not available.')); }
    section.append(list);
    box.append(section);
  }
  const danger = el('div','dialog-actions');
  danger.append(button('Leave group','subtle danger',async () => {
    try { await call('leave',{group:activeId}); modal.close(); await reload(); }
    catch (error) { $('status').textContent = error.message; }
  }));
  if (group.role === 'owner') danger.append(button('Delete group','subtle danger',async () => {
    try { await call('destroy',{group:activeId}); modal.close(); await reload(); }
    catch (error) { $('status').textContent = error.message; }
  }));
  box.append(danger);
  dialog('Group info',box);
}
$('newGroup').addEventListener('click',() => {
  const box = el('div');
  const nameField = el('input'); nameField.id='newGroupName'; nameField.maxLength=60; nameField.placeholder='e.g. Grade 6 team'; nameField.setAttribute('aria-label','New group name');
  const descField = el('textarea'); descField.id='newGroupDesc'; descField.maxLength=300; descField.rows=2; descField.placeholder='What is this group for?'; descField.setAttribute('aria-label','New group description');
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const row = el('div','dialog-actions');
  const create = button('Create group','primary',async () => {
    const name = nameField.value.trim();
    if (!name) { feedback.textContent = 'Give the group a name.'; return; }
    create.disabled = true;
    try {
      const result = await call('create',{name,description:descField.value});
      groupInvite = result.invite;
      modal.close(); await reload(result.group);
      groupInfo();
    } catch (error) { feedback.textContent = error.message; }
    finally { create.disabled = false; }
  });
  row.append(create,button('Cancel','subtle',() => modal.close()));
  box.append(el('label','field-label','Group name'),nameField,el('label','field-label','Description'),descField,feedback,row);
  dialog('New group',box); nameField.focus();
});
function resetPinDialog(user) {
  const box = el('div');
  box.append(el('p','secondary',`Set a temporary PIN for ${user.username}. They sign in with it, then change it from their profile.`));
  const field = el('input'); field.type = 'text'; field.inputMode = 'numeric'; field.maxLength = 4;
  field.setAttribute('aria-label','Temporary 4-digit PIN'); field.placeholder = '4 digits';
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const row = el('div','dialog-actions');
  const save = button('Set PIN','primary',async () => {
    if (!/^[0-9]{4}$/.test(field.value)) { feedback.textContent = 'Enter four digits.'; return; }
    save.disabled = true;
    try {
      await call('resetpin',{group:activeId,member:user.id,next:field.value});
      modal.close(); toast(`PIN reset for ${user.username}. Tell them the temporary PIN.`);
    } catch (error) { feedback.textContent = error.message; }
    finally { save.disabled = false; }
  });
  row.append(save,button('Cancel','subtle',() => modal.close()));
  box.append(field,feedback,row); dialog('Reset PIN',box); field.focus();
}
// Signing out asks first, in the page rather than in a browser pop-up: Chrome on Android
// can swallow window.confirm(), which made the tap look like it did nothing at all.
function confirmLeave(action, feedback) {
  const box = el('div');
  box.append(el('p','hint', action === 'signout'
    ? 'Sign out everywhere? You can sign back in here with your username and PIN.'
    : 'Sign out on this device? You can sign back in here with your username and PIN.'));
  const row = el('div','dialog-actions');
  row.append(
    button('Sign out','primary',async () => {
      try {
        await call(action);
        modal.close();
        gate(action === 'signout' ? 'Signed out everywhere. Come back with your username and PIN.' : 'Signed out. Come back with your username and PIN.');
      } catch (error) {
        if (feedback) feedback.textContent = error.message;
        if (modal.open) modal.close();
      }
    }, action === 'signout' ? 'Sign out everywhere' : 'Sign out on this device'),
    button('Cancel','subtle',() => modal.close())
  );
  box.append(row);
  dialog('Sign out', box);
}
function profileDialog() {
  const user = members.get(me) || profile;
  if (!user) return;
  const content = el('div'); const info = el('div','avatar-edit');
  const devices = profile?.devices;
  const words = el('div');
  words.append(el('strong','',user.username),
    el('p','secondary',devices ? `Your room profile · signed in on ${devices} ${devices === 1 ? 'device' : 'devices'}` : 'Your room profile'));
  info.append(avatar(user),words);
  const label = el('label','file-button','Choose a profile picture'); label.htmlFor = 'avatarInput';
  const input = el('input'); input.type='file'; input.id='avatarInput'; input.hidden = true; input.accept='image/jpeg,image/png,image/webp,image/gif,image/avif,image/heic,image/heif';
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const actions = el('div','dialog-actions');
  const change = async (file, remove) => {
    input.disabled = true;
    try { await call('avatar',{image:remove ? null : await avatarData(file)}); modal.close(); refreshSoon(); }
    catch(error) { if (error.status === 401) fail(error); else feedback.textContent=error.message; }
    finally { input.value=''; input.disabled=false; }
  };
  input.addEventListener('change',() => change(input.files[0],false));
  if (user.hasAvatar) actions.append(button('Remove picture','subtle',() => change(null,true)));
  actions.append(button('Change PIN','subtle',() => pinDialog()));
  const roomLine = el('p','hint');
  roomLine.append('Your room address: ', el('b','', `${location.origin}/team-chat/`));
  actions.append(button('Copy room address','subtle',async () => {
    try { await navigator.clipboard.writeText(`${location.origin}/team-chat/`); toast('Room address copied'); }
    catch { toast('Copy is not available here.'); }
  }));
  if ('Notification' in window && Notification.permission !== 'granted') {
    actions.append(button('Turn on notifications','subtle',async () => {
      try {
        await Notification.requestPermission();
        if (notificationsOn()) { const pushed = await enablePush(); feedback.textContent = pushed ? 'Notifications are on, even when the app is closed.' : 'Notifications are on while the room is open.'; }
        else feedback.textContent = 'Your browser blocked notifications.';
      } catch { feedback.textContent = 'Notifications are not available here.'; }
    }));
  }
  const leave = action => confirmLeave(action, feedback);
  actions.append(button('Sign out of all devices','subtle',() => leave('signout')));
  actions.append(button('Sign out','subtle',() => leave('logout')));
  content.append(info,label,input,feedback,roomLine,actions); dialog('My profile',content);
}
function pinDialog() {
  const box = el('div');
  const make = (label, name) => {
    const field = el('input'); field.type = 'password'; field.inputMode = 'numeric'; field.maxLength = 4;
    field.setAttribute('aria-label', label); field.placeholder = '4 digits'; field.autocomplete = 'off';
    box.append(el('label','field-label',label),field); return field;
  };
  const current = make('Current PIN');
  const next = make('New PIN');
  const again = make('Repeat new PIN');
  const feedback = el('p','error'); feedback.setAttribute('role','status');
  const row = el('div','dialog-actions');
  const save = button('Change PIN','primary',async () => {
    if (!/^[0-9]{4}$/.test(next.value)) { feedback.textContent = 'The new PIN must be four digits.'; return; }
    if (next.value !== again.value) { feedback.textContent = 'The two new PINs do not match.'; return; }
    if (next.value === current.value) { feedback.textContent = 'Choose a different PIN from your current one.'; return; }
    save.disabled = true;
    try {
      await call('setpin',{current:current.value,next:next.value});
      modal.close(); toast('PIN changed. Every other device was signed out.');
    } catch (error) { feedback.textContent = error.message; }
    finally { save.disabled = false; }
  });
  row.append(save,button('Cancel','subtle',() => modal.close()));
  box.append(el('p','secondary','Your PIN is the only key to your profile. Changing it signs out your other devices.'),
    feedback,row);
  dialog('Change PIN',box); current.focus();
}
async function avatarData(file) {
  if (!file || file.size > 8*1024*1024 || !/^image\/(?:jpeg|png|webp|gif|avif|heic|heif)$/i.test(file.type)) throw new Error('Choose a photo under 8 MB.');
  const image = await createImageBitmap(file).catch(() => { throw new Error('This photo could not be opened. Try JPEG or PNG.'); });
  try {
    const canvas = el('canvas'); canvas.width = 128; canvas.height = 128;
    const ctx = canvas.getContext('2d'); ctx.fillStyle='#e7f0eb'; ctx.fillRect(0,0,128,128);
    const size = Math.min(image.width,image.height);
    ctx.drawImage(image,(image.width-size)/2,(image.height-size)/2,size,size,0,0,128,128);
    return canvas.toDataURL('image/jpeg',.82).split(',')[1];
  } finally { image.close(); }
}
$('groupFilter').addEventListener('input',e => { searchTerm = e.target.value.trim(); groupMark = ''; groupsView(); });
$('starredButton').addEventListener('click',async () => {
  if (!group) return;
  try {
    const data = await call(null,null,new URLSearchParams({group:String(activeId),starred:'1'}));
    const box = el('ul','search-list');
    if (!data.messages.length) box.append(el('li','secondary','No starred messages in this group yet.'));
    for (const m of data.messages) {
      const row = el('li');
      const b = el('button','search-hit'); b.type = 'button';
      const who = members.get(m.memberId)?.username || 'Member';
      b.append(el('strong','',who),el('span','search-body',m.body || ''),el('span','search-time',shortTime(m.sentAt)));
      b.setAttribute('aria-label',`Go to starred message from ${who}`);
      b.addEventListener('click',() => jumpTo(m.id));
      row.append(b); box.append(row);
    }
    $('searchResults').replaceChildren(box); $('searchResults').hidden = false;
  } catch (error) { fail(error); }
});
$('searchButton').addEventListener('click',() => {
  const bar = $('searchBar'); bar.hidden = !bar.hidden;
  if (searchFilters) searchFilters.row.hidden = bar.hidden;
  if (!bar.hidden) { fillSearchMembers(); $('searchInput').focus(); } else closeSearch();
});
$('searchClose').addEventListener('click',closeSearch);
function closeSearch() {
  $('searchBar').hidden = true; $('searchResults').hidden = true; $('searchResults').replaceChildren();
  $('searchInput').value = ''; searchTerm = '';
  if (searchFilters) { searchFilters.row.hidden = true; searchFilters.who.value = ''; searchFilters.when.value = ''; }
}
let searchFilters = null;
function searchFilterRow() {
  if (searchFilters) return searchFilters;
  const row = el('div','search-filters');
  const who = el('select'); who.id = 'searchFrom'; who.setAttribute('aria-label','Only from');
  const when = el('input'); when.type = 'date'; when.id = 'searchSince'; when.setAttribute('aria-label','From date');
  const clear = button('Clear','subtle',() => {
    who.value = ''; when.value = ''; runSearch($('searchInput').value.trim());
  },'Clear search filters');
  row.append(who,when,clear);
  $('searchBar').after(row);
  who.addEventListener('change',() => runSearch($('searchInput').value.trim()));
  when.addEventListener('change',() => runSearch($('searchInput').value.trim()));
  searchFilters = { row, who, when };
  return searchFilters;
}
function fillSearchMembers() {
  const { who } = searchFilterRow();
  const chosen = who.value;
  who.replaceChildren(el('option','','Anyone'));
  who.firstChild.value = '';
  for (const member of members.values()) {
    const option = el('option','',member.username); option.value = String(member.id); who.append(option);
  }
  who.value = [...who.options].some(o => o.value === chosen) ? chosen : '';
}
async function runSearch(value) {
  if (!value || value.length < 2) { $('searchResults').hidden = true; return; }
  const params = new URLSearchParams({group:String(activeId),q:value});
  const filters = searchFilters;
  if (filters?.who.value) params.set('from',filters.who.value);
  if (filters?.when.value) params.set('since',filters.when.value);
  try {
    const data = await call(null,null,params);
    const box = el('ul','search-list');
    if (!data.messages.length) box.append(el('li','secondary','No messages found.'));
    for (const m of data.messages.slice().reverse()) {
      const row = el('li');
      const b = el('button','search-hit');
      b.type = 'button';
      const who = members.get(m.memberId)?.username || 'Member';
      b.append(el('strong','',who),el('span','search-body',m.body || ''),el('span','search-time',shortTime(m.sentAt)));
      b.setAttribute('aria-label',`Go to message from ${who}`);
      b.addEventListener('click',() => jumpTo(m.id));
      row.append(b); box.append(row);
    }
    $('searchResults').replaceChildren(box); $('searchResults').hidden = false;
  } catch (error) { fail(error); }
}
$('searchInput').addEventListener('input',e => {
  const value = e.target.value.trim();
  clearTimeout(searchTimer);
  if (value.length < 2) { $('searchResults').hidden = true; return; }
  searchTimer = setTimeout(() => runSearch(value),250);
});
$('searchInput').addEventListener('focus',() => { searchFilterRow(); fillSearchMembers(); });
async function jumpTo(id) {
  try {
    const page = await call(null,null,new URLSearchParams({group:String(activeId),anchor:String(id)}));
    bump(); absorb(page,true); render({center:id}); closeSearch();
  } catch (error) { fail(error); }
}
async function reload(select = 0) {
  const data = await call();
  bump(); absorb(data,true);
  const next = select || activeId || groups[0]?.id || 0;
  if (!next) { group = null; activeId = 0; render(); return; }
  await openGroup(groups.some(g => g.id === next) ? next : groups[0].id);
}
async function joinInvite() {
  if (!invite) return;
  try {
    const result = await call('join',{invite});
    invite = '';
    if (result.pending) { $('status').textContent = 'Request sent. An admin of that group will approve you.'; return; }
    await reload(result.group);
    document.body.classList.add('rooming');
  } catch (error) {
    invite = '';
    if (error.status === 401) gate('Use the new invitation to return to your profile.',error.message);
    else $('status').textContent = error.message;
  }
}
async function base64FromBlob(blob) {
  const buffer = await blob.arrayBuffer();
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
async function compressPicture(file) {
  const image = await createImageBitmap(file).catch(() => { throw new Error('This picture could not be opened. Try JPEG or PNG.'); });
  try {
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const canvas = el('canvas');
    canvas.width = Math.round(image.width * scale); canvas.height = Math.round(image.height * scale);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    let quality = 0.85, dataUrl = canvas.toDataURL('image/jpeg', quality);
    while (dataUrl.length > 3.6 * 1024 * 1024 && quality > 0.45) { quality -= 0.15; dataUrl = canvas.toDataURL('image/jpeg', quality); }
    return { mime: 'image/jpeg', data: dataUrl.split(',')[1], name: (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg' };
  } finally { image.close(); }
}
function attachWithProgress(payload) {
  return new Promise((resolve,reject) => {
    const request = new XMLHttpRequest();
    request.open('POST',api);
    request.setRequestHeader('Content-Type','application/json');
    request.upload.addEventListener('progress',event => {
      if (event.lengthComputable) $('status').textContent = `Uploading… ${Math.round(event.loaded / event.total * 100)}%`;
    });
    request.addEventListener('load',() => {
      let value = {};
      try { value = JSON.parse(request.responseText); } catch {}
      if (request.status >= 200 && request.status < 300) resolve(value);
      else reject(Object.assign(new Error(value.error || 'Unable to reach the room.'),{status:request.status}));
    });
    request.addEventListener('error',() => reject(new Error('Offline. Reconnecting…')));
    request.send(JSON.stringify({action:'attach',...payload}));
  });
}
async function uploadFile(file) {
  if (!file || !group) return;
  $('status').textContent = 'Preparing the file…';
  try {
    let payload;
    if (/^image\//.test(file.type)) payload = await compressPicture(file);
    else {
      if (file.size > 3 * 1024 * 1024) throw new Error(`Files up to 3 MB. This one is ${sizeText(file.size)}.`);
      payload = { mime: file.type || 'application/octet-stream', data: await base64FromBlob(file), name: file.name };
    }
    $('status').textContent = 'Uploading…';
    await attachWithProgress({group:activeId,...payload,clientId:crypto.randomUUID(),...(replyTarget ? {replyTo:replyTarget.id} : {})});
    clearReply(); $('status').textContent = ''; pinned = true;
    if (rangePaused) await latest(); else refreshSoon();
  } catch (error) { $('status').textContent = error.message; }
}
const cameraInput = el('input'); cameraInput.type = 'file'; cameraInput.accept = 'image/*'; cameraInput.id = 'cameraInput'; cameraInput.hidden = true;
cameraInput.setAttribute('capture','environment');
cameraInput.addEventListener('change',async () => { const shot = cameraInput.files[0]; cameraInput.value = ''; await uploadFile(shot); });
$('chatPane').append(cameraInput);
function pickFile(accept) { const input = $('fileInput'); input.accept = accept; input.click(); }
$('attachButton').addEventListener('click', () => {
  const box = el('div','actions');
  box.append(button('Photo or video','action',() => { modal.close(); pickFile('image/*,video/*'); }));
  box.append(button('Document','action',() => { modal.close(); pickFile('application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt'); }));
  box.append(button('Take a photo','action',() => { modal.close(); cameraInput.click(); }));
  dialog('Attach', box);
});
const chatPane = $('chatPane');
for (const type of ['dragenter','dragover']) chatPane.addEventListener(type,event => {
  if (!group || ![...(event.dataTransfer?.types || [])].includes('Files')) return;
  event.preventDefault(); chatPane.classList.add('dropping');
});
chatPane.addEventListener('dragleave',event => { if (!chatPane.contains(event.relatedTarget)) chatPane.classList.remove('dropping'); });
chatPane.addEventListener('drop',event => {
  if (!group) return;
  event.preventDefault(); chatPane.classList.remove('dropping');
  const file = event.dataTransfer?.files?.[0];
  if (file) uploadFile(file);
});
$('fileInput').addEventListener('change',async e => { const file = e.target.files[0]; e.target.value = ''; await uploadFile(file); });
let recorder = null, recorded = [], recordStart = 0, recordTicker = 0, recordDiscard = false;
const recordBar = el('div','recording'); recordBar.hidden = true;
const recordTime = el('span','record-time','0:00');
const recordHint = el('span','record-hint','← Slide to cancel');
const recordLock = el('span','record-lock');
recordLock.append(icon(['M6.5 11h11v9h-11z','M9.5 11V8a2.5 2.5 0 0 1 5 0v3']),el('span','','Hands-free'));
recordLock.hidden = true;
const recordCancel = button('','icon-button record-trash',() => stopRecording(true),'Delete this recording');
recordCancel.append(icon(['M4 7h16','M9.5 7V5h5v2','M6.5 7 7.5 20h9l1-13']));
recordCancel.hidden = true;
const recordSend = button('','icon-button record-go',() => stopRecording(false),'Send voice note');
recordSend.append(icon(['m3 10 17-6-6 17-3-8-8-3Z','m11 13 4-4']));
recordSend.hidden = true;
const recordWave = el('span','record-wave');
for (let i = 0; i < 5; i++) recordWave.append(el('i'));
recordBar.append(el('span','record-dot'),recordWave,recordTime,recordHint,recordLock,recordCancel,recordSend);
$('composer').before(recordBar);
// Slide up to lock the recording hands-free, slide left to throw it away: the gesture
// everyone already knows from Telegram and WhatsApp.
let hold = null, recording = false, suppressClick = 0;
function recordClock(ms) {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2,'0')},${Math.floor((ms % 1000) / 100)}`;
}
function holdState() {
  const locked = !!(hold && hold.locked);
  const cancel = !!(hold && hold.cancel && !locked);
  recordLock.hidden = !locked;
  recordCancel.hidden = !locked;
  recordSend.hidden = !locked;
  recordHint.textContent = locked ? '' : cancel ? 'Release to cancel' : '← Slide to cancel';
  recordBar.classList.toggle('locked',locked);
  recordBar.classList.toggle('will-cancel',cancel);
}
function clockText(ms) { const total = Math.floor(ms / 1000); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2,'0')}`; }
function stopRecording(discard) {
  recordDiscard = discard;
  if (recorder && recorder.state === 'recording') recorder.stop();
  else { recordBar.hidden = true; clearInterval(recordTicker); }
}
$('voiceButton').addEventListener('click',async () => {
  if (Date.now() - suppressClick < 600) return;
  if (recorder && recorder.state === 'recording') { stopRecording(false); return; }
  await startRecording();
});
async function startRecording() {
  if (!group || (recorder && recorder.state === 'recording')) return;
  const mine = hold;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({audio:true}); }
  catch (error) {
    const denied = error && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
    toast(denied ? 'Microphone blocked. Allow it in your browser settings, then try again.' : 'No microphone was found on this device.');
    return;
  }
  try {
    recorder = new MediaRecorder(stream);
    recorded = []; recordStart = Date.now(); recordDiscard = false;
    recording = true;
    recordBar.hidden = false; recordTime.textContent = '0:00,0'; holdState();
    clearInterval(recordTicker);
    recordTicker = setInterval(() => {
      const spent = Date.now() - recordStart;
      recordTime.textContent = recordClock(spent);
      if (spent > 10 * 60 * 1000) stopRecording(false);
    },100);
    recorder.addEventListener('dataavailable',e => { if (e.data.size) recorded.push(e.data); });
    recorder.addEventListener('stop',async () => {
      stream.getTracks().forEach(t => t.stop());
      clearInterval(recordTicker);
      recording = false; hold = null;
      recordBar.hidden = true; recordBar.classList.remove('locked','will-cancel');
      $('voiceButton').classList.remove('recording');
      const blob = new Blob(recorded,{type:recorder.mimeType || 'audio/webm'});
      const spent = Date.now() - recordStart;
      recorder = null; recorded = [];
      if (recordDiscard) { recordDiscard = false; return; }
      if (blob.size < 800) { toast('That recording was too short.'); return; }
      if (blob.size > 3 * 1024 * 1024) { toast('That recording is too long. Keep it under 3 MB.'); return; }
      $('status').textContent = 'Sending voice note…';
      try {
        await call('attach',{group:activeId,name:'Voice note.webm',mime:'audio/webm',data:await base64FromBlob(blob),
          duration:spent,clientId:crypto.randomUUID()});
        $('status').textContent = ''; pinned = true;
        if (rangePaused) await latest(); else refreshSoon();
      } catch (error) { $('status').textContent = error.message; }
    });
    recorder.start();
    $('voiceButton').classList.add('recording');
    $('status').textContent = '';
    // The finger may already be off the button by the time the microphone opens.
    if (mine && mine.released) finishHold(mine);
  } catch {
    stream.getTracks().forEach(track => track.stop());
    recordBar.hidden = true; clearInterval(recordTicker);
    recording = false; hold = null;
    $('voiceButton').classList.remove('recording');
    toast('Recording is not available in this browser.');
  }
}
function finishHold(mine) {
  if (mine.cancel) stopRecording(true);
  else stopRecording(false);
}
function buzz(ms) { if (navigator.vibrate) { try { navigator.vibrate(ms); } catch {} } }
$('voiceButton').addEventListener('pointerdown',event => {
  if (event.pointerType === 'mouse' || !group) return;
  if (recorder && recorder.state === 'recording') return;
  hold = { id:event.pointerId, x:event.clientX, y:event.clientY, locked:false, cancel:false, released:false };
  try { $('voiceButton').setPointerCapture(event.pointerId); } catch {}
  holdState();
  startRecording();
});
$('voiceButton').addEventListener('pointermove',event => {
  if (!hold || event.pointerId !== hold.id || !recording) return;
  const dx = event.clientX - hold.x, dy = event.clientY - hold.y;
  if (!hold.locked && dy < -56) {
    hold.locked = true; hold.cancel = false; buzz(14);
  } else if (!hold.locked) {
    const cancel = dx < -72;
    if (cancel !== hold.cancel) buzz(8);
    hold.cancel = cancel;
  }
  holdState();
});
const endHold = event => {
  if (!hold || event.pointerId !== hold.id) return;
  const mine = hold; mine.released = true;
  suppressClick = Date.now();
  if (!recording) return;
  if (mine.locked) { hold = { ...mine, released:true }; holdState(); return; }
  finishHold(mine);
};
$('voiceButton').addEventListener('pointerup',endHold);
$('voiceButton').addEventListener('pointercancel',event => {
  if (!hold || event.pointerId !== hold.id) return;
  hold.released = true; suppressClick = Date.now();
  if (recording) stopRecording(true);
});
async function installApp() {
  if (installPrompt) {
    installPrompt.prompt();
    try { await installPrompt.userChoice; } catch {}
    installPrompt = null;
    const button = $('installButton'); if (button) button.hidden = true;
    const banner = $('installBar'); if (banner) banner.hidden = true;
    return;
  }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  dialog('Install the Team Room', (() => {
    const box = el('div');
    box.append(el('p','secondary', ios
      ? 'In Safari, tap the Share button, then "Add to Home Screen". The room then opens like an app.'
      : 'Open the browser menu (⋮) and choose "Install app" or "Add to Home screen". If you do not see it, the app may already be installed, or the page needs one more visit before the browser offers it.'));
    box.append(button('Close','subtle',() => modal.close()));
    return box;
  })());
}
const installButton = button('Install app','subtle',installApp,'Install the Team Room');
installButton.id = 'installButton'; installButton.hidden = !installPrompt;
$('sidebar').querySelector('.side-foot').append(installButton);
window.addEventListener('appinstalled',() => {
  installButton.hidden = true; installPrompt = null; installWanted = false;
  const banner = $('installBar'); if (banner) banner.hidden = true;
  toast('Team Room installed. Open it from your home screen.');
});
function pushBar() {
  let bar = $('pushBar');
  if (!bar) {
    bar = el('div','notify-bar push-bar'); bar.id = 'pushBar';
    const label = el('span','','Get alerts when the room is closed');
    const go = button('Enable','subtle',async () => {
      try { await Notification.requestPermission(); } catch {}
      if (!notificationsOn()) { toast('Your browser blocked notifications.'); return; }
      const pushed = await enablePush();
      bar.hidden = true;
      toast(pushed ? 'Notifications are on, even when the app is closed.' : 'Notifications are on while the room is open.');
    },'Turn on notifications');
    const later = button('×','icon-button',() => { bar.hidden = true; try { localStorage.setItem('bmc.push.dismissed','1'); } catch {} },'Not now');
    bar.append(label,go,later);
    $('chatPane').insertBefore(bar,$('history'));
  }
  const canAsk = 'Notification' in window && Notification.permission === 'default';
  bar.hidden = !canAsk || !pushKey || !group || localStorage.getItem('bmc.push.dismissed') === '1';
  return bar;
}
function installBar() {
  let bar = $('installBar');
  if (!bar) {
    bar = el('div','notify-bar install-bar'); bar.id = 'installBar';
    const label = el('span','','Install Team Room for one-tap access');
    const go = button('Install','subtle',() => installApp(),'Install the Team Room');
    const later = button('×','icon-button',() => { bar.hidden = true; try { localStorage.setItem('bmc.install.dismissed','1'); } catch {} },'Not now');
    bar.append(label,go,later);
    $('chatPane').insertBefore(bar,$('history'));
  }
  bar.hidden = !installWanted || localStorage.getItem('bmc.install.dismissed') === '1' || !group;
  return bar;
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/team-chat/sw.js',{updateViaCache:'none'}).catch(() => {});
bootTimer = setTimeout(() => stuck('Still loading. Check your connection and reload.'),20000);
(async () => {
  try {
    const data = await call();
    bump(); absorb(data,true);
    if (notificationsOn()) enablePush();
    $('welcome').hidden = true; $('room').hidden = false; booted = true; clearTimeout(bootTimer);
    if (invite) await joinInvite();
    if (groups.length) {
      let remembered = 0;
      try { remembered = Number(localStorage.getItem('bmc.group') || 0); } catch {}
      const target = groups.some(g => g.id === remembered) ? remembered : (activeId || groups[0].id);
      await openGroup(target, true);
    } else render();
  } catch(error) {
    if (error.status === 401) gate(invite ? 'Pick a username and PIN, or return to your existing profile.' : 'Enter your username and PIN to return to your room, or open the invitation link to join.');
    else gate('Unable to open the team room.',error.message);
  }
})();
