# Consistent Hashing

**Consistent hashing** is a technique for distributing data across a set of nodes such that adding or removing a node remaps only a small fraction of keys, rather than nearly all of them.

**The problem it solves.** With naive hashing — `node = hash(key) % N` — changing the number of nodes *N* changes the mapping for almost every key, forcing a mass reshuffle. In a cache or sharded store, that means a storm of misses and data movement on every scaling event.

**How it works.** Both keys and nodes are hashed onto the same circular space, often called the **hash ring** (e.g. 0 to 2³²−1). A key is assigned to the first node encountered walking clockwise from the key's position. Adding a node inserts it into the ring and claims only the keys in the arc between it and its predecessor; removing a node hands its arc to its successor. On average, only **K/N** keys move when the cluster changes from K keys and N nodes.

**Virtual nodes.** A single hash position per node creates two problems: uneven load (nodes land unevenly on the ring) and poor balance when nodes differ in capacity. The standard fix is **virtual nodes**: each physical node is hashed to many positions on the ring. This smooths distribution, and lets a more powerful machine own proportionally more vnodes. It also eases recovery — a failed node's load spreads across many peers rather than dumping onto one successor.

**Replication.** Real systems walk the ring multiple times to place replicas on distinct physical nodes, commonly with rack- or zone-awareness so copies don't share a failure domain.

**Where it's used:** Amazon Dynamo, Cassandra, Riak, memcached clients, Discord's storage layer, and many CDNs and load balancers — anywhere nodes join, leave, and fail continuously.
