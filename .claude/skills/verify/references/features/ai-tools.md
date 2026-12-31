# AI Career Tools

## Sub-features

- Open `/dashboard/ai-tools`

## How to get to it (user POV)

Open /dashboard/ai-tools.

## Driving it with control-app

```bash
node scripts/control-app.mjs open ai-tools --out tmp/control-app
```

Signed out: login gate. Signed in: the tools hub.

## Gotchas

Opening the hub does not start a microphone or model call.

Self-serve role checks and act-on-behalf are in [member-ai-tools](member-ai-tools.md).
