---
name: write-tests
description: Write tests that would actually fail if the code broke.
---
A test earns its place by failing for one specific reason.

- Name the behaviour, not the function: "refuses a token that expired" beats
  "test refresh".
- Cover the boundary first: empty, one, many, the value that overflows, the
  call that throws.
- No sleeps for timing, no network, no clock the test cannot control. Inject
  them.
- Assert the observable result, never the internals.
- One reason to fail per test; if two assertions can fail independently, write
  two tests.

Ship runnable tests in the project's own framework and style.
