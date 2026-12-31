---------------------------- MODULE SeatCapLocked ----------------------------
(*
  Lock-based seat claim from draft PR #3086
  (branch cursor/pressure-test-fixes-2dac):

    SELECT id FROM partners WHERE id = $partner FOR UPDATE
    then count seats and stamp.

  The partner-row lock serializes count+stamp, so NeverOverCap should hold.
*)
EXTENDS Naturals, FiniteSets

CONSTANTS Cap, Signups

ASSUME Cap \in Nat /\ Cap >= 1
ASSUME Signups # {}

VARIABLES used, pc, lock

vars == <<used, pc, lock>>

Init ==
  /\ used = 0
  /\ pc = [s \in Signups |-> "lock"]
  /\ lock = 0

Lock(s) ==
  /\ pc[s] = "lock"
  /\ lock = 0
  /\ lock' = s
  /\ pc' = [pc EXCEPT ![s] = "stamp"]
  /\ UNCHANGED used

Stamp(s) ==
  /\ pc[s] = "stamp"
  /\ lock = s
  /\ used' = IF used < Cap THEN used + 1 ELSE used
  /\ pc' = [pc EXCEPT ![s] = "unlock"]
  /\ UNCHANGED lock

Unlock(s) ==
  /\ pc[s] = "unlock"
  /\ lock = s
  /\ lock' = 0
  /\ pc' = [pc EXCEPT ![s] = "done"]
  /\ UNCHANGED used

Done == \A s \in Signups: pc[s] = "done"

Next ==
  \/ \E s \in Signups: Lock(s) \/ Stamp(s) \/ Unlock(s)
  \/ Done /\ UNCHANGED vars

Spec == Init /\ [][Next]_vars

NeverOverCap == used <= Cap

=============================================================================
