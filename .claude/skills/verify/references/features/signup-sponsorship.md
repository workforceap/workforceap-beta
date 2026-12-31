# Signup and sponsorship seats

How-style intent for apply signup, member signup, and partner-sponsored seats. Drive the public form with [apply](apply.md). This file is the contract a change must keep.

Evidence is the factory branch at `cursor/software-factory-9c3a` (master `999295fc3`). Draft [PR #3086](https://github.com/workforceap/workforceap-beta/pull/3086) is unmerged; its findings below are current failure examples, not shipped fixes.

## Goal

A person who applies or signs up gets one Auth login, one `User` in the right organization, and a program enrollment when the funnel assigns one. If a partner is sponsoring that signup and still has funded seats in the current window, the enrollment is stamped as sponsored. If the seat cap is already reached, the student still enrolls; staff see that funding is pending. A failed provision must not delete a login another request already claimed.

## Actors

- Applicant on `/apply`, `/signup`, or `/enroll/[school]`
- Partner or school whose referral code or slug funds seats
- Staff who review applications and decide funding after a seat-cap flag
- Counselor auto-assign on a successful self-serve signup
- Auth (Supabase) and the signup routes

## How it works

Public apply posts to `app/api/apply/signup/route.ts`. Member signup posts to `app/api/member/signup/route.ts`. Both consume the partner-ref cookie after a successful write so the next person on the same device does not inherit it.

Sponsorship rules live in `lib/partners/sponsorship.ts`. `isSponsorshipActive` requires `sponsoredEnrollment` and a time inside the inclusive window. `buildSponsoredSeatWhere` counts `CourseEnrollment` rows with `sponsoredByPartnerId` inside that window. `isSeatCapReached` is a **soft** cap: a null cap is uncapped; a reached cap skips the funding stamp and flags staff. The student is not blocked.

On apply signup the seat count runs inside the Prisma transaction, before the enrollment upsert, so this signup does not count itself. There is no `SELECT … FOR UPDATE` on the partner row. Two concurrent signups can both read `usedSeats = cap - 1` and both stamp.

Identity lookup uses `pickExactEmailMatch`. Auth rollback on a failed provision goes through `deleteOrphanAuthUserAfterFailedProvision`, not a raw `deleteUser`.

Cookie `setAll` on apply signup writes whatever options the Auth client supplied. Middleware and `lib/auth/server.ts` re-apply session-only stripping, but they do not re-apply the 7-day `maxAge` from `getSupabaseCookieOptions` on a remembered session. Draft PR #3086 found that path letting Auth overwrite `maxAge` to 400 days.

## Invariants

- One Auth user and one `User` row per successful signup. A concurrent claim wins; rollback deletes only an orphan.
- Email identity is exact equality after normalize. `contains` / ILIKE is not identity.
- Tenant: the new `User.organizationId` is the resolved provision org, not a client-supplied id.
- Seat count is per sponsorship window, not lifetime. `sponsoredByPartnerId` is never cleared.
- Soft cap: enrollment still happens; funding stamp does not, once `usedSeats >= sponsorshipSeatCap`.
- Seat-cap copy stays staff-only. It must not land in `Application.notes` (member GDPR export).
- A signed-in browser must not have its session replaced by a second signup.
- Remembered sessions keep the 7-day cookie lifetime. Session-only cookies stay ephemeral.
- Enrollment rows are created only through `upsertEquivalentCourseEnrollment`.

## Failure modes

| Failure | What goes wrong | Evidence |
| --- | --- | --- |
| Last sponsored seat oversold | Two signups both stamp funding because the count is unlocked | Apply signup counts with `tx.courseEnrollment.count` and no partner row lock. Draft PR #3086: last seat oversold. |
| Auth rollback deletes a claimed login | A failed provision calls `deleteUser` on an id another request already attached to a live `User` | Repeated in #2898, #2926, #2945, #2966, #2973, #2982, #2988, #3046. Lint now bans new direct deletes. |
| Email matched with ILIKE / `contains` | A neighbor address is treated as the same person | #2267, #2320, #2729. |
| Cookie lifetime stretched | Remembered-session `setAll` keeps Auth's `maxAge` instead of 7 days | Draft PR #3086. `app/api/apply/signup/route.ts` `setAll` writes `options` through. Middleware `setAll` does the same for non-session-only cookies. |
| Seat-cap note leaked to the member | Cap text written to `Application.notes` | Signup comments require the note on the admin alert and `logger.warn` only. |
| Referral cookie inherited | Failed cleanup after commit, or cookie not consumed | Features KB: apply signup consumes the cookie after a successful write. |
| Window ignored | Lifetime seat count after a term rollover leaves every new student unfunded | `buildSponsoredSeatWhere` exists to prevent this. |

## Statechart

```mermaid
stateDiagram-v2
  [*] --> FormOpen
  FormOpen --> Rejected: validation, rate limit, or already signed in
  FormOpen --> AuthCreated: Auth user created
  AuthCreated --> ProvisionFailed: DB write failed
  ProvisionFailed --> OrphanDeleted: login still unclaimed
  ProvisionFailed --> ClaimKept: another request already claimed the login
  AuthCreated --> Enrolled: User, application, enrollment written
  Enrolled --> Sponsored: active sponsorship and seats left
  Enrolled --> UnfundedSeat: cap reached, student still enrolled
  Enrolled --> Unsponsored: no active sponsorship
  Sponsored --> [*]
  UnfundedSeat --> StaffFundingReview
  StaffFundingReview --> [*]
  Unsponsored --> [*]
  Rejected --> [*]
  OrphanDeleted --> [*]
  ClaimKept --> [*]
```

## Where things live

- `app/api/apply/signup/route.ts`, `app/api/apply/signup/route.test.ts`
- `app/api/member/signup/route.ts`
- `lib/partners/sponsorship.ts`
- `lib/member/courseEnrollmentAssignment.ts`
- `lib/db/exactEmailMatch.ts`
- `lib/supabaseCookieOptions.ts`, `middleware.ts`, `lib/auth/server.ts`
- `app/apply`, `app/enroll/[school]/page.tsx`

## Proof

- Drive `/en/apply` with `node scripts/control-app.mjs open apply`.
- Seat-cap and concurrent stamp: `app/api/apply/signup/route.test.ts`. A lock belongs in that transaction, not in a UI screenshot.
- Cookie lifetime: a remembered-session response must keep 7-day `maxAge`.
- Do not treat a 200 signup as proof that the last seat was exclusive.
