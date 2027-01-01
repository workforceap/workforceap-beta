# Layer 7 round 2: concurrency and batch invariants

Models of four pressure-test findings. The fixes from #3086 are in this tree. The
check-then-act models describe the code before them. The at-risk unique index
ships in a follow-up migration; until it is applied, `AtRiskCheckThenAct` still
describes production.

Run the required property tests:

```bash
node --import tsx --test lib/formal/layer7Round2.property.test.ts
```

Run TLC locally when `tla2tools.jar` is present:

```bash
node scripts/run-layer7-round2-tlc.mjs
```

## Results (TLC 2.19)

| Model | Result | Distinct states |
| --- | --- | --- |
| `SeatCapCheckThenAct` | `NeverOverCap` violated | 12 |
| `SeatCapLocked` | holds | 32 |
| `AtRiskCheckThenAct` | `AtMostOneOpen` violated | 12 |
| `AtRiskUniqueIndex` | holds | 8 |
| `WeeklyRecapSendThenMark` | `AtMostOneSend` violated | 13 |
| `WeeklyRecapClaimThenSend` | holds | 20 |
| `HoursBatchAllOrNothing` | `ValidRowsWritten` violated | 2 |
| `HoursSkipBadRow` | holds | 2 |

## Counterexample traces (before #3086)

**Sponsored seat cap.** Signup A counts 0. Signup B counts 0. A stamps, used=1. B stamps, used=2. Cap was 1.

**At-risk alerts.** Run A finds 0 open. Run B finds 0 open. A creates, openCount=1. B creates, openCount=2.

**Weekly recap.** Run A selects (emailed=false). A sends, sends=1. Run B selects (emailed still false). B sends, sends=2.

**Nightly hours.** Batch `{r1, r2, r3}` with `r2` out of range. WriteBatch fails. Valid rows `r1` and `r3` are not written.

## Lean 4

See the Lean 4 section in `docs/SOFTWARE_FACTORY.md`. Seat-cap locking and the at-risk unique index are the two candidates. Recap delivery and hours-row filtering are not.
