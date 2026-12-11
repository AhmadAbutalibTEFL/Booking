# NOT APPLIED — milestone email delivery (proposed)

The owner asked for teacher notifications in-app **and by email** when a milestone is
reached. The in-app part ships with the core migration (`milestone_reached`
notifications). Email delivery is staged here, not in `clever-action`, because the
live send rail must not change before activation is agreed.

## What activation needs (all owner-approved steps)

1. Apply the patch below to `supabase/functions/clever-action/index.ts` and deploy
   the function. It adds one branch: when a notification with
   `kind = 'milestone_reached'` (no `booking_id`) arrives, email the teacher in their
   language via the existing Brevo rail and sender. No new account, no new secret,
   no per-send cost beyond current Brevo usage.
2. Widen the notifications DB webhook (Integrations > Webhooks) to also deliver
   `kind = 'milestone_reached'`. Today it only needs `booking_new`; the function
   safely skips kinds it does not know, so order does not matter.
3. Confirm one real send to the owner's own address as the smoke test.

## Patch (for review; do not apply until step 1 is agreed)

See commit history of the PR branch, file `supabase/functions/clever-action/index.ts`
in commit 3f9dcfb, which contained exactly this branch: a `buildMilestoneEmail(c)`
helper (EN + AR, same branding constants and table layout as the booking emails) plus
a handler branch placed before the `booking_id` check that fetches the teacher
profile by `notification.user_id`, skips when the email is invalid, and sends via
`sendBrevo`. That commit was reverted so the rail stays untouched in this PR.

## Limits

- The email states hours "across lessons you marked attended": teacher-reported, not
  independently verified. The wording must stay that way even if the record rule changes.
- Milestone emails only exist if the notification row exists: one per milestone, ever,
  with the silent first-run baseline. No backfill.
