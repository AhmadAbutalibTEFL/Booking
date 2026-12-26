'use strict';
const $ = id => document.getElementById(id);
const api = '/api/team-chat';
const choices = [['👍','Thumbs up'],['❤️','Heart'],['😂','Laugh'],['🎉','Celebrate'],['👏','Applause'],['👀','Eyes']];
const stamp = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});
const day = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',year:'numeric'});
const historyPane = $('history');
const messageList = $('messages');
const composer = $('text');
const modal = $('dialog');
let invite = /^#invite=([\w-]{43})$/.exec(location.hash)?.[1] || '';
if (location.hash) history.replaceState(null,'',location.pathname);
let mode = 'register', me = 0, generation = 0, older = false, pinned = true;
let timer, busy = false, rerun = false, heartbeat = 0, typingSent = 0, reading = 0, savingRead = false, readWanted = 0;
let pending = null, rangePaused = false, requestedAnchor = 0, messageMarks = new Map(), peopleMark = '';
let messages = new Map(), members = new Map(), votes = new Map();

function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function button(text, cls, click, label = text) {
  const b = el('button',cls,text); b.type = 'button'; b.setAttribute('aria-label',label); b.addEventListener('click',click); return b;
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
  generation++; me = 0; clearTimeout(timer); heartbeat = 0; busy = false; rerun = false;
  messages = new Map(); members = new Map(); votes = new Map(); messageMarks = new Map(); peopleMark = ''; pending = null;
  rangePaused = false; requestedAnchor = 0; reading = 0; readWanted = 0; savingRead = false; pinned = true;
  messageList.replaceChildren(); $('people').replaceChildren(); composer.value = ''; $('pin').value = '';
  $('room').hidden = true; $('welcome').hidden = false; $('entry').hidden = !invite;
  $('gateCopy').textContent = message; $('gateError').textContent = error;
}
window.addEventListener('hashchange',() => {
  const nextInvite = /^#invite=([\w-]{43})$/.exec(location.hash)?.[1] || '';
  if (location.hash) history.replaceState(null,'',location.pathname);
  if (!nextInvite) return;
  invite = nextInvite;
  if (!me) gate('Pick a username and PIN, or return to your existing profile.');
  else refreshSoon();
});
function fail(error) {
  if (error.status === 401 && me) return gate(invite ? 'Use the new invitation to return to your profile.' : 'Open the current invitation link to continue.',error.message);
  $('status').textContent = error.message;
}
function selectMode(value) {
  mode = value;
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
  if (!invite || $('joinButton').disabled) return;
  $('joinButton').disabled = true; $('gateError').textContent = '';
  try {
    await call(mode,{invite,username:$('username').value,pin:$('pin').value});
    invite = ''; $('pin').value = '';
    await enter(await call());
  } catch (error) { $('gateError').textContent = error.message; if (!invite) gate('Reopen the current invite to continue.',error.message); }
  finally { $('joinButton').disabled = false; }
});
function avatar(member, online = false) {
  const username = member?.username || '?';
  const a = el('span',`avatar${online && member.online ? ' avatar-online' : ''}`);
  a.setAttribute('aria-hidden','true');
  const initials = el('span','',username.split(/[\s._-]+/u).slice(0,2).map(s => [...s][0] || '').join('').toLocaleUpperCase());
  a.append(initials);
  if (member?.hasAvatar) {
    const img = el('img'); img.alt = ''; img.width = 36; img.height = 36; img.decoding = 'async';
    img.addEventListener('load',() => { initials.hidden = true; });
    img.addEventListener('error',() => { img.removeAttribute('src'); initials.hidden = false; });
    img.src = `${api}?avatar=${member.id}&v=${member.avatarRev}`; a.append(img);
  }
  return a;
}
function memberRow(user) {
  const row = el('li',`member-row${user.id === me ? ' current' : ''}`);
  const detail = el('div');
  const name = el('span','name',user.username); name.dir='auto';
  detail.append(name,el('span','meta',`${user.id === me ? 'You · ' : ''}${user.online ? 'Online' : 'Offline'}`));
  row.append(avatar(user,true),detail); return row;
}
function membersView() {
  const people = [...members.values()].sort((a,b) => (b.id === me)-(a.id === me) || b.online-a.online || a.username.localeCompare(b.username));
  const online = people.filter(p => p.online).length;
  $('onlineText').textContent = online ? `${online} online` : `${people.length} ${people.length === 1 ? 'member' : 'members'}`;
  $('peopleCount').textContent = String(people.length);
  const memberStamp = JSON.stringify(people.map(p => [p.id,p.online,p.avatarRev]));
  if (peopleMark !== memberStamp) {
    $('people').replaceChildren(...people.map(memberRow));
    $('profileButton').replaceChildren(avatar(members.get(me),true)); peopleMark = memberStamp;
  }
  const active = people.filter(p => p.id !== me && p.typing).map(p => p.username);
  $('typing').textContent = active.length === 1 ? `${active[0]} is typing…` : active.length ? `${active.length} people are typing…` : '';
}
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
function messageNode(message, previous) {
  const user = members.get(message.memberId), own = message.memberId === me;
  const li = el('li','message' + (own ? ' own' : '')); li.dataset.message = String(message.id);
  const group = el('div','bubble-group');
  const bubble = el('div','bubble');
  if (!own) {
    const name = el('b','message-name',user?.username || 'Member'); name.dir='auto'; bubble.append(name);
  }
  const text = el('p','message-text',message.body); text.dir='auto';
  const time = el('time','',stamp.format(new Date(message.sentAt))); time.dateTime = message.sentAt;
  const foot = el('div','foot'); foot.append(time);
  const readers = own ? readBy(message) : [];
  if (readers.length) foot.append(button(`✓✓ Seen by ${readers.length}`,'seen',() => readDialog(message)));
  else if (own) foot.append(el('span','','✓ Sent'));
  bubble.append(text,foot); group.append(bubble);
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
    group.append(strip);
  }
  if (!own) li.append(avatar(user));
  li.append(group,button('☺','react-button',() => reactionDialog(message),'React to message'));
  const date = day.format(new Date(message.sentAt));
  if (!previous || day.format(new Date(previous.sentAt)) !== date) {
    const dateLi = el('li','message-date'); dateLi.append(el('span','date-label',date)); dateLi.dataset.day = String(message.id);
    return [dateLi,li];
  }
  return [li];
}
function ordered() { return [...messages.values()].sort((a,b) => a.id-b.id); }
function nearEnd() { return historyPane.scrollHeight - historyPane.clientHeight - historyPane.scrollTop < 48; }
function visibleNodes() {
  const rect = historyPane.getBoundingClientRect();
  return [...messageList.querySelectorAll('[data-message]')].filter(n => { const r=n.getBoundingClientRect(); return r.top < rect.bottom && r.bottom > rect.top; });
}
function render({scroll = false, center = 0} = {}) {
  membersView();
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
    const mark = JSON.stringify([divider,p?.avatarRev,votes.get(m.id),m.memberId === me ? readBy(m).map(u => u.id) : null]);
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
  $('navigation').hidden = !rangePaused && nearEnd();
  $('next').hidden = !rangePaused;
  $('jump').textContent = rangePaused ? '↓ Back to latest' : '↓ New messages';
  requestAnimationFrame(markVisibleRead);
}
function absorb(data, replace = false, voteIds = []) {
  const settle = replace || !messages.size;
  if (replace) { messages.clear(); votes.clear(); }
  members = new Map(data.members.map(m => [m.id,m]));
  if (settle) older = data.older;
  for (const m of data.messages) messages.set(m.id,m);
  for (const id of new Set([...voteIds,...data.messages.map(m=>m.id)])) votes.set(id,[]);
  for (const v of data.votes) {
    if (!votes.has(v.messageId)) votes.set(v.messageId,[]);
    votes.get(v.messageId).push(v);
  }
}
async function enter(data, {skipAnchor = false} = {}) {
  me = data.me; const current = ++generation;
  const lastRead = data.members.find(m => m.id === me)?.lastRead || 0;
  reading = lastRead;
  if (!skipAnchor && lastRead > 0 && data.messages.length && data.messages.at(-1).id > lastRead) {
    const firstUnread = data.messages.find(m => m.id > lastRead);
    if (firstUnread && data.messages[0].id <= lastRead) requestedAnchor = firstUnread.id;
    else {
      try {
        const page = await call(null,null,new URLSearchParams({after:String(lastRead)}));
        if (generation !== current) return;
        if (page.messages.length) { data = page; rangePaused = page.moreNew; requestedAnchor = page.messages[0].id; }
      } catch (error) { if (error.status === 401) return fail(error); }
    }
  }
  if (generation !== current) return;
  invite = '';
  absorb(data,true); $('welcome').hidden = true; $('room').hidden = false; $('status').textContent = '';
  render({scroll:!requestedAnchor,center:requestedAnchor}); requestedAnchor = 0;
  sendPresence(); schedule(1600);
}
function schedule(delay = 1800) {
  clearTimeout(timer);
  if (me && !document.hidden) timer = setTimeout(sync,delay);
}
function refreshSoon() { if (busy) rerun = true; else schedule(0); }
async function sync() {
  if (busy || !me || document.hidden) return;
  busy = true;
  const current = generation;
  try {
    const ids = visibleNodes().slice(-75).map(n => Number(n.dataset.message));
    const params = new URLSearchParams({visible:ids.join(',')});
    const last = ordered().at(-1)?.id;
    if (!rangePaused && last) params.set('after',String(last));
    else if (rangePaused && ids[0]) params.set('before',String(ids[0]));
    const data = await call(null,null,params);
    if (generation !== current) return;
    if (rangePaused) data.messages = [];
    const follow = pinned && !rangePaused;
    absorb(data,false,ids);
    render({scroll:follow}); $('status').textContent = '';
    if (data.moreNew && !rangePaused) rerun = true;
    if (Date.now()-heartbeat > 10000) sendPresence();
  } catch(error) { if (generation === current) fail(error); }
  finally { if (generation === current) { busy = false; const again = rerun; rerun = false; schedule(again ? 30 : 1800); } }
}
function markVisibleRead() {
  if (!me || document.hidden || !document.hasFocus()) return;
  const max = Math.max(0,...visibleNodes().map(n => Number(n.dataset.message)));
  if (max > readWanted) readWanted = max;
  if (readWanted > reading && !savingRead) sendPresence();
}
async function sendPresence(typing) {
  if (!me || document.hidden) return;
  const current = generation, read = readWanted;
  const carryingRead = read > reading && !savingRead;
  if (carryingRead) savingRead = true;
  heartbeat = Date.now();
  try {
    await call('presence',{typing,read:carryingRead ? read : undefined});
    if (generation === current && carryingRead) reading = Math.max(reading,read);
  } catch(error) { if (generation === current) fail(error); }
  finally { if (generation === current && carryingRead) savingRead = false; }
}
$('composer').addEventListener('submit',async e => {
  e.preventDefault(); const text = composer.value.trim();
  if (!text || $('send').disabled) return;
  const current = generation;
  if (!pending || pending.text !== text) pending = {text,clientId:crypto.randomUUID()};
  $('send').disabled = true;
  try {
    await call('send',pending);
    if (generation !== current) return;
    if (composer.value.trim() === text) composer.value = '';
    pending = null; pinned = true;
    if (rangePaused) await latest(); else refreshSoon();
  } catch(error) { if (generation === current) fail(error); }
  finally { $('send').disabled = false; }
});
composer.addEventListener('input',() => {
  const now = Date.now();
  if (composer.value && now - typingSent > 2800) { typingSent = now; sendPresence(true); }
  if (!composer.value && typingSent) { typingSent = 0; sendPresence(false); }
});
composer.addEventListener('keydown',e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer:fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
});
$('older').addEventListener('click',async () => {
  const first = ordered()[0]?.id;
  if (!first) return;
  const current = generation; $('older').disabled = true;
  try {
    const page = await call(null,null,new URLSearchParams({before:String(first)}));
    if (generation !== current) return;
    older = page.older; absorb(page); render();
  } catch(error) { if (generation === current) fail(error); }
  finally { $('older').disabled = false; }
});
async function latest() {
  const current = generation;
  try {
    const page = await call();
    if (generation !== current) return;
    rangePaused = false; pinned = true; absorb(page,true); render({scroll:true});
  } catch(error) { if (generation === current) fail(error); }
}
$('next').addEventListener('click',async () => {
  const high = ordered().at(-1)?.id;
  if (!high) return;
  const current = generation; $('next').disabled = true;
  try {
    const page = await call(null,null,new URLSearchParams({after:String(high)}));
    if (generation !== current) return;
    rangePaused = page.moreNew; pinned = false; absorb(page);
    render({center:page.messages[0]?.id});
  } catch(error) { if (generation === current) fail(error); }
  finally { $('next').disabled = false; }
});
$('jump').addEventListener('click',() => {
  if (rangePaused) latest();
  else { historyPane.scrollTop = historyPane.scrollHeight; pinned = true; $('navigation').hidden = true; markVisibleRead(); }
});
historyPane.addEventListener('scroll',() => { pinned = nearEnd(); $('navigation').hidden = !rangePaused && pinned; requestAnimationFrame(markVisibleRead); },{passive:true});
window.addEventListener('focus',() => { if (me) { markVisibleRead(); refreshSoon(); } });
window.addEventListener('online',refreshSoon);
document.addEventListener('visibilitychange',() => { if (document.hidden) clearTimeout(timer); else if (me) { markVisibleRead(); refreshSoon(); } });
$('peopleButton').addEventListener('click',() => {
  const list = el('ul','member-list'); list.append(...[...members.values()].map(memberRow)); dialog('Room members',list);
});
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
function profile() {
  const user = members.get(me);
  if (!user) return;
  const content = el('div'); const info = el('div','avatar-edit');
  const words = el('div'); words.append(el('strong','',user.username),el('p','secondary','Your room profile')); info.append(avatar(user),words);
  const label = el('label','','Choose a profile picture'); label.htmlFor = 'avatarInput';
  const input = el('input'); input.type='file'; input.id='avatarInput'; input.accept='image/jpeg,image/png,image/webp,image/gif,image/avif,image/heic,image/heif';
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
  actions.append(button('Sign out','subtle',async () => {
    try { await call('logout'); gate('Signed out. Open the current invitation link to return.'); }
    catch(error) { feedback.textContent=error.message; }
  }));
  content.append(info,label,input,feedback,actions); dialog('My profile',content);
}
$('profileButton').addEventListener('click',profile);
(async () => {
  try { await enter(await call()); }
  catch(error) {
    if (error.status === 401) gate(invite ? 'Pick a username and PIN, or return to your existing profile.' : 'Open the invitation link from your room owner to join.');
    else gate('Unable to open the team room.',error.message);
  }
})();
