# Microsoft PMP 11-Course Rollout & Sofía Lemos Transition Runbook

Status: **Phase 1 implemented (public syllabus + J5 quotes + safe hold + read-only B4B validators); Phase 2 gated on Coursera Enterprise validation and additive DB migration.**

Source syllabus: `5-(New) Project_Management_Professional_Certificate_Microsoft_PMP_Focused.pdf`
SHA-256: `403b73db0e85d8e5dbb7126e7be785911b670da3f12c975e1c0f36c51e9afdfe`
Program slug: `project-management-professional-certificate-microsoft`
Total hours / tuition: **160 clock hours / $7,500** (`Microsoft & AI CERTs via Coursera`)

## 1. Exact 11-course sequence & credit overlap

| New # | Old # (`legacy-v1`) | Course Title | Hours | Coursera Slug | Coursera Course ID | Overlap / Action |
| ---: | ---: | --- | ---: | --- | --- | --- |
| 1 | 1 | Project Management Fundamentals | 16 | `project-management-fundamentals-microsoft` | `lgy789C8Ee6SjxKHxThXWw` | Unchanged — credit preserved by slug & ID |
| 2 | 2 | Team Building and Leadership in Project Management | 14 | `team-building-and-leadership-in-project-management` | `ETzWTdC9Ee6SjxKHxThXWw` | Unchanged — credit preserved by slug & ID |
| 3 | 3 | Project Manager Engagement with Stakeholders | 12 | `project-manager-engagement-with-stakeholders` | `YbrDRtC9Ee6SjxKHxThXWw` | Unchanged — credit preserved by slug & ID |
| 4 | 6 | Project Management Principles | 14 | `project-management-principles` | `vuAsldC-Ee6P2wphYfoNOQ` | Reordered (6 → 4) — credit preserved by slug & ID |
| 5 | 9 | Project Management Performance Domains | 14 | `project-management-performance-domains` | `u3rsKNC_Ee6SjxKHxThXWw` | Reordered (9 → 5) — credit preserved by slug & ID |
| 6 | 4 | Process Groups and Processes in Project Management | 15 | `process-groups-and-processes-in-project-management` | `KQ6GstDAEe6P2wphYfoNOQ` | Reordered (4 → 6) — credit preserved by slug & ID |
| 7 | 5 | PMP Formulas | 16 | `pmp-formulas` | `MLjf49C-Ee6SjxKHxThXWw` | Reordered (5 → 7) — credit preserved by slug & ID |
| 8 | — | Agile and Hybrid Approaches in a Project Environment | 13 | `agile-and-hybrid-approaches-in-a-project-environment` | `lg3RTdDAEe6SjxKHxThXWw` | **New** — requires B4B org catalog proof |
| 9 | — | High Performing PMOs | 19 | `high-performing-pmos` | `4nqamY-rEe-QNwr_wLmrww` | **New** — PDF is 19h (not 20h email summary) so sum = 160h |
| 10 | — | Managing Projects with AI | 12 | `managing-projects-with-ai` | `6hIsy9dqEfCkhw6mjDRd4w` | **New** — requires B4B org catalog proof |
| 11 | 10 | PMP Application Process and Practice Exam | 15 | `pmp-application-process-and-practice-exam` | `ByqSENDBEe6SjxKHxThXWw` | Stays last (19h → 15h) — credit preserved by slug & ID |

Retired `legacy-v1` courses (kept in `LEGACY_OPERATIONAL_COURSES` and collection `1cvGr`, never mapped to new courses by array position):
- #7 `PM4R Agile: Agile Mindset in Development Projects` (`pm4r-agile-mindset-in-development-projects`, `NGstiiJNEe-qLxJFbw2Hbw`, 21h)
- #8 `PM4R Agile: 5 Steps for Hybrid Management of Projects` (`pm4r-agile-5-steps-for-hybrid-management-of-projects`, `ocXG5O4OEe6cohJOlykk1Q`, 19h)

## 2. Why Phase 1 holds portal assignment & preserves `legacy-v1`

