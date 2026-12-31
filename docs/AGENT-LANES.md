# Agent lanes

File-ownership zones so parallel agents do not edit the same area at once. Merge authority stays in [AGENT-DELIVERY.md](AGENT-DELIVERY.md). This file does not create a second merge owner and does not change GitHub review requirements.

The machine-readable map is [agent-zones.json](agent-zones.json). Tooling may read it. GitHub CODEOWNERS is not installed.

## Roles

Any client can fill these lanes: Hermes, Codex, Claude Code, Cursor, or Grok Build cloud agents. Name the native handle in the handoff. Do not relabel one provider's result as another's.

| Lane | Does | Does not |
| --- | --- | --- |
| Lead orchestrator | Splits the work, assigns one zone per coding engineer, records claims, sequences proof and review | Edit every zone itself, or merge to `master` |
| Coding engineer | Owns one zone, edits only that zone's files, restates intent before a wide change | Touch another engineer's zone, or land the release |
| Reviewer | Independently reviews the current head of the assigned diff | Implement the same change |
| Proof runner | Runs the verify skill, control-app, and the named tests; keeps failing and passing evidence | Change product behavior to make a check pass |

One lead splits work. Each coding engineer owns one zone. Two engineers never hold the same zone at the same time.

## Zones

A zone is a claim boundary, not a security boundary. Shared files (`package.json`, `middleware.ts` when the change is not auth, generated KB output) need an explicit lead assignment.

| Zone id | Owns | Typical paths |
| --- | --- | --- |
| `auth-middleware` | Session, cookies, roles, tenant helpers, request gates | `middleware.ts`, `lib/auth/` except `actAsSubject.ts`, `lib/tenant/`, `lib/supabase/`, `app/api/auth/` |
| `billing-sponsorship` | Sponsored seats, partner funding, billing packets, Stripe employer billing | `lib/partners/sponsorship.ts`, `lib/billing/`, `lib/stripe/`, `app/api/apply/signup/`, `app/api/stripe/`, `app/api/employer/subscribe/` |
| `crons` | Scheduled jobs, cron auth, recap and at-risk senders | `app/api/cron/`, `lib/cron/`, `lib/member/atRiskScoring.ts`, `vercel.json` cron entries |
| `ai-routes` | Member AI tools, act-on-behalf, model providers | `app/api/ai/`, `lib/ai/`, `lib/auth/actAsSubject.ts`, `app/(portal)/dashboard/ai-tools/` |
| `admin-ui` | Staff admin pages and admin APIs | `app/admin/`, `app/api/admin/`, `components/admin/`, `lib/admin/`, `lib/attention/` |
| `member-portal` | Member dashboard and member APIs, excluding AI tools | `app/(portal)/dashboard/` except `ai-tools/`, `app/api/member/`, `lib/member/` except at-risk scoring |
| `employer-portal` | Employer jobs, applicants, employer APIs | `app/(portal)/employer/`, `app/api/employer/`, `lib/employer/`, `lib/jobs/`, `lib/jobApplications/`, `lib/placement/` |
| `prisma-migrations` | Schema and SQL migrations | `prisma/schema.prisma`, `prisma/migrations/` |
| `lint-factory` | Factory checks, agent docs, verify/how skills | `scripts/lint/`, `scripts/factory-check.mjs`, `scripts/control-app.mjs`, `docs/SOFTWARE_FACTORY.md`, `docs/AGENT-LANES.md`, `docs/agent-zones.json`, `.cursor/skills/`, `.claude/skills/`, `rules/ast-grep/`, `AGENTS.md`, `CLAUDE.md` |

Surfaces not listed (counselor, partner, marketing, public apply UI outside signup) stay with the lead until assigned. Apply **signup seat counting** is `billing-sponsorship`. Apply **form UI** is unlisted until the lead names an owner.

High-risk flows and their zones:

| Flow | Intent doc | Primary zone |
| --- | --- | --- |
| Signup and sponsorship seats | `.cursor/skills/verify/references/features/signup-sponsorship.md` | `billing-sponsorship` (auth cookies also `auth-middleware`) |
| At-risk cron | `.cursor/skills/verify/references/features/at-risk-cron.md` | `crons` |
| Weekly recap emails | `.cursor/skills/verify/references/features/weekly-recap.md` | `crons` |
| Employer jobs and applicants | `.cursor/skills/verify/references/features/employer-jobs.md` | `employer-portal` |
| Member AI tools | `.cursor/skills/verify/references/features/member-ai-tools.md` | `ai-routes` |

A change that crosses zones is split, or one engineer holds every touched zone with the others idle.

## Handoff format

Every assignment and every return uses this block:

```text
goal: <one sentence>
zone: <zone id>
files: <paths the engineer may edit>
proof required: <failing check, passing check, control-app flow or cron test>
done criteria: <observable result>
base: <immutable sha>
head: <immutable sha, or "not started">
native handle: <session or task id>
next owner: <lead orchestrator | coding engineer | reviewer | proof runner | merge owner>
```

The delivery contract still requires task, repository, worktree, scope, tests actually run, findings, evidence links, and blockers. This block is the minimum the lead needs to keep zones disjoint.

## Merge authority

[AGENT-DELIVERY.md](AGENT-DELIVERY.md) still names the owners:

- The lead orchestrator is the integrator for the feature branch. The same person may publish.
- The reviewer is independent of implementation.
- Hermes remains the WAP merge coordinator unless an acknowledged handoff names a replacement.
- Builders, including a lead orchestrator who also coded, never create a competing merge owner.
- Child PRs target the feature branch. One release PR targets `master`.
- A worker finishing a patch does not complete delivery.

Lanes decide who may edit which files. They do not decide who merges.

## Claims

Before assigning, the lead fetches the default branch, inspects open PRs, worktrees, and active claims. A running or uncertain native task keeps its zone. Reassign only after terminal evidence or an acknowledged handoff.

Limit active integration work to two coherent feature groups, as the delivery contract already requires.
