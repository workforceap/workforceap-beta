# Data model and ownership

The [complete schema catalog](generated/models.md) and [field/relationship JSON](generated/models.json) cover every declared Prisma model and enum. The schema is only one layer: migration SQL contains policies, indexes and triggers that `db:push` does not reproduce, while actual deployed state requires an environment-specific inspection.

## Core entity map

```mermaid
erDiagram
  Organization ||--o{ User : contains
  User ||--o| Profile : has
  User ||--o{ Application : submits
  User ||--o{ CourseEnrollment : assigned
  Organization ||--o{ CourseEnrollment : scopes
  User ||--o{ JobApplication : tracks
  User ||--o{ JobPostingApplication : applies
  Organization ||--o{ Employer : scopes
  Employer ||--o{ Job : publishes
  Job ||--o{ JobPostingApplication : receives
  Organization ||--o{ Partner : scopes
  Partner ||--o{ PartnerReferral : refers
  User ||--o{ PartnerReferral : linked
  User ||--o| PlacementRecord : placed
  PlacementRecord ||--o{ PlacementSurvey : followed
  User ||--o{ Notification : receives
```

This overview shows selected declared relationships. Use the [complete Mermaid relationship artifact](generated/database-relations.mmd) for all models and inverse fields. Application policy may be stricter than the schema's optional/cardinality declarations.

## Names that are easy to confuse

