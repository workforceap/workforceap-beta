# Leader dashboard

## Sub-features

- Sign in as the seeded chapter leader
- Open `/leader/dashboard`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record leader-dashboard --out tmp/control-app
```
