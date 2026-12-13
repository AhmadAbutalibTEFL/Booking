# Teaching Milestones and Teaching Records: rollout

Merging updates the website. **It does not install the database change or deploy the email feature.** The owner-controlled files live outside the automatic migration and function paths. No records are shared until a teacher creates one. Deploy the components below only with the owner's go-ahead.

1. Download the currently deployed `clever-action` source first. The source on `main` differs from production and must not be used as a replacement. Run `node supabase/manual/teaching-milestones/build-email.mjs path/to/current/index.ts > path/to/review/index.ts` to add only the milestone copy, builder and event cases. Review this diff, then deploy the reviewed function with `TEACHING_MILESTONE_EMAILS` unset or off. Keep the existing JWT setting, webhook authentication header, and secrets as-is.
2. Apply `supabase/manual/teaching-milestones/20261212010000_teaching_milestones.sql`. It adds two kinds to the existing notification constraint, installs the attendance trigger and adds record RPCs. It does not seed historical notices. Realtime is already configured for `public.notifications`.
3. Check teacher, student, admin and signed-out views in a safe test environment. For a production delivery check, get separate approval before generating a real notification or sending a real email. Set `TEACHING_MILESTONE_EMAILS=on` only when ready for live delivery. The existing notification webhook sends all inserts, so it needs no filter change. Review flags always stay in-app.

## Rules and limits

- An attended, non-cancelled booking counts without a student confirmation. Each scheduled slot counts once, using the booking's saved boundary times. Teacher-made and guest lessons still count. The PDF says lessons were marked attended without labelling them teacher-reported. The signed-out verifier explains that BookMyClass attendance markings are the source and the QR verifies the record, not individual attendance. Neither view discloses student identity, contact information, or earnings. A new record replaces the old one without changing its saved figures or revealing the new URL. The teacher can revoke either link.
- Making bookings for students does not by itself trigger a flag. An admin only gets a private in-app review flag when teacher-created bookings marked attended cover at least 14 elapsed scheduled hours on each of at least two UTC dates in the preceding 168 hours. The check runs on an attendance mark on a recent teacher-made booking. It preserves the original booking source when a student account is later linked and counts overlapping time only once. It reports the dates, not student data, and sends at most one flag per teacher per 168 hours. This is a narrow review signal, not proof or a way to detect every type of abuse. It does not change counts, punish a teacher, or email anyone. No sweep of old bookings runs at deployment.
- One in-app notification for each newly reached 10/25/50/100-hour milestone. Saving a correction and re-crossing does not send it again. Email claims guard against duplicate delivery on repeated webhooks; an uncertain email-provider response is not retried, and the in-app notice remains.
- To pause email only, turn the flag off. If the new attendance trigger must be stopped, disable `bmc_teaching_attendance` on `public.bookings`; leave the notification kinds and new tables in place until records and existing notification rows have been accounted for. `mark_attendance` itself is unchanged.

## Repeatable local checks

Use Node 22. Run `npm install --no-save --no-package-lock @electric-sql/pglite@0.6.3` from the repository root, then:

```sh
node tests/teaching-milestones.mjs
node tests/teaching-milestone-email.mjs
```

The first uses a synthetic PostgreSQL fixture grounded in the current BookMyClass notification constraint and roles. The second runs the actual edge handler with mocked Supabase and Brevo. Neither hits production or sends mail.

For the offline browser check, install `playwright-core`, `qrcode-generator@1.4.4`, `pngjs` and `jsqr`, and have Chromium, Poppler and qpdf available. Run `node tests/teaching-record-browser.mjs` (set `CHROME_BIN` if Chrome is not at `/usr/bin/google-chrome`). It checks the English and Arabic verifier at desktop and phone sizes, and saves one-page sample PDFs. It decodes each printed QR and checks the PDF link, with no live requests.
