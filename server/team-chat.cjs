const { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const sharp = require('sharp');
let webpush = null;
try { webpush = require('web-push'); } catch { webpush = null; }
const derive = promisify(scrypt);
const schema = 'bmc_team_chat';
const reactions = ['👍', '❤️', '😂', '🎉', '👏', '👀'];
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cookieName = '__Host-bmc-team';
const pageSize = 40;
const searchSize = 30;
const seconds = 30 * 24 * 60 * 60; // 30 days: the room should not ask for the link again every two weeks
const textLimit = 2000;
const nameLimit = 60;
const descriptionLimit = 300;
const groupCap = 40;
const fileLimit = 3 * 1024 * 1024;
const fileKinds = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'application/pdf': 'file', 'text/plain': 'file',
  'application/msword': 'file',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'file',
  'application/vnd.ms-excel': 'file',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'file',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'file',
  'audio/webm': 'voice', 'audio/ogg': 'voice', 'audio/mp4': 'voice', 'audio/mpeg': 'voice',
  'video/mp4': 'video', 'video/webm': 'video'
};
const groupMemberCap = 60;
const permissionKeys = ['send', 'add', 'edit_info', 'remove', 'pin', 'delete_others', 'invite', 'manage_admins'];
// Pinning a message and handing out the invitation link change the room for everyone, so they
// stay with admins no matter what a group's stored settings say.
const adminOnlyPermissions = ['pin', 'invite'];
const defaultPermissions = { send: 'all', add: 'all', edit_info: 'admins', remove: 'admins', pin: 'admins', delete_others: 'admins', invite: 'admins', manage_admins: 'admins' };

function issue(status, message) { return Object.assign(new Error(message), { status }); }
function digest(secret) { return createHash('sha256').update(secret).digest('hex'); }
function keyed(key, scope, value) { return createHmac('sha256', key).update(`${scope}\0${value}`).digest('hex'); }
function equal(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.length === b.length
    && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
async function hashPin(pepper, pin, salt = randomBytes(16).toString('hex')) {
  const hash = await derive(keyed(pepper, 'pin', pin), Buffer.from(salt, 'hex'), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `${salt}:${hash.toString('hex')}`;
}
function integer(raw) { const n = typeof raw === 'number' ? raw : (/^\d{1,10}$/.test(raw ?? '') ? Number(raw) : NaN); return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : 0; }
function nameFrom(value) {
  const username = typeof value === 'string' ? value.normalize('NFKC').trim().replace(/ +/g, ' ') : '';
  if ([...username].length < 2 || [...username].length > 24 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}_. -]*$/u.test(username)) {
    throw issue(400, 'Use 2–24 letters, numbers, spaces, periods, dashes or underscores for your username.');
  }
  return { username, key: username.toLowerCase() };
}
function groupName(value) {
  const name = typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/g, ' ') : '';
  if (![...name].length || [...name].length > nameLimit) throw issue(400, 'Group names are 1–60 characters.');
  return name;
}
function groupDescription(value) {
  const text = typeof value === 'string' ? value.normalize('NFKC').trim() : '';
  if ([...text].length > descriptionLimit) throw issue(400, 'Descriptions are up to 300 characters.');
  return text;
}
function getSession(req) {
  const cookies = (req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(`${cookieName}=`));
  const token = cookies.length === 1 ? cookies[0].slice(cookieName.length + 1) : '';
  return tokenPattern.test(token) ? digest(token) : null;
}
function sessionCookie(token = '', maxAge = 0) { return `${cookieName}=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`; }
function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}
async function bodyFrom(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw issue(415, 'JSON required.');
  const limit = 4400000;
  if (Number(req.headers['content-length']) > limit) throw issue(413, 'That upload is too large.');
  let body = req.body;
  if (body === undefined) {
    const chunks = []; let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > limit) throw issue(413, 'That upload is too large.');
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks).toString('utf8');
  }
  try {
    if (Buffer.isBuffer(body)) body = body.toString('utf8');
    if (typeof body === 'string') body = JSON.parse(body);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error();
    if (Buffer.byteLength(JSON.stringify(body)) > limit) throw issue(413, 'That upload is too large.');
    return body;
  } catch (e) { throw e.status ? e : issue(400, 'Invalid request.'); }
}
function requestOriginOkay(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    return Boolean(origin && origin === `https://${req.headers.host}`);
  }
  return true;
}
function can(role, permissions, key) {
  if (role === 'owner') return true;
  if (adminOnlyPermissions.includes(key)) return role === 'admin';
  const rule = (permissions && permissions[key]) || defaultPermissions[key] || 'admins';
  return rule === 'all' ? role === 'owner' || role === 'admin' || role === 'member' : role === 'admin';
}
function rank(role) { return role === 'owner' ? 3 : role === 'admin' ? 2 : 1; }
// Older groups stored "everyone" for pinning and invitations. Read those two keys as admins-only so
// the buttons and the server agree, whatever a group saved before the rule changed.
function permissionsOf(stored) {
  const merged = { ...defaultPermissions, ...(typeof stored === 'string' ? JSON.parse(stored) : stored || {}) };
  for (const key of adminOnlyPermissions) merged[key] = 'admins';
  return merged;
}

