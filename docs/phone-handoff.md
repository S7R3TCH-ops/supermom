# Supermom phone handoff (2026-12-07)

Snapshot of everything still open. It does not update itself.

- **Live:** `origin/main` `4fb10b7`, v0.13.125.
- **Sources:** the private second-brain tracker (regroomed 12-07) and this repo's `CLAUDE.md` and changelogs.
- **Not re-checked:** app behaviour and production data. Data statements are as of their own date.
- **This repo is public:** client names, contact details, money figures and security details are left out. The private tracker has them.

## Do next, in this order

### 1. Company client's monthly invoices (Joel + Sandra)

November's invoice date (Dec 1) has passed. Whether either invoice was sent is unverified.

October, one-time setup:
1. Clients > **+** > "This is a company". Enter name, contact, email, address.
2. Open the client's Oct 5 job > "Bill to ... Change >" > pick the company > "This visit and every later one".
3. Company profile > "Create invoice for a month" > October 2026, invoice date 2026-11-01.
4. Answer "Not paid yet".
5. Expect: due 2026-11-16, one line plus the dates of service. Check the total, then email the invoice.

November:
1. Set the rate on the Nov 16 visit (it had none as of 11-20).
2. "Create invoice for a month" > November 2026, invoice date 2026-12-01.

### 2. Phone-check the 12-06 release (Joel + Sandra)

- Company setup and October invoice (above).
- NOTE pill shows on a scheduled card and a recently wrapped card; the Done tick clears it.
- "Needs wrap-up" shows on the Clients row, client profile and Calendar agenda, including dark mode.
- Then Admin > Requests:
  - mark `c1ee975b` (NOTE pill wording) done
  - mark `8c431885` (Wingmom on Google event) triaged
  - mark `9b5afa6e` (deleted jobs still showing) triaged
  - mark `2c071cdd` (company billing idea) done once the October invoice works

### 3. Priority security fix (Claude, small)

Details are in the private tracker only: second-brain supermom `tasks.md`, "Do next" item 3. Ship it before the service-address branch if possible.

### 4. Service address + on-site contact per job (built, NOT live)

Branch `ccr-99a91623-oq7yi9` @ `4c0c6c6`, v0.13.126 and v0.13.127. No review recorded.

