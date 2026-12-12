# Coursera module mapping

WorkforceAP sends a "Module complete" email when a learner finishes a module
of a Coursera course. Coursera's xAPI feed reports item completions
(`object.id` ends in `/item/<itemId>`, with the course id in the
`http://coursera.org/xapi/extensions/courseId` extension), not module
completions. We derive module completion from a per-course table of
modules and items:

- `data/coursera/module-map.json`: the table (generated, committed)
- `scripts/coursera/build-module-map.mjs`: the generator
- `lib/coursera/moduleMap.ts`: the typed, validated loader that app code uses

A module counts as complete when the learner has a completion for every
**required** item in it. A course that is not in the map gets no module
emails.

## How the map is built

For every unique `courseId`/`slug` pair in
`lib/content/courseraDiscoveredCatalog.ts`, the generator sends one anonymous
GET to Coursera's public course-materials API:

```
https://www.coursera.org/api/onDemandCourseMaterials.v2/?q=slug&slug=<slug>
  &includes=modules,lessons,items
  &fields=moduleIds,onDemandCourseMaterialModules.v1(name,slug,lessonIds,optional),
          onDemandCourseMaterialLessons.v1(name,itemIds),
          onDemandCourseMaterialItems.v2(name,slug,contentSummary,isLocked,lessonId,moduleId,timeCommitment,isOptional,optional)
  &showLockedItems=true
```

It sends browser-like headers (a Chrome User-Agent, `Accept: application/json`,
and `Referer: https://www.coursera.org/learn/<slug>`), and no credentials. It
makes no more than about 1.7 requests per second. It retries a 429, a 5xx or a
network error up to 3 times, with a 2 s and then a 4 s back-off.

`showLockedItems=true` matters. Without it, Coursera hides locked items from an
anonymous visitor, and those are the graded quizzes and assignments. For
Technical Support Fundamentals, the request without it returned 138 items of
three types (lecture, supplement and ungradedWidget). The request with it
returned 164 items, including the six graded `staffGraded` module challenges.

The generator walks the response in Coursera's order:
`moduleIds` → module `lessonIds` → lesson `itemIds`. Each course row has:

| field | value |
| --- | --- |
| `courseraCourseId` | `elements[0].id` from the response. This is the same id xAPI carries in the courseId extension. |
| `courseSlug`, `courseraSlug` | catalog slug. The catalog uses the Coursera slug as the WAP course slug. |
| `courseName` | catalog name |
| `contentVersion` | sha256 of the JSON list `[[moduleId, [itemId…]], …]`. It changes whenever Coursera adds, removes or reorders modules or items. |
| `modules[].moduleKey` | Coursera module id (for example `T9JmS`) |
| `modules[].order` | 1-based position |
| `modules[].items[].itemId` | Coursera short item id, the same `<id>` as in xAPI `…/item/<id>` |
| `modules[].items[].type` | normalized type (table below) |
| `modules[].items[].courseraType` | raw `contentSummary.typeName`, kept so reviewers can see where each type came from |
| `modules[].items[].required` | see the rule and per-item generator overrides below |

A course goes into `skipped` (with a reason) in either of two cases: the fetch
failed or the response was malformed, or Coursera returned a course id that
differs from the catalog `courseId` for that slug. Mismatched courses are never
mapped, because their item events would carry a different course id.

## Required-item rule

| Coursera `typeName` | `type` | required |
| --- | --- | --- |
| `lecture` | lecture | yes |
| `supplement`, `reading` | reading | yes |
| `exam`, `quiz`, `assessOpenSinglePage`, `gradedAssignment` | quiz | yes |
| `ungradedAssignment`, `practiceQuiz` | practice-quiz | yes |
| `staffGraded` | staff-graded | yes |
| `gradedProgramming`, `programming`, `ungradedProgramming` | programming | yes |
| `peer`, `phasedPeer`, `gradedPeer`, `closedPeer`, `splitPeerReviewItem` | peer | yes |
| `gradedLti`, `gradedLab` | graded-lab | yes |
| `discussionPrompt` | discussion | no |
| `ungradedWidget` | widget | no |
| `ungradedLti`, `ungradedLab`, `workspaceLauncher`, `notebook` | ungraded-lab | no |
| `coach`, `plugin`, `gradedWidget` | plugin | no |
| any other value | other | no |

Every item in a module that Coursera flags `optional: true` is not required.
`requiredItemIds()` also returns `[]` for such a module. No current course has
an optional module. An item is also **not required**, regardless of type, when
`isOptional`, `optional`, or `contentSummary.definition.optional` is boolean
`true`, or its title starts with `[Optional]`, `(Optional)`, or the bare word
`Optional` (case-insensitive, leading whitespace ignored; the word boundary
covers `Optional:`, `Optional -`, `Optional Module Summary` and
`Optional refresher: …`, but not a word such as `Optionality`).
The type table above is otherwise unchanged.

A 2026-12-04 anonymous GET for `ai-for-business-generation-and-prediction`,
requesting `isOptional` and `optional` in `fields`, returned neither field on
any of its 30 items, nor `contentSummary.definition.optional`. In particular,
`qhszr` is `[Optional] The Generative AI Lab Playground` with no optional flag.
The title fallback is therefore needed; flag support also handles payloads
where the provider supplies those booleans.

For manual corrections, edit `REQUIRED_OVERRIDES` in the generator (currently
empty): entries are `["<courseraCourseId>/<itemId>", false]` (or `true`) with an
adjacent evidence/rationale comment. Overrides apply to otherwise unmarked
items; explicit optional items/modules always stay non-required. Regenerate
rather than hand-editing the generated JSON, so corrections survive refresh.