function createHandler(db, { pepper, ipFor, originOkay = requestOriginOkay, fileBudget = 200 * 1024 * 1024,
  vapid = null, deliver = null }) {
  const push = webpush && vapid && vapid.publicKey && vapid.privateKey
    ? { publicKey: vapid.publicKey, send: deliver || ((subscription, payload, options) => webpush.sendNotification(subscription, payload, options)) }
    : null;
  if (push && webpush && !deliver) {
    try { webpush.setVapidDetails(vapid.subject || 'mailto:ahmedabutalib97@gmail.com', vapid.publicKey, vapid.privateKey); }
    catch { /* a bad key pair leaves push off rather than breaking the room */ }
  }
  const q = (s, args) => db.query(s, args);
  const table = name => `${schema}.${name}`;
  // Invitation expiry and use limits arrive with migration 20261230010000_team_chat_invite_control.
  // Until it is applied the room keeps working with the older columns instead of failing every request.
  let inviteSchema = null;
  async function inviteColumns() {
    if (inviteSchema === null) {
      try {
        await q(`select invite_expires_at,invite_max_uses,invite_uses from ${table('chat_group')} where false`);
        inviteSchema = true;
      } catch { inviteSchema = false; }
    }
    return inviteSchema;
  }
  async function flushPush({ groupId, senderId, text }) {
    if (!push || !groupId) return;
    let rows = [];
    try {
      ({ rows } = await q(`select p.endpoint,p.p256dh,p.auth from ${table('push_subscription')} p
      join ${table('group_member')} gm on gm.group_id=$1 and gm.member_id=p.member_id
        where p.member_id<>$2 and gm.muted=false and gm.notify<>'mute'`, [groupId, senderId]));
    } catch { return; }
    if (!rows.length) return;
    const payload = JSON.stringify({ title: 'Team Room', body: String(text || 'New message').slice(0,120), group: groupId, url: '/team-chat/' });
    await Promise.allSettled(rows.map(row => push.send(
      { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload, { TTL: 3600 })));
  }
  const inviteFields = () => inviteSchema
    ? ',g.invite_expires_at as "inviteExpires",g.invite_max_uses as "inviteMax",g.invite_uses as "inviteUses"'
    : '';
  async function limit(res, scope, key, amount, delay) {
    const bucket = `${scope}:${keyed(pepper, 'rate', key)}`;
    const { rows: [row] } = await q(`insert into ${table('rate_bucket')}(id,hits,expires_at)
      values ($1,1,clock_timestamp()+$2*interval '1 second') on conflict(id) do update
      set hits=case when rate_bucket.expires_at<=clock_timestamp() then 1 else least(rate_bucket.hits+1,10000) end,
          expires_at=case when rate_bucket.expires_at<=clock_timestamp() then excluded.expires_at else rate_bucket.expires_at end
      returning hits,greatest(1,ceil(extract(epoch from expires_at-clock_timestamp())))::integer as retry`, [bucket, delay]);
    if (row.hits > amount) {
      res.setHeader('Retry-After', String(row.retry));
      const minutes = Math.max(1, Math.ceil(row.retry / 60));
      throw issue(429, `Too many tries. Try again in about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
    }
  }
  // An invite either opens the room itself (the original link, which now lands in the first group)
  // or one group, which is how a member brings someone into a single conversation.
  async function inviteLookup(invite) {
    if (typeof invite !== 'string' || !tokenPattern.test(invite)) throw issue(401, 'Open the current invitation link to join.');
    const { rows: [room] } = await q(`select invite_digest,generation from ${table('room')} where id=1`);
    if (room && equal(room.invite_digest, digest(invite))) {
      const { rows: [group] } = await q(`select id from ${table('chat_group')} where id=1`);
      return { generation: room.generation, groupId: group ? group.id : 0, entry: true };
    }
    // Group 1 is the room itself: its invitation is the entry invite checked above, never a second link.
    const { rows: [group] } = await q(`select id${inviteSchema ? `,
      (invite_expires_at is not null and invite_expires_at<=clock_timestamp()) as expired,
      (invite_max_uses is not null and invite_uses>=invite_max_uses) as "usedUp"` : ''}
      from ${table('chat_group')} where invite_digest=$1 and id<>1`, [digest(invite)]);
    if (!group) throw issue(401, 'This invitation is no longer valid. Ask for the current link.');
    if (group.expired) throw issue(401, 'This invitation has expired. Ask an admin for a new one.');
    if (group.usedUp) throw issue(401, 'This invitation has reached its limit. Ask an admin for a new one.');
    if (!room) throw issue(503, 'The team room is not open yet.');
    return { generation: room.generation, groupId: group.id, entry: false };
  }
  async function joinGroup(tq, groupId, memberId, role = null) {
    if (!groupId) return false;
    const { rows: [{ total }] } = await tq(`select count(*)::int as total from ${table('group_member')} where group_id=$1`, [groupId]);
    if (total >= groupMemberCap) throw issue(409, 'This group is full.');
    // Whoever opens an empty group owns it, so every group always has one owner.
    const finalRole = role || (total === 0 ? 'owner' : 'member');
    const added = await tq(`insert into ${table('group_member')}(group_id,member_id,role) values ($1,$2,$3)
      on conflict(group_id,member_id) do nothing returning member_id`, [groupId, memberId, finalRole]);
    return Boolean(added.rows.length);
  }
  // A link can be limited to a set number of joins, so count the ones that actually let someone in.
  async function spendInvite(tq, groupId, spent) {
    if (!spent || !groupId || groupId === 1 || !inviteSchema) return;
    await tq(`update ${table('chat_group')} set invite_uses=invite_uses+1 where id=$1`, [groupId]);
  }
  async function joinOrRequest(tq, groupId, memberId) {
    if (!groupId) return 'joined';
    const { rows: [group] } = await tq(`select join_rule as rule from ${table('chat_group')} where id=$1`, [groupId]);
    if (group && group.rule === 'approval') {
      const asked = await tq(`insert into ${table('group_join_request')}(group_id,member_id) values ($1,$2) on conflict do nothing returning member_id`, [groupId, memberId]);
      await spendInvite(tq, groupId, Boolean(asked.rows.length));
      return 'requested';
    }
    await spendInvite(tq, groupId, await joinGroup(tq, groupId, memberId));
    return 'joined';
  }
  async function login(req, res, body) {
    const ip = ipFor(req);
    await limit(res, 'entry', ip, 36, 600);
    const { username, key } = nameFrom(body.username);
    if (typeof body.pin !== 'string' || !/^[0-9]{4}$/.test(body.pin)) throw issue(400, 'Enter a 4-digit PIN.');
    let generation = 0, groupId = 0;
    if (body.action === 'register') {
      if (!body.invite) throw issue(400, 'Open the invitation link to create a profile.');
      ({ generation, groupId } = await inviteLookup(body.invite));
    } else {
      // A member coming back on a new device signs in with the name and PIN they already have;
      // the invitation is only needed to create a new profile.
      const { rows: [room] } = await q(`select generation from ${table('room')} where id=1`);
      if (!room) throw issue(503, 'The team room is not open yet.');
      generation = room.generation;
    }
    let id, outcome = 'joined';
    if (body.action === 'register') {
      await limit(res, 'create', ip, 8, 3600);
      // Keep the pilot room and profile payloads bounded, including concurrent joins.
      ({ created: id, outcome } = await db.transaction(async tq => {
        const { rows: [room] } = await tq(`select generation from ${table('room')} where id=1 for update`);
        if (room.generation !== generation) throw issue(401, 'The invitation has changed.');
        const { rows: [{ total }] } = await tq(`select count(*)::int as total from ${table('member')}`);
        if (total >= 200) throw issue(409, 'This room is full. Ask the room owner for help.');
        const result = await tq(`insert into ${table('member')}(username,username_key,pin_hash)
          values ($1,$2,$3) on conflict(username_key) do nothing returning id`, [username, key, await hashPin(pepper, body.pin)]);
        if (!result.rows.length) throw issue(409, 'That username is already in use. Sign in to it or pick a different name.');
        const created = result.rows[0].id;
        const outcome = await joinOrRequest(tq, groupId, created);
        return { created, outcome };
      }));
    } else {
      await limit(res, 'pin', key, 5, 3600);
      await limit(res, 'pin-ip', ip, 15, 3600);
      const { rows: [member] } = await q(`select id,pin_hash from ${table('member')} where username_key=$1`, [key]);
      const salt = member?.pin_hash.split(':')[0] || '0'.repeat(32);
      const candidate = await hashPin(pepper, body.pin, salt);
      if (!member || !equal(member.pin_hash, candidate)) {
        // Say how many tries are left before the hour-long pause, without saying whether the name exists.
        const { rows: [bucket] } = await q(`select hits from ${table('rate_bucket')} where id=$1`, [`pin:${keyed(pepper, 'rate', key)}`]);
        const left = Math.max(0, 5 - (bucket?.hits || 0));
        throw issue(401, left <= 0
          ? 'That username or PIN is incorrect. No tries left for now; try again in about an hour.'
          : left <= 2
            ? `That username or PIN is incorrect. ${left === 1 ? '1 try' : `${left} tries`} left before a one-hour pause.`
            : 'That username or PIN is incorrect.');
      }
      id = member.id;
    }
    const token = randomBytes(32).toString('base64url');
    const result = await q(`insert into ${table('session')}(digest,member_id,generation,expires_at)
      select $1,$2,generation,clock_timestamp()+$4*interval '1 second' from ${table('room')}
      where id=1 and generation=$3 returning member_id`, [digest(token), id, generation, seconds]);
    if (!result.rows.length) throw issue(401, 'The invitation has changed.');
    // Bound automatic cleanup; no messages or profiles are removed.
    await q(`delete from ${table('session')} where expires_at<clock_timestamp()`);
    await q(`delete from ${table('rate_bucket')} where expires_at<clock_timestamp()-interval '1 hour'`);
    res.setHeader('Set-Cookie', sessionCookie(token, seconds));
    return json(res, 200, { joined: outcome === 'joined', pending: outcome === 'requested', group: groupId || null });
  }
  async function authorized(req, fn) {
    const token = getSession(req);
    if (!token) throw issue(401, 'Open the current invitation link to join.');
    return db.transaction(async tq => {
      // Take the room lock before checking the session. A completed invite rotation invalidates every old session.
      const { rows: [room] } = await tq(`select generation from ${table('room')} where id=1 for share`);
      const { rows: [session] } = room ? await tq(`select s.member_id from ${table('session')} s
        where s.digest=$1 and s.generation=$2 and s.expires_at>clock_timestamp()`, [token, room.generation]) : { rows: [] };
      if (!session) throw issue(401, 'Your room session ended. Reopen the current invitation link.');
      return fn(tq, session.member_id, token);
    });
  }
  async function membership(tq, groupId, memberId) {
    const id = integer(groupId);
    if (!id) throw issue(400, 'Choose a group.');
    const { rows: [row] } = await tq(`select g.id,g.name,g.description,g.permissions,g.invite_token,
      g.join_rule as "joinRule",g.disappear_seconds as "disappear",
      g.avatar is not null as "hasAvatar",g.avatar_rev as "avatarRev",gm.role,gm.muted,gm.notify,gm.last_read as "lastRead"${inviteFields()}
      from ${table('group_member')} gm join ${table('chat_group')} g on g.id=gm.group_id
      where gm.group_id=$1 and gm.member_id=$2`, [id, memberId]);
    if (!row) throw issue(403, 'You are not in this group.');
    row.permissions = permissionsOf(row.permissions);
    return row;
  }
  async function log(tq, groupId, actor, action, detail = null) {
    await tq(`insert into ${table('group_log')}(group_id,actor,action,detail) values ($1,$2,$3,$4)`, [groupId, actor, action, detail]);
  }
  async function groupList(tq, memberId) {
    return (await tq(`select g.id,g.name,g.description,g.avatar is not null as "hasAvatar",g.avatar_rev as "avatarRev",
        g.permissions,gm.role,gm.last_read as "lastRead",gm.muted,gm.notify,g.join_rule as "joinRule",g.disappear_seconds as "disappear",
        (select count(*)::int from ${table('group_member')} x where x.group_id=g.id) as "memberCount",
        (select count(*)::int from ${table('message')} m where m.group_id=g.id and m.id>gm.last_read and m.member_id<>$1
          and m.deleted_at is null
          and not exists(select 1 from ${table('message_hidden')} h where h.message_id=m.id and h.member_id=$1)) as unread,
        lm.id as "lastId",lm.body as "lastBody",lm.sent_at as "lastAt",lm.member_id as "lastMember",lm.kind as "lastKind"
      from ${table('group_member')} gm join ${table('chat_group')} g on g.id=gm.group_id
      left join lateral (select m.id,m.body,m.sent_at,m.member_id,m.kind from ${table('message')} m where m.group_id=g.id
        and not exists(select 1 from ${table('message_hidden')} h where h.message_id=m.id and h.member_id=$1)
        order by m.id desc limit 1) lm on true
      where gm.member_id=$1
      order by coalesce(lm.sent_at,g.created_at) desc,g.id`, [memberId])).rows.map(row => ({
        id: row.id, name: row.name, description: row.description, hasAvatar: row.hasAvatar, avatarRev: row.avatarRev,
        role: row.role, lastRead: row.lastRead, muted: row.muted, notify: row.notify, memberCount: row.memberCount,
        unread: row.unread, permissions: permissionsOf(row.permissions),
        last: row.lastId ? { id: row.lastId, body: row.lastBody, sentAt: row.lastAt, memberId: row.lastMember, kind: row.lastKind } : null
      }));
  }
  async function groupMembers(tq, groupId) {
    return (await tq(`select m.id,m.username,m.avatar_rev as "avatarRev",m.avatar is not null as "hasAvatar",
        coalesce(m.seen_at>clock_timestamp()-interval '60 seconds',false) as online,
        coalesce(gm.typing_until>clock_timestamp(),false) as typing,
        gm.role,gm.last_read as "lastRead",gm.muted,gm.notify,gm.joined_at as "joinedAt"
      from ${table('group_member')} gm join ${table('member')} m on m.id=gm.member_id
      where gm.group_id=$1 order by m.id`, [groupId])).rows;
  }
  async function view(tq, id, url) {
    const { rows: [profile] } = await tq(`select id,username,avatar is not null as "hasAvatar",avatar_rev as "avatarRev"
      from ${table('member')} where id=$1`, [id]);
    if (profile) {
      const { rows: [{ devices }] } = await tq(`select count(*)::int as devices from ${table('session')}
        where member_id=$1 and expires_at>clock_timestamp()`, [id]);
      profile.devices = devices;
    }
    const groups = await groupList(tq, id);
    const wanted = integer(url.searchParams.get('group'));
    if (wanted && !groups.some(g => g.id === wanted)) throw issue(403, 'You are not in this group.');
    const active = groups.find(g => g.id === wanted) || groups[0] || null;
    if (!active) return { me: id, profile, groups: [], group: null, members: [], messages: [], votes: [], replyTo: {}, older: false, moreNew: false };
    const members = await groupMembers(tq, active.id);
    const pins = (await tq(`select p.message_id as id,p.pinned_at as "at",m.body,m.deleted_at as "deletedAt",
        mem.username from ${table('message_pin')} p join ${table('message')} m on m.id=p.message_id
        join ${table('member')} mem on mem.id=m.member_id
        where p.group_id=$1 order by p.pinned_at desc limit 5`, [active.id])).rows
      .map(row => ({ id: row.id, at: row.at, username: row.username, body: row.deletedAt ? null : row.body }));
    let requests = [];
    if (active.role === 'owner' || active.role === 'admin') {
      requests = (await tq(`select r.member_id as id,mem.username,r.created_at as "at"
        from ${table('group_join_request')} r join ${table('member')} mem on mem.id=r.member_id
        where r.group_id=$1 order by r.created_at`, [active.id])).rows;
    }
    const group = { id: active.id, name: active.name, description: active.description, hasAvatar: active.hasAvatar,
      avatarRev: active.avatarRev, role: active.role, permissions: active.permissions, memberCount: active.memberCount,
      muted: active.muted, notify: active.notify, pins,
      joinRule: active.joinRule, disappear: active.disappear, requests };
    // Only admins manage the link, so only they see when it expires and how many joins it has left.
    if (active.role === 'owner' || active.role === 'admin') {
      group.invite = null;
      if (inviteSchema) {
        const { rows: [link] } = await tq(`select invite_expires_at as "expiresAt",invite_max_uses as "maxUses",
          invite_uses as "uses" from ${table('chat_group')} where id=$1`, [active.id]);
        group.invite = link || null;
      }
    }
    if (url.searchParams.has('starred')) {
      const { rows } = await tq(`select m.id,m.member_id as "memberId",m.body,m.sent_at as "sentAt",m.reply_to as "replyTo",
          m.edited_at as "editedAt",m.deleted_at as "deletedAt",m.kind,m.forwarded,true as starred
        from ${table('message_star')} st join ${table('message')} m on m.id=st.message_id
        where st.member_id=$2 and m.group_id=$1 and m.deleted_at is null
          and (m.expires_at is null or m.expires_at > clock_timestamp())
        order by st.starred_at desc limit ${searchSize}`, [active.id, id]);
      return { me: id, profile, groups, group, members, messages: rows, votes: [], replyTo: {}, older: false, moreNew: false, starred: true };
    }
    const search = (url.searchParams.get('q') || '').trim().slice(0, 80);
    if (search) {
      const args = [active.id, `%${search.replace(/[\\%_]/g, c => `\\${c}`)}%`, id];
      let filter = '';
      const from = integer(url.searchParams.get('from'));
      if (from) { args.push(from); filter += ` and m.member_id=$${args.length}`; }
      const since = url.searchParams.get('since');
      if (since && /^\d{4}-\d{2}-\d{2}$/.test(since)) { args.push(since); filter += ` and m.sent_at>=$${args.length}::date`; }
      const until = url.searchParams.get('until');
      if (until && /^\d{4}-\d{2}-\d{2}$/.test(until)) { args.push(until); filter += ` and m.sent_at<($${args.length}::date+1)`; }
      const kind = url.searchParams.get('kind');
      if (['text', 'image', 'voice', 'file', 'video'].includes(kind)) { args.push(kind); filter += ` and m.kind=$${args.length}`; }
      const { rows } = await tq(`select m.id,m.member_id as "memberId",m.body,m.sent_at as "sentAt",m.reply_to as "replyTo",
          m.edited_at as "editedAt",m.deleted_at as "deletedAt",m.kind,m.forwarded
        from ${table('message')} m
        where m.group_id=$1 and m.body ilike $2 escape '\\' and m.deleted_at is null
          and (m.expires_at is null or m.expires_at > clock_timestamp())
          and not exists(select 1 from ${table('message_hidden')} h where h.message_id=m.id and h.member_id=$3)${filter}
        order by m.id desc limit ${searchSize}`, args);
      return { me: id, profile, groups, group, members, messages: rows, votes: [], replyTo: {}, older: false, moreNew: false, search };
    }
    const before = integer(url.searchParams.get('before'));
    const after = before ? 0 : integer(url.searchParams.get('after'));
    const anchor = before || after ? 0 : integer(url.searchParams.get('anchor'));
    let extra = '', params = [active.id, id];
    if (before) { extra = 'and m.id < $3'; params.push(before); }
    if (after) { extra = 'and m.id > $3'; params.push(after); }
    if (anchor) { extra = 'and m.id >= $3'; params.push(anchor); }
    const { rows: fetched } = await tq(`select m.id,m.member_id as "memberId",m.body,m.sent_at as "sentAt",
        m.reply_to as "replyTo",m.edited_at as "editedAt",m.deleted_at as "deletedAt",m.kind,m.forwarded,
        m.expires_at as "expiresAt",exists(select 1 from ${table('message_star')} st where st.message_id=m.id and st.member_id=$2) as starred,
        a.id as "fileId",a.name as "fileName",a.mime as "fileMime",a.size as "fileSize",
        a.width as "fileWidth",a.height as "fileHeight",a.duration_ms as "fileDuration",
        a.removed_at is not null as "fileRemoved"
      from ${table('message')} m left join ${table('attachment')} a on a.message_id=m.id
      where m.group_id=$1 and not exists(select 1 from ${table('message_hidden')} h where h.message_id=m.id and h.member_id=$2)
        and (m.expires_at is null or m.expires_at > clock_timestamp())
        ${extra}
      order by m.id ${after || anchor ? 'asc' : 'desc'} limit ${pageSize + 1}`, params);
    const hasMore = fetched.length > pageSize;
    const messages = fetched.slice(0, pageSize).sort((a, b) => a.id - b.id).map(shape);
    const first = messages[0]?.id;
    const older = first ? (await tq(`select exists(select 1 from ${table('message')} m where m.group_id=$1 and m.id < $2) as value`, [active.id, first])).rows[0].value : false;
    const clientIds = (url.searchParams.get('visible') || '').split(',').slice(0, 80).map(integer).filter(Boolean);
    // Edited or deleted messages are older than the newest id, so refresh the ones on screen.
    const watched = clientIds.filter(watchedId => !messages.some(m => m.id === watchedId));
    if (watched.length) {
      const rows = (await tq(`select m.id,m.member_id as "memberId",m.body,m.sent_at as "sentAt",m.reply_to as "replyTo",
          m.edited_at as "editedAt",m.deleted_at as "deletedAt",m.kind,m.forwarded,
          m.expires_at as "expiresAt",exists(select 1 from ${table('message_star')} st where st.message_id=m.id and st.member_id=$2) as starred,
          a.id as "fileId",a.name as "fileName",a.mime as "fileMime",a.size as "fileSize",
          a.width as "fileWidth",a.height as "fileHeight",a.duration_ms as "fileDuration",
          a.removed_at is not null as "fileRemoved"
        from ${table('message')} m left join ${table('attachment')} a on a.message_id=m.id
        where m.group_id=$1 and m.id=any($3::int[])`, [active.id, id, watched])).rows;
      for (const row of rows) messages.push(shape(row));
    }
    const ids = [...new Set([...messages.map(m => m.id), ...clientIds])];
    const votes = ids.length ? (await tq(`select message_id as "messageId",member_id as "memberId",emoji
      from ${table('reaction')} where message_id=any($1::int[]) order by message_id,member_id`, [ids])).rows : [];
    const replyIds = [...new Set(messages.map(m => m.replyTo).filter(Boolean))];
    const replyTo = {};
    if (replyIds.length) {
      const rows = (await tq(`select m.id,m.body,m.deleted_at as "deletedAt",mem.username
        from ${table('message')} m join ${table('member')} mem on mem.id=m.member_id
        where m.id=any($1::int[])`, [replyIds])).rows;
      for (const row of rows) replyTo[row.id] = { id: row.id, body: row.deletedAt ? null : row.body, username: row.username };
    }
    const ballots = {};
    if (ids.length) {
      const rows = (await tq(`select b.id,b.message_id as "messageId",b.kind,b.question,b.multiple,
          b.starts_at as "startsAt",b.place from ${table('ballot')} b where b.message_id=any($1::int[])`, [ids])).rows;
      if (rows.length) {
        const options = (await tq(`select o.id,o.ballot_id as "ballotId",o.label,o.position
          from ${table('ballot_option')} o where o.ballot_id=any($1::int[]) order by o.position,o.id`,
        [rows.map(r => r.id)])).rows;
        const votes = (await tq(`select v.ballot_id as "ballotId",v.option_id as "optionId",v.member_id as "memberId"
          from ${table('ballot_vote')} v where v.ballot_id=any($1::int[])`, [rows.map(r => r.id)])).rows;
        for (const row of rows) {
          ballots[row.messageId] = { id: row.id, kind: row.kind, question: row.question, multiple: row.multiple,
            startsAt: row.startsAt, place: row.place,
            options: options.filter(o => o.ballotId === row.id).map(o => ({
              id: o.id, label: o.label,
              votes: votes.filter(v => v.optionId === o.id).length,
              mine: votes.some(v => v.optionId === o.id && v.memberId === id)
            })) };
        }
      }
    }
    for (const message of messages) if (ballots[message.id]) message.ballot = ballots[message.id];
    return { me: id, profile, groups, group, members, messages, votes, replyTo, ballots,
      older, moreNew: Boolean((after || anchor) && hasMore) };
  }
  function shape(row) {
    const file = row.fileId ? { id: row.fileId, name: row.fileName, mime: row.fileMime, size: row.fileSize,
      width: row.fileWidth, height: row.fileHeight, duration: row.fileDuration, removed: Boolean(row.fileRemoved) } : null;
    const { fileId, fileName, fileMime, fileSize, fileWidth, fileHeight, fileDuration, fileRemoved, ...rest } = row;
    return { ...rest, body: row.deletedAt ? null : row.body, file: row.deletedAt ? null : file };
  }
  // Keep the room inside its storage budget: the oldest stored files are released first,
  // the message and the file name stay so the conversation still reads correctly.
  async function trimStorage(tq, keepId) {
    const { rows: [{ total }] } = await tq(`select coalesce(sum(size),0)::bigint as total from ${table('attachment')} where removed_at is null`);
    let over = Number(total) - fileBudget;
    if (over <= 0) return 0;
    const { rows } = await tq(`select id,size from ${table('attachment')} where removed_at is null and ($1::int is null or id<>$1) order by id asc`, [keepId]);
    const doomed = [];
    for (const row of rows) { if (over <= 0) break; doomed.push(row.id); over -= row.size; }
    if (doomed.length) await tq(`update ${table('attachment')} set bytes=null,removed_at=clock_timestamp() where id=any($1::int[])`, [doomed]);
    return doomed.length;
  }
  async function imageFrom(value, tooLarge) {
    if (value === null) return null;
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 95000) throw issue(400, tooLarge);
    const input = Buffer.from(value, 'base64');
    // The browser sends a cropped JPEG. Never store the original or its metadata.
    if (input.length < 3 || input[0] !== 0xff || input[1] !== 0xd8 || input[2] !== 0xff) throw issue(400, 'Choose a valid picture.');
    try { return await sharp(input, { limitInputPixels: 65536 }).resize(128, 128, { fit: 'cover' }).webp({ quality: 80 }).toBuffer(); }
    catch { throw issue(400, 'That picture could not be opened.'); }
  }
  async function modify(req, res, body) {
    if (body.action === 'register' || body.action === 'login') return login(req, res, body);
    if (body.action === 'logout') {
      try { await authorized(req, (tq, id, token) => tq(`delete from ${table('session')} where digest=$1`, [token])); }
      catch (e) { if (e.status !== 401) throw e; }
      res.setHeader('Set-Cookie', sessionCookie());
      return json(res, 200, { ok: true });
    }
    if (body.action === 'join') {
      const member = await authorized(req, (_q, memberId) => memberId);
      await limit(res, 'join', String(member), 20, 3600);
      const { groupId } = await inviteLookup(body.invite);
      if (!groupId) throw issue(400, 'That invitation does not open a group.');
      const outcome = await db.transaction(async tq => {
        const result = await joinOrRequest(tq, groupId, member);
        if (result === 'joined') await log(tq, groupId, member, 'member.join');
        return result;
      });
      return json(res, 200, { ok: true, group: groupId, pending: outcome === 'requested' });
    }
    // Expensive decoding outside DB locks, but only after a valid session and rate check.
    const limits = { avatar: [12, 3600], send: [30, 60], react: [45, 60], presence: [65, 60], edit: [30, 60],
      delete: [30, 60], attach: [24, 600], pin: [40, 600], forward: [30, 600], star: [60, 600], vote: [60, 60], poll: [10, 3600], event: [10, 3600], disappear: [10, 3600], approve: [30, 3600], joinrule: [10, 3600], create: [6, 3600], update: [30, 3600], gavatar: [12, 3600], invite: [20, 3600],
      'push-subscribe': [12, 3600], 'push-unsubscribe': [12, 3600], add: [30, 3600], remove: [20, 3600], notify: [20, 3600], permissions: [20, 3600], role: [20, 3600], owner: [10, 3600], leave: [10, 3600], destroy: [6, 3600], setpin: [5, 3600], resetpin: [6, 3600], signout: [10, 3600] };
    const rule = Object.hasOwn(limits, body.action) ? limits[body.action] : null;
    if (!rule) throw issue(400, 'Unknown room action.');
    const member = await authorized(req, (_q, memberId) => memberId);
    await limit(res, body.action, String(member), ...rule);
    let picture;
    if (body.action === 'avatar') picture = await imageFrom(body.image, 'Pick a smaller profile picture.');
    if (body.action === 'gavatar') picture = await imageFrom(body.image, 'Pick a smaller group picture.');
    const result = await authorized(req, async (tq, id, token) => {
      if (body.action === 'send') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'send')) throw issue(403, 'Only administrators can send messages here.');
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || [...text].length > textLimit || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) throw issue(400, 'Messages must be 1–2,000 plain-text characters.');
        if (typeof body.clientId !== 'string' || !uuidPattern.test(body.clientId)) throw issue(400, 'Missing message reference.');
        const replyTo = body.replyTo ? integer(body.replyTo) : 0;
        if (replyTo) {
          const { rows } = await tq(`select id from ${table('message')} where id=$1 and group_id=$2`, [replyTo, group.id]);
          if (!rows.length) throw issue(400, 'That message is no longer in this group.');
        }
        // Serialize message allocation and commit so polling by increasing ID cannot miss a late commit.
        await tq(`select pg_advisory_xact_lock(638797001)`);
        const sent = await tq(`insert into ${table('message')}(member_id,client_id,body,group_id,reply_to,expires_at)
          values ($1,$2,$3,$4,$5,case when $6::int > 0 then clock_timestamp()+$6*interval '1 second' end)
          on conflict(member_id,client_id) do nothing returning id`,
        [id, body.clientId, text, group.id, replyTo || null, group.disappear || 0]);
        await tq(`update ${table('group_member')} set typing_until=null where group_id=$1 and member_id=$2`, [group.id, id]);
        return { id: sent.rows[0]?.id || (await tq(`select id from ${table('message')} where member_id=$1 and client_id=$2`, [id, body.clientId])).rows[0].id };
      }
      if (body.action === 'attach') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'send')) throw issue(403, 'Only administrators can send messages here.');
        const kind = fileKinds[body.mime];
        if (!kind) throw issue(400, 'That file type is not supported here.');
        if (typeof body.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.data) || body.data.length > Math.ceil(fileLimit * 4 / 3) + 4) {
          throw issue(413, 'That file is too large. Files up to 3 MB are supported.');
        }
        const raw = Buffer.from(body.data, 'base64');
        if (!raw.length || raw.length > fileLimit) throw issue(413, 'That file is too large. Files up to 3 MB are supported.');
        const cleanName = (typeof body.name === 'string' ? body.name : 'file').normalize('NFKC').replace(/[\u0000-\u001F\u007F/\\]/gu, ' ').trim().slice(0, 120) || 'file';
        const caption = typeof body.caption === 'string' ? body.caption.trim().slice(0, textLimit) : '';
        if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(caption)) throw issue(400, 'Use plain text for the caption.');
        if (typeof body.clientId !== 'string' || !uuidPattern.test(body.clientId)) throw issue(400, 'Missing message reference.');
        const replyTo = body.replyTo ? integer(body.replyTo) : 0;
        if (replyTo && !(await tq(`select id from ${table('message')} where id=$1 and group_id=$2`, [replyTo, group.id])).rows.length) {
          throw issue(400, 'That message is no longer in this group.');
        }
        let bytes = raw, mime = body.mime, width = null, height = null;
        if (kind === 'image' && mime !== 'image/gif') {
          try {
            const pipeline = sharp(raw, { limitInputPixels: 40000000 }).rotate()
              .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 });
            const info = await pipeline.toBuffer({ resolveWithObject: true });
            bytes = info.data; mime = 'image/webp'; width = info.info.width; height = info.info.height;
          } catch { throw issue(400, 'That picture could not be read. Try JPEG or PNG.'); }
        }
        if (bytes.length > fileLimit) throw issue(413, 'That picture is still too large after shrinking. Try another one.');
        const duration = kind === 'voice' ? Math.min(Math.max(integer(body.duration) || 0, 0), 600000) : null;
        await tq(`select pg_advisory_xact_lock(638797001)`);
        const inserted = await tq(`insert into ${table('message')}(member_id,client_id,body,group_id,reply_to,kind,expires_at)
          values ($1,$2,$3,$4,$5,$6,case when $7::int > 0 then clock_timestamp()+$7*interval '1 second' end)
          on conflict(member_id,client_id) do nothing returning id`,
        [id, body.clientId, caption || cleanName, group.id, replyTo || null, kind, group.disappear || 0]);
        const messageId = inserted.rows[0]?.id
          || (await tq(`select id from ${table('message')} where member_id=$1 and client_id=$2`, [id, body.clientId])).rows[0].id;
        if (inserted.rows.length) {
          const attachment = await tq(`insert into ${table('attachment')}(message_id,name,mime,size,bytes,width,height,duration_ms)
            values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`, [messageId, cleanName, mime, bytes.length, bytes, width, height, duration]);
          // The file just sent is never the one released.
          await trimStorage(tq, attachment.rows[0]?.id ?? null);
          await tq(`update ${table('group_member')} set typing_until=null where group_id=$1 and member_id=$2`, [group.id, id]);
        }
        return { id: messageId };
      }
      if (body.action === 'react') {
        const message = integer(body.message);
        if (!message || !(body.emoji === null || reactions.includes(body.emoji))) throw issue(400, 'Invalid reaction.');
        const { rows } = await tq(`select m.id from ${table('message')} m join ${table('group_member')} gm
          on gm.group_id=m.group_id and gm.member_id=$2 where m.id=$1`, [message, id]);
        if (!rows.length) throw issue(404, 'That message is not here.');
        if (body.emoji === null) await tq(`delete from ${table('reaction')} where message_id=$1 and member_id=$2`, [message, id]);
        else await tq(`insert into ${table('reaction')}(message_id,member_id,emoji)
          values ($1,$2,$3) on conflict(message_id,member_id) do update set emoji=excluded.emoji`, [message, id, body.emoji]);
        return { ok: true };
      }
      if (body.action === 'edit') {
        const message = integer(body.message);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!message) throw issue(400, 'Choose a message.');
        if (!text || [...text].length > textLimit || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) throw issue(400, 'Messages must be 1–2,000 plain-text characters.');
        const { rows } = await tq(`select m.id,m.member_id as "memberId",m.deleted_at as "deletedAt",gm.role,g.permissions
          from ${table('message')} m join ${table('group_member')} gm on gm.group_id=m.group_id and gm.member_id=$2
          join ${table('chat_group')} g on g.id=m.group_id where m.id=$1`, [message, id]);
        const row = rows[0];
        if (!row) throw issue(404, 'That message is not here.');
        if (row.memberId !== id && !can(row.role, row.permissions, 'delete_others')) throw issue(403, 'You can only edit your own messages.');
        if (row.deletedAt) throw issue(400, 'That message was deleted.');
        await tq(`update ${table('message')} set body=$2,edited_at=clock_timestamp() where id=$1`, [message, text]);
        return { ok: true };
      }
      if (body.action === 'delete') {
        const message = integer(body.message);
        if (!message) throw issue(400, 'Choose a message.');
        const { rows } = await tq(`select m.id,m.member_id as "memberId",m.deleted_at as "deletedAt",gm.role,g.permissions
          from ${table('message')} m join ${table('group_member')} gm on gm.group_id=m.group_id and gm.member_id=$2
          join ${table('chat_group')} g on g.id=m.group_id where m.id=$1`, [message, id]);
        const row = rows[0];
        if (!row) throw issue(404, 'That message is not here.');
        if (body.scope === 'me') {
          await tq(`insert into ${table('message_hidden')}(message_id,member_id) values ($1,$2) on conflict do nothing`, [message, id]);
          return { ok: true };
        }
        if (body.scope !== 'all') throw issue(400, 'Choose delete for me or for everyone.');
        if (row.memberId !== id && !can(row.role, row.permissions, 'delete_others')) throw issue(403, 'You cannot delete this message for everyone.');
        if (!row.deletedAt) await tq(`update ${table('message')} set deleted_at=clock_timestamp(),deleted_by=$2 where id=$1`, [message, id]);
        return { ok: true };
      }
      if (body.action === 'presence') {
        const group = await membership(tq, body.group, id);
        const read = integer(body.read);
        await tq(`update ${table('member')} set seen_at=clock_timestamp() where id=$1`, [id]);
        await tq(`update ${table('group_member')} set typing_until=case $3::text when 'on' then clock_timestamp()+interval '5 seconds' when 'off' then null else typing_until end,
          last_read=greatest(last_read,coalesce((select id from ${table('message')} where id=$4 and group_id=$1),0))
          where group_id=$1 and member_id=$2`,
        [group.id, id, body.typing === true ? 'on' : body.typing === false ? 'off' : '', read]);
        return { ok: true };
      }
      if (body.action === 'avatar') {
        await tq(`update ${table('member')} set avatar=$2,avatar_rev=avatar_rev+1 where id=$1`, [id, picture]);
        return { ok: true };
      }
      if (body.action === 'setpin') {
        const current = typeof body.current === 'string' && /^[0-9]{4}$/.test(body.current) ? body.current : '';
        const next = typeof body.next === 'string' && /^[0-9]{4}$/.test(body.next) ? body.next : '';
        if (!next) throw issue(400, 'Choose a new 4-digit PIN.');
        const { rows: [member] } = await tq(`select pin_hash from ${table('member')} where id=$1`, [id]);
        const candidate = current ? await hashPin(pepper, current, member.pin_hash.split(':')[0]) : '';
        if (!current || !equal(member.pin_hash, candidate)) throw issue(403, 'That is not your current PIN.');
        await tq(`update ${table('member')} set pin_hash=$2 where id=$1`, [id, await hashPin(pepper, next)]);
        // A new PIN signs out every other device; this one keeps working.
        await tq(`delete from ${table('session')} where member_id=$1 and digest<>$2`, [id, token]);
        return { ok: true };
      }
      if (body.action === 'resetpin') {
        const group = await membership(tq, body.group, id);
        if (group.role !== 'owner') throw issue(403, 'Only the group owner can reset a PIN.');
        const target = integer(body.member);
        const next = typeof body.next === 'string' && /^[0-9]{4}$/.test(body.next) ? body.next : '';
        if (!target || !next) throw issue(400, 'Choose a member and a temporary 4-digit PIN.');
        if (target === id) throw issue(400, 'Change your own PIN from your profile.');
        const { rows: [row] } = await tq(`select role from ${table('group_member')} where group_id=$1 and member_id=$2`, [group.id, target]);
        if (!row) throw issue(404, 'That person is not in this group.');
        if (row.role === 'owner') throw issue(403, "You cannot reset this member's PIN.");
        await tq(`update ${table('member')} set pin_hash=$2 where id=$1`, [target, await hashPin(pepper, next)]);
        await tq(`delete from ${table('session')} where member_id=$1`, [target]);
        await log(tq, group.id, id, 'member.pinreset', String(target));
        return { ok: true };
      }
      if (body.action === 'push-subscribe') {
        if (!push) throw issue(503, 'Notifications are not switched on for this room yet.');
        const subscription = body.subscription || {};
        const endpoint = typeof subscription.endpoint === 'string' ? subscription.endpoint : '';
        const p256dh = subscription.keys && typeof subscription.keys.p256dh === 'string' ? subscription.keys.p256dh : '';
        const auth = subscription.keys && typeof subscription.keys.auth === 'string' ? subscription.keys.auth : '';
        if (!/^https:\/\//.test(endpoint) || endpoint.length > 1000 || p256dh.length < 20 || auth.length < 8) throw issue(400, 'That notification subscription is not valid.');
        await tq(`insert into ${table('push_subscription')}(member_id,endpoint,p256dh,auth) values ($1,$2,$3,$4)
          on conflict(endpoint) do update set member_id=excluded.member_id,p256dh=excluded.p256dh,auth=excluded.auth`,
        [id, endpoint, p256dh, auth]);
        return { ok: true };
      }
      if (body.action === 'push-unsubscribe') {
        const endpoint = typeof body.endpoint === 'string' ? body.endpoint : '';
        if (endpoint) await tq(`delete from ${table('push_subscription')} where endpoint=$1 and member_id=$2`, [endpoint, id]);
        return { ok: true };
      }
      if (body.action === 'signout') {
        await tq(`delete from ${table('session')} where member_id=$1`, [id]);
        res.setHeader('Set-Cookie', sessionCookie());
        return { ok: true };
      }
      if (body.action === 'create') {
        const name = groupName(body.name), description = groupDescription(body.description || '');
        const { rows: [{ total }] } = await tq(`select count(*)::int as total from ${table('group_member')} where member_id=$1`, [id]);
        if (total >= groupCap) throw issue(409, 'You are in the maximum number of groups.');
        const invite = randomBytes(32).toString('base64url');
        const { rows: [group] } = await tq(`insert into ${table('chat_group')}(name,description,created_by,invite_digest,invite_token)
          values ($1,$2,$3,$4,$5) returning id`, [name, description, id, digest(invite), invite]);
        await tq(`insert into ${table('group_member')}(group_id,member_id,role) values ($1,$2,'owner')`, [group.id, id]);
        await log(tq, group.id, id, 'group.create', name);
        return { ok: true, group: group.id, invite };
      }
      if (body.action === 'update') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'edit_info')) throw issue(403, 'Only administrators can edit group details.');
        const name = body.name === undefined ? group.name : groupName(body.name);
        const description = body.description === undefined ? group.description : groupDescription(body.description);
        await tq(`update ${table('chat_group')} set name=$2,description=$3 where id=$1`, [group.id, name, description]);
        await log(tq, group.id, id, 'group.update');
        return { ok: true };
      }
      if (body.action === 'gavatar') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'edit_info')) throw issue(403, 'Only administrators can change the group picture.');
        await tq(`update ${table('chat_group')} set avatar=$2,avatar_rev=avatar_rev+1 where id=$1`, [group.id, picture]);
        await log(tq, group.id, id, 'group.avatar');
        return { ok: true };
      }
      if (body.action === 'invite') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'invite')) throw issue(403, 'Only administrators can manage the invitation here.');
        const state = inviteSchema
          ? { expiresAt: group.inviteExpires || null, maxUses: group.inviteMax ?? null, uses: group.inviteUses || 0 }
          : null;
        if (group.invite_token && !body.rotate) return { ok: true, invite: group.invite_token, ...state };
        // 0 means no expiry or no limit; anything else is picked from a short fixed list.
        const expiresHours = [0, 24, 168, 720].includes(Number(body.expiresHours)) ? Number(body.expiresHours) : 168;
        const maxUses = [0, 5, 25, 100].includes(Number(body.maxUses)) ? Number(body.maxUses) : 25;
        const invite = randomBytes(32).toString('base64url');
        if (inviteSchema) {
          await tq(`update ${table('chat_group')} set invite_digest=$2,invite_token=$3,invite_generation=invite_generation+1,
            invite_expires_at=case when $4::int>0 then clock_timestamp()+$4*interval '1 hour' end,
            invite_max_uses=case when $5::int>0 then $5::int end,invite_uses=0 where id=$1`,
          [group.id, digest(invite), invite, expiresHours, maxUses]);
        } else {
          await tq(`update ${table('chat_group')} set invite_digest=$2,invite_token=$3,invite_generation=invite_generation+1 where id=$1`,
            [group.id, digest(invite), invite]);
        }
        await log(tq, group.id, id, body.rotate ? 'invite.rotate' : 'invite.create');
        return { ok: true, invite, expiresAt: expiresHours ? new Date(Date.now() + expiresHours * 3600000).toISOString() : null,
          maxUses: maxUses || null, uses: 0 };
      }
      if (body.action === 'pin') {
        const message = integer(body.message);
        const { rows: [row] } = await tq(`select m.group_id as "groupId",gm.role,g.permissions
          from ${table('message')} m join ${table('group_member')} gm on gm.group_id=m.group_id and gm.member_id=$2
          join ${table('chat_group')} g on g.id=m.group_id where m.id=$1`, [message, id]);
        if (!row) throw issue(404, 'That message is not here.');
        if (!can(row.role, row.permissions, 'pin')) throw issue(403, 'Only administrators can pin messages here.');
        if (body.on === false) {
          await tq(`delete from ${table('message_pin')} where group_id=$1 and message_id=$2`, [row.groupId, message]);
          await log(tq, row.groupId, id, 'message.unpin', String(message));
        } else {
          await tq(`insert into ${table('message_pin')}(group_id,message_id,member_id) values ($1,$2,$3)
            on conflict do nothing`, [row.groupId, message, id]);
          await log(tq, row.groupId, id, 'message.pin', String(message));
        }
        return { ok: true };
      }
      if (body.action === 'forward') {
        const message = integer(body.message);
        const target = await membership(tq, body.group, id);
        if (!can(target.role, target.permissions, 'send')) throw issue(403, 'Only administrators can send messages here.');
        const { rows: [source] } = await tq(`select m.id,m.body,m.kind,m.deleted_at as "deletedAt",m.group_id as "groupId"
          from ${table('message')} m join ${table('group_member')} gm on gm.group_id=m.group_id and gm.member_id=$2
          where m.id=$1`, [message, id]);
        if (!source || source.deletedAt) throw issue(404, 'That message is not available to forward.');
        if (typeof body.clientId !== 'string' || !uuidPattern.test(body.clientId)) throw issue(400, 'Missing message reference.');
        const original = (await tq(`select name,mime,size,bytes,width,height,duration_ms as "duration"
          from ${table('attachment')} where message_id=$1`, [source.id])).rows[0];
        await tq(`select pg_advisory_xact_lock(638797001)`);
        const inserted = await tq(`insert into ${table('message')}(member_id,client_id,body,group_id,kind,forwarded)
          values ($1,$2,$3,$4,$5,true) on conflict(member_id,client_id) do nothing returning id`,
        [id, body.clientId, source.body, target.id, original ? source.kind : 'text']);
        if (!inserted.rows.length) return { id: (await tq(`select id from ${table('message')} where member_id=$1 and client_id=$2`, [id, body.clientId])).rows[0].id };
        const newId = inserted.rows[0].id;
        if (original) {
          await tq(`insert into ${table('attachment')}(message_id,name,mime,size,bytes,width,height,duration_ms)
            values ($1,$2,$3,$4,$5,$6,$7,$8)`, [newId, original.name, original.mime, original.size, original.bytes, original.width, original.height, original.duration]);
        }
        await log(tq, target.id, id, 'message.forward', String(newId));
        return { id: newId };
      }
      if (body.action === 'permissions') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'manage_admins')) throw issue(403, 'Only administrators can change these settings.');
        const next = { ...group.permissions };
        for (const key of permissionKeys) {
          const value = body.permissions && body.permissions[key];
          if (value === undefined) continue;
          if (adminOnlyPermissions.includes(key)) continue;
          if (!['all', 'admins'].includes(value)) throw issue(400, 'Choose who can do this.');
          next[key] = value;
        }
        await tq(`update ${table('chat_group')} set permissions=$2 where id=$1`, [group.id, JSON.stringify(next)]);
        await log(tq, group.id, id, 'group.permissions');
        return { ok: true, permissions: next };
      }
      if (body.action === 'star') {
        const message = integer(body.message);
        const { rows } = await tq(`select m.id from ${table('message')} m join ${table('group_member')} gm
          on gm.group_id=m.group_id and gm.member_id=$2 where m.id=$1`, [message, id]);
        if (!rows.length) throw issue(404, 'That message is not here.');
        if (body.on === false) await tq(`delete from ${table('message_star')} where message_id=$1 and member_id=$2`, [message, id]);
        else await tq(`insert into ${table('message_star')}(message_id,member_id) values ($1,$2) on conflict do nothing`, [message, id]);
        return { ok: true };
      }
      if (body.action === 'disappear') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'edit_info')) throw issue(403, 'Only administrators can change this.');
        const seconds = [0, 86400, 604800, 2592000].includes(Number(body.seconds)) ? Number(body.seconds) : 0;
        await tq(`update ${table('chat_group')} set disappear_seconds=$2 where id=$1`, [group.id, seconds]);
        await log(tq, group.id, id, 'group.disappear', String(seconds));
        return { ok: true, seconds };
      }
      if (body.action === 'poll' || body.action === 'event') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'send')) throw issue(403, 'Only administrators can send messages here.');
        const isEvent = body.action === 'event';
        const question = typeof body.question === 'string' ? body.question.normalize('NFKC').trim().slice(0, 200) : '';
        if (!question) throw issue(400, isEvent ? 'Give the event a name.' : 'Write the question first.');
        const labels = isEvent ? ['Going', 'Not going']
          : [...new Set((Array.isArray(body.options) ? body.options : []).map(o => String(o).normalize('NFKC').trim().slice(0, 80)).filter(Boolean))].slice(0, 10);
        if (labels.length < 2) throw issue(400, 'Add at least two choices.');
        const startsAt = isEvent && body.startsAt ? new Date(body.startsAt) : null;
        if (isEvent && (!startsAt || Number.isNaN(startsAt.getTime()))) throw issue(400, 'Choose when it starts.');
        const place = isEvent && typeof body.place === 'string' ? body.place.normalize('NFKC').trim().slice(0, 120) : null;
        if (typeof body.clientId !== 'string' || !uuidPattern.test(body.clientId)) throw issue(400, 'Missing message reference.');
        await tq(`select pg_advisory_xact_lock(638797001)`);
        const inserted = await tq(`insert into ${table('message')}(member_id,client_id,body,group_id,expires_at)
          values ($1,$2,$3,$4,case when $5::int > 0 then clock_timestamp()+$5*interval '1 second' end)
          on conflict(member_id,client_id) do nothing returning id`,
        [id, body.clientId, question, group.id, group.disappear || 0]);
        if (!inserted.rows.length) return { id: (await tq(`select id from ${table('message')} where member_id=$1 and client_id=$2`, [id, body.clientId])).rows[0].id };
        const messageId = inserted.rows[0].id;
        const ballot = (await tq(`insert into ${table('ballot')}(message_id,kind,question,multiple,starts_at,place)
          values ($1,$2,$3,false,$4,$5) returning id`, [messageId, isEvent ? 'event' : 'poll', question, startsAt, place])).rows[0];
        for (const [index, label] of labels.entries()) {
          await tq(`insert into ${table('ballot_option')}(ballot_id,label,position) values ($1,$2,$3)`, [ballot.id, label, index]);
        }
        return { id: messageId };
      }
      if (body.action === 'vote') {
        const ballotId = integer(body.poll);
        const optionId = integer(body.option);
        const { rows: [row] } = await tq(`select b.id,b.multiple from ${table('ballot')} b
          join ${table('message')} m on m.id=b.message_id
          join ${table('group_member')} gm on gm.group_id=m.group_id and gm.member_id=$2
          where b.id=$1`, [ballotId, id]);
        if (!row) throw issue(404, 'That poll is not here.');
        const { rows: [option] } = await tq(`select id from ${table('ballot_option')} where id=$1 and ballot_id=$2`, [optionId, ballotId]);
        if (!option) throw issue(400, 'Choose one of the answers.');
        const { rows: [mine] } = await tq(`select option_id as "optionId" from ${table('ballot_vote')}
          where ballot_id=$1 and member_id=$2 and option_id=$3`, [ballotId, id, optionId]);
        if (mine) await tq(`delete from ${table('ballot_vote')} where option_id=$1 and member_id=$2`, [optionId, id]);
        else {
          if (!row.multiple) await tq(`delete from ${table('ballot_vote')} where ballot_id=$1 and member_id=$2`, [ballotId, id]);
          await tq(`insert into ${table('ballot_vote')}(ballot_id,option_id,member_id) values ($1,$2,$3)
            on conflict do nothing`, [ballotId, optionId, id]);
        }
        return { ok: true };
      }
      if (body.action === 'joinrule') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'manage_admins')) throw issue(403, 'Only administrators can change this.');
        const rule = body.rule === 'approval' ? 'approval' : 'open';
        await tq(`update ${table('chat_group')} set join_rule=$2 where id=$1`, [group.id, rule]);
        await log(tq, group.id, id, 'group.joinrule', rule);
        return { ok: true, rule };
      }
      if (body.action === 'approve') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'add')) throw issue(403, 'Only administrators can approve people here.');
        const target = integer(body.member);
        const { rows: [request] } = await tq(`select member_id from ${table('group_join_request')}
          where group_id=$1 and member_id=$2`, [group.id, target]);
        if (!request) throw issue(404, 'That request is gone.');
        if (body.on === false) {
          await tq(`delete from ${table('group_join_request')} where group_id=$1 and member_id=$2`, [group.id, target]);
          await log(tq, group.id, id, 'member.decline', String(target));
        } else {
          await joinGroup(tq, group.id, target);
          await tq(`delete from ${table('group_join_request')} where group_id=$1 and member_id=$2`, [group.id, target]);
          await log(tq, group.id, id, 'member.approve', String(target));
        }
        return { ok: true };
      }
      if (body.action === 'notify') {
        const group = await membership(tq, body.group, id);
        const notify = ['all', 'mentions', 'mute'].includes(body.notify) ? body.notify : 'all';
        await tq(`update ${table('group_member')} set notify=$3,muted=($3='mute') where group_id=$1 and member_id=$2`, [group.id, id, notify]);
        return { ok: true, notify };
      }
      if (body.action === 'add') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'add')) throw issue(403, 'Only administrators can add people here.');
        const { key } = nameFrom(body.username);
        const { rows: [target] } = await tq(`select id from ${table('member')} where username_key=$1`, [key]);
        if (!target) throw issue(404, 'No profile with that username. Send them the group link instead.');
        const { rows: [{ total }] } = await tq(`select count(*)::int as total from ${table('group_member')} where group_id=$1`, [group.id]);
        if (total >= groupMemberCap) throw issue(409, 'This group is full.');
        await tq(`insert into ${table('group_member')}(group_id,member_id) values ($1,$2) on conflict do nothing`, [group.id, target.id]);
        await log(tq, group.id, id, 'member.add', String(target.id));
        return { ok: true };
      }
      if (body.action === 'remove') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'remove')) throw issue(403, 'Only administrators can remove people here.');
        const target = integer(body.member);
        if (!target || target === id) throw issue(400, 'Choose another member.');
        const { rows: [row] } = await tq(`select role from ${table('group_member')} where group_id=$1 and member_id=$2`, [group.id, target]);
        if (!row) throw issue(404, 'That person is not in this group.');
        if (row.role === 'owner' || rank(row.role) >= rank(group.role)) throw issue(403, 'You cannot remove this member.');
        await tq(`delete from ${table('group_member')} where group_id=$1 and member_id=$2`, [group.id, target]);
        await log(tq, group.id, id, 'member.remove', String(target));
        return { ok: true };
      }
      if (body.action === 'role') {
        const group = await membership(tq, body.group, id);
        if (!can(group.role, group.permissions, 'manage_admins')) throw issue(403, 'Only administrators can change roles.');
        const target = integer(body.member);
        const role = body.role;
        if (!target || !['admin', 'member'].includes(role)) throw issue(400, 'Choose a valid role.');
        const { rows: [row] } = await tq(`select role from ${table('group_member')} where group_id=$1 and member_id=$2`, [group.id, target]);
        if (!row) throw issue(404, 'That person is not in this group.');
        if (row.role === 'owner') throw issue(400, 'The owner stays the owner until ownership is transferred.');
        if (group.role !== 'owner' && rank(row.role) >= rank(group.role)) throw issue(403, 'You cannot change this member.');
        await tq(`update ${table('group_member')} set role=$3 where group_id=$1 and member_id=$2`, [group.id, target, role]);
        await log(tq, group.id, id, role === 'admin' ? 'member.promote' : 'member.demote', String(target));
        return { ok: true };
      }
      if (body.action === 'owner') {
        const group = await membership(tq, body.group, id);
        if (group.role !== 'owner') throw issue(403, 'Only the owner can hand over the group.');
        const target = integer(body.member);
        const { rows: [row] } = await tq(`select role from ${table('group_member')} where group_id=$1 and member_id=$2`, [group.id, target]);
        if (!row || target === id) throw issue(400, 'Choose another member.');
        await tq(`update ${table('group_member')} set role='admin' where group_id=$1 and member_id=$2`, [group.id, id]);
        await tq(`update ${table('group_member')} set role='owner' where group_id=$1 and member_id=$2`, [group.id, target]);
        await log(tq, group.id, id, 'owner.transfer', String(target));
        return { ok: true };
      }
      if (body.action === 'leave') {
        const group = await membership(tq, body.group, id);
        const { rows: [{ total }] } = await tq(`select count(*)::int as total from ${table('group_member')} where group_id=$1`, [group.id]);
        if (group.role === 'owner' && total > 1) throw issue(400, 'Make someone else the owner before you leave.');
        await tq(`delete from ${table('group_member')} where group_id=$1 and member_id=$2`, [group.id, id]);
        await log(tq, group.id, id, 'member.leave');
        if (total <= 1) await destroy(tq, group.id, id);
        return { ok: true };
      }
      if (body.action === 'destroy') {
        const group = await membership(tq, body.group, id);
        if (group.role !== 'owner') throw issue(403, 'Only the owner can delete this group.');
        await destroy(tq, group.id, id);
        return { ok: true };
      }
      throw issue(400, 'Unknown room action.');
    });
    if (push && result && result.id && ['send','attach','poll','event','forward'].includes(body.action)) {
      const text = ['poll','event'].includes(body.action) ? body.question
        : (body.text || body.caption || (body.action === 'attach' ? 'Sent a file' : 'New message'));
      flushPush({ groupId: integer(body.group), senderId: member, text }).catch(() => {});
    }
    return json(res, 200, result);
  }
  async function destroy(tq, groupId, actor) {
    await tq(`delete from ${table('message_hidden')} where message_id in (select id from ${table('message')} where group_id=$1)`, [groupId]);
    await tq(`delete from ${table('reaction')} where message_id in (select id from ${table('message')} where group_id=$1)`, [groupId]);
    await tq(`delete from ${table('message')} where group_id=$1`, [groupId]);
    await tq(`delete from ${table('group_member')} where group_id=$1`, [groupId]);
    await tq(`delete from ${table('chat_group')} where id=$1`, [groupId]);
    await log(tq, null, actor, 'group.destroy', String(groupId));
  }
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    try {
      if (req.method !== 'GET' && req.method !== 'POST') throw issue(405, 'Method not allowed.');
      if (!originOkay(req)) throw issue(403, 'Open the team room directly.');
      await inviteColumns();
      if (req.method === 'POST') return await modify(req, res, await bodyFrom(req));
      const url = new URL(req.url, 'https://room.invalid');
      if (url.searchParams.has('avatar')) {
        const member = integer(url.searchParams.get('avatar'));
        const photo = await authorized(req, async tq => (await tq(`select avatar from ${table('member')} where id=$1`, [member])).rows[0]?.avatar);
        if (!photo) throw issue(404, 'No profile picture.');
        res.setHeader('Content-Type', 'image/webp');
        return res.end(Buffer.from(photo));
      }
      if (url.searchParams.has('log')) {
        const groupId = integer(url.searchParams.get('log'));
        const entries = await authorized(req, async (tq, id) => {
          const group = await membership(tq, groupId, id);
          if (group.role !== 'owner' && group.role !== 'admin') throw issue(403, 'Only administrators can see the activity log.');
          return (await tq(`select l.action,l.detail,l.at,coalesce(mem.username,'Someone') as actor
            from ${table('group_log')} l left join ${table('member')} mem on mem.id=l.actor
            where l.group_id=$1 order by l.id desc limit 20`, [groupId])).rows;
        });
        return json(res, 200, { entries });
      }
      if (url.searchParams.has('file')) {
        const fileId = integer(url.searchParams.get('file'));
        const file = await authorized(req, async (tq, id) => (await tq(`select a.bytes,a.mime,a.name from ${table('attachment')} a
          join ${table('message')} m on m.id=a.message_id
          join ${table('group_member')} gm on gm.group_id=m.group_id and gm.member_id=$2
          where a.id=$1 and m.deleted_at is null and a.bytes is not null`, [fileId, id])).rows[0]);
        if (!file) throw issue(404, 'That file is not here.');
        res.setHeader('Content-Type', file.mime);
        res.setHeader('Content-Disposition', `${/^(image|audio)\//.test(file.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        return res.end(Buffer.from(file.bytes));
      }
      if (url.searchParams.has('gavatar')) {
        const groupId = integer(url.searchParams.get('gavatar'));
        const photo = await authorized(req, async (tq, id) => {
          await membership(tq, groupId, id);
          return (await tq(`select avatar from ${table('chat_group')} where id=$1`, [groupId])).rows[0]?.avatar;
        });
        if (!photo) throw issue(404, 'No group picture.');
        res.setHeader('Content-Type', 'image/webp');
        return res.end(Buffer.from(photo));
      }
      const payload = await authorized(req, (tq, id) => view(tq, id, url));
      payload.pushKey = push ? push.publicKey : null;
      return json(res, 200, payload);
    } catch (e) {
      if (e.status) return json(res, e.status, { error: e.message });
      // 42501 means the database grant for a newer feature is missing: say so instead of "try again".
      if (e.code === '42501') return json(res, 503, { error: 'That is not switched on yet. Ask the room owner to apply the latest update.' });
      // No request bodies, usernames, cookies, secrets, database strings or query params in logs.
      console.error('team-chat: request failed', typeof e.code === 'string' && /^[0-9A-Z_]{2,24}$/.test(e.code) ? e.code : 'INTERNAL');
      return json(res, 503, { error: 'The room is temporarily unavailable. Try again shortly.' });
    }
  };
}
module.exports = { createHandler, digest };
