# WorkforceAP flow map

Drive these with `node scripts/control-app.mjs`. Walk the list top to bottom for a broad sweep.

Before a wide change, restate intent with the `how` skill and the matching high-risk file below.

## Public

- [public-home](public-home.md): signed-out home
- [programs](programs.md): public catalog, groups stay expanded
- [apply](apply.md): public application
- [member-sign-in](member-sign-in.md): login form

## Signed-in

- [member-home](member-home.md): member dashboard
- [staff-admin](staff-admin.md): staff admin
- [employer-sign-in](employer-sign-in.md): employer portal
- [ai-tools](ai-tools.md): AI Career Tools
- [coursera-hours](coursera-hours.md): Coursera learning and hours

## High-risk intent

- [signup-sponsorship](signup-sponsorship.md): apply signup and sponsored seats
- [at-risk-cron](at-risk-cron.md): nightly scoring and weekly counselor alerts
- [weekly-recap](weekly-recap.md): Sunday member recap and Friday admin recap
- [employer-jobs](employer-jobs.md): employer jobs, applicants, placement
- [member-ai-tools](member-ai-tools.md): AI Career Tools authz and act-on-behalf

## Sweep order

public-home, programs, apply, member-sign-in, member-home, ai-tools, coursera-hours, staff-admin, employer-sign-in.
