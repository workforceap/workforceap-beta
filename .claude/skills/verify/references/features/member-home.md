# Member home

## Sub-features

- Sign in as the seeded member
- Open `/dashboard`

## How to get to it (user POV)

Sign in, then open /dashboard.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record member-home --out tmp/control-app
```

## Gotchas

Without the proof environment, only the login gate is proved.