Things to know about this rule:

- In Coursera's anonymous data, `staffGraded` is the graded quiz type. For
  example, "Module 1 challenge: Introduction to IT and Computing" is
  `staffGraded`.
- `ungradedAssignment` is a practice quiz or reflection. It counts as required
  because the design rule says "graded/practice assessments". A learner who
  skips practice quizzes therefore gets the module email late or never. To
  relax this, change `TYPE_RULES.ungradedAssignment` and regenerate.
- 8 modules have no required items: 7 AWS AI Practitioner modules that are made
  only of `ungradedLti` labs, and 1 Power BI module made only of
  `ungradedWidget` items. `requiredItemIds()` returns `[]` for them, and
  callers must not treat an empty set as complete. Those modules simply never
  trigger an email.

## Using the loader

```ts
import { findModuleForItem, getCourseModuleMap, requiredItemIds } from '@/lib/coursera/moduleMap';

const course = getCourseModuleMap(courseraCourseId);   // null → no module emails
const mod = findModuleForItem(courseraCourseId, itemId); // null → item not mapped
const required = mod ? requiredItemIds(mod) : [];       // [] → never emails
```

The loader validates the JSON against a zod schema once. It also rejects
duplicate courses, modules and items within a course, and module `order`
values that are not 1..n. If the file is invalid, the loader logs one error and
behaves as an empty map. A bad regeneration can therefore only suppress module
emails, never send wrong ones.

## How to refresh

```bash
node scripts/coursera/build-module-map.mjs                       # all catalog courses (~2 min)
node scripts/coursera/build-module-map.mjs --only <slug|courseId> --out /tmp/one.json   # spot check
node scripts/test-unit.mjs --only lib/coursera/moduleMap.test.ts
```

Re-run the generator after you add courses to the catalog, or when Coursera
restructures a course (`contentVersion` changes). Check the `skipped` array and
the `stats` block, then commit the JSON. A full run overwrites the whole file;
keep manual corrections in `REQUIRED_OVERRIDES` before regenerating. The
generator exits 0 when at least one course mapped, and exits 1 when none did.

## Coverage (generated 2026-12-04)

| | count |
| --- | --- |
| catalog courses (unique courseId) | 162 |
| courses mapped | 162 |
| courses skipped | 0 |
| modules | 793 |
| items | 11,274 |
| required items | 10,016 |

The optional-item refresh removed 32 explicitly optional-titled items from
required sets (10,051 → 10,019), without changing course, module, or item coverage.
Recognising a leading bare `Optional` word then removed three more (10,019 →
10,016): `v9VtX` "Optional Module Summary", `zX8DT` "Optional Self-Reflection:
Unstructured data" and `BVQjE` "Optional refresher: Alex and the importance of
data ethics".

Seventeen required items still mention "optional" somewhere other than the start
of the title: 13 end in `(Optional)` (for example `DLU0O` "Using Git Commands
from your Desktop (Optional)"), 3 read `Activity: Optional - …` (for example
`bCdzo`), and `YZ0rq` is "About this optional assignment". They stay required.
The rule matches leading markers only; widen it or add `REQUIRED_OVERRIDES`
entries if those should not gate module completion.

Item types seen: lecture 5119, supplement 3022, ungradedAssignment 1132,
staffGraded 705, ungradedWidget 459, ungradedLti 395, coach 242,
discussionPrompt 69, ungradedLab 58, gradedLti 39, phasedPeer 27,
gradedProgramming 4, peer 2, ungradedProgramming 1.

## Worked example: Technical Support Fundamentals

Catalog row: `courseId 7sBiclFIEeetjQ5ppGVTyA`, slug
`technical-support-fundamentals`. The response's `elements[0].id` matches the
catalog id. `contentVersion` is `7623c5a3…b936fe63`.

| order | moduleKey | name | items | required |
| --- | --- | --- | --- | --- |
| 1 | T9JmS | Introduction to IT | 25 | 25 |
| 2 | QnHRr | Hardware | 36 | 34 |
| 3 | p2wJW | Operating System | 34 | 31 |
| 4 | xqkrq | Networking | 19 | 19 |
| 5 | UR65V | Software | 20 | 18 |
| 6 | c6jct | Troubleshooting | 30 | 30 |

Module 1 (`T9JmS`) has 15 lectures, 5 readings, 4 practice items
(`ungradedAssignment`) and 1 graded challenge (`BxEro`, `staffGraded`), and all
25 are required. Its first item is `F3fZT` ("Program Introduction", a lecture),
so an xAPI `completed` statement on `…/item/F3fZT` with courseId
`7sBiclFIEeetjQ5ppGVTyA` resolves to module `T9JmS`. Module 2 has 2
non-required items, an `ungradedLti` lab and an `ungradedWidget`. Module 6 is
the final module. Its completion is announced by the course-completed email,
not by a module email.

## Limitations and residual risk

- The structure is what a logged-out visitor sees, with locked items listed.
  Coursera can serve a different version of a course to an enterprise program
  (for example a newer session or a custom version). In that case a learner's
  item ids may not be in the map. The result is a missed email, never a wrong
  one.
- If Coursera hides a graded item even with `showLockedItems=true`, that item is
  missing from the map. Detection only looks at mapped required items, so a
  missing item makes the email fire early, never late.
- Items whose type is not in the rule table map to `other` and are not
  required. None occur today.
