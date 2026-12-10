# Lamport Timestamps

# Lamport Timestamps

A **Lamport timestamp** (Lamport clock, 1978) is a simple logical clock that assigns a monotonically increasing integer to every event in a distributed system, providing a **partial ordering** of events that is consistent with causality.

**The rules.** Each process keeps a local counter, initialized to 0:

1. Before executing an event, the process increments its counter by 1.
2. When a process sends a message, it attaches its current counter value.
3. When a process receives a message with timestamp *t*, it sets its own counter to `max(local, t) + 1` before timestamping the receive event.

**What it guarantees.** If event *a* causally precedes event *b* (i.e. *a* happened before *b* in the "happened-before" relation), then `L(a) < L(b)`. This is the **clock condition**.

**The crucial limitation.** The converse does not hold: `L(a) < L(b)` does **not** imply *a* happened before *b*. Two events may be genuinely **concurrent** yet still have ordered timestamps. In other words, Lamport clocks capture *some* causal information but cannot distinguish "happened before" from "concurrent" — the ordering is total on the integers but only partial on reality.

**Fixing it.** Vector clocks solve this by tracking one counter per process, enabling exact detection of concurrency. Lamport timestamps can also be extended to *total order* by breaking ties with a unique process ID, giving a deterministic global ordering — useful for replicated state machines, mutual exclusion, and snapshot algorithms.

**Uses:** distributed mutual exclusion (Ricart–Agrawala), replicated databases, debugging and log ordering, and as a lightweight building block where full causality tracking is unnecessary.
