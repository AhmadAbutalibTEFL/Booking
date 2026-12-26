const { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const sharp = require('sharp');
const derive = promisify(scrypt);
const schema = 'bmc_team_chat';
const reactions = ['👍', '❤️', '😂', '🎉', '👏', '👀'];
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cookieName = '__Host-bmc-team';
const pageSize = 40;
const seconds = 14 * 24 * 60 * 60;
const textLimit = 2000;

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
  const limit = 105000;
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
function createHandler(db, { pepper, ipFor, originOkay = requestOriginOkay }) {
  const q = (s, args) => db.query(s, args);
  const table = name => `${schema}.${name}`;
  async function limit(res, scope, key, amount, delay) {
    const bucket = `${scope}:${keyed(pepper, 'rate', key)}`;
    const { rows: [row] } = await q(`insert into ${table('rate_bucket')}(id,hits,expires_at)
      values ($1,1,clock_timestamp()+$2*interval '1 second') on conflict(id) do update
      set hits=case when rate_bucket.expires_at<=clock_timestamp() then 1 else least(rate_bucket.hits+1,10000) end,
          expires_at=case when rate_bucket.expires_at<=clock_timestamp() then excluded.expires_at else rate_bucket.expires_at end
      returning hits,greatest(1,ceil(extract(epoch from expires_at-clock_timestamp())))::integer as retry`, [bucket, delay]);
    if (row.hits > amount) {
      res.setHeader('Retry-After', String(row.retry));
      throw issue(429, 'Too many tries. Wait a little and try again.');
    }
  }
  async function inviteGeneration(invite) {
    if (typeof invite !== 'string' || !tokenPattern.test(invite)) throw issue(401, 'Open the current invitation link to join.');
    const { rows: [room] } = await q(`select invite_digest,generation from ${table('room')} where id=1`);
    if (!room) throw issue(503, 'The team room is not open yet.');
    if (!equal(room.invite_digest, digest(invite))) throw issue(401, 'This invitation is no longer valid. Ask for the current link.');
    return room.generation;
  }
  async function login(req, res, body) {
    const ip = ipFor(req);
    await limit(res, 'entry', ip, 36, 600);
    const generation = await inviteGeneration(body.invite);
    const { username, key } = nameFrom(body.username);
    if (typeof body.pin !== 'string' || !/^[0-9]{4}$/.test(body.pin)) throw issue(400, 'Enter a 4-digit PIN.');
    let id;
    if (body.action === 'register') {
      await limit(res, 'create', ip, 8, 3600);
      // Keep the small pilot room and profile payloads bounded, including concurrent joins.
      id = await db.transaction(async tq => {
        const { rows: [room] } = await tq(`select generation from ${table('room')} where id=1 for update`);
        if (room.generation !== generation) throw issue(401, 'The invitation has changed.');
        const { rows: [{ total }] } = await tq(`select count(*)::int as total from ${table('member')}`);
        if (total >= 50) throw issue(409, 'This room is full. Ask the room owner for help.');
        const result = await tq(`insert into ${table('member')}(username,username_key,pin_hash)
          values ($1,$2,$3) on conflict(username_key) do nothing returning id`, [username, key, await hashPin(pepper, body.pin)]);
        if (!result.rows.length) throw issue(409, 'That username is already in use. Sign in to it or pick a different name.');
        return result.rows[0].id;
      });
    } else {
      await limit(res, 'pin', key, 5, 3600);
      await limit(res, 'pin-ip', ip, 15, 3600);
      const { rows: [member] } = await q(`select id,pin_hash from ${table('member')} where username_key=$1`, [key]);
      const salt = member?.pin_hash.split(':')[0] || '0'.repeat(32);
      const candidate = await hashPin(pepper, body.pin, salt);
      if (!member || !equal(member.pin_hash, candidate)) throw issue(401, 'The username or PIN is incorrect.');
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
    return json(res, 200, { joined: true });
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
  async function view(tq, id, url) {
    const before = integer(url.searchParams.get('before'));
    const after = before ? 0 : integer(url.searchParams.get('after'));
    const anchor = before || after ? 0 : integer(url.searchParams.get('anchor'));
    let where = '', params = [];
    if (before) { where = 'where id < $1'; params = [before]; }
    if (after) { where = 'where id > $1'; params = [after]; }
    if (anchor) { where = 'where id >= $1'; params = [anchor]; }
    const { rows: fetched } = await tq(`select id,member_id as "memberId",body,sent_at as "sentAt"
      from ${table('message')} ${where} order by id ${after || anchor ? 'asc' : 'desc'} limit ${pageSize + 1}`, params);
    const extra = fetched.length > pageSize;
    const messages = fetched.slice(0, pageSize).sort((a,b) => a.id - b.id);
    const first = messages[0]?.id;
    const older = first ? (await tq(`select exists(select 1 from ${table('message')} where id < $1) as value`, [first])).rows[0].value : false;
    const members = (await tq(`select id,username,avatar_rev as "avatarRev",avatar is not null as "hasAvatar",
        coalesce(seen_at>clock_timestamp()-interval '35 seconds',false) as online,
        coalesce(typing_until>clock_timestamp(),false) as typing,last_read as "lastRead"
        from ${table('member')} order by id`)).rows;
    const clientIds = (url.searchParams.get('visible') || '').split(',').slice(0,80).map(integer).filter(Boolean);
    const ids = [...new Set([...messages.map(m => m.id), ...clientIds])];
    const votes = ids.length ? (await tq(`select message_id as "messageId",member_id as "memberId",emoji
      from ${table('reaction')} where message_id=any($1::int[]) order by message_id,member_id`, [ids])).rows : [];
    return { me: id, members, messages, older, moreNew: Boolean((after || anchor) && extra), votes };
  }
  async function modify(req, res, body) {
    if (body.action === 'register' || body.action === 'login') return login(req, res, body);
    if (body.action === 'logout') {
      try { await authorized(req, (tq, id, token) => tq(`delete from ${table('session')} where digest=$1`, [token])); }
      catch (e) { if (e.status !== 401) throw e; }
      res.setHeader('Set-Cookie', sessionCookie());
      return json(res, 200, { ok: true });
    }
    // Expensive decoding outside DB locks, but only after a valid session and rate check.
    const limits = { avatar: [12,3600], send: [30,60], react: [45,60], presence: [65,60] };
    const rule = Object.hasOwn(limits, body.action) ? limits[body.action] : null;
    if (!rule) throw issue(400, 'Unknown room action.');
    const member = await authorized(req, (_q, memberId) => memberId);
    await limit(res, body.action, String(member), ...rule);
    let picture;
    if (body.action === 'avatar') {
      if (body.image === null) picture = null;
      else {
        if (typeof body.image !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.image) || body.image.length > 95000) throw issue(400, 'Pick a smaller profile picture.');
        const input = Buffer.from(body.image, 'base64');
        // The browser sends a cropped JPEG. Never store the original or its metadata.
        if (input.length < 3 || input[0] !== 0xff || input[1] !== 0xd8 || input[2] !== 0xff) throw issue(400, 'Choose a valid profile picture.');
        try { picture = await sharp(input, { limitInputPixels: 65536 }).resize(128,128,{fit:'cover'}).webp({quality:80}).toBuffer(); }
        catch { throw issue(400, 'That profile picture could not be opened.'); }
      }
    }
    const result = await authorized(req, async (tq, id) => {
      if (body.action === 'send') {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || [...text].length > textLimit || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text)) throw issue(400, 'Messages must be 1–2,000 plain-text characters.');
        if (typeof body.clientId !== 'string' || !uuidPattern.test(body.clientId)) throw issue(400, 'Missing message reference.');
        // Serialize message allocation and commit so polling by increasing ID cannot miss a late commit.
        await tq(`select pg_advisory_xact_lock(638797001)`);
        const sent = await tq(`insert into ${table('message')}(member_id,client_id,body) values ($1,$2,$3)
          on conflict(member_id,client_id) do nothing returning id`, [id, body.clientId, text]);
        await tq(`update ${table('member')} set typing_until=null where id=$1`, [id]);
        return { id: sent.rows[0]?.id || (await tq(`select id from ${table('message')} where member_id=$1 and client_id=$2`, [id,body.clientId])).rows[0].id };
      }
      if (body.action === 'react') {
        const message = integer(body.message);
        if (!message || !(body.emoji === null || reactions.includes(body.emoji))) throw issue(400, 'Invalid reaction.');
        if (body.emoji === null) await tq(`delete from ${table('reaction')} where message_id=$1 and member_id=$2`, [message,id]);
        else await tq(`insert into ${table('reaction')}(message_id,member_id,emoji)
          select id,$2,$3 from ${table('message')} where id=$1 on conflict(message_id,member_id) do update set emoji=excluded.emoji`, [message,id,body.emoji]);
        return { ok: true };
      }
      if (body.action === 'presence') {
        const read = integer(body.read);
        await tq(`update ${table('member')} set seen_at=clock_timestamp(),
          typing_until=case $2::text when 'on' then clock_timestamp()+interval '5 seconds' when 'off' then null else typing_until end,
          last_read=greatest(last_read,coalesce((select id from ${table('message')} where id=$3),0)) where id=$1`,
        [id,body.typing === true ? 'on' : body.typing === false ? 'off' : '',read]);
        return { ok: true };
      }
      if (body.action === 'avatar') {
        await tq(`update ${table('member')} set avatar=$2,avatar_rev=avatar_rev+1 where id=$1`, [id,picture]);
        return { ok: true };
      }
      throw issue(400, 'Unknown room action.');
    });
    return json(res, 200, result);
  }
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    try {
      if (req.method !== 'GET' && req.method !== 'POST') throw issue(405, 'Method not allowed.');
      if (!originOkay(req)) throw issue(403, 'Open the team room directly.');
      if (req.method === 'POST') return await modify(req, res, await bodyFrom(req));
      const url = new URL(req.url, 'https://room.invalid');
      if (url.searchParams.has('avatar')) {
        const member = integer(url.searchParams.get('avatar'));
        const photo = await authorized(req, async tq => (await tq(`select avatar from ${table('member')} where id=$1`,[member])).rows[0]?.avatar);
        if (!photo) throw issue(404, 'No profile picture.');
        res.setHeader('Content-Type', 'image/webp');
        return res.end(Buffer.from(photo));
      }
      return json(res, 200, await authorized(req, (tq,id) => view(tq,id,url)));
    } catch (e) {
      if (e.status) return json(res, e.status, { error: e.message });
      // No request bodies, usernames, cookies, secrets, database strings or query params in logs.
      console.error('team-chat: request failed', typeof e.code === 'string' && /^[0-9A-Z_]{2,24}$/.test(e.code) ? e.code : 'INTERNAL');
      return json(res, 503, { error: 'The room is temporarily unavailable. Try again shortly.' });
    }
  };
}
module.exports = { createHandler, digest };
