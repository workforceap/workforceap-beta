# Admin exports

## Sub-features

- Sign in as the seeded admin
- Open `/admin/exports` (forwards to the reporting hub Exports tab)

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record admin-exports --out tmp/control-app
```

## Gotchas

The proof captures the page. It does not download an export file.
