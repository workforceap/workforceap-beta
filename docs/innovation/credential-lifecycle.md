# Exam guidance review · December 28, 2026

**P1 — resolve the IBM IT Support wording with the program owner.** No confirmed direction to book an unavailable exam in this audit. An exam **mention** is not a recommendation to schedule it. Escalate to P0 only after confirming an active pathway directs a member to an unavailable version in the affected language.

## Findings

Reviewed the 20 [public program pages](https://www.workforceap.org/programs) corresponding to the source catalog (all HTTP 200 on December 28, US Eastern), plus both catalogs, practice prompts, skills, checkpoints, enrollment and generic fee wording on base `999295fc3`. Three public pages contained explicit target versions or the ITF+/Tech+ name conflict:

- [IT Support (IBM)](https://www.workforceap.org/programs/it-support-professional-certificate-ibm), course 8: the **Tech+** title says **ITF+** in its description. [CompTIA confirms the transition](https://www.comptia.org/en-us/blog/comptia-tech-vs-comptia-itf-whats-the-difference/); the exact ITF+ cutoff was not established here. The [approved transcription](../../shared/programSyllabi.ts) explicitly preserves this inconsistency. Do not rename the provider slug, reassign credit, or edit the regulated source without a correction from the owner. Confirm [Tech+ variant](https://www.comptia.org/en-us/certifications/tech/) and fees before any voucher.
- [Networking and Cybersecurity](https://www.workforceap.org/programs/cybersecurity-professional-certificate-google) references [N10-009](https://www.comptia.org/en-us/certifications/network/) and [SY0-701](https://www.comptia.org/en-us/certifications/security/v7/). Do not turn the Network+ 2027 estimate into a cutoff. **Review Security+ now:** [SY0-801](https://www.comptia.org/en-us/certifications/security/v8/) launched November 17, 2026; English SY0-701 retires June 11, 2027 and the listed translations August 13. Reconcile the combined public practice course with both operational courses, skill mappings and missions before changing versions.
- [AWS AI Practitioner](https://www.workforceap.org/programs/ai-practitioner-professional-certificate-aws) names [AIF-C01](https://docs.aws.amazon.com/aws-certification/latest/ai-practitioner-01/ai-practitioner-01.html), not an exam language. [AWS](https://aws.amazon.com/certification/certified-ai-practitioner/) retired Italian and German after October 15, 2026. Do not infer exam language from course subtitles.

No CySA+ reference surfaced. [CompTIA V3](https://www.comptia.org/en-us/certifications/cybersecurity-analyst/v3/) confirms English CS0-003 retirement December 22, 2026; Japanese, Portuguese and Spanish March 23, 2027. [V4](https://www.comptia.org/en-us/certifications/cybersecurity-analyst/v4/) launched June 23, 2026. No entry-level substitution. Generic A+ prep does not identify a version; check both core exams match. [Enrollment steps](../../lib/content/programEnrollmentSteps.ts) and [default voucher wording](../../lib/billing/packetDefaults.ts) do not identify a retired version.

## Run a read-only check

From the repository root, using the **exam** language and local appointment date:

```sh
node --import tsx scripts/audit-exam-guidance.ts --date 2026-12-28 --language en
node --import tsx scripts/audit-exam-guidance.ts --date 2026-12-28 --language en --code CS0-003 --json
npm run test:unit -- --only lib/credentials/examGuidance.test.ts
```

The first command inventories source material. The second returns **STOP** even though no current WAP material links to CS0-003. The CLI contacts no providers. It scans known exam series, not every vendor or unversioned name. Matching is a review lead, not proof of an active enrollment. It cannot see private provider modules, tenant overrides, issued paperwork, bookings or purchased vouchers.

- **STOP** (exit 2): do not recommend. Conservatively hold from the published retirement day, unless the vendor explicitly says *after*. Confirm boundary-day availability with the vendor. A stop in an inventory is not automatically a P0.
- **REVIEW**: unknown version or language, missing coverage, or date over 90 days beyond the last observation. Never use estimates to clear an appointment. Single-code lookups exit 3 on review; a completed inventory with review items exits 0. Invalid input exits 1.
- **LISTED**: no known date block in this snapshot. Still verify the exact offering, language, training alignment and voucher terms before guidance. This tool does not approve, book, issue, revoke or alter anything.

## Review trail

The [registry](../../lib/credentials/examGuidance.ts) and this initial review are versioned in Git. For each transition, retain the previous code and add a dated observation, official URL, affected language dates, relevant material links from the audit, proposed action, and the program owner's review reference in a reviewed PR. Inspect course objectives, practice questions, enrollment guidance and voucher eligibility together. Require separate approval for any curriculum change. Do not touch previously earned credentials, learner progress or attendance. Inspect history with `git log -p -- lib/credentials/examGuidance.ts docs/innovation/credential-lifecycle.md`.
