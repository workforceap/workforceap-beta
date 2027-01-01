# Employer hiring intents

## Sub-features

- Sign in as the seeded employer
- Open `/employer` where the hiring-intent panel lives

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record employer-hiring-intents --out tmp/control-app
```
