# Member applications

## Sub-features

- Sign in as the seeded member
- Open `/dashboard/job-applications`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record member-applications --out tmp/control-app
```