1. **No silent progress reset or completer loss:** Completion reporting (`lib/reporting/programCompletion.ts`) enforces strict `coursesCompleted === spec.totalCourses`. Swapping `Program.courses` in place would demote every completed 10/10 PMP graduate to 8/11 in funder reports.
2. **Unpinned graduates protected:** `usesStaticCoursesForUnpinnedProgress(program)` in `lib/content/programs.ts` keeps pre-`CourseEnrollment` PMP learners on the frozen 10-course list instead of falling through to stale tenant `Course` DB rows while `curriculumMigrationPending` is `true`.
3. **Enterprise licensing & collection proof required first:** The 3 new courses (`lg3RTdDAEe6SjxKHxThXWw`, `4nqamY-rEe-QNwr_wLmrww`, `6hIsy9dqEfCkhw6mjDRd4w`) are absent from WorkforceAP's last Coursera Enterprise export (`curatedCollections.generated.ts`, collection `1cvGr`) and have no rows in `coursera_curriculum_course_mappings`. Public course IDs alone do not prove B4B org availability or launchability.
4. **Immutable DB invariants:** `course_enrollments.curriculum_version` has both a `CHECK ('legacy-v1', 'catalog-v1', '2026-approved-v2')` constraint and the `course_enrollment_curriculum_version_immutable` `BEFORE UPDATE` trigger (`prisma/migrations/20260830123000_versioned_approved_coursera_curricula/migration.sql`). Historical migrations must never be edited.

## 3. Phase 2 activation gate (new PMP enrollments → 11-course denominator)

Every admin, counselor, partner, employer, member dashboard, and reporting surface already resolves denominators from `CourseEnrollment.curriculumVersion` via `getProgramCoursesForCurriculumVersion()` (`lib/member/curriculumAssignment.ts`) and `VALIDATED_PROGRAM_COMPLETION_SPECS` (`lib/reporting/programCompletion.ts`). Execute these steps in order:

### Step 1 — Validate all 11 courses against WorkforceAP's Coursera B4B catalog (read-only)

```powershell
pnpm coursera:validate-approved-catalog -- --program project-management-professional-certificate-microsoft
```

- Must exit `0` with `exactMappingValid: true` (11/11 `Course` matches, zero missing IDs, zero slug drift).
- If any of the 3 new courses is missing from the org license, send a licensing request to Coursera before proceeding (same workflow as `docs/coursera/missing-course-licensing-packet-2026-08-30.md`).

### Step 2 — Create a new 11-course Coursera Learning Path (do NOT edit `1cvGr` in place)

1. In Coursera Admin UI, create a **new** 11-course Learning Path in exact order #1–#11 above, leaving existing collection `1cvGr` (`vaH4UkrHSKSh-FJKxxik4Q`) intact for `legacy-v1` learners.
2. Validate exact set and order:

```powershell
pnpm coursera:validate-approved-track -- --program project-management-professional-certificate-microsoft --collection <new-collection-id>
```

   (If B4B's programs API does not return inline contents for the collection, capture attended Admin UI evidence of the exact ordered 11-course set.)

### Step 3 — Additive DB migration + manifest registration

1. Create a **new** timestamped Prisma migration (never edit `20260830123000_versioned_approved_coursera_curricula`) that inserts the 11 PMP bindings into `coursera_curriculum_course_mappings` under `curriculum_version = '2026-approved-v2'` using `ON CONFLICT ("coursera_course_id", "canonical_program_slug", "curriculum_version") DO NOTHING`. The existing `CHECK` constraint already allows `'2026-approved-v2'`.
2. Register `project-management-professional-certificate-microsoft` in `lib/content/programCurriculumManifest.ts` (`DEFINITIONS`) under `APPROVED_CURRICULUM_VERSION` (`2026-approved-v2`) with `expectedCourseCount: 11`, `expectedProviderCourseCount: 11`, and `externalTrack: { status: 'validated', collectionId: '<new-collection-id>', assignmentMode: 'canary' }`.
3. Update `config/agent-knowledge/manifest.v1.json`, a new dated validation doc under `docs/coursera/`, `lib/content/programCurriculumManifest.test.ts`, `lib/coursera/approvedCurriculumMigration.test.ts` (verify the new migration's 11 rows separately from the historical 26-row migration), and `scripts/apply-preview-approved-curriculum-schema.cjs`.
4. **Skill Missions parity guardrail:** On `2026-approved-v2`, `resolveSkillMissionsForCurriculum()` (`lib/member/skillMissionCurriculum.ts`) automatically matches the 8 retained PMP Skill Missions by exact `courseTitle` and drops the 2 retired PM4R missions (`pm-course-6`, `pm-course-10`). When adding Skill Missions for the 3 new courses (`Agile and Hybrid Approaches in a Project Environment`, `High Performing PMOs`, `Managing Projects with AI`), add explicit version scoping to `lib/member/skillMissionCurriculum.ts` so the `legacy-v1` fallback does **not** expose those 3 v2-only missions to `legacy-v1` learners.

### Step 4 — Attended transition for Laura Sofía Lemos (zero credit reset for #1–#3)

Because courses #1–#3 have identical `courseSlug` and `courseraCourseId` in both `legacy-v1` and the 11-course curriculum, `reconcileProgramProgress()` automatically preserves 100% of her credit for #1–#3 with **zero edits to `course_progress` or `coursera_course_progress`**.

1. **Preflight (read-only SQL):** Confirm Sofía's `user_id`, `course_enrollments.id`, current `curriculum_version = 'legacy-v1'`, completed rows for #1–#3 (`project-management-fundamentals-microsoft`, `team-building-and-leadership-in-project-management`, `project-manager-engagement-with-stakeholders`), and **zero** completions on either retired PM4R course. Also check whether she has rows in `training_study_plans` or `training_course_work` under `legacy-v1` (those tables are keyed by `curriculum_version`).
2. **Coursera Admin UI:** Enroll Sofía in the new 11-course Learning Path so courses #4–#11 launch cleanly in Coursera Enterprise.
3. **Attended single-learner DB transaction (production DB operator only):**
   ```sql
   BEGIN;
   ALTER TABLE "course_enrollments" DISABLE TRIGGER "course_enrollment_curriculum_version_immutable";
   UPDATE "course_enrollments"
      SET "curriculum_version" = '2026-approved-v2'
    WHERE "id" = '<sofia_enrollment_id>'
      AND "user_id" = '<sofia_user_id>'
      AND "program_slug" = 'project-management-professional-certificate-microsoft'
      AND "curriculum_version" = 'legacy-v1';
   -- Verify exactly 1 row updated before re-enabling trigger and committing.
   ALTER TABLE "course_enrollments" ENABLE TRIGGER "course_enrollment_curriculum_version_immutable";
   COMMIT;
   ```
   *(If Sofía has no `course_enrollments` row yet and only `users.enrolled_program`, insert the row directly with `curriculum_version = '2026-approved-v2'` via an attended operation instead of touching the trigger.)*
4. **Refresh rollup & verify:** Run `refreshMemberProgramProgressRollup(sofiaUserId, 'project-management-professional-certificate-microsoft')` so `member_program_progress` updates from `3/10 (30%)` to `3/11 (27%)`. Confirm that `/admin/members/<sofiaId>`, `/admin/training-progress`, `/admin/students?view=training`, and Sofía's `/dashboard` + `/dashboard/learning` all show **3 of 11 completed (27%)**, #1–#3 completed, and **#4 Project Management Principles** as next.
5. **Audit log:** Record an `AuditLog` entry documenting the attended curriculum-version migration and ED authorization.

### Step 5 — Broad rollout for new PMP enrollments

After canary verification (Sofía or a synthetic canary confirms launch, enrollment, xAPI/B4B progress sync, X/Y rollup, and Skill Missions), set `assignmentMode: 'enabled'` on PMP's manifest entry in `lib/content/programCurriculumManifest.ts`:
- `isApprovedCurriculumReadyForAssignment('project-management-professional-certificate-microsoft')` becomes `true`.
- `curriculumMigrationPending` becomes `false` (re-opening direct WAP training assignments for new PMP enrollments).
- `activeCurriculumVersion('project-management-professional-certificate-microsoft')` returns `'2026-approved-v2'` for all new enrollments (11-course denominator everywhere in admin and member views).
- Unmigrated existing learners remain pinned to `legacy-v1` (10 courses) with zero data loss or completer demotion.