Steps, in order:
1. Claude: fresh code audit of the branch.
2. Gemini: pre-push review.
3. Joel: Supabase SQL Editor, run `supabase/migrations/20261206010000_service_locations.sql` (the file is on that branch). Then run the verify select at the bottom of the file, expect 3 rows, and paste the result to Claude. **Run this BEFORE the deploy or the job list breaks.**
4. Joel: say "push, this goes live". Claude pushes through the gate.
5. Joel + Sandra: phone-check on live (Sandra's iPhone is fine).

### 5. Show the assigned Wingmom on the Google Calendar event (Claude, small)

- Request `8c431885`. Decided 12-07: show her name if assigned, add nothing if not, no invite to her.
- Cause: `api/sync/gcal.js` never reads `job_workers`.
- Check that adding, changing and removing a Wingmom each resync the event.
- Build after (or on top of) the service-address branch, which also edits `gcal.js`.
- Existing events update on their next edit.

### 6. Deleted duplicate jobs still show in the calendar (waiting on Joel)

Request `9b5afa6e`. Not diagnosed.

**Joel:** pick a date where a deleted duplicate showed. Look at Supermom > Calendar, then the Google Calendar app. Tell Claude which one still shows it, and the date.

Unverified leads: the app Calendar's `deleted_at` filter; the series path in `softDeleteJob` deletes only 20 Google events and swallows failures; `gcal.js` keeps an event that another live job still holds.

## Claude builds, queued

- **Release follow-ups (small, use the next free version number):**
  - Wrap-up "carry note" choice should also set `notes_resolved_at` (today the note shows on both jobs).
  - Company profile Upcoming / Needs-wrap-up rows should show who the visit is for and who is billed (`ClientProfile.jsx`).
  - Stale "Scheduled only" comment in `NoteCallout.jsx`.
  - Ask Joel: should Calendar and Clients rows show job notes too?
- **Bill-To nits:**
  - `JobDetailSheet.jsx:1335` toast says "earlier visit(s)" when the scope is this visit and later.
  - `supermom_mark_paid` in `api/ai/[action].js` does not select `company_name`, so replies show the contact name.
  - `api/invoice.ts:256` HTML email omits the due date.
- **Wingmom parallel jobs (medium, needs a plan Joel approves):** conflicts counted per person (`findConflicts` in `NewJobSheet.jsx`), side by side on Calendar, Wingmom named on cards and Google event, iPhone layout check.
- **Wrap-up Phase 2:** in-app Home banner for unwrapped jobs (past-dated, plus today's after 18:00). Dismiss for the day. No push, no cron, no schema.
- `Search.jsx:178` shows a raw "Scheduled" pill on a stale job.
- Grammar: "1 job need wrapping up" (`src/lib/briefingMessages.js:66`).
- Onboarding step 3 still promises the paused daily email (`OnboardingWalkthrough.jsx`). Fix before a second tenant.
- `scripts/sync-upcoming-gcal.mjs` must reuse the deterministic event id. **Do not run it until then.**
- Skip the push-subscribe upsert when `profile.role === 'admin'`.
- `supabase_schema.sql` is stale. Needs a `supabase db dump` refresh (Joel-gated).
- Older checks:
  - Remaining findings of the 07-11 silent-failure sweep (number fixed is unverified).
  - `MissionIntel` dead props and the `transcribe-voice-note` stub.
  - Can a booked series job carry an unused `pending_note`?
  - Pre-existing lint errors.
  - Series save from a Completed visit drops that visit's edits.
- Rule for new tables: the migration needs explicit `grant` statements.

## Live features never confirmed on a phone (Joel / Sandra)

### Sandra's iPhone

- **Invoice PDF (`91ddf6f5`):** View Invoice opens in-app with owner buttons, and Back returns in one tap. Download PDF gives a share sheet, and Save to Files gives 1 page. Ask Sandra: if it says "1 of 2", was it Download or Print (get a screenshot)? Do the odd capitals happen in Notes too?
  - Optional unbuilt fix: 8 or more unpaid-job rows push "Thank you" to page 2.
- Home "Go" opens Maps and she can get back.
- Settings > Connect Google Calendar returns "connected".
- Invoice email button reports sent correctly (v0.13.117).
- Lower-priority risks: sheet bottom safe-area; 30-minute idle sign-out firing on resume.

### Either phone

- One real receipt (email, PDF, web) is pink and shows Date of Service.
- Business address shows on an invoice; then mark `2c7285a6` done.
- Complete and pay a job from a scrolled Home: lands at the top. Dismissing a client sheet keeps the list position.
- A job with cents shows the same total on Schedule and Home.
- Home arrival time looks right (job start while leave-by is ahead, otherwise now + drive).
- Command-brief card with drive time, preferences, unpaid balance and watch-for all present (v0.13.74).
- Lockscreen push and note pills (v0.13.71 / v0.13.72). Leave and wrap-up pushes on a reschedule passed 10-01.
- Live-GPS drive time: open Home before a job; the leave alert timing should follow it (v0.13.88).
- Clients cards looked double-printed in the 11-12 video: still happening, or drop it?

### Voice (Sandra's tools)

- Read a job aloud.
- Send the contact text (needs `TWILIO_FROM_NUMBER` in `statler-voice-bridge/.env`, then restart the bridge).
- Ask it to delete a job: it must refuse.
- Delete by hand the leftover test job in the QA business (10-07 12:00, "Assist").

### Admin / requests

- Reply in Admin > Requests and see it in My requests.
- Android back with compose open; + menu not clipped; dark mode; "Sent" badge colour.
- Admin AI chat opened from a client uses that business's persona.
- Sandra's app and the admin screens all still load after the 10-01 migrations.

### Calendar leftovers from v0.13.116 (no result recorded)

- Repair of the shared Google event pointer on one recurring series. The one-off script was never committed, and the dates it targeted have passed. Check whether anything is still wrong before redoing it.
- Delete the orphan QA event (10-07 12:00) in Google by hand.
- Move a QA job to another date and expect one event; delete a QA job and expect the event gone.

## Setup and admin (Joel)

- **Email DNS** (still two SPF records and no DMARC on 12-04):
  1. In DNS, delete the `efwd.registrar-servers.com` SPF record.
  2. Google Admin > Gmail > Authenticate email > DKIM 2048. Add the TXT record `google._domainkey`, then Start authentication.
  3. Add TXT `_dmarc` = `v=DMARC1; p=none; rua=mailto:<business admin mailbox>`.
  4. Search the admin mailbox for `from:mailer-daemon newer_than:14d`.
  5. Confirm with Sandra the spelling of the client email address noted in the private tracker.
- Vercel > Cron Jobs should show none (daily briefing is paused).

## Joel decides

- Session lifetime for apps with logins.
- Rename the `supermom-v2` Vercel project? (3 hardcoded URLs and the OAuth allowlists change first.)
- Add `SUPABASE_DB_URL` to `.env` so Claude can run migrations after an explicit go?
- Delete local branch `claude/todo-to-note` (its change is live).

## On hold

**Referral discounts.** `claude/referral-discounts` @ `f7b1643` is on the PC only, so a cloud or phone session cannot see it. Database migration already applied, switch off. To resume:
1. Rebase over Bill-To and service-address (same files).
2. Phone QA in the QA business.
3. Gemini final review.
4. Version bump.

Open minors: Finance CSV column order shifts; New Job "loading" copy and a failed job fetch blocking the discount lookup; partner sheet drops unsaved edits on Back/Escape; voice "discount skipped" message; paid-job warning copy; decimal keypad and picker overlap need an iPhone test.

## Later

- Calendar week view (proper rebuild).
- "Last job" quick-rebook from the client profile.
- Job templates that pre-fill New Job.
- Bill-To Phase 2: automatic monthly billing (not designed).
- Per-worker upcoming-jobs view (may fold into the Wingmom plan).
- AI features (need serverless slots, 11 of 12 used): voice scheduling, smart scheduling suggestions, weekly debrief, auto prep notes, invoice from voice.
- Custom domain email (`nodemailer` to `resend`).
- Automated post-job follow-up email.
- Staff app login.
- Self-serve tenant onboarding wizard.
- Supabase keep-alive (held).

### Unscoped ideas

- Client SMS reminders.
- Calendar booking.
- Morning-briefing headline on Home.
- Import pre-June history from Drive notes.
- Push to the submitter on a request reply.
- AI layer: no tests on `api/ai/*`, no 429 retry, console-only logs.

### Parked

Seasonal background palette; full button/workflow audit; geofence silent failures; migration to the rewrite scaffold; swipe-to-delete; branch `shelved/fuzzy-service-booking`.

## Known unknowns

- The "Supermom phone tests" session could not be read from the PC. If it left anything open beyond DNS and the invoices, add it here.
- Unconfirmed: other sheets that share `.sm-scroll` may have a 100px empty tail at the bottom.

## Notes for a phone session

- Never push `main` without Joel saying that this deploys to live production.
- Run database migrations by hand before deploying code that needs them.
- This branch is `main` as it was on the PC (including one docs commit not yet on `origin/main`) plus this file.
- Scroll and layering bugs are reviewed from a phone video dropped in the Drive "Second Brain Inbox" folder.
