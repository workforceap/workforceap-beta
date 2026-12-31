# PR proof checklist

Copy this into the PR. A PR is not done until every box has evidence.

## Failing check

- [ ] Command:
- [ ] Result (paste the failure, or link the recording from before the fix):

A test that never failed is not evidence.

## Passing check

- [ ] Same command:
- [ ] Result:

## Recording

- [ ] Flow id from the [flow map](features/README.md):
- [ ] `node scripts/control-app.mjs record <flow> --out tmp/control-app`
- [ ] Screenshot or video path:

Signed-in proof needs `npm run proof:env` first. A login redirect proves the gate, not the signed-in page.

## Out of scope for this proof

- Production, preview DB, real email, Coursera, or paid AI were not used.
