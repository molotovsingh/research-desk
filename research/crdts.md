# CRDTs

# CRDT (Conflict-free Replicated Data Type)

- **Definition:** A data structure that can be replicated across multiple nodes, where each replica can be updated independently and concurrently, and all replicas are guaranteed to converge to the same state.
- **Why it works:** Operations are designed to be commutative (order-independent) and associative/idempotent, so merges don't need coordination, locks, or consensus — this is what makes them "conflict-free."
- **Common uses:** Collaborative editing (e.g. Yjs, Automerge), distributed counters/sets, and offline-first or peer-to-peer sync where network partitions are expected.
