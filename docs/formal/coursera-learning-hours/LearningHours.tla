---------------------------- MODULE LearningHours ----------------------------
(*
  Pilot model of Coursera learning-hours snapshots.

  Code:
    lib/coursera/learningHoursSnapshot.server.ts  keeps the larger total for a day
    lib/coursera/learningHoursDaily.ts            turns consecutive totals into minutes

  This model checks every order of two writes on one day.
  It is a model of that invariant, not a proof of the SQL.
*)
EXTENDS Naturals, Sequences

VARIABLES stored, writes

Init ==
  /\ stored = 0
  /\ writes = <<>>

Write(h) ==
  /\ Len(writes) < 2
  /\ writes' = Append(writes, h)
  /\ stored' = IF h > stored THEN h ELSE stored

Next ==
  \/ \E h \in 0..3: Write(h)
  \/ /\ Len(writes) = 2
     /\ UNCHANGED <<stored, writes>>

Spec == Init /\ [][Next]_<<stored, writes>>

Max2(a, b) == IF a > b THEN a ELSE b

StoredIsMax ==
  \/ Len(writes) = 0 /\ stored = 0
  \/ Len(writes) = 1 /\ stored = writes[1]
  \/ Len(writes) = 2 /\ stored = Max2(writes[1], writes[2])

NoNegativeDay == stored >= 0

=============================================================================
