# Partner home

## Sub-features

- Sign in as the seeded partner
- Open `/partner`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record partner-home --out tmp/control-app
```
