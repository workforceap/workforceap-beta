---
name: verify
description: Prove a WorkforceAP change with a failing-then-passing check and a recorded control-app run before calling a PR done. Use when finishing a fix, a UI change, or any claim that a user flow works.
---

# Verify

A PR is not done because it compiles. Prove the behavior a user can observe.

This skill follows the public shape of [poteto/verification-skill-example](https://github.com/poteto/verification-skill-example): a small driver, a feature map, and a proof bar. That example has no license file, so its skill text was not copied. The driver here is `scripts/control-app.mjs`.

## Before you claim done

1. Name the flow from [`references/features/README.md`](references/features/README.md).
2. Fill [`references/pr-proof-checklist.md`](references/pr-proof-checklist.md) into the PR.
3. Show the check failing on the bug, or on the tree before the fix. A test that never failed is not evidence.
4. Make the same check pass.
5. Start the seeded local proof environment when the flow needs a session:

```bash
npm run proof:env
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs doctor
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs open <flow> --out tmp/control-app
PLAYWRIGHT_BASE_URL=http://localhost:3100 node scripts/control-app.mjs record <flow> --out tmp/control-app
```

6. Keep the screenshot or video. `record` writes a Playwright video under the output directory.
7. If sign-in fails, say the signed-in path was not proved. A login redirect is evidence of the gate, not of the signed-in page.

Nightly-style sweep: `npm run proof:smoke`. That command is not a required CI check.

## Proof bar

- Drive the real route a user opens. Do not call an internal function and call that the UI proof.
- Capture the action and the resulting page.
- For a bug fix, the failing evidence and the passing evidence both belong in the PR.
- `npm run build` is not a user-flow proof.
- The PR checklist must show the failing check, the passing check, and a recording or screenshot.

## Map

Read one feature file. Each file says how a user gets there, how to drive it, and what usually lies.
