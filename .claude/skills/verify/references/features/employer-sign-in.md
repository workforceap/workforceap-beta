# Employer portal

## Sub-features

- Open `/employer`

## How to get to it (user POV)

Open /employer.

## Driving it with control-app

```bash
node scripts/control-app.mjs open employer-sign-in --out tmp/control-app
```

Signed out: redirect to login. Signed in employer: the employer surface.

## Gotchas

/employer without a session is a gate check.

Jobs, applicants, and placement are in [employer-jobs](employer-jobs.md).
