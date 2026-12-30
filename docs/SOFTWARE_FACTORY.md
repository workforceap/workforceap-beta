# Software factory

This repo is being set up so the wrong change fails a check, copied mistakes get deleted, and a PR is not done without proof. The order follows Lauren Tan's "how to build your own": block first, then clean up, then prove, and add agents last.

Evidence window: the last 300 commits on `master`, from 2026-09-25 through 2026-12-24 (`999295fc3`). 83 of those commits are authored by `cursor[bot]` or `claude[bot]`. 164 are fixes.

## Repeated mistakes

| Mistake | Evidence | What now blocks it |
| --- | --- | --- |
| Auth rollback deletes a login another request already claimed | #2898, #2926, #2945, #2966, #2973, #2982, #2988, #3046 | `scripts/lint/check-auth-delete-and-email-match.mjs` and `rules/ast-grep/no-direct-auth-delete.yml`. New code uses `deleteOrphanAuthUserAfterFailedProvision`. Existing claim-checked call sites are allowlisted so this PR does not change production behavior. |
| Email identity matched with ILIKE / `contains` | #2267, #2320, #2729 | Same lint script and `rules/ast-grep/no-email-contains-identity.yml`. Directory search stays allowlisted. |
| Leftover tenant paths | #2765, #2977, #2979, #2983, and the December pin PRs #2916 #2919 #2925 #2927 #2930 #2931 | Existing tenant ratchet and high-risk route guard stay required. Client modules also cannot runtime-import Prisma or `server-only` (`scripts/lint/check-client-server-boundary.mjs`). |
| Concurrent invite / enrollment restamp | #2923, #2944, #2971, #2994 | Not fully lintable. The enrollment writer ban already forces `upsertEquivalentCourseEnrollment`. The Layer 7 pilot covers a different order-sensitive invariant. |
| Cron pages that stop at the first page | #2998, #3000 | Documented. A general "unbounded take" ban already exists in `eslint.config.mjs`. |
| 500 responses echoing `error.message` | #2977, #2978 | Documented. Many routes still return a controlled `error.message` for 400s, so a blanket ban would be noisy. |

Already enforced before this change, and left in place: direct `memberEvent` and `courseEnrollment` writes, fire-and-forget email and Discord, Prisma `take` at or above 5000, raw Resend sends, member-where spreads.

## Layer 4. The wrong way does not build

`npm run lint` now also runs:

- `oxlint` (`oxc-project/oxc`) with `no-debugger`, `no-eval`, and `no-new-func`. The full correctness category flags hundreds of existing findings, so it stays off until those are cleaned up.
- `dependency-cruiser` on `hooks/`
- `ast-grep scan`
- client/server boundary check
- Auth-delete and email-contains check
- `factory-check`

Each new failure names the helper or equality check to use instead.

## Layer 5. Cleanup

- `knip` was already a CI warning for unused files and a required check for unused dependencies. `npm run deadcode` stays that command.
- `ast-grep` is installed for structural search and the two rules above.
- Deleted in this change, after confirming nothing imports them:
  - `components/admin/SignaturePad.tsx`
  - `components/portal/kit/pages/member/MemberAiToolsCard.tsx`
  - `lib/billing/sendPacket.ts` (the send route already returns 410)
- Left in place because a test still reads the file, or the file is still the documented kit shell: `lib/member/loadProgramCourses.ts`, `components/portal/kit/AppShellSidebar.tsx`, the mobile resume components.
- Comment pruning stayed conservative. Most comments in the touched history explain a tenant, auth, or rollback reason. Those stay.

## Layer 6. Proof

```bash
node scripts/control-app.mjs doctor
node scripts/control-app.mjs map
node scripts/control-app.mjs open member-sign-in --out tmp/control-app
node scripts/control-app.mjs record public-home --out tmp/control-app
```

