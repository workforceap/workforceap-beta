---------------------------- MODULE AtRiskCheckThenAct ----------------------------
(*
  Current persistAtRiskAlert:

    lib/member/atRiskScoring.ts
      findFirst open/acknowledged alert for the member
      if none, create

  Overlapping cron runs can both miss the open alert and both insert.
  AtRiskAlert has no unique index on (userId) for open rows today.
  This model is expected to violate AtMostOneOpen.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs

ASSUME Runs # {}

VARIABLES openCount, pc, saw

vars == <<openCount, pc, saw>>

Init ==
  /\ openCount = 0
  /\ pc = [r \in Runs |-> "find"]
  /\ saw = [r \in Runs |-> 0]

Find(r) ==
  /\ pc[r] = "find"
  /\ saw' = [saw EXCEPT ![r] = openCount]
  /\ pc' = [pc EXCEPT ![r] = "write"]
  /\ UNCHANGED openCount

Write(r) ==
  /\ pc[r] = "write"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ openCount' = IF saw[r] = 0 THEN openCount + 1 ELSE openCount
  /\ UNCHANGED saw

Done == \A r \in Runs: pc[r] = "done"

Next ==
  \/ \E r \in Runs: Find(r) \/ Write(r)
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

AtMostOneOpen == openCount <= 1

=============================================================================
