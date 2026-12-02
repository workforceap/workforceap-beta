# WAPAT vs the legacy points score: who uses which

Two different numbers come from the same 35 answers. Never compare them or apply one's threshold to the other.

| Metric | How it is computed | Example (Q1-26 right, Q27-35 wrong) |
| --- | --- | --- |
| WAPAT (Total and 3 sections) | correct / question count | 26/35 = 74.3% |
| Points score (legacy, weighted) | earned points / 98 points, stored as `assessmentScorePct` | 69% |

Math section is Q25-35 (11 items; Q24 belongs to Reading Q11-24). Confirmed by Mike on 2026-11-13.

## Shows WAPAT
Member completion screen and dashboard card, staff email, member email, admin answer sheet (per attempt, when answers are retained), admin attempt history, admin Assessments kit Avg Score (below).

### Admin Assessments kit row (`/admin/assessments`, default view)

The `WAPAT (Skills & Readiness)` row's Avg Score is the mean WAPAT Total, scored on the server from stored answers (`wapatFromAnswers` + `averageWapatTotalPct`). Only members with all 35 answers stored count; partial and older answer-less records are skipped, never counted as 0. A genuine all-wrong attempt counts as 0. When no member qualifies it shows `—`. It never uses the legacy `assessmentScorePct` (before this fix it showed the legacy mean, e.g. 65% from 80/47/69 while the only complete WAPAT total was 74.3%).

## Intentionally unchanged: still the legacy points score (label now says so)
Thresholds, sorting, matching and eligibility are not changed; only visible labels are.

| Consumer | Uses legacy for | Label |
| --- | --- | --- |
| Completion readiness copy (`assessmentConfirmMessage`) | 75 / 50 readiness lines | "Based on your points score of N% (legacy, weighted; not the WAPAT total)" |
| `lib/admin/fitScore.ts`, `lib/ai/matchWeights.ts` | fit score, student/job matching (>=70, >=50) | not displayed as a percent |
| Admin members list, recent signups, assessments table (header, filter, sort, CSV legacy column), interview-ready table | score column and 70/50 colour bands | "Points score % (legacy)" |
| Admin member page stat | stored score | "Points score (legacy)" |
| Admin exports: cohort, members, bulk members | stored score | "Assessment Points Score % (legacy not WAPAT)" |
| Admin member summary facts | stored score | "Assessment points score (legacy, not WAPAT)" |
| Staff job-match reason (`staffAssessmentReason`) | stored score | "Assessment points score N% (legacy, not WAPAT)" |
| Career brief tile (`skillsScore` message, 4 locales) | stored score | "Points score (legacy)" |
| Counselor roster, status, retake, member merge, data export | stored score and attempts | not displayed as a labelled percent / data field unchanged |

## Admin Assessments CSV (`/admin/assessments?ui=legacy`, Export CSV)

Columns: `Name, Email, Phone, Program Interest, WAPAT Total %, Vocabulary %, Reading %, Math %, Points Score % (legacy), Date Completed`.

- WAPAT columns are computed on the server from the member's stored answers (`wapatFromAnswers`); the answer key never reaches the browser.
- A WAPAT cell is blank when any question in its range has no stored answer. It is never `0` for unanswered questions and never falls back to the legacy points score. A fully answered range with no correct answers exports `0`.
- `Points Score % (legacy)` is the stored `assessmentScorePct`, unchanged.

| Row | WAPAT Total % | Vocabulary % | Reading % | Math % | Points Score % (legacy) |
| --- | --- | --- | --- | --- | --- |
| All 35 answered, Q1-26 right | 74.3 | 100 | 100 | 18.2 | 69 |
| Only Q1-20 answered | blank | computed | blank | blank | stored |
| Older record, no stored answers | blank | blank | blank | blank | stored |

Other lists and exports (members, cohort, bulk) still show only the legacy score: older attempts did not keep answers, so WAPAT would be blank for most history.
