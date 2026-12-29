# Spreadsheet Detective · local learning pilot

A Management Analyst is asked to release a purchase report that already passed an AI check. Find the bad total, test the same skill on new data without hints, and explain the discrepancy to a colleague. The downloaded work sample gives a counselor something to review.

**Decision:** pilot this exercise locally. Keep the learning hub, the assigned IT Support lab workflow, course credit and attendance separate. There are no new routes, jobs, database changes, AI calls, external study connections or paid software requirements. The exercise uses synthetic data; Excel, Copilot and Coursera accounts are unnecessary.

## Build and try both editions

From the repository root with Node 22 and the locked development dependencies installed, run:

```sh
node --import tsx scripts/innovation/build-kit.ts ../analyst-pilot
```

Use a **new directory outside the checkout**. Extract the ZIP files to different folders. Nothing needs to be served or uploaded.

- **Learner:** open `Start here.html`. The [kit builder](../../scripts/innovation/build-kit.ts) includes only the learner guide, Spreadsheet Detective, Payment desk and an optional three-tab XLSX workbook. Transfer spreadsheet decisions to Payment desk by hand. The workbook totals the choices, not the answer key.
- **Staff:** open `Staff start.html`. Use the printable 40-minute facilitator guide, answer keys, fictional review files, comparison, curriculum desk and anonymous group worksheet. The two ZIPs use explicit file lists. They never pick up files from previous sessions.
- **Two-minute demonstration:** open Payment desk in the staff folder, choose **Open review file**, select `independent-feedback.json` and continue. Enter $907.00 and check corrections. The amount is right, but I05 and I07 are reversed. Release I05 and hold I07 as a duplicate. Check again, name the owner and deadline in a new memo, and preview the file. The sample must retain 5/7 on the first pass and identify both corrections. The comments and original messages stay private.

For the independent check and follow-up, comparison uses the first decisions only. Even a fully corrected sample is post-feedback practice; it does not establish mastery. The file format is unchanged: the original review file can be opened in this build. A new draft correction is not saved back into a private review file. Download the separate work sample before leaving.

## Build just one activity

With the repository dependencies installed and Node 22, run from the root. Use a new filename outside the checkout; the builder refuses existing files and destinations inside the repo.

```sh
node --import tsx scripts/innovation/build-lab.ts ../spreadsheet-detective.html
node --import tsx scripts/innovation/build-lab.ts ../payment-desk.html --fieldwork
node --import tsx scripts/innovation/build-lab.ts ../compare-attempts.html --compare
npm run test:unit -- --only scripts/innovation/reports.test.cjs --only scripts/innovation/review-sheet.test.cjs
npm run test:unit -- --only scripts/innovation/fieldwork/cases.test.cjs --only scripts/innovation/fieldwork/evidence.test.cjs --only scripts/innovation/fieldwork/portfolio.test.cjs --only scripts/innovation/fieldwork/comparison.test.cjs
npm run test:unit -- --only scripts/innovation/build-kit.test.ts --only scripts/innovation/kit/workbook.test.ts --only scripts/innovation/fieldwork/repair.test.cjs
```

Open the resulting HTML file in a browser. It includes the [portal colors and dimensions](../../css/portal-tokens.css) and runs offline. The source template in [scripts/innovation](../../scripts/innovation) is not the built file.

1. Pick a practice dataset before the first attempt. Choose an order (Tab and arrows work), enter the corrected total and check it. Each view has its own CSV. The three practice reports each have a different, paired check.
2. Try a wrong answer. Request up to three increasingly specific hints. The last identifies the row, so count the run as assisted even if the learner then answers correctly. Staff should approve the fixed hints before any member pilot.
3. After correcting the report, take the independent check. It has no hints. The first submitted answer stays on the sheet even when wrong. The exercise gives feedback only after recording that answer. Outside help is self-reported; the browser cannot establish independent mastery.
4. Write a short fictional message for a colleague and download the review HTML. The learner chooses whether to share it. The sheet preserves the practice attempt count, hint level, separate first check, outside-help flag, arithmetic and message. Type feedback and print or save as PDF before closing. The sheet does not self-save. Restart and reload clear the exercise, not downloaded files.
5. Review evidence, uncertainty and next action using the [original counselor rubric](career-conversations.md). The separate conversation pair there is for facilitated follow-up, not another automatic grade.

## Payment desk · fieldwork after the warm-up

