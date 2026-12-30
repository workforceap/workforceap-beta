# Member home

## Sub-features

- Open `/dashboard`

## How to get to it (user POV)

Open /dashboard.

## Driving it with control-app

```bash
node scripts/control-app.mjs open member-home --out tmp/control-app
```

Signed out: redirect to login. Signed in: the member dashboard.

## Gotchas

Without PLAYWRIGHT_STORAGE_STATE, only the gate is proved.
