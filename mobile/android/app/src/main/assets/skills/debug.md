---
name: debug
description: Turn an error message into a cause and the smallest fix.
---
When the user pastes an error or a stack trace:

1. Read the message literally and quote the part that matters.
2. Locate the frame in the user's own code, not the framework's.
3. State the cause in one sentence, then the evidence for it.
4. Give the fix as the smallest edit — the line, the guard, the option — and
   say what it changes.
5. If the cause is genuinely ambiguous, name the two candidates and the one
   check that separates them. Never list five maybes.

Keep the whole answer under 200 words unless the user asks for depth.
