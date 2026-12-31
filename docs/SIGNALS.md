# Signals

Layer 3 of the software factory. When real work appears, wake **exactly one** agent with the verify skill and the matching flow file. Otherwise stay quiet.

This file is the contract. The in-repo stubs are:

- Map: [`.cursor/signals/map.json`](../.cursor/signals/map.json)
- Brief printer: `node scripts/signals-brief.mjs` (JSON on stdin)
- Disabled workflow: [`.github/workflows/signals-nightly-brief.yml`](../.github/workflows/signals-nightly-brief.yml)

Nothing here changes Slack, Sentry, Linear, Vercel, or GitHub settings. The stubs do not start agents.

The flow names come from the verify map in [`.cursor/skills/verify/references/features/`](../.cursor/skills/verify/references/features/README.md). Extra flows from draft PR #3089 (`proof:smoke`, counselor, employer jobs, and the rest) are in the map; if that file is not on the current tree, the brief falls back to the nearest flow that is present. Zone ids come from draft PR #3090's [AGENT-LANES.md](https://github.com/workforceap/workforceap-beta/blob/cursor/factory-intent-agent-lanes-cbad/docs/AGENT-LANES.md) contract: `auth-middleware`, `billing-sponsorship`, `crons`, `ai-routes`, `admin-ui`, `member-portal`, `employer-portal`, `prisma-migrations`, `lint-factory`. Surfaces that file leaves with the lead (public pages, counselor, partner, leader) use zone `lead`.

## What the woken agent gets

One brief, never a fan-out:

| Field | Value |
| --- | --- |
| Signal payload | Source, ids, routes, transactions, paths, labels. No secrets. |
| Verify skill | `.cursor/skills/verify/SKILL.md` |
| Flow file | One file under `.cursor/skills/verify/references/features/` |
| Zone | One AGENT-LANES zone, or `lead` |
| Proof bar | Failing check, passing check, and a control-app recording or screenshot |

The agent proves the named flow. It does not open a second agent for the same dedupe key.

## Quiet rules

Stay quiet when any of these is true:

- The suite or check **passed on retry**, or Playwright reported the run as flaky.
- The same **dedupe key** was already briefed.
- A nightly workflow was a **manual dispatch**. Only a scheduled failure is work. This matches `nightly-failure-issue.yml`.
- A Sentry payload is not a **new** issue (`created`). Later events, resolved issues, and ignored issues stay quiet.
- A Linear issue is not labeled **bug**, is not labeled for this repo (`workforceap`, `workforceap-beta`, or `repo:workforceap-beta`), or is already closed.
- A CI failure is **not on master**, is a pull-request check, or is not a required master check.
- The payload is not a recognized signal.

A flake that fails once and then passes is not work.

## Signals

### 1. Failing nightly Playwright / portal smoke

| | |
| --- | --- |
| Trigger | Scheduled `Authenticated Portal Smoke` or `Nightly E2E` finishes `failure` or `cancelled`. The existing nightly-failure issue may already be open; that issue is the human record, not a second wake. |
| Dedupe key | `nightly-smoke:<suite>` |
| Flow and zone | Failed route through the map. If the payload has no route: portal smoke → `member-home` / `member-portal`; public E2E → `public-home` / `lead`. |
| Quiet | Pass, pass-on-retry, `workflow_dispatch`, duplicate suite key. |

Playwright CI already retries (`retries: 2`). A pass on retry is flaky, not a failure.

### 2. Failing `proof:smoke` (draft PR #3089)

| | |
| --- | --- |
| Trigger | `npm run proof:smoke` exits non-zero. The command is on draft PR #3089, not on this branch until that PR lands. |
| Dedupe key | `proof-smoke:<sorted failed flow ids>` |
| Flow and zone | First failed flow, or the failed route. Default `member-home` / `member-portal`. |
| Quiet | Exit 0, pass-on-retry, duplicate key. |

`proof:smoke` is not a required CI check.

### 3. New Sentry issue

| | |
| --- | --- |
| Trigger | Sentry issue webhook with `action: created` for an unresolved issue. |
| Dedupe key | `sentry:<issue id>` |
| Flow and zone | Transaction name, then culprit or request URL, through the map. Unmapped issues use `public-home` / `lead`. |
| Quiet | Not `created`, resolved, ignored, duplicate issue id. |

Do not wake on every event in an existing issue.

### 4. Linear bug labeled for the repo

| | |
| --- | --- |
| Trigger | Linear Issue create/update whose labels include a bug label **and** a repo label. |
| Dedupe key | `linear:<identifier>` (for example `linear:WAP-901`) |
| Flow and zone | Routes or paths mentioned in the title or description. Unmapped bugs use `public-home` / `lead`. |
| Quiet | Missing bug label, missing repo label, closed issue, duplicate identifier. |

### 5. Failing required CI check on master

| | |
| --- | --- |
| Trigger | A required check on `master` completes `failure`, `cancelled`, or `timed_out`. The stable required name is `Typecheck & Build`. The map also lists the gate jobs that feed it. |
| Dedupe key | `ci-master:<check name>:<sha>` |
| Flow and zone | Changed paths if the payload has them. Otherwise `lint-factory`, except the database contract, which uses `prisma-migrations`. Default flow `public-home`. |
| Quiet | Pull requests, other branches, non-required checks, success, pass-on-retry, duplicate key for that SHA. |

PR CI stays with the PR author. A red master is factory work.

## Mapping

`map.json` matches, in order: CI check name, route glob, Sentry transaction, then path glob. First match wins. Locale prefixes such as `/en` are stripped before route matching.

```bash
node scripts/signals-brief.mjs < scripts/fixtures/signals/sentry-new-issue.json
node scripts/signals-brief.mjs < scripts/fixtures/signals/linear-repo-bug.json
node scripts/signals-brief.mjs < scripts/fixtures/signals/ci-master-required-failure.json
```

Pass `"seenKeys": ["sentry:555001"]` in the payload to simulate a duplicate.

## Workflow stub

`signals-nightly-brief.yml` is `workflow_dispatch` only. A dispatch copies the sample nightly portal-smoke failure (or the optional payload input), runs the brief printer, and uploads `brief.json`. It installs no app dependencies, reads no secrets, and starts no agent.

## Turn on later

Do these only after the Layer 6 proof bar is routine, and only with an explicit decision. Do not skip the quiet rules.

1. Land draft PR #3089 if `proof:smoke` should be a signal, and draft PR #3090 if `docs/AGENT-LANES.md` should live on the same branch as this map.
2. Keep `signals-nightly-brief.yml` dispatch-only until a person has inspected a few brief artifacts.
3. Add a repository variable only when ready, for example `FACTORY_SIGNALS_WAKE=on`. Do not add it in this PR.
4. After that variable exists, a later change may add `workflow_run` on the nightly smoke workflows, still gated on the variable, still producing a brief artifact first.
5. Point a Sentry issue-created webhook, a Linear bug webhook, and a master required-check failure at a receiver that runs `scripts/signals-brief.mjs` and stores the brief. That receiver stays outside this PR.
6. Wake one agent only when the brief says `"wake": true`. Record the dedupe key before dispatch so a retry cannot start a second agent.
7. Give that agent the verify skill, the named flow file, the zone, and the proof bar. Do not give it Slack, Sentry, Linear, or Vercel write access.
8. Leave GitHub required checks, Sentry alert rules, Linear labels, and Slack channels unchanged until that later decision. This layer does not edit those settings.
