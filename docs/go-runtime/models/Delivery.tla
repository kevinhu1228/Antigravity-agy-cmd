----------------------------- MODULE Delivery -----------------------------
EXTENDS Naturals, FiniteSets

\* A paid count-mode turn with no independent review nudges. Node and Go
\* observe arrivals in any order. Index order is dispatch order. The model
\* abstracts only the full-suite receipt frontier and the retry debit.
\* A and B are disjoint packages. Step 5 is a subset, 7 a masked success.
CONSTANT Defect
VARIABLES seen, boundary, ok, budget, spent, last, cancelled, result, repeated
vars == <<seen, boundary, ok, budget, spent, last, cancelled, result, repeated>>
packages == {"A", "B"}
ids == 1..8
edits == {1, 4}
failures == {2}
full == {3, 6, 8}
pkg(i) == IF i = 6 THEN "B" ELSE "A"
max(a,b) == IF a < b THEN b ELSE a

Init ==
    /\ seen = {1}
    /\ boundary = [d \in packages |-> IF d = "A" THEN 1 ELSE 0]
    /\ ok = [d \in packages |-> 0]
    /\ budget \in 0..2
    /\ spent = 0
    /\ last = 0
    /\ cancelled = FALSE
    /\ result = "waiting"
    /\ repeated = FALSE

Receive ==
    \E i \in ids :
      /\ seen' = seen \cup {i}
      /\ boundary' = [d \in packages |->
          IF d = pkg(i) /\ i \in (edits \cup failures) THEN max(boundary[d],i)
          ELSE boundary[d]]
      /\ ok' = [d \in packages |->
          IF (d = pkg(i) \/ Defect = "scope") /\
             (i \in full \/ (Defect = "subset" /\ i = 5))
          THEN max(ok[d],i) ELSE ok[d]]
      /\ result' = "waiting"
      /\ UNCHANGED <<spent, last, cancelled, budget, repeated>>

Green == \A d \in packages :
    boundary[d] = 0 \/ ok[d] > (IF Defect = "stale" THEN 0 ELSE boundary[d])

Cancel ==
    /\ cancelled' = TRUE
    /\ result' = "stopped"
    /\ UNCHANGED <<seen, boundary, ok, budget, spent, last, repeated>>

Stop ==
    LET progress == Cardinality(seen)
        retry == ~Green /\ (~cancelled \/ Defect = "cancel") /\
                 (spent < budget \/ Defect = "budget") /\
                 (last # progress \/ Defect = "repeat")
    IN /\ result' = IF retry THEN "continue"
                    ELSE IF Green /\ ~cancelled THEN "passed" ELSE "stopped"
       /\ repeated' = (retry /\ last = progress)
       /\ spent' = IF retry THEN spent + 1 ELSE spent
       /\ last' = IF retry THEN progress ELSE last
       /\ UNCHANGED <<seen, boundary, ok, budget, cancelled>>

Next == Receive \/ Cancel \/ Stop

\* The oracle searches the input history directly, independently of the
\* compacted per-package frontier. No excluded result is a valid witness.
NoFalsePass == result = "passed" =>
    \A request \in seen \cap (edits \cup failures) :
      \E witness \in seen \cap full : pkg(witness) = pkg(request) /\ witness > request
NoRetryAfterCancel == cancelled => result # "continue"
WithinBudget == spent <= budget
OncePerProgress == ~repeated
=============================================================================
