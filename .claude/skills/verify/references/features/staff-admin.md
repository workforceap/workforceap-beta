# Staff admin

## Sub-features

- Sign in as the seeded admin
- Open `/admin`

## How to get to it (user POV)

Sign in as staff, then open /admin.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record staff-admin --out tmp/control-app
```

## Gotchas

A member session must not be treated as staff proof.

At-risk tiles and the nightly scorer are in [at-risk-cron](at-risk-cron.md).
