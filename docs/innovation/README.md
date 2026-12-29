# Spreadsheet Detective · local learning pilot

A Management Analyst is asked to release a purchase report that already passed an AI check. Find the bad total, test the same skill on new data without hints, and explain the discrepancy to a colleague. The downloaded work sample gives a counselor something to review.

**Decision:** pilot this exercise locally. Keep the learning hub, the assigned IT Support lab workflow, course credit and attendance separate. There are no new routes, jobs, database changes, AI calls, external study connections or paid software requirements. The exercise uses synthetic data; Excel, Copilot and Coursera accounts are unnecessary.

## Run it

With the repository dependencies installed and Node 22, run from the root. Use a new filename outside the checkout; the builder refuses existing files and destinations inside the repo.

```sh
node --import tsx scripts/innovation/build-lab.ts ../spreadsheet-detective.html
npm run test:unit -- --only scripts/innovation/reports.test.cjs --only scripts/innovation/review-sheet.test.cjs
```

Open the resulting HTML file in a browser. It includes the [portal colors and dimensions](../../css/portal-tokens.css) and runs offline. The source template in [scripts/innovation](../../scripts/innovation) is not the built file.

1. Pick a practice dataset before the first attempt. Choose an order (Tab and arrows work), enter the corrected total and check it. Each view has its own CSV. The three practice reports each have a different, paired check.
2. Try a wrong answer. Request up to three increasingly specific hints. The last identifies the row, so count the run as assisted even if the learner then answers correctly. Staff should approve the fixed hints before any member pilot.
3. After correcting the report, take the independent check. It has no hints. The first submitted answer stays on the sheet even when wrong. The exercise gives feedback only after recording that answer. Outside help is self-reported; the browser cannot establish independent mastery.
4. Write a short fictional message for a colleague and download the review HTML. The learner chooses whether to share it. The sheet preserves the practice attempt count, hint level, separate first check, outside-help flag, arithmetic and message. Type feedback and print or save as PDF before closing. The sheet does not self-save. Restart and reload clear the exercise, not downloaded files.
5. Review evidence, uncertainty and next action using the [original counselor rubric](career-conversations.md). The separate conversation pair there is for facilitated follow-up, not another automatic grade.

## The connection to the roadmap

| Existing piece | Pilot use and boundary |
| --- | --- |
| [Program occupation mapping](../../lib/content/programOccupationAlignment.ts) | Management Analysts, O*NET-SOC 13-1111.00. [O*NET OnLine](https://www.onetonline.org/link/summary/13-1111.00) identifies data analysis, spreadsheet software and critical thinking. The proposed local mapping is for curriculum review, not a validated proficiency claim. |
| [Versioned curriculum](../../lib/content/programCurriculumManifest.ts) | Data Visualization and Dashboards with Excel and Cognos is a reference, not a new prerequisite. The builder resolves the pinned demo slug against the real manifest. At audit the external track was pending and assignment disabled. No order-based transfer of progress. |
| [Curriculum Watch](curriculum-watch.md) | The [synthetic provider pin](../../lib/coursera/curriculumWatch/demo.json) links a module to `spreadsheet-detective`, `spreadsheet-validation` and `ai-output-verification`. The demo flags a changed, unavailable course; the exercise remains usable. Real provider rights and stable cursor semantics need separate verification. |
| [Member labs](../../lib/member/labWorkspace.ts) and [skill missions](../../components/portal/SkillMissionPanel.tsx) | Existing lab review is assignment-specific and existing missions have their own completion gates. A downloadable sample neither bypasses those gates nor inserts an official portfolio result. |
| [Exam lifecycle review](credential-lifecycle.md) | Resolve the IT Support wording with the syllabus owner. Keep version checks separate from both earned credentials and the practice activity. |

### O*NET migration checkpoint

The [database page](https://www.onetcenter.org/database.html) provided 31.1 files on December 28. The [current adapter](../../lib/onet/client.ts) calls Web Services v2; its API version does not identify the data release stored for any tenant. The [sync](../../lib/onet/sync.ts) replaces child rows. Do not use a replaceable row ID or a localized skill title as the sole evidence reference.

In the [official CTDL-ASN Essential Skills graph](https://www.onetcenter.org/ctdlasn/graph/ce-07c25f74-9119-11e8-b852-782bcb5df6ac) we verified that **Critical Thinking** is a `ceasn:Competency`, coded `2.A.2.a`, with [stable resource ID](https://www.onetcenter.org/ctdlasn/resources/ce-07c26361-9119-11e8-b852-782bcb5df6ac). During the existing migration, retain resource ID, framework ID, notation, locale, source revision, observation date and the reviewed local mapping version separately. Both local skills may relate to this broader competency; neither is declared equivalent. Preserve the original board occupation classification and record any operational crosswalk separately. Diff new releases against a retained snapshot, flag missing or changed references and require human review before switching. No separate graph service or live migration is needed for this pilot.

## Next decisions

Reuse the existing manifest and counselor review design. The brief's selected 7.5–13 person-days include initial mapping and discovery; the catalog watcher and conversation evaluation add 4–8 days only if both are wholly separate. That gives 11.5–21 days before removing overlap, not a commitment. The local prototype settles part of discovery. First resolve the listing, confirm provider access and have counselors test one pathway. Budget hosted integration separately. Verify Microsoft licensing only if considering the full certificate.

For a consented pilot, measure starts reaching a first check, hinted practice separately from first-answer accuracy, and a later unseen case for retention. Track incorrect approvals, costs and reviewer agreement separately. Do not infer a learning gain or attendance from this run. No telemetry is collected here.