| Concept | Actual source or records | What to check before changing it |
| --- | --- | --- |
| Enrollment agreement vs signed billing | `EnrollmentAgreementSubmission`, `EnrollmentAgreementOperationLock`; [agreement runbook](../ENROLLMENT-AGREEMENTS.md) | Private per-member PDF revisions and staff review, not J5/J6 signatures, funding approval or training activation. Upload/erasure share a persistent fence. Do not extract sensitive agreement fields into AI or the KB. |
| Identity vs application user | Supabase Auth identity; Prisma `User`, `Profile`, `Role`, `UserRole` | A provider identity and domain rows can be temporarily inconsistent. Follow provisioning/recovery and soft-deletion checks in [auth](../../lib/auth/server.ts) and [ensureAppUser](../../lib/member/ensureAppUser.ts). Admin GDPR hard-delete ([erase route](../../app/api/admin/members/[id]/erase/route.ts)) removes Auth before the application row so a leftover login cannot recreate the member; `Subgroup.leader` / `createdBy` and `TrainingBillingPacket.signedBy` are `ON DELETE RESTRICT`, so that path refuses (409) before storage or Auth until those roles are reassigned. Anonymize (enrolled members) updates the row in place and does not hit those FKs. |
| Organization vs partner/employer | `Organization` is the tenant; `Partner` and `Employer` belong to it | A partner/employer identifier is not a substitute for verified actor organization. |
| Subgroup leader vs member detail | `SubgroupLeader`, `MemberSubgroup`; [subgroup member API](../../app/api/subgroup/members/route.ts) | Assigned leaders receive program progress and a limited placement summary. The member API does not return phone or salary; the dashboard reads only placement existence for its count. |
| Admissions application | `Application`, eligibility/screening models | This is entry into Workforce AP; it is not a job application. |
| Personal job tracker | `JobApplication` | Member-entered company/role/status, optionally linked to a curated job. |
| Application to a posted job | `JobPostingApplication`, `ApplicationMessage` | Employer-facing application and conversation; scope both sides of the relationship. |
| Job catalogs and matches | `Job`, `WapJob`, `SavedJob`, `AIJobMatch` | Do not assume similarly named catalogs or cached AI matches share the same visibility rules. |
| Program definitions | [code program catalog](../../lib/content/programs.ts), tenant/partner program-catalog rows | There is no Prisma `Program` model at this baseline. Definitions and allowed assignment/visibility are separate. |
| Enrollment and curriculum version | `CourseEnrollment`; [curriculum assignment](../../lib/member/curriculumAssignment.ts) | Preserve organization, program slug, curriculum version, primary selection, funding and provenance. `User.enrolledProgram` is a redundant pointer, not the assignment model; some recap/staff paths still read it. B4B sync will not overwrite a non-null mismatch and never clears or moves an existing primary `CourseEnrollment`. See [replacement order](architecture.md#what-is-redundant-breaking-or-due-for-replacement). |
| Training evidence vs projection | `XapiStatement`, Coursera mapping/progress records, `CourseProgress`, `MemberProgramProgress` | Inbound evidence, identity resolution and displayed normalized progress are different stages. Replay must preserve idempotency and delivery accounting. The member dashboard home reads these live tables (plus `MemberPoints` / `UserCertification`), not the legacy `User.coursesCompleted` JSON. `prisma/seed-demo.ts` now writes both. |
| Study work and labs | `TrainingStudyPlan`, `TrainingCourseWork`, `MemberLabDraft`, `MemberLabSubmission`, `MemberLabReview` | Distinguish learner work, submission and staff review; inspect authorization and storage references. |
| Placement vs outcome reporting | `PlacementRecord`, `PlacedOutcome`, `PlacementSurvey` | Follow [outcomes methodology](../OUTCOMES-METHODOLOGY.md) and verified-start/retention rules before payouts or reporting. |
| Provider billing vs stored status | Stripe objects; `Organization`, `Employer`, `EmployerSubscription` fields | Signed webhook delivery updates local projections. Confirm the provider/local-state reconciliation contract before changing billing behavior. |
| Audits and workflow logs | `AuditLog`, `AuditEvent`, `MemberEvent`, `WebhookEvent`, `CronExecution`, `WorkflowDiagnostic` | These record different events and audiences. They are not interchangeable audit trails or proof that an external effect completed. |
| AI output and conversation memory | `AIToolResult`, `CoachMemory`, `ApplicationAiFeedback` | Application/member data stays within its authorized product context. GBrain's developer KB is a source-navigation layer, not a mirror of this content. |

The [December PMP revision](../source-of-truth/TWC-PROGRAM-SYLLABI-2026-07.md) is the 11-course source for listings and new J5 descriptions. The portal keeps the original ten-course assignment for existing `legacy-v1` and unpinned learners. Applications may continue; new assignments are held until an exact organization catalog and ordered learning path are verified and versioned mappings are released per [the PMP rollout and Sofía Lemos migration runbook](../plans/2026-12-26-pmp-11-course-rollout-and-sofia-lemos-migration.md). Use the read-only `coursera:validate-approved-catalog` and `coursera:validate-approved-track` commands with the PMP program slug and the actual provider collection for the track check. Public course IDs alone do not authorize activation.

Orphan recovery uses the verified Auth ID. Tenant hints come from the resolved
request or server-controlled Auth `app_metadata`, never user-editable
`user_metadata`. If an existing non-member app user lacks a profile, recovery
restores that role from stored role rows or portal associations without adding
the baseline member role. An Auth identity with no app row still falls back to
member provisioning; its intended role cannot be established from Auth identity
alone and needs a separate enrollment/recovery decision.

`User.email` is also unique. If a provisioning write hits P2002, recovery only
accepts it as a concurrent success after reading both `User` and `Profile` by
the same verified Auth ID. A same-email row under another ID remains an identity
conflict; this path does not relink identities or change tenant ownership.

Public apply signup can receive an existing unconfirmed Supabase Auth user with
nonempty `identities`. An app-email P2002 after that response returns staff-assisted
recovery and preserves the Auth identity. This can leave a genuinely new Auth
identity without app rows, but a signUp response cannot safely authorize deleting
it; the broader Auth-only enrollment and recovery policy is tracked separately.

## Trust and transaction boundaries

Read [tenant scope](../../lib/tenant/withTenantScope.ts), [organization helpers](../../lib/tenant/organization.ts), [request organization resolution](../../lib/tenant/resolveOrgFromRequest.ts), [Prisma](../../lib/db/prisma.ts), and [request GUC context](../../lib/db/withRequestGuc.ts).

Comprehensive member exports follow the same staff assignment boundary as private
resumes and assessment retakes. The [self-export route](../../app/api/member/export-data/route.ts)
uses the verified actor ID. The [staff export route](../../app/api/admin/members/[id]/export-data/route.ts)
first restricts the subject to the actor's organization, then checks
[staff member access](../../lib/counselor/staffMemberAccess.ts) before building the export:
tenant admins and superadmins retain their existing same-organization export access;
counselors need an active assignment. The [synthetic endpoint matrix](../../tests/api/member-data-access-boundaries.spec.ts)
covers direct role denials, assignment removal, tenant boundaries, and allowed controls.
It does not certify live Auth, Storage, or database policies.

- Resolve the actor from a verified session and application account state. Resolve a subject's organization only after authorizing the actor to operate on that subject.
- `crossTenantOK` names an intentional escape hatch; it does not by itself authorize a caller. Review the gate and the returned data.
- GUC context uses `AsyncLocalStorage`; database-local settings and RLS enforcement depend on the configured Prisma path, transaction scope, database role and deployed policies. The normal client returns without installing the GUC layer unless explicitly enabled. Do not infer database-enforced tenant isolation from the presence of `withApiGuc` in a route.
- The preview transaction-flattening path replaces transactions with ordinary operations. `lib/db/transactionPolicy.ts` is the source contract for this mode: preview/development may flatten for non-atomic callers, atomic guardian-consent writes refuse that mode, and an explicit production flatten flag fails during Prisma initialization. Deployed flags were not inspected, and no live data-loss claim is made.
- A Supabase Auth operation, a Prisma transaction, a Stripe request and an email send do not share one atomic transaction. Changes that cross these boundaries need idempotency, reconciliation and a durable outcome appropriate to the feature.
- Admin GDPR erase of an enrolled member ([erase route](../../app/api/admin/members/[id]/erase/route.ts)) stamps `@anonymized.invalid` and keeps `CourseEnrollment` / cascaded reporting rows. The daily [account purge](../../lib/retention/cleanup.ts) still removes restorable `@deleted.invalid` soft-deletes after 30 days; it must not select anonymized reporting rows. A leftover Auth identity is released before that Prisma delete, because layout provisioning recreates `users`+`profiles` for any surviving login whose application row is gone. A later POST without `force` on that marker is idempotent and must not hard-delete; super-admin `force=true` remains the immediate hard-delete override, and soft-deleted `@deleted.invalid` rows after the legal-hold window stay on the hard-delete path.

## Recovery and schema changes

Admin program assignment requires an active tenant catalog row with the exact canonical [static program slug](../../lib/content/programs.ts). The [member and bulk pickers](../../lib/admin/assignableProgramOptions.ts) preserve that contract: an alias-only active row stays visible as disabled “needs catalog repair” in member detail and is excluded from bulk assignment; an exact row controls status when both exist. [Catalog POST](../../app/api/admin/programs/catalog/route.ts) rejects aliases, case/whitespace variants and titles rather than storing new noncanonical rows. Only a truly empty tenant catalog retains the legacy static fallback; the member page passes `null` for that case and keeps `[]` when an explicit catalog has no choices. Inactive-only catalogs never expand into static assignment choices. Existing catalog rows, enrollment authorization and production data are unchanged. WAP-286 reuses draft PR #2723 with isolated route and rendered-form fixtures for successful/refused saves and actor/subject tenant boundaries; any catalog repair requires separate inventory and authorization.

[Database recovery](../DATABASE-RECOVERY.md) is the governing runbook. Clean historical migration replay is not currently supported. `db:push` is for disposable development fixtures and omits migration-only security DDL. Do not rewrite old migration checksums or infer restore readiness from a successful application build.

Before a schema-dependent release, confirm the intended environment, existing migration state, backup/recovery evidence, release owner and applicable deployment preflight. The [operations guide](operations.md) describes the build and release paths; this static model index does not certify either database's current schema.

The [October 11 Supabase history reconciliation](../../supabase/README.md) is
separate from Prisma recovery: 30 stored-statement files were recovered, six
original files retained and four unapplied originals archived with pinned
hashes. Its observed existing-production source/ledger comparison has 36
matching versions and zero pending SQL. Bare reset/replay still lacks initial
application tables, and native provider acceptance requires the exact merged
check receipt; source hashes and local fixtures do not establish it.
