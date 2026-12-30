---
name: verify
description: Prove a WorkforceAP change with a failing-then-passing check and a recorded control-app run before calling a PR done. Use when finishing a fix, a UI change, or any claim that a user flow works.
---

# Verify

A PR is not done because it compiles. Prove the behavior a user can observe.

This skill follows the public shape of [poteto/verification-skill-example](https://github.com/poteto/verification-skill-example): a small driver, a feature map, and a proof bar. That example has no license file, so its skill text was not copied. The driver here is `scripts/control-app.mjs`.

## Before you claim done

1. Name the flow from [`references/features/README.md`](references/features/README.md).
2. Show the check failing on the bug, or on the tree before the fix. A test that never failed is not evidence.
3. Make the same check pass.
4. Run the app and record the user path:

```bash
node scripts/control-app.mjs doctor
node scripts/control-app.mjs open <flow> --out tmp/control-app
node scripts/control-app.mjs record <flow> --out tmp/control-app
```

5. Keep the screenshot or video. `record` writes a Playwright video under the output directory.
6. If the flow needs a session and `PLAYWRIGHT_STORAGE_STATE` is missing, say the signed-in path was not proved. A login redirect is evidence of the gate, not of the signed-in page.

## Proof bar

- Drive the real route a user opens. Do not call an internal function and call that the UI proof.
- Capture the action and the resulting page.
- For a bug fix, the failing evidence and the passing evidence both belong in the PR.
- `npm run build` is not a user-flow proof.

## Map

Read one feature file. Each file says how a user gets there, how to drive it, and what usually lies.
