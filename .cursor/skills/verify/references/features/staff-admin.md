# Staff admin

## Sub-features

- Open `/admin`

## How to get to it (user POV)

Open /admin.

## Driving it with control-app

```bash
node scripts/control-app.mjs open staff-admin --out tmp/control-app
```

Signed out: redirect to login. Signed in staff: the admin surface.

## Gotchas

A member session must not be treated as staff proof.

At-risk tiles and the nightly scorer are in [at-risk-cron](at-risk-cron.md).
