# Coursera learning

## Sub-features

- Open `/dashboard/coursera`

## How to get to it (user POV)

Open /dashboard/coursera.

## Driving it with control-app

```bash
node scripts/control-app.mjs open coursera-hours --out tmp/control-app
```

Signed out: login gate. Signed in: the member Coursera page.

## Gotchas

Hours snapshots are a nightly job; the page proof is the member view, not the cron.
