---------------------------- MODULE SeatCapCheckThenAct ----------------------------
(*
  Current apply-signup seat claim.

  Code:
    app/api/apply/signup/route.ts   counts sponsored seats, then stamps
    lib/partners/sponsorship.ts     isSeatCapReached(usedSeats >= cap)

  Two concurrent signups can both observe used < Cap, then both stamp.
  This model is expected to violate NeverOverCap.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Cap, Signups

ASSUME Cap \in Nat /\ Cap >= 1
ASSUME Signups # {}

VARIABLES used, pc, seen

vars == <<used, pc, seen>>

Init ==
  /\ used = 0
  /\ pc = [s \in Signups |-> "count"]
  /\ seen = [s \in Signups |-> 0]

Count(s) ==
  /\ pc[s] = "count"
  /\ seen' = [seen EXCEPT ![s] = used]
  /\ pc' = [pc EXCEPT ![s] = "stamp"]
  /\ UNCHANGED used

Stamp(s) ==
  /\ pc[s] = "stamp"
  /\ pc' = [pc EXCEPT ![s] = "done"]
  /\ used' = IF seen[s] < Cap THEN used + 1 ELSE used
  /\ UNCHANGED seen

Done == \A s \in Signups: pc[s] = "done"

Next ==
  \/ \E s \in Signups: Count(s) \/ Stamp(s)
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

NeverOverCap == used <= Cap

=============================================================================
