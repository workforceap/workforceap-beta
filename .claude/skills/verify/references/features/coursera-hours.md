# Coursera learning

## Sub-features

- Sign in as the seeded member
- Open `/dashboard/coursera` (forwards to `/dashboard/program`)

## How to get to it (user POV)

Sign in, then open Coursera learning.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record coursera-hours --out tmp/control-app
```

## Gotchas

Hours snapshots are a nightly job; the page proof is the member view, not the cron. Coursera HTTP stays on the local stub.
