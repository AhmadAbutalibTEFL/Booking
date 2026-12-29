const { Pool } = require('pg');
const { createHandler } = require('../server/team-chat.cjs');
let handler;
module.exports = function teamChat(req, res) {
  if (!handler && process.env.TEAM_CHAT_DATABASE_URL && /^[A-Za-z0-9_-]{43,}$/.test(process.env.TEAM_CHAT_PEPPER || '')) {
    try {
      const url = new URL(process.env.TEAM_CHAT_DATABASE_URL);
      if (url.protocol !== 'postgresql:' || url.search || url.hash || !url.hostname || !/^bmc_chat_login(?:\.[a-z0-9]+)?$/.test(url.username) || !url.password) throw Error();
      const pool = new Pool({ connectionString: url.href, max: 4, idleTimeoutMillis: 10000, connectionTimeoutMillis: 4500,
        ssl: { rejectUnauthorized: true, ...(process.env.TEAM_CHAT_CA ? { ca: process.env.TEAM_CHAT_CA.replace(/\\n/g,'\n') } : {}) } });
      pool.on('error', () => console.error('team-chat: idle connection closed'));
      const db = {
        query: (sql, values) => pool.query(sql, values),
        async transaction(fn) {
          const client = await pool.connect();
          let bad = false;
          try {
            await client.query('begin');
            await client.query(`set local statement_timeout='4000ms'; set local lock_timeout='2800ms'; set local search_path=pg_catalog`);
            const result = await fn((sql, values) => client.query(sql, values));
            await client.query('commit');
            return result;
          } catch (e) {
            try { await client.query('rollback'); } catch { bad = true; }
            throw e;
          } finally { client.release(bad); }
        }
      };
      const vapid = process.env.TEAM_CHAT_VAPID_PUBLIC && process.env.TEAM_CHAT_VAPID_PRIVATE
        ? { publicKey: process.env.TEAM_CHAT_VAPID_PUBLIC, privateKey: process.env.TEAM_CHAT_VAPID_PRIVATE,
            subject: process.env.TEAM_CHAT_VAPID_SUBJECT || 'mailto:ahmedabutalib97@gmail.com' }
        : null;
      handler = createHandler(db, { pepper: process.env.TEAM_CHAT_PEPPER, vapid,
        fileBudget: Number(process.env.TEAM_CHAT_FILE_BUDGET_MB) > 0 ? Number(process.env.TEAM_CHAT_FILE_BUDGET_MB) * 1024 * 1024 : undefined,
        ipFor: req => (req.headers['x-vercel-forwarded-for'] || 'unavailable').split(',')[0].trim().slice(0,64) });
    } catch { console.error('team-chat: invalid configuration'); }
  }
  if (handler) return handler(req, res);
  res.statusCode = 503;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: 'The team room is not open yet.' }));
};
