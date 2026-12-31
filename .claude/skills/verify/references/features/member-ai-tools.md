# Member AI tools

How-style intent for AI Career Tools and the `/api/ai/*` routes. Hub drive notes stay in [ai-tools](ai-tools.md). This file is the authz and subject contract.

Evidence is the factory branch at `cursor/software-factory-9c3a` (master `999295fc3`). Draft [PR #3086](https://github.com/workforceap/workforceap-beta/pull/3086) is unmerged.

## Goal

A signed-in member runs career tools on their own record. A counselor or admin may run a tool on behalf of a member only through the in-office path, with staff MFA when that gate is on. Results save against the subject member. A session alone is not enough: the self-serve actor must be allowed to act as that member, and a non-member session must not use the member self-serve path.

## Actors

- Member on `/dashboard/ai-tools`
- Counselor with an active `CounselorAssignment` to the subject
- Org admin in the subject's organization
- Super admin (cross-tenant by design)
- Model providers (Groq and others). Unconfigured providers return the unavailable response, not a fake result.

## How it works

The hub at `app/(portal)/dashboard/ai-tools/page.tsx` requires `getUser()`. Signed out, the layout sends the visitor to login.

Most generative routes (`cover-letter`, `resume-rewriter`, `gap-analyzer`, and siblings) call `getUser()`, then `resolveActOnBehalf(user.id, subjectMemberId)` in `lib/auth/actAsSubject.ts`.

Self-serve: if `subjectMemberId` is missing or equal to the actor, the helper returns the actor as subject. It loads `fullName` only. It does **not** check that the actor has a member role. Draft PR #3086: member AI tools only check the session; self-serve `resolveActOnBehalf` must require member role.

On-behalf: staff MFA first when enforcement is on, then super admin, org admin in the subject's org, or an assigned counselor. Anyone else gets 403.

Sibling routes such as `skill-mapper`, `export-pdf`, `extract-resume-text`, `extract-resume-skills`, `interview-voice`, `interview/start`, and `job-tailor` check `getUser()` and do not call `resolveActOnBehalf`. Draft PR #3086 named a `denyUnlessMemberAiSelfServe` helper for those siblings; that helper is not on this branch.

Rate limits apply per actor. Results go through `saveAIToolResult` against the resolved subject.

## Invariants

- Signed-out callers get 401. The hub is not public.
- Self-serve subject is the actor, and the actor is a member.
- On-behalf requires staff authority over that member, plus MFA when enforcement is on.
- Org admins cannot act on a member in another organization. Super admin can.
- Counselor access requires an active assignment and an active counselor row.
- A provider failure on MFA is 503, never allow.
- Saved `AIToolResult` rows belong to the subject, with actor metadata when on-behalf.
- Opening the hub does not start a microphone or a model call.
- Unconfigured AI returns the honest unavailable response.

## Failure modes

| Failure | What goes wrong | Evidence |
| --- | --- | --- |
| Session-only self-serve | Employer, partner, or staff session runs member tools as themselves | `resolveActOnBehalf` self-serve branch has no role check. Draft PR #3086. |
| Sibling routes skip subject resolution | Route checks `getUser()` only | `app/api/ai/skill-mapper/route.ts`, `export-pdf`, extract routes, interview routes. Draft PR #3086. |
| Counselor acts without assignment | On-behalf allowed for any counselor | Assignment lookup in `actAsSubject.ts`. Keep the 403. |
| MFA skipped on member AI routes | Middleware staff MFA does not cover `/api/ai/*` | `requireOnBehalfStaffMfa` exists because of that gap. |
| Result saved on the actor during on-behalf | Member history missing; counselor history polluted | Callers must use `onBehalf.subjectUserId`. |
| Cross-tenant org admin | Admin in org A reads member in org B | `isAdminInOrg` check. |
| Hub open treated as tool proof | Screenshot of `/dashboard/ai-tools` with no model call | [ai-tools](ai-tools.md) gotcha. |

## Statechart

```mermaid
stateDiagram-v2
  [*] --> HubRequested
  HubRequested --> LoginGate: no session
  HubRequested --> HubOpen: session present
  HubOpen --> ToolCalled
  ToolCalled --> Unauthorized: no session
  ToolCalled --> SelfServe: no subjectMemberId or subject is actor
  ToolCalled --> OnBehalf: subjectMemberId is another member
  SelfServe --> DeniedRole: actor is not a member
  SelfServe --> RateLimited
  SelfServe --> ProviderDown: AI unconfigured
  SelfServe --> ResultSaved: model returned, row stored on actor
  OnBehalf --> MfaBlocked: enforcement on and MFA missing or unavailable
  OnBehalf --> Forbidden: not super admin, org admin, or assigned counselor
  OnBehalf --> ResultSavedOnSubject: authorized staff run
  LoginGate --> [*]
  DeniedRole --> [*]
  Unauthorized --> [*]
  RateLimited --> [*]
  ProviderDown --> [*]
  ResultSaved --> [*]
  ResultSavedOnSubject --> [*]
  MfaBlocked --> [*]
  Forbidden --> [*]
```

`DeniedRole` is the intended self-serve gate. On this branch the self-serve path still succeeds for any signed-in actor.

## Where things live

- `app/(portal)/dashboard/ai-tools/**`
- `app/api/ai/**`
- `lib/auth/actAsSubject.ts`
- `lib/ai/**`
- `tests/lib/act-on-behalf.spec.ts`

## Proof

- Signed-out `control-app open ai-tools` proves the login gate only.
- Self-serve role: a non-member session must be denied. Today that test fails; that is the bug.
- On-behalf: counselor without assignment is 403; assigned counselor succeeds.
- Do not call a hub screenshot a completed AI-tool proof.
