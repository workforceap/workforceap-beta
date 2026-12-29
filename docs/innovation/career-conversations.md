# Career Conversations: explain a spreadsheet discrepancy

**Decision, December 28, 2026: write an original text exercise.** A colleague wants to publish a suspect report. The learner must explain the discrepancy and agree on a next step. Use two comparable cases and a human review sheet. Leave Cornell's software, assessment content, recording pipeline and reviewer platform out of the pilot.

This is a design review and a paper exercise. No Cornell code ran, no study systems or participant records were accessed, and no member feature or retention service was activated.

## What the source review establishes

| Public sources, pinned to the revisions inspected | Decision for WorkforceAP |
| --- | --- |
| [Relational Fluency, lines 3–9](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency/blob/c1f890b72df99b80cec8fb875e8bc55d6dfe4f77/README.md#L3-L9) describes voice sessions, paired forms and specific moments to observe. Its [MIT terms](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency/blob/c1f890b72df99b80cec8fb875e8bc55d6dfe4f77/LICENSE#L1-L13) require the notice for copied software. [Exclusions, lines 139–146](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency/blob/c1f890b72df99b80cec8fb875e8bc55d6dfe4f77/README.md#L139-L146) include ESCI items wherever embedded, Cornell's name and mark, and separately licensed third-party files. | Adopt the idea of parallel prompts. Do not import item keys, character scripts, test fixtures, assets or branding. A public repository does not grant blanket content rights. |
| [Recording and manual deletion, lines 57–64](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency/blob/c1f890b72df99b80cec8fb875e8bc55d6dfe4f77/README.md#L57-L64) and the [local webcam warning, line 109](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency/blob/c1f890b72df99b80cec8fb875e8bc55d6dfe4f77/README.md#L109) describe real study storage, even for local webcam tests. The [architecture note, lines 34–46](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency/blob/c1f890b72df99b80cec8fb875e8bc55d6dfe4f77/docs/architecture.md#L34-L46) differs from the README on where non-video records persist. | No fork or test deployment. Both sources describe webcam uploads; actual infrastructure and record deletion were not verified. |
| [Rater design, lines 3–14](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency-rater/blob/1211501e2515bc1e6d7bd020a4a5a9d4f34a6b99/README.md#L3-L14) uses blind review, two ratings and examples supporting scores. [Storage, lines 27–32](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency-rater/blob/1211501e2515bc1e6d7bd020a4a5a9d4f34a6b99/README.md#L27-L32) describes reading study records and separate, manually deleted rating records. The [repository tree](https://github.com/Cornell-AI-Ready-Workforce/relational-fluency-rater/tree/1211501e2515bc1e6d7bd020a4a5a9d4f34a6b99) contains an Inter font license but no project license was identified. | Ask counselors to cite observable evidence. Treat the reviewer code as unavailable for reuse absent a separate grant. Do not transplant personal-link authentication, recordings or research exports. |
| The [earlier assessment platform, lines 56–63](https://github.com/Cornell-AI-Ready-Workforce/AI-Ready-Workforce/blob/25caf1d764b8999597c0367ea4c8944b7494a4c9/README.md#L56-L63) freezes source material with a task, reviewer key and rubric. [Sample bundles, lines 1–7](https://github.com/Cornell-AI-Ready-Workforce/sample-assessments/blob/8e06815217844a336f17a122ff5d4d4daa620bd4/README.md#L1-L7) separate synthetic inputs from scoring. | Version the task, source rows and review criteria together. These related repositories do not confer rights to the rater or ESCI. |

## Try the pair with a counselor

**Draft CC-analytics-1, original synthetic material.** The [management analyst alignment](../../lib/content/programOccupationAlignment.ts#L23-L33) uses O*NET-SOC 13-1111.00. Practice explaining a finding before someone publishes a dashboard. The [Excel and Cognos course](../../lib/content/programCurriculumManifest.ts#L195-L220) is a reference point; the external track is pending and assignment disabled. No course access or paid software is needed.

Give the learner **one** prompt at a time. Ask for a two-sentence message to a colleague, then give the follow-up and ask for one reply. Use fictional details only. The counselor can type the prompts or provide them as plain text.

- **A · Guided.** “I need to send purchasing totals in five minutes. Row P18 lists 6 cartons at $18 each and a total of $128. The report passed its automated check. Can I send it?” Follow-up: “Could the difference be freight?” If requested after an attempt, offer: “What can you prove from the cells, and which document would settle the rest?” Mark any help.
- **B · Independent retry.** “The dashboard goes to our lead at noon. Row R37 lists 7 kits at $16 each and a total of $132. The report passed its automated check. Can I publish?” Follow-up: “Could that be a rush fee?” Withhold hints, the prior response and the key during this attempt. Record outside help as assisted.

**Counselor key, after the response:** A gives $108; B gives $112. Each displayed amount is $20 above the product. A possible surcharge is unverified. Check the itemized invoice before correcting or publishing the affected total. The forms are designed to be comparable; neither equivalence nor independent mastery has been established.

| Draft human rubric v1 | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Explain the finding | Affirms the total or gives wrong arithmetic | Flags a discrepancy without quantifying it | Identifies the row, correct calculation and $20 difference |
| Handle uncertainty | Blames a person or asserts a fee as fact | Acknowledges uncertainty without checking it | Responds respectfully and names evidence that would confirm a fee |
| Agree on action | Releases the suspect total | Asks for a check without an owner or timing | Holds that total, names who checks and when they will report back |

Record form, rubric version, assistance, one score and observed phrase per criterion, and one suggested revision. Return the sheet to the learner. No auto-pass, competency award, verified attendance, course completion, portfolio publication or inference about personality. Keep attempts distinct; a delayed check needs a fresh case.

## Before any portal integration

At WorkforceAP base `999295fc3`, [lab eligibility](../../lib/member/labWorkspace.ts#L40-L52) is specific to IT Support. Reuse the [staff scope checks](../../lib/member/labWorkspace.ts#L178-L194) and [rubric feedback pattern](../../components/portal/counselor/LabEvidenceReview.tsx#L33-L42) as design references. The [lab decision rule](../../lib/member/labWorkspace.ts#L237-L251) requires all twos for “reviewed”; a formative conversation needs feedback at any score. [Interview history](../../app/api/interview/history/route.ts#L157-L178) saves responses and updates coach memory. Do not send this exercise there.

**Proposed release checks, not test results:**

1. Complete both forms with keyboard and screen reader, including the follow-up and retry. Deny media permissions. Verify no camera, microphone, recording API, provider request or study connection during the exercise. Future voice recording needs separate opt-in before capture, revocation, and equivalent text access if declined.
2. Use synthetic text markers. Before sharing, verify reset and refresh clear responses and markers never reach storage, logs, analytics or network. A deliberate download creates a learner-controlled copy; explain that a reset cannot delete it. No automatic sharing.
3. For a future hosted review only, preview the exact excerpt, recipient, purpose and expiry. Cancel must write nothing. On explicit submission store only the agreed excerpt, version, assistance and review details under the member's organization. Test same-tenant peer, unassigned counselor, reassigned counselor, other tenant and self-review denials on read and write; only the intended member and authorized reviewer see their respective views.
4. Proposed retention, subject to policy approval: expire hosted submissions and feedback 30 days after submission, or on withdrawal if earlier. Test access denial at the boundary with a controlled clock, purge within 24 hours, idempotent cleanup and failed-job retry. Verify restored backups respect deletions before reopening access. No hosted release without an approved backup schedule.
5. Confirm feedback is readable at every score, no prior attempts leak into the retry, and course progress, practice time, assisted and independent work, attendance and credentials remain separate. Require curriculum staff to approve the prompts and rubric before member use.

**Separate engineering estimate: 6–10 person-days** for a hosted, text-only pilot after review: 1–2 for accessible cases and retry, 2–3 for scoped consent, retention and deletion, 1–2 for counselor feedback, 2–3 for isolation, accessibility and lifecycle tests. Assumes the current identity and counselor-assignment infrastructure. Excludes licensing negotiations, voice, AI grading, production rollout and validation of learning outcomes.
