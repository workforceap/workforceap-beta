---------------------------- MODULE WeeklyRecapSendThenMark ----------------------------
(*
  Current weekly recap cron:

    app/api/cron/weekly-recap/route.ts
      select members with no emailedAt this week
      sendWeeklyRecapEmail
      then set emailedAt

  WeeklyRecap already has @@unique([userId, weekStartDate]), so the row
  cannot duplicate. The send can: two overlapping runs both observe
  emailedAt = null, both send, then both mark. A retry after send and
  before mark also sends again.

  This model is expected to violate AtMostOneSend.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs

ASSUME Runs # {}

VARIABLES sends, emailed, pc

vars == <<sends, emailed, pc>>

Init ==
  /\ sends = 0
  /\ emailed = FALSE
  /\ pc = [r \in Runs |-> "select"]

Select(r) ==
  /\ pc[r] = "select"
  /\ pc' = [pc EXCEPT ![r] = IF emailed THEN "done" ELSE "send"]
  /\ UNCHANGED <<sends, emailed>>

Send(r) ==
  /\ pc[r] = "send"
  /\ sends' = sends + 1
  /\ pc' = [pc EXCEPT ![r] = "mark"]
  /\ UNCHANGED emailed

Mark(r) ==
  /\ pc[r] = "mark"
  /\ emailed' = TRUE
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED sends

Done == \A r \in Runs: pc[r] = "done"

Next ==
  \/ \E r \in Runs: Select(r) \/ Send(r) \/ Mark(r)
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

AtMostOneSend == sends <= 1

=============================================================================
