# Admin Students

## Sub-features

- Sign in as the seeded admin
- Open `/admin/students`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record admin-students --out tmp/control-app
```