Local proof on this change: `doctor` got HTTP 200 from `/en/login`. `open member-sign-in` and `open apply` landed on those pages. `open member-home` without a session landed on the login gate and exited 2. `record member-sign-in` wrote a Playwright video. `/en` and `/en/programs` returned 404 on the Next-only server because those pages come from the Astro marketing build.

The flow map lives in `.cursor/skills/verify/references/features/`. The verify skill is in `.cursor/skills/verify/` and `.claude/skills/verify/`. A PR is not done until the failing check, the passing check, and a recording or screenshot are in hand.

`factory-check` is the lightweight CI piece: it confirms the skill, the map, and the driver exist. It does not boot the app. Nightly Playwright workflows stay as they are.

```mermaid
flowchart LR
  visitor[Signed-out visitor] --> home[Public home]
  visitor --> programs[Programs]
  visitor --> apply[Apply]
  visitor --> login[Sign-in]
  login --> member[Member home]
  login --> admin[Staff admin]
  login --> employer[Employer portal]
  member --> tools[AI Career Tools]
  member --> coursera[Coursera learning]
```

## Layer 7. Math, one pilot

Chosen invariant: Coursera learning-hours snapshots. A later smaller reading on the same day must not replace a larger one, input order must not change daily minutes, and a known day must never be negative.

```mermaid
stateDiagram-v2
  [*] --> EmptyDay
  EmptyDay --> Stored: first reading
  Stored --> Stored: later reading keeps the larger total
  Stored --> KnownMinutes: next day total is at least the previous total
  Stored --> UnknownDrop: next day total went down
  KnownMinutes --> [*]
  UnknownDrop --> [*]
```

- Property test: `lib/coursera/learningHoursDaily.property.test.ts` (fast-check, every generated order).
- TLA+ model: `docs/formal/coursera-learning-hours/LearningHours.tla`. TLC 2.19 checked 21 distinct states and found no invariant violation. Run `node scripts/run-learning-hours-tlc.mjs` when `tla2tools.jar` is available. TLC is not a required CI check. The required check is the property test.
- Later options, not added now: Bombadil for UI clicking, Lean 4 for a machine-checked proof.

## Layer 7. Math, round 2

A local pressure test found concurrency bugs that the round-1 snapshot pilot did not cover. Round 2 models those invariants. Application logic is unchanged on this branch. The lock, unique-index, claim-then-send, and skip-bad-row versions live in draft PR #3086 (`cursor/pressure-test-fixes-2dac`).

Required CI check: `lib/formal/layer7Round2.property.test.ts`. TLC is local: `node scripts/run-layer7-round2-tlc.mjs`.

| Invariant | Current code | TLC current | #3086 model | TLC fixed |
| --- | --- | --- | --- | --- |
| Sponsored seat cap: concurrent signups never stamp more seats than `sponsorshipSeatCap` | Counterexample. Two signups both count `used = 0` with cap 1, then both stamp, `used = 2`. | 12 distinct states, `NeverOverCap` violated | Holds with `SELECT … FOR UPDATE` on the partner row | 32 distinct states, no violation |
| At-risk alerts: at most one open/acknowledged alert per member | Counterexample. Two cron runs both `findFirst` miss, both `create`. No unique index today. | 12 distinct states, `AtMostOneOpen` violated | Holds with the partial unique index and P2002 retry | 8 distinct states, no violation |
| Weekly recap: at most one recap send per member per week | Counterexample. Two runs both see `emailedAt` null, both send. A retry after send-before-mark also sends twice. The row itself is already unique on `(userId, weekStartDate)`. | 13 distinct states, `AtMostOneSend` violated | Holds when `emailedAt` is claimed before send | 20 distinct states, no violation |
| Nightly hours snapshot: one bad row never blocks valid rows | Counterexample. One `numeric(8,2)` overflow fails the whole INSERT, so valid rows in that batch are not written. | 2 distinct states, `ValidRowsWritten` violated | Holds when out-of-range hours are skipped before the INSERT | 2 distinct states, no violation |

Seat-cap counterexample trace (current check-then-act, cap 1, two signups):

