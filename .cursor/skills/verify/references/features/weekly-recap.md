# Weekly recap emails

How-style intent for the Sunday member recap and the Friday admin recap. Cron proof is tests and cron logs, not a portal screenshot.

Evidence is this tree, including the #3086 fixes.

## Goal

Once a week, each eligible member who wants updates gets one recap email for that week, and staff get one Friday operations recap. A generated recap is not delivered until the provider accepts the send. A retry may send again only when `emailedAt` is still empty. Overlapping runs must not double-mail.

## Actors

- Vercel Cron with `CRON_SECRET`
- Member recap job `/api/cron/weekly-recap` (Sunday `53 18 * * 0`)
- Admin recap job `/api/cron/weekly-recap-email` (Friday `19 22 * * 5`)
- Members with `notificationsUpdates` and an enrollment
- Staff recipients of the admin recap
- Resend (via `lib/email`)

## How it works

Member job:

1. Compute Monday `weekStart`.
2. Load up to 500 members who have no `WeeklyRecap` this week with `emailedAt` set. Failed or deadline-skipped rows stay eligible.
3. `generateWeeklyRecaps` writes `WeeklyRecap` rows (`@@unique([userId, weekStartDate])`).
4. For each member, pace, then `sendWeeklyRecapEmail` with idempotency key `weekly-recap:{userId}:{weekStart}`.
5. Claim `emailedAt` before the send. A provider failure clears this run's own claim so the next run retries.

Overlapping runs cannot both claim a member. If the process dies between the claim and the send, that member misses the week's email; nothing re-sends it.

The member query uses `take: 500` with no cursor. Members past that page wait for a later run only if earlier members now have `emailedAt`. If the first 500 keep failing, later members never enter the batch.

Admin job: count new applicants, placements, persisted CRITICAL at-risk members, and pending applications, then `sendAdminWeeklyRecapEmail`. It inserts a `cron_send_markers` row for that Friday first, so a second run skips. A failed send releases the marker.

Partial member-send failures mark the cron `error` (`getWeeklyRecapCronStatus`).

## Invariants

- One member email per user per `weekStartDate` after a successful claim.
- `emailedAt` means a run claimed the send and the provider did not reject it, not "we generated a recap" and not "the member opened it" (`openedAt` is portal open).
- Recipients are member-role accounts with updates enabled. Staff, partner, and employer rows with a leftover enrollment are excluded (`MEMBER_ONLY_WHERE`).
- Fire-and-forget email is banned. The cron awaits the send helper and records failure.
- Admin recap at-risk count reads persisted CRITICAL alerts, not "members with no recent events."
- Cron auth is the shared wrapper. Do not add a second secret check.
- Pagination must eventually cover every eligible member.

## Failure modes

| Failure | What goes wrong | Evidence |
| --- | --- | --- |
| Overlapping member runs double-send | Both runs select the same `emailedAt: null` members and both send | Guarded by the `emailedAt` claim in `app/api/cron/weekly-recap/route.ts`. |
| Admin Friday recap sent twice | No send marker; a retry or overlap mails staff again | Guarded by `cron_send_markers`. |
| First page only | `take: 500` with no cursor | Same member route. Historical cron first-page bugs #2998, #3000. |
| Failed send booked as sent | Ignoring `result.ok === false` | Route comments record that earlier bug. Keep the check. |
| Rate limit stampedes Sentry | Continuing after Resend 429 | Route aborts the remainder as skipped so they stay eligible. |
| Generated recap treated as delivered | Eligibility keyed off row existence instead of `emailedAt` | Query requires `emailedAt: { not: null }` to exclude. |
| At-risk tile always zero | Counting members without recent events | Admin recap now uses `loadPersistedAtRiskScores(CRITICAL)`. Do not revert. |

## Statechart

```mermaid
stateDiagram-v2
  [*] --> CronAuthorized
  CronAuthorized --> Rejected: missing cron secret
  CronAuthorized --> EligibleSelected: member wants updates and has no emailedAt this week
  EligibleSelected --> RecapGenerated
  RecapGenerated --> Claimed: emailedAt claimed
  RecapGenerated --> SkippedOverlap: another run holds the claim
  Claimed --> SendAttempt
  SendAttempt --> Delivered: provider accepted
  SendAttempt --> Retryable: provider failed or skipped, claim released
  Retryable --> EligibleSelected: next run
  Delivered --> [*]
  SkippedOverlap --> [*]
  Rejected --> [*]

  [*] --> AdminFriday
  AdminFriday --> AdminSent: counts gathered and email accepted
  AdminFriday --> AdminSkipped: second run same Friday, marker exists
  AdminSent --> [*]
  AdminSkipped --> [*]
```

## Where things live

- `app/api/cron/weekly-recap/route.ts`
- `app/api/cron/weekly-recap-email/route.ts`
- `lib/recap/generate.ts`
- `lib/email` (`sendWeeklyRecapEmail`, `sendAdminWeeklyRecapEmail`)
- `prisma/schema.prisma` `WeeklyRecap`
- `app/(portal)/dashboard/weekly-recap/page.tsx` (member read, not the send)

## Proof

- Tests that a failed send leaves `emailedAt` null, and a second overlapping run does not mail twice.
- Admin recap: a second Friday invoke must skip after a marker exists.
- Opening `/dashboard/weekly-recap` proves the member page, not the cron.
