# Admin Today

## Sub-features

- Sign in as the seeded admin
- Open `/admin`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record admin-today --out tmp/control-app
```
