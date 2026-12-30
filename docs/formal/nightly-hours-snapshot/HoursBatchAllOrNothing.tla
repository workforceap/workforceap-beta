---------------------------- MODULE HoursBatchAllOrNothing ----------------------------
(*
  Current nightly hours writer:

    lib/coursera/learningHoursSnapshot.server.ts
      INSERT ... learningHours.toFixed(2)::numeric(8,2) for a batch of rows

  pickGradebookLearningHours accepts any finite hours >= 0, including values
  that do not fit numeric(8,2) (max 999999.99). Postgres rejects the whole
  INSERT, so valid rows in that batch are not written.

  This model is expected to violate ValidRowsWritten.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Rows, BadRows

ASSUME Rows # {}
ASSUME BadRows \subseteq Rows

VARIABLES written, failed

vars == <<written, failed>>

Init ==
  /\ written = {}
  /\ failed = FALSE

WriteBatch ==
  /\ written = {}
  /\ failed = FALSE
  /\ IF BadRows = {}
        THEN /\ written' = Rows
             /\ failed' = FALSE
        ELSE /\ written' = {}
             /\ failed' = TRUE

Done == written # {} \/ failed

Next ==
  \/ WriteBatch
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

ValidRows == Rows \ BadRows

ValidRowsWritten == Done => ValidRows \subseteq written

=============================================================================
