# Admin member detail

## Sub-features

- Sign in as the seeded admin
- Open `/admin/students`
- Open the seeded member `/admin/members/00000000-0000-4000-8000-0000000bb001`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record admin-member-detail --out tmp/control-app
```
