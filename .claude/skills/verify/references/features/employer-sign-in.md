# Employer portal

## Sub-features

- Sign in as the seeded employer
- Open `/employer`

## How to get to it (user POV)

Sign in as an employer, then open /employer.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record employer-sign-in --out tmp/control-app
```

## Gotchas

/employer without a session is a gate check.

Jobs, applicants, and placement are in [employer-jobs](employer-jobs.md).
