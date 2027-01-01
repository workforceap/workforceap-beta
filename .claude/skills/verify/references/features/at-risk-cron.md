# At-risk cron

How-style intent for nightly scoring, persisted alerts, and the weekly counselor email. This is a cron contract. `control-app` can open staff admin; it does not prove the job.

Evidence is this tree, including the #3086 fixes.

## Goal

Every night, score enrolled, unplaced members and persist MEDIUM+ risk to `AtRiskAlert`. Those rows are the single picture staff dashboards and the Monday counselor email read. Members who recovered drop off, unless staff or the member already changed the alert during the run. Unscored members keep their alerts. The nightly job sends no email.

## Actors

- Vercel Cron (`CRON_SECRET`)
- Nightly scorer `/api/cron/at-risk-check` (`11 6 * * *`)
- Weekly sender `/api/cron/at-risk-alerts` (`7 13 * * 1`)
- Friday admin recap `/api/cron/weekly-recap-email`, which counts persisted CRITICAL alerts
- Counselors and staff who acknowledge, escalate, or close alerts
- Members who can create member-reported escalations

## How it works

`calculateAllAtRiskScores` pages the scoring population by id (`POPULATION_PAGE_SIZE` 1000) so the id list is complete, then scores at most `SCORING_CAP` (500) members. Members past the cap, or whose lookup failed, go to `unscoredUserIds`. The route treats "no score" as "leave the alert alone."

For each MEDIUM+ score, `persistAtRiskAlert` `findFirst`s an open or acknowledged alert, updates it when the score moved by more than 10, or `create`s a new row. Writers are ready for a one-`open`-alert unique index: a writer that loses the race updates the winning row. The index ships in a follow-up migration once this code is live. Until then two overlapping runs can still both insert.

Resolve walks stale open/acknowledged alerts with `take: 100`. Member-reported factors stay until staff close them. Rows touched after `startTime` are skipped (`updatedAt < startTime`), which is the #3064 rule: leave alerts alone when they change during the nightly run.

The weekly job does not re-score. It reads CRITICAL persisted alerts, groups by counselor, and skips a member notified in the last 24 hours (`notifiedCounselorAt`). It may `createMany` missing CRITICAL alerts so it can stamp notify time.

Admin Today "Active Students" and at-risk tiles come from `getAdminAttention`, which loads at most `ADMIN_ATTENTION_ROSTER_CAP` (3000) members. When the roster fills that sample, `countAdminAttentionHeadlines` recounts the two headline numbers over every member with the attention model's own rules, so they do not cap at the sample.

## Invariants

- One scorer: nightly `at-risk-check`. Readers use persisted `AtRiskAlert` rows.
- Population: member-role, `enrolledProgram` set, not placed, not deleted.
- Unscored is not recovered. Open alerts for unscored members stay.
- Member-reported escalations are never auto-resolved.
- An alert changed during the run is not resolved by that run.
- Coursera sync and our own emails must not make an idle learner look active (#3055).
- At most one `open` alert per member, enforced once the follow-up index is applied. A member merge folds two open alerts into one first.
- Cron auth accepts `Authorization: Bearer` and `x-cron-secret`. Do not add a second, narrower check.
- Pagination must finish the population. A first page is not the roster.
- Headline counts cover every member, not the length of a 3000-row attention sample.

## Failure modes

| Failure | What goes wrong | Evidence |
| --- | --- | --- |
| Concurrent nightly runs duplicate alerts | Two `findFirst` misses both `create` | `persistAtRiskAlert` in `lib/member/atRiskScoring.ts`. Writers handle the unique violation. The index `at_risk_alerts_one_open_per_user_idx` ships in a follow-up migration. |
| First-page cron | A job scores or mails only the first `take` | Historical #2998, #3000. Scoring pages ids, then still caps scoring at 500. Resolve still `take: 100`. |
| Unscored treated as recovered | Alerts resolve for members the run never scored | Route comment: keep `unscoredUserIds`. |
| Mid-run staff change overwritten | Nightly resolve closes an alert a counselor just acknowledged | Guarded by `updatedAt < startTime` after #3064. Do not drop that filter. |
| Idle learner looks active | Sync writes `updatedAt` / events that scoring treats as activity | #3055. |
| Headline counts cap at 3000 | Active Students and at-risk tiles equal the attention sample | Guarded by `lib/attention/adminHeadlines.ts`, which counts the whole roster. |
| Weekly job re-scores | Email disagrees with the dashboard | Weekly route must keep reading persisted CRITICAL rows. |
| Auth 401 on Vercel | Inner handler checks only `x-cron-secret` | Weekly route comments record that past failure. |

## Statechart

```mermaid
stateDiagram-v2
  [*] --> CronAuthorized
  CronAuthorized --> Rejected: missing cron secret
  CronAuthorized --> PopulationPaged
  PopulationPaged --> Scored: member inside scoring cap
  PopulationPaged --> Unscored: lookup failed or past cap
  Scored --> BelowMedium: score under MEDIUM
  Scored --> AlertOpen: MEDIUM+ and no open alert
  Scored --> AlertUpdated: open alert and score moved more than 10
  Scored --> AlertUnchanged: open alert and score stable
  BelowMedium --> Resolved: stale, untouched, not member-reported
  BelowMedium --> Kept: member-reported or changed during the run
  Unscored --> Kept
  AlertOpen --> WeeklyNotify: Monday CRITICAL and not notified in 24h
  WeeklyNotify --> [*]
  Resolved --> [*]
  Kept --> [*]
  AlertUpdated --> [*]
  AlertUnchanged --> [*]
  Rejected --> [*]
```

## Where things live

- `app/api/cron/at-risk-check/route.ts`
- `app/api/cron/at-risk-alerts/route.ts`
- `lib/member/atRiskScoring.ts`
- `lib/cron/at-risk-alerts.ts`
- `lib/attention/admin.ts`
- `prisma/schema.prisma` `AtRiskAlert`
- `vercel.json` cron entries

## Proof

- Unit or route tests for persist races, unscored keep, and mid-run `updatedAt`.
- A staff screenshot of `/admin` does not prove the nightly job.
- If you change scoring population or caps, show the failing count and the passing count.