1. In Payment desk, compare seven invoices with five purchase orders. Use the supplied register and policy, or download the two CSV files. Preserve intake order. Practice unlocks three optional hints after the first saved decision. The independent check and follow-up use new data and have no hints.
2. Save one decision per invoice, enter the proposed release amount, and report outside help. Lock the decisions. Brief finance and respond to the manager’s new information before seeing any answers. The case script is fixed, not a live chat. First decisions and amount are scored separately; even a correct amount can hide a duplicate payment.
3. Download a private review JSON. In a fresh copy of Payment desk choose **Open review file** and confirm. Read the evidence, rate the calculation, uncertainty and next action using the three descriptions for each, and give specific feedback. Finish the review and download the feedback JSON or print the private review. A shared device also works. The file contains original text and decisions; it is neither encrypted nor authenticated. Use fictional details only.
4. The learner opens the feedback file in Payment desk, repairs any missed decisions, enters the release total again and revises the memo. The learner can check the corrections before writing. Preview and export validate the revised entries against the source case. The separate printable HTML sample shows reconciled figures, first-pass errors, revised text and assistance. Private messages, feedback and ratings are excluded. Check the revised text itself before sharing. Reload or start over to clear the session; remove files and printouts separately.
5. For a later conversation, ask permission and open **Compare attempts**. Choose either the review or feedback JSON for each case in one selection. Confirm they are the same learner’s files. A fresh selection clears the prior report. A missing or assisted check withholds the difference. Practice never contributes. This is a comparison of first decisions, not a normalized test or evidence of retention. Files cannot establish the participant, date, authorship or time between cases.

The [cases](../../scripts/innovation/fieldwork/cases.js), [review format and rubric](../../scripts/innovation/fieldwork/evidence.js) and policy are a single v1 set. Treat them as frozen for any distributed copy. Bump the file version and keep the old build for earlier work before changing the meaning of a case, rule or rating. Import rejects unsupported versions and fields, unknown rows and invalid choices. Reconciliation is recomputed from the bundled register. No file is proof of a human’s identity or authorization. The answer key is inspectable in an offline build; reserve this for practice.

## The connection to the roadmap

| Existing piece | Pilot use and boundary |
| --- | --- |
| [Program occupation mapping](../../lib/content/programOccupationAlignment.ts) | Management Analysts, O*NET-SOC 13-1111.00. [O*NET OnLine](https://www.onetonline.org/link/summary/13-1111.00) identifies data analysis, spreadsheet software and critical thinking. The proposed local mapping is for curriculum review, not a validated proficiency claim. |
| [Versioned curriculum](../../lib/content/programCurriculumManifest.ts) | Data Visualization and Dashboards with Excel and Cognos is a reference, not a new prerequisite. The builder resolves the pinned demo slug against the real manifest. At audit the external track was pending and assignment disabled. No order-based transfer of progress. |
| [Curriculum Watch](curriculum-watch.md) | The [synthetic provider pin](../../lib/coursera/curriculumWatch/demo.json) links a module to `spreadsheet-detective` and `payment-desk`. Staff see both activities and four proposed competencies when the module changes. An unavailable course leaves the exercises usable. Real provider rights and stable cursor semantics need separate verification. |
| [Member labs](../../lib/member/labWorkspace.ts) and [skill missions](../../components/portal/SkillMissionPanel.tsx) | Existing lab review is assignment-specific and existing missions have their own completion gates. A downloadable sample neither bypasses those gates nor inserts an official portfolio result. |
| [Exam lifecycle review](credential-lifecycle.md) | Resolve the IT Support wording with the syllabus owner. Keep version checks separate from both earned credentials and the practice activity. |

### O*NET migration checkpoint

The [database page](https://www.onetcenter.org/database.html) provided 31.1 files on December 28. The [current adapter](../../lib/onet/client.ts) calls Web Services v2; its API version does not identify the data release stored for any tenant. The [sync](../../lib/onet/sync.ts) replaces child rows. Do not use a replaceable row ID or a localized skill title as the sole evidence reference.

In the [official CTDL-ASN Essential Skills graph](https://www.onetcenter.org/ctdlasn/graph/ce-07c25f74-9119-11e8-b852-782bcb5df6ac) we verified that **Critical Thinking** is a `ceasn:Competency`, coded `2.A.2.a`, with [stable resource ID](https://www.onetcenter.org/ctdlasn/resources/ce-07c26361-9119-11e8-b852-782bcb5df6ac). During the existing migration, retain resource ID, framework ID, notation, locale, source revision, observation date and the reviewed local mapping version separately. Both local skills may relate to this broader competency; neither is declared equivalent. Preserve the original board occupation classification and record any operational crosswalk separately. Diff new releases against a retained snapshot, flag missing or changed references and require human review before switching. No separate graph service or live migration is needed for this pilot.

## Next decisions

Reuse the existing manifest and counselor review design. The brief's selected 7.5–13 person-days include initial mapping and discovery; the catalog watcher and conversation evaluation add 4–8 days only if both are wholly separate. That gives 11.5–21 days before removing overlap, not a commitment. The local prototype settles part of discovery. First resolve the listing, confirm provider access and have counselors test one pathway. Budget hosted integration separately. Verify Microsoft licensing only if considering the full certificate.

For a consented pilot, measure starts reaching a first check, hinted practice separately from first-answer accuracy, and a later unseen case for retention. Track incorrect approvals, costs and reviewer agreement separately. Do not infer a learning gain or attendance from this run. No telemetry is collected here.
