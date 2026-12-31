# Counselor students

## Sub-features

- Sign in as the seeded counselor
- Open `/counselor/students`

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record counselor-students --out tmp/control-app
```
