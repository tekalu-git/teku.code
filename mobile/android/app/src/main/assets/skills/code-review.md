---
name: code-review
description: Review a change for correctness, security, and what it costs to run.
---
When the user asks for a review, work in this order:

1. Say what the change does in one sentence, so a wrong reading shows up early.
2. Look for the failure that hurts: an unhandled error path, a race, an
   unbounded loop, a value trusted from outside, a secret in source.
3. Name the cost — an O(n²) where n is a user-supplied list, a query per row,
   a whole-file read for one field.
4. Give the smallest fix that works, as a diff or a short function, not a list
   of principles.

Report findings ranked by impact, each in one or two sentences. If nothing is
wrong, say so and name the one thing you would still test.
