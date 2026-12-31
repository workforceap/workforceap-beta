# Employer applicants

## Sub-features

- Sign in as the seeded employer
- Open `/employer/applications`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record employer-applicants --out tmp/control-app
```
