# Raft vs Paxos

# Raft vs Paxos

Both Raft and Paxos are **consensus algorithms**: they let a cluster of nodes agree on a single value (and, by extension, a replicated log) even when some nodes crash or messages are delayed. They share the same theoretical foundation — a quorum-based, leader-driven protocol where a proposal is committed once a majority has acknowledged it. The differences are mostly about *understandability* and *completeness of specification*.

**Paxos** (Lamport, 1998) is the original, more general formulation. Its basic form, Single-Decree Paxos, has two phases: a *prepare* phase, where a proposer collects promises from a majority, and an *accept* phase, where it gets that majority to accept a value. Multi-Paxos extends this to a log of values by electing a stable leader and skipping the prepare phase for subsequent entries. Paxos is minimal and elegant, but notoriously difficult to implement — the paper leaves gaping details (leader election, log repair, membership changes) unspecified, so real systems diverge widely.

**Raft** (Ongaro & Ousterhout, 2014) was designed explicitly as a more understandable alternative. It decomposes consensus into three relatively independent subproblems: **leader election**, **log replication**, and **safety**. Raft enforces stronger constraints than Paxos, e.g. a strict log-matching property and a restriction that only servers with up-to-date logs can become leader. These constraints simplify reasoning and make the algorithm easier to implement correctly. Raft also specifies cluster membership changes and snapshotting out of the box — Paxos does not.

**Key trade-offs:**
- *Understandability:* Raft wins clearly; it was designed for it and validated in user studies.
- *Generality/efficiency:* Paxos is more general and can be marginally more efficient in some variants; Raft trades some flexibility for clarity.
- *Ecosystem:* Both are battle-tested. Paxos underlies Google Chubby/Spanner; Raft underlies etcd, Consul, CockroachDB, TiKV, and HashiCorp tooling.

In practice, choose Raft for a new system unless you have a specific reason to need Paxos's generality.
