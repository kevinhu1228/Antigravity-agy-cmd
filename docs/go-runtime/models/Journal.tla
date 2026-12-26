----------------------------- MODULE Journal -----------------------------
EXTENDS Naturals, FiniteSets

\* One session lock, one transaction at a time. A producer unable to get
\* the lock can still publish a file. Each receipt has a unique immutable
\* identity. The prefix ending at the saved eventId is abstracted as a set.
\* An atomic replacement either took effect or did not. Ordered evidence
\* evaluation and parsing of damaged bytes are tested on the actual Go path.
CONSTANTS Limit, Defect
VARIABLES main, spill, prefix, acknowledged, issued, retired, pc, files, reset

vars == <<main, spill, prefix, acknowledged, issued, retired, pc, files, reset>>
disk == <<main, spill, prefix, acknowledged, issued, retired>>
local == <<pc, files, reset>>
ids == 1..Limit
visible == (main \ prefix) \cup (spill \ acknowledged)
readCount == IF Defect = "duplicate"
             THEN Cardinality(main \ prefix) + Cardinality(spill \ acknowledged)
             ELSE Cardinality(visible)
Finish == /\ pc' = "idle" /\ files' = {} /\ reset' = FALSE

Init == /\ main = {} /\ spill = {} /\ prefix = {} /\ acknowledged = {}
        /\ issued = {} /\ retired = {}
        /\ pc = "idle" /\ files = {} /\ reset = FALSE

Publish ==
    \E id \in ids \ issued :
      /\ issued' = issued \cup {id}
      /\ \/ /\ pc = "idle"
            /\ main' = main \cup {id}
            /\ UNCHANGED spill
         \/ /\ spill' = spill \cup {id}
            /\ UNCHANGED main
      /\ UNCHANGED <<local, prefix, acknowledged, retired>>

Begin ==
    /\ pc = "idle"
    /\ pc' = "read"
    /\ reset' \in BOOLEAN
    /\ files' = spill
    /\ UNCHANGED disk

\* The snapshot contains both the carried obligations (abstracted as a
\* ghost retired set) and exact discard boundaries. No file is deleted yet.
Save ==
    /\ pc = "read"
    /\ pc' = "saved"
    /\ prefix' = IF reset /\ Defect # "checkpoint" THEN main ELSE prefix
    /\ acknowledged' = IF reset THEN files ELSE acknowledged
    /\ retired' = IF reset THEN retired \cup main \cup files ELSE retired
    /\ UNCHANGED <<main, spill, issued, files, reset>>

EarlyDelete ==
    /\ pc = "read" /\ reset /\ Defect = "uncommitted"
    /\ main' = {}
    /\ Finish
    /\ UNCHANGED <<spill, prefix, acknowledged, issued, retired>>

Replace ==
    /\ pc = "saved"
    /\ pc' = "replaced"
    /\ main' = IF reset THEN {} ELSE (main \ prefix) \cup (files \ acknowledged)
    /\ prefix' = {}
    /\ UNCHANGED <<spill, acknowledged, issued, retired, files, reset>>

Remove ==
    /\ pc = "replaced"
    /\ \E removed \in SUBSET files :
         /\ spill' = IF Defect = "late" THEN {} ELSE spill \ removed
         /\ acknowledged' = acknowledged \ removed
    /\ Finish
    /\ UNCHANGED <<main, prefix, issued, retired>>

\* Stop after any durable operation. On recovery the volatile file list
\* must be rediscovered. A failed removal is equivalent to retaining a copy.
Crash ==
    /\ pc # "idle"
    /\ Finish
    /\ UNCHANGED disk

Next == Publish \/ Begin \/ Save \/ EarlyDelete \/ Replace \/ Remove \/ Crash
NoLoss == (issued \ retired) \subseteq visible
NoReplay == visible \cap retired = {}
NoDuplicate == readCount = Cardinality(visible)
NoInventedReceipt == visible \subseteq issued
=============================================================================
