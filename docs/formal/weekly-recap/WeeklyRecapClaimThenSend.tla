---------------------------- MODULE WeeklyRecapClaimThenSend ----------------------------
(*
  Claim-then-send from draft PR #3086:

    UPDATE weekly_recaps SET emailed_at = now()
      WHERE user_id = $id AND week_start = $week AND emailed_at IS NULL
    only the winner sends; a failed send clears emailedAt.

  Claiming before send makes AtMostOneSend hold for overlapping runs.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs

ASSUME Runs # {}

VARIABLES sends, emailed, pc

vars == <<sends, emailed, pc>>

Init ==
  /\ sends = 0
  /\ emailed = FALSE
  /\ pc = [r \in Runs |-> "claim"]

Claim(r) ==
  /\ pc[r] = "claim"
  /\ IF emailed
        THEN /\ pc' = [pc EXCEPT ![r] = "done"]
             /\ UNCHANGED <<sends, emailed>>
        ELSE /\ emailed' = TRUE
             /\ pc' = [pc EXCEPT ![r] = "send"]
             /\ UNCHANGED sends

Send(r) ==
  /\ pc[r] = "send"
  /\ sends' = sends + 1
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED emailed

Done == \A r \in Runs: pc[r] = "done"

Next ==
  \/ \E r \in Runs: Claim(r) \/ Send(r)
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

AtMostOneSend == sends <= 1

=============================================================================
