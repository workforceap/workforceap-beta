# Leader dashboard

## Sub-features

- Sign in as the seeded chapter leader
- Open `/leader/dashboard`

The page lists chapters where `chapter.leaderId` is the signed-in user. The layout lets in chapter leaders, subgroup leaders and admins, and sends everyone else to `/dashboard`.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record leader-dashboard --out tmp/control-app
```
