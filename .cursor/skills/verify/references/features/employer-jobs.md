# Employer jobs and applicants

How-style intent for posting jobs, member applications, employer status moves, and placement. Gate proof is [employer-sign-in](employer-sign-in.md). This file is the hiring contract.

Evidence is the factory branch at `cursor/software-factory-9c3a` (master `999295fc3`). Draft [PR #3086](https://github.com/workforceap/workforceap-beta/pull/3086) is unmerged.

## Goal

An approved employer posts a job, staff or the employer lifecycle makes it live, a member applies once with consent, and the employer moves that application through a fixed status graph. A hire may create or corroborate the member's placement. A second employer must not overwrite a placement already on file for a different job. Stored links must be http(s).

## Actors

- Employer user bound through `getEmployerForUser`
- Member applying from `/dashboard/jobs`
- Staff who approve employers and jobs
- Counselor or admin who records a verified placement

## How it works

Employer job APIs live under `app/api/employer/jobs`. Create accepts `draft`, `pending`, or `live`. An employer still `pending_approval` may only save drafts. Update can move `draft` → `pending` for review. Reads and writes scope jobs by `employerId`. Lists use `withTenantScope` on the employer's organization.

A member applies at `app/api/(portal)/dashboard/jobs/[id]/apply/route.ts`. The job must be live, visible, and unexpired. `shareProfile` is required. `JobPostingApplication` is unique on `(jobId, studentId)`; a second apply is 409.

Employer applicant lists: `GET /api/employer/jobs/[id]/applicants` confirms the job belongs to this employer, then loads `JobPostingApplication` with `take: 200` and no cursor.

Status writes go through `canTransitionJobApplicationStatus`. Hired is terminal. Rejected may return to pending. A hire calls `notifyAndRecordPlacement` → `recordPlacementFromApplication`. One `PlacementRecord` per member. A hire that does not match the row on file leaves the row and notifies staff (`reported_to_staff`). #3061 and #3059 landed that rule on master.

`JobApplication` (member tracker) is not `JobPostingApplication` (employer posting). Do not mix them.

Several employer and member URL fields still use `z.string().url()`, which accepts `javascript:` and `data:`. Some other routes already use `isHttpOrHttpsUrl`. Draft PR #3086 listed stored-link validation as a finding. Employer job `sourceUrl` on create and update is still `z.string().url()`. Member apply `resumeUrl` is the same.

## Invariants

- Employer A never reads or writes employer B's jobs or applications.
- Tenant scope follows the employer's `organizationId`.
- One application per member per job.
- Status moves only along the allowed graph; illegal moves 409.
- Hired does not silently replace a different employer's placement on file.
- Staff-entered or verified placements stay untouched by employer corroboration.
- Applicant-visible interview location is not `employerNotes`.
- Stored URLs rendered later are http or https only.
- Pending-approval employers cannot publish.

## Failure modes

| Failure | What goes wrong | Evidence |
| --- | --- | --- |
| `javascript:` stored as a job or resume URL | `z.string().url()` accepts it; a later click runs script | `app/api/employer/jobs/route.ts`, `app/api/employer/jobs/[id]/route.ts`, apply `resumeUrl`. Draft PR #3086. |
| Cross-employer applicant read | Missing `employerId` on the job lookup | Applicants GET uses `job.findFirst({ id, employerId })`. Keep that. |
| Applicant list truncated | More than 200 applications, `take: 200`, no page | `app/api/employer/jobs/[id]/applicants/route.ts`. |
| Second employer overwrites placement | Hire updates the one `PlacementRecord` | Master tests `(c2)` `(c3)` in `lib/placement/recordPlacementFromApplication.test.ts`. |
| Hire mismatch silent | Staff never told the reported hire is not the job on file | #3059. Outcome must stay `reported_to_staff`. |
| Illegal status jump | pending → hired | `lib/employer/applicationStatus.ts`. |
| Duplicate apply | Unique constraint missing or ignored | Apply route returns 409 on existing row. |
| Tracker vs posting mixup | Writing `JobApplication` when the employer UI reads `JobPostingApplication` | KB data guide. |

## Statechart

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> PendingReview: employer submits
  PendingReview --> Live: approved and published
  Live --> Applied: member applies with consent
  Applied --> Reviewing
  Applied --> Interview
  Applied --> Rejected
  Reviewing --> Interview
  Reviewing --> Pending
  Reviewing --> Rejected
  Interview --> Offered
  Interview --> Reviewing
  Interview --> Rejected
  Offered --> Hired
  Offered --> Interview
  Offered --> Rejected
  Hired --> PlacementCreated: no placement on file
  Hired --> PlacementCorroborated: same employer already on file
  Hired --> PlacementHeld: different or ended job on file, staff notified
  Rejected --> Pending: employer reopens
  Live --> Filled
  Live --> Closed
  PlacementCreated --> [*]
  PlacementCorroborated --> [*]
  PlacementHeld --> [*]
  Filled --> [*]
  Closed --> [*]
```

## Where things live

- `app/(portal)/employer/jobs/**`, `app/(portal)/employer/applications/**`
- `app/api/employer/jobs/**`, `app/api/employer/applications/**`
- `app/api/(portal)/dashboard/jobs/[id]/apply/route.ts`
- `lib/employer/applicationStatus.ts`, `lib/employer/applicationStatusEffects.ts`
- `lib/placement/recordPlacementFromApplication.ts`
- `lib/validation/safeHttpUrl.ts`

## Proof

- Signed-out `/employer` is a gate, not applicant proof.
- Status graph: unit tests on `canTransitionJobApplicationStatus`.
- Placement: the `(c2)` / `(c3)` tests. A hire screenshot is not enough.
- URL fields: reject `javascript:alert(1)` on the same schema the route uses.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record employer-jobs --out tmp/control-app
```
