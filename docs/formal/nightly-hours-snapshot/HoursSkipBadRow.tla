---------------------------- MODULE HoursSkipBadRow ----------------------------
(*
  Skip-bad-row writer from draft PR #3086:

    drop non-finite, negative, and hours > 999999.99, then INSERT the rest.

  One bad row no longer prevents the valid rows from being written.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Rows, BadRows

ASSUME Rows # {}
ASSUME BadRows \subseteq Rows

VARIABLES written, done

vars == <<written, done>>

Init ==
  /\ written = {}
  /\ done = FALSE

WriteBatch ==
  /\ done = FALSE
  /\ written' = Rows \ BadRows
  /\ done' = TRUE

Next ==
  \/ WriteBatch
  \/ done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

ValidRowsWritten == done => (Rows \ BadRows) \subseteq written

=============================================================================
