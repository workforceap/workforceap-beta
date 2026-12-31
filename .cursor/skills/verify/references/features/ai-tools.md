# AI Career Tools

## Sub-features

- Sign in as the seeded member
- Open `/dashboard/ai-tools`

## How to get to it (user POV)

Sign in, then open AI Career Tools.

## Driving it with control-app

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record ai-tools --out tmp/control-app
```

## Gotchas

Opening the hub does not start a microphone. Paid models stay on the local AI stub.

Self-serve role checks and act-on-behalf are in [member-ai-tools](member-ai-tools.md).
