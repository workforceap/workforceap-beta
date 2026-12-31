---------------------------- MODULE AtRiskUniqueIndex ----------------------------
(*
  Unique-index persist from draft PR #3086:

    partial unique index at_risk_alerts_one_open_per_user_idx
    ON at_risk_alerts (user_id) WHERE status IN ('open', 'acknowledged')

    create; on P2002, update the winner's row.

  The second insert cannot add a second open row. AtMostOneOpen should hold.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs

ASSUME Runs # {}

VARIABLES openCount, pc

vars == <<openCount, pc>>

Init ==
  /\ openCount = 0
  /\ pc = [r \in Runs |-> "write"]

Write(r) ==
  /\ pc[r] = "write"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ openCount' = IF openCount = 0 THEN 1 ELSE openCount

Done == \A r \in Runs: pc[r] = "done"

Next ==
  \/ \E r \in Runs: Write(r)
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

AtMostOneOpen == openCount <= 1

=============================================================================
