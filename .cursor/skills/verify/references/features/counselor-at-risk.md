# Counselor at-risk

## Sub-features

- Sign in as the seeded counselor
- Open `/counselor/at-risk`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record counselor-at-risk --out tmp/control-app
```
