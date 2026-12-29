# Curriculum Watch: staff review pilot

This is a local comparison of **normalized catalog metadata**. It never contacts Coursera, changes a mapping or records learner activity. A catalog removal is a review item, not a revocation. No change here can award credit, issue a certificate, alter an enrollment or publish new training.

## Try it

From the repository root, Node 22 with the locked dependencies installed:

```sh
node --import tsx scripts/coursera-curriculum-watch.ts --demo
```

[Four synthetic pages](../../lib/coursera/curriculumWatch/demo.json) model a Data Analytics pathway. The program and course slugs come from the [curriculum manifest](../../lib/content/programCurriculumManifest.ts); all organizations, course IDs, versions, module references and timestamps are illustrative. Nothing asserts that the pending external track is available. Expect **two additions**, **one modification** (a module revision and availability change affecting Spreadsheet Detective and Payment desk) and **one removal** (a chart course missing from the next full catalog). The first full catalog establishes the baseline and surfaces each course for initial review.

For an interruption exercise, split that JSON array into a one-page array and a three-page array. Use a new private local directory outside the repository, dedicated to **one** WAP organization and **one** provider organization.

```sh
node --import tsx scripts/coursera-curriculum-watch.ts --journal ../pilot --input ../first.json
node --import tsx scripts/coursera-curriculum-watch.ts --journal ../pilot --input ../remaining.json
node --import tsx scripts/coursera-curriculum-watch.ts --journal ../pilot
```

Run from the repository root with external paths substituted for the example paths. Exit 2 means the report has a `resume` cursor (initially start 1, no committed watermark). Exit 1 means invalid input or storage failure; fix the source and resume using the same journal. Exit 0 means no page is pending, **not** that all changes have been approved. The report always contains the complete review history; refeeding identical pages does not duplicate it.

## Review and reconciliation contract

- Start with a complete, unfiltered full snapshot. Supply a distinct snapshot ID, a fixed upper watermark and stable total across pages. Use integer millisecond bounds, zero-based contiguous offsets, `next: null` only at the reported total, and unique course IDs. Each record contains the complete ordered module list and comparable course/module revision identifiers. Never turn unavailable module metadata into an empty list.
- For incremental input set `modifiedSinceTimestamp` to the **previous completed** watermark. Each window represents the final state per changed course through the new upper bound. An explicit `{"id":"demo-chart","removed":true}` is a tombstone. Omission is never a deletion in an incremental window. Reconcile periodically with a complete full snapshot to catch silent removals. Never pass a failed, filtered or truncated export as a full catalog; the tool checks declared coverage, not upstream truth.
- Pin approved references by program, course, curriculum version and optional module on page one. Within one program and version, each provider ID maps to one canonical course and vice versa. Multiple modules can share that course. New versions add pins; historical pins stay available. Every changed course brings all its pinned references into review, conservatively including other modules.
- Inspect `unresolvedPins` even when no courses changed. A committed pin can reference a course never seen (`course-missing`), removed (`course-removed`), unavailable (`course-unavailable`), or a missing module (`module-missing`). The demo flags the unavailable spreadsheet course. Pin-only windows refresh these findings without inventing additions or removals; incomplete pages do not affect them.
- Check the before/after metadata and affected lessons, competencies and versions. Record the disposition, reviewer and snapshot ID in the existing staff change process. Verify entitlement and the exact approved track separately before any release. The journal has **no approval or publication command**.
- The journal stores strictly validated pages; a completed page is published via an exclusive local hard link. Use a dedicated local filesystem supporting hard links and one writer. Unknown interrupted temporary files ending in `.tmp` are ignored. Do not edit or prune journal entries. It replays in memory, intended for a small pilot, not a live multi-user queue or tamper-proof audit store.

## Before a provider adapter

[The existing contents client](../../lib/coursera/b4bClient.ts) accepts start and limit; [the cache](../../lib/coursera/programContentsCache.ts) is not a completeness guarantee. [Versioned course mappings](../../lib/coursera/curriculumMapping.ts) govern learner credit independently. This pilot reuses their identity fields and course ID normalization, with no learner queries.

Confirm the organization's [API access](https://dev.coursera.com/get-started) and [content endpoint](https://dev.coursera.com/docs/coursera-for-business-api-product/1/routes/api/businesses.v1/%7BorgId%7D/contents/get), module access, timestamp inclusivity, pagination consistency, rate limits, and metadata retention and reuse rights first. Require a stable window or overlap and deduplicate at the adapter boundary; retry throttled pages without moving the watermark. Treat permission loss, count mismatches and missing module access as incomplete, not removals. Keep raw payloads, restricted content, tokens and personal data out of exports and journals. No live entitlements were tested.
