# CAP Theorem

# CAP Theorem

The **CAP theorem** (Brewer, 2000; proved by Gilbert & Lynch, 2002) states that a distributed data store cannot simultaneously guarantee all three of the following properties:

- **Consistency (C):** every read receives the most recent write, or an error. Formally, this is *linearizability* — the system behaves as if there were a single copy of the data.
- **Availability (A):** every request received by a non-failing node returns a non-error response, without guarantee that it reflects the latest write.
- **Partition tolerance (P):** the system continues to operate despite an arbitrary number of messages being dropped or delayed between nodes.

**The core insight.** Since network partitions are a fact of life in any distributed system, P is not really optional — you must tolerate them. The theorem's real content is therefore the trade-off: **during a partition, you must choose between consistency and availability.** Either you refuse to serve requests that might return stale data (choose C, sacrifice A), or you serve possibly-stale data (choose A, sacrifice C). When no partition occurs, you can have both.

**The classic categorization:**
- **CP systems** (e.g. HBase, Spanner, etcd, ZooKeeper) reject writes/reads when they cannot confirm consistency, prioritizing correctness.
- **AP systems** (e.g. Cassandra, DynamoDB, Riak) remain responsive, resolving conflicts later via mechanisms like vector clocks or CRDTs.
- **CA systems** exist only in the degenerate sense of running on a single node — not a meaningful distributed-system category.

**Criticisms and refinement.** CAP is often misread as a crude three-way menu. In practice, partitions are rare, and the choice is more granular: **latency vs. consistency** trade-offs occur even *without* partitions. This motivated **PACELC** (Abadi, 2012): if there's a **P**artition, choose **A** or **C**; **E**lse (normal operation), choose **L**atency or **C**onsistency. Real systems also offer tunable consistency (e.g. Cassandra's quorum levels), so labels like "AP" are simplifications.

**Takeaway:** CAP is best understood not as "pick two of three," but as a precise statement that partition tolerance forces a consistency-vs-availability decision, and that designers should reason about their actual failure and latency requirements rather than the slogan.