1. Signup A counts `used = 0`.
2. Signup B counts `used = 0`.
3. Signup A stamps, `used = 1`.
4. Signup B stamps, `used = 2`. Cap exceeded.

### Lean 4 later

Worth a Lean 4 proof:

- **Sponsored seat cap, lock version.** The invariant is `stamped <= cap` for any number of concurrent claims. TLC only checked three signups and cap 1. A machine-checked mutex proof would cover unbounded N.
- **At-risk one open alert, unique-index version.** Same shape: unbounded concurrent creates, one winner. Worth proving after #3086 lands, not against the current find-then-create code.

Not worth Lean 4 now:

- **Weekly recap send.** The interesting bugs are crash windows, provider retries, and the `emailedAt` claim. Those belong in a model checker and cron tests. A Lean proof of at-most-once delivery would still assume the mailer and the claim SQL.
- **Nightly hours skip-bad-row.** This is a batch filter, not a deep concurrency invariant. The property test already covers generated rows. Lean would restate "filter then write."
- **Round-1 learning-hours max-on-a-day.** Already covered by fast-check and a 21-state TLC model. Lean is optional polish, not the next gap.

## The 20 repos

| Repo | Status | Where it landed |
| --- | --- | --- |
| cursor/plugins (pstack) | vendored | `.cursor/skills/` and `.claude/skills/`: poteto-mode, correct, architect, statechart, no-comments, swarm, create-verification-skill, create-formal-verification-skill. MIT, Lauren Tan. |
| poteto/how | vendored | `.cursor/skills/how`, `.claude/skills/how` |
| mermaid-js/mermaid | used | Statecharts in this file. No new Mermaid dependency; the diagrams are Markdown. |
| poteto/noodle | vendored in part | `ast-grep` skill from noodle. The Go orchestrator is not installed. |
| poteto/brainmaxxing | vendored in part | `brain/`, plus `brain` and `reflect` skills |
| anthropics/claude-code | documented-only | Runs outside the repo. Agents using Claude Code read `CLAUDE.md`. |
| openai/codex | documented-only | Runs outside the repo. Same `AGENTS.md` rules apply. |
| korotovsky/slack-mcp-server | documented-only | Signals stay outside the repo. A later layer can wake an agent from Slack; this PR does not add that server. |
| linear/linear | documented-only | Issue tracking stays outside the repo. |
| react/react | documented-only | Already a dependency. Not re-vendored. |
| oxc-project/oxc | used | `oxlint` in `npm run lint` |
| sverweij/dependency-cruiser | used | `.dependency-cruiser.cjs` |
| ast-grep/ast-grep | used | `@ast-grep/cli`, `sgconfig.yml`, `rules/ast-grep/` |
| webpro-nl/knip | used | Already present; `npm run deadcode` |
| poteto/verification-skill-example | documented-only | No license file, so the example was not copied. The verify skill follows its public shape. |
| microsoft/playwright | used | Already present. `scripts/control-app.mjs` drives it. |
| ChromeDevTools/chrome-devtools-mcp | used | `.cursor/mcp.json` |
| antithesishq/bombadil | documented-only | Later option for random UI clicking. |
| tlaplus/tlaplus | used | Spec checked in. TLC runs locally when the jar is present. |
| leanprover/lean4 | documented-only | Later option. Not installed. |

## Layers 1-3, later

1. **Intent.** Before a wide change, restate the goal with the `how` skill and, when the flow has states, draw it before building.
2. **Agents.** One lead splits work. Engineer agents do not all edit the same files. `docs/AGENT-DELIVERY.md` already owns merge authority.
3. **Signals.** Slack, Linear, and alerts should wake an agent only when there is work. That wiring stays outside this repo for now.

## Event-triggered automation, later

A failing nightly portal smoke, a new Sentry issue, or a Linear bug can start an agent with the verify skill and the matching flow file. Do not add that trigger until the proof bar above is routine.
