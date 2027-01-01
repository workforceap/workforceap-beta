# WorkforceAP flow map

Drive these with `node scripts/control-app.mjs`. Start `npm run proof:env` before any signed-in flow. Walk the list top to bottom for a broad sweep, or run `npm run proof:smoke`.

Before a wide change, restate intent with the `how` skill and the matching high-risk file below.

## Public

- [public-home](public-home.md): signed-out home
- [programs](programs.md): public catalog, groups stay expanded
- [apply](apply.md): public application
- [member-sign-in](member-sign-in.md): login form

## Member

- [member-home](member-home.md): member dashboard
- [ai-tools](ai-tools.md): AI Career Tools
- [coursera-hours](coursera-hours.md): Coursera learning and hours
- [member-applications](member-applications.md): job applications tracker

## Admin

- [staff-admin](staff-admin.md): staff admin
- [admin-today](admin-today.md): Today / command center
- [admin-students](admin-students.md): Students roster
- [admin-member-detail](admin-member-detail.md): one member record
- [admin-exports](admin-exports.md): exports / reporting hub

## Counselor

- [counselor-students](counselor-students.md): counselor roster
- [counselor-at-risk](counselor-at-risk.md): at-risk list

## Employer

- [employer-sign-in](employer-sign-in.md): employer portal
- [employer-jobs](employer-jobs.md): jobs
- [employer-applicants](employer-applicants.md): applicants
- [employer-hiring-intents](employer-hiring-intents.md): hiring intents on employer home

## Leader and partner

- [leader-dashboard](leader-dashboard.md): chapter leader dashboard
- [partner-home](partner-home.md): partner portal

## High-risk intent

- [signup-sponsorship](signup-sponsorship.md): apply signup and sponsored seats
- [at-risk-cron](at-risk-cron.md): nightly scoring and weekly counselor alerts
- [weekly-recap](weekly-recap.md): Sunday member recap and Friday admin recap
- [employer-jobs](employer-jobs.md): employer jobs, applicants, placement
- [member-ai-tools](member-ai-tools.md): AI Career Tools authz and act-on-behalf

## Sweep order

public-home, programs, apply, member-sign-in, member-home, ai-tools, coursera-hours, member-applications, admin-today, admin-students, admin-member-detail, admin-exports, counselor-students, counselor-at-risk, employer-jobs, employer-applicants, employer-hiring-intents, leader-dashboard, partner-home.
