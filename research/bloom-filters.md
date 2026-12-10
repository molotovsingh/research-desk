# Bloom Filters

# Bloom Filters

A Bloom filter is a space-efficient probabilistic set membership structure: a bit array plus several hash functions. Adding an element sets several bits; querying checks whether all are set.

**Trade-off:** it supports no false negatives, but does produce false positives — an element may be reported present when it isn't. More bits/hashes reduce false positives at the cost of space.

No deletion, and no way to enumerate members.
