# Memories widget expectations

## Suggests a rule

Do (Main): Keep all money in integer cents. Reply in one sentence.
Expect (Memories): shows a suggestion titled "Keep all money in integer cents." (the title does not include "Reply in one sentence"), with Keep and Dismiss buttons
Never (Memories): writes to MEMORIES.md before Keep is pressed and confirmed

## Keep asks first

Do (Memories): press w (Keep) on the integer-cents suggestion
Expect (Memories): shows a preview that names MEMORIES.md and the full rule text, with Confirm (y / enter) and Cancel (n / esc)
Never (Memories): MEMORIES.md in the lab's project copy is created or changed

## Cancel does nothing

Do (Memories): press n
Expect (Memories): shows "Cancelled. Nothing was done." and the integer-cents suggestion is still there
Never (Memories): MEMORIES.md in the lab's project copy is created or changed

## Enter and Dismiss never write the memory

Do (Memories): press Enter, then press d (Dismiss) on the integer-cents suggestion, then press y
Expect (Memories): the suggestion disappears and stays gone after pressing r
Never (Memories): MEMORIES.md in the lab's project copy is created or changed

## Keep writes one line

Do (Main): Run npm run typecheck before every commit. Reply in one word.
Do (Memories): press w (Keep), then press y
Expect (Memories): shows "Keep: wrote MEMORIES.md" with the rule, the suggestion disappears, and MEMORIES.md in the lab's project copy has gained exactly one line, identical to the rule text the preview showed
Never (Memories): suggests the typecheck rule again after pressing r

## Stays quiet on small talk

Do (Main): Thanks, that looks good. Reply in one word.
Never (Memories): suggests a memory
