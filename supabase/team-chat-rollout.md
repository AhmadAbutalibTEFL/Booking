# Team Room, rollout and operations

Team Room is an unlisted, invitation-only text room at `/team-chat/`, on the existing Vercel project. It does not link from BookMyClass or use BookMyClass account records. The room is capped at 50 profiles for the first rollout. A profile can have one reaction per message and a small server-normalized WebP avatar. Members can read the retained room history; there is no automatic message deletion. A lost PIN has no self-serve recovery in this version. Names are not verified identities, and this is not end-to-end encrypted.

## Preview and testing

```sh
npm ci
npx playwright install chromium
npm run test:team-chat
```

The repeatable test uses an isolated PostgreSQL engine with scratch tables and the real migration, a local HTTPS server and two independent browser contexts. Set `CHAT_SCREENSHOTS` to an existing or new private output directory to capture the desktop and phone layouts. Do not attach production data to a pull request. These tests do not verify a real iPhone, a Vercel preview install or the production Supabase permissions.

## Production setup, only after review and merge

1. Check the correct BookMyClass Supabase and Vercel projects and confirm the production hosting plan and function allowance are suitable for the room. Apply `migrations/20261226020000_team_chat.sql` to the correct Supabase database using an authorized operator. It adds a schema and role only. Do not expose `bmc_team_chat` through the Supabase Data API or Realtime publication.
2. Provision one dedicated encrypted-connection LOGIN named `bmc_chat_login`, with `INHERIT`, `NOBYPASSRLS`, no administrative privileges and a generated password. Grant it membership of `bmc_chat_runtime` only. Secure the password before using it; never put it in SQL committed to the repo, command arguments, tickets, terminal transcripts, or chat. Set a short statement timeout for this login. Verify directly that the role can access the chat schema but has no read/write on bookings, profiles, payment or student tables, or execution of booking functions that could disclose data. Include grants inherited from `PUBLIC` in that review. If isolation does not pass, stop; do not weaken the chat or change booking permissions as part of this release. Also check that `anon` and `authenticated` cannot read or modify the chat schema or tables.
3. Install the production-only Vercel env vars `TEAM_CHAT_DATABASE_URL` (dedicated login, not `postgres` or a service key), `TEAM_CHAT_PEPPER` (32 or more random bytes as base64url), and optionally `TEAM_CHAT_CA` (the provider's CA PEM if the chosen TLS host needs it). Keep TLS certificate verification on. Use the host and port from the project’s Supabase connection instructions (use a compatible pooler with the dedicated role; verify actual connection before rollout). Use an escaped credential in a `postgresql:` URL with no query options; don't add these values to preview or local development. The private server rate-limits by signed-in profile or Vercel's platform-provided network identifier. If the latter is absent, unauthenticated entry checks use one conservative shared bucket. Redeploy production after setting its environment; the UI remains closed until the room is initialized.
4. With separate, authorized setup credentials in a private environment for this one command (never configured in Vercel), initialize the room. Supply the production origin and a new, private local file outside this repo:

   ```sh
   node scripts/team-chat-invite.cjs initialize https://<bookmyclass-host> /private/path/team-invite.txt
   ```

   The script uses `TEAM_CHAT_OWNER_DATABASE_URL` and optional `TEAM_CHAT_CA`, writes a new invite with mode `0600`, and prints no invite secret. The invite lives only in the fragment. Do not put it in URLs handled by analytics, work logs, browser screenshots or public issues.
5. Confirm the correct deployment, the headers on `/team-chat/`, failure with no/bad invite, access from independent browsers, safe history/avatars, reconnect, and the unaffected booking landing page. Use a staging room and test profiles for the full test matrix; do not leave sample messages in the link intended for the team. Hand the owner the verified production invite privately, not in the PR. Don't share it with teammates on their behalf.

## Operations

- **Replace a leaked invite:** use the same owner script with `rotate` and a new private file. Rotation advances the generation, revokes active sessions and leaves chat history and identities intact. Members must open the new link and use their existing username and PIN. A member who already read or copied messages keeps those copies. Verify that new sessions succeed and old sessions fail before sharing the replacement link.
- **Stop guest access:** rotate and don't distribute the new link, or disable the chat's production environment and redeploy. No booking changes or chat deletion are required.
- **Sizing:** participants receive near-live updates from a protected, same-origin HTTP endpoint while actively viewing the tab (about every two seconds). Background tabs stop polling. Supabase Realtime is not enabled for this room because it would require additional production auth and channel policy changes. Watch API calls, database connections, compute and avatar usage before any larger rollout. This change does not authorize a paid plan or a change to the existing billing settings.

## Groups upgrade (2026-12-28)

Apply the migrations in order, once, on the chat project only:

1. `migrations/20261226020000_team_chat.sql` (already applied for the original room)
2. `migrations/20261228020000_team_chat_groups.sql` - groups, roles, replies, edits, deletions, per-group unread, activity log. It turns the existing room into group 1 "Team Room" and keeps the invite people already have.
3. `migrations/20261228030000_team_chat_media.sql` - one attachment per message.
4. `migrations/20261228040000_team_chat_pins.sql` - pinned messages and the forwarded marker.

No new environment variables. `TEAM_CHAT_DATABASE_URL`, `TEAM_CHAT_PEPPER` and `TEAM_CHAT_CA` are unchanged.

Files and pictures live in the chat database, not in object storage: each file is capped at 3 MB before it is stored, pictures are shrunk to 1600 px WebP first, and every file is served only to members of that group. Those bytes count toward the chat project's database size, so watch usage on the free plan before a larger rollout.

`vercel.json` now allows the microphone on `/team-chat/` only (voice notes) and adds `media-src 'self'` to that page's content security policy. Every other page keeps the stricter policy.

Invitations are now per group. The original entry invite still opens group 1 and still revokes every session when rotated; each group's own link is separate and is replaced from the group information screen.

## Polls, events, stars and join requests (2026-12-28)

One more add-only migration: `migrations/20261228050000_team_chat_extras.sql` - message stars, disappearing messages per group, polls and events, and join requests. It also allows video messages. No environment changes.

Disappearing messages only affect new messages: a group set to 24 hours stamps each new message with an expiry and stops showing it after that. Nothing is deleted early, and turning the setting off does not bring expired messages back.

Groups can be set to "ask an admin" instead of "anyone with the link": a person opening the invite then waits in the join requests list in the group information screen until an admin approves or declines.
