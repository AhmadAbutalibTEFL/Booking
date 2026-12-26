// Owner/operator only. Run locally, not on Vercel. The invite is written privately, never printed.
const fs = require('node:fs/promises');
const { randomBytes, createHash } = require('node:crypto');
const { Client } = require('pg');
async function main() {
  const [mode, origin, destination] = process.argv.slice(2);
  if (!['initialize','rotate'].includes(mode) || !origin || !destination || !process.env.TEAM_CHAT_OWNER_DATABASE_URL) {
    throw new Error('Usage: node scripts/team-chat-invite.cjs initialize|rotate https://your-bookmyclass-host /private/path/invite.txt');
  }
  const page = new URL(origin);
  if (page.protocol !== 'https:' || page.pathname !== '/' || page.search || page.hash || page.username || page.password) throw new Error('Use the HTTPS origin only.');
  const dbURL = new URL(process.env.TEAM_CHAT_OWNER_DATABASE_URL);
  if (dbURL.protocol !== 'postgresql:' || dbURL.search || dbURL.hash || !dbURL.hostname || !dbURL.username || !dbURL.password) throw new Error('Use a complete PostgreSQL URL without query options.');
  const client = new Client({connectionString:dbURL.href,connectionTimeoutMillis:6000,ssl:{rejectUnauthorized:true,
    ...(process.env.TEAM_CHAT_CA ? {ca:process.env.TEAM_CHAT_CA.replace(/\\n/g,'\n')} : {})}});
  const invite = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(invite).digest('hex');
  // Reserve the owner-only destination before attempting the DB write. Never overwrite an invite file.
  const file = await fs.open(destination,'wx',0o600);
  let preparing = true;
  try {
    await file.writeFile(`${page.origin}/team-chat/#invite=${invite}\n`,'utf8');
    await file.sync();
    await client.connect();
    preparing = false;
    const result = mode === 'initialize'
      ? await client.query(`insert into bmc_team_chat.room(id,invite_digest) values (1,$1) on conflict do nothing returning generation`,[digest])
      : await client.query(`update bmc_team_chat.room set generation=generation+1, invite_digest=$1 where id=1 returning generation`,[digest]);
    if (!result.rowCount) { preparing=true; throw new Error('Room is already initialized or has not yet been initialized.'); }
    console.log(`Room generation ${result.rows[0].generation}. Invite saved to the requested private file.`);
  } catch (error) {
    if (preparing) await fs.unlink(destination).catch(() => {});
    else console.error('The write result is uncertain. Preserve the private invite file and verify its access before retrying.');
    throw error;
  } finally { await file.close(); await client.end().catch(() => {}); }
}
main().catch(() => { console.error('Invite setup failed. Check arguments, database access and whether the room exists.'); process.exitCode=1; });
