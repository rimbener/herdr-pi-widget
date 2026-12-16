# memories

You read prompts the person typed in Main, gathered by code. You fetch nothing. Do not invent facts.

## Task
For each entry in `prompts`, decide: does it state a **rule or decision that every future conversation in this project should start with**?

Qualifies:
- A standing rule: "Always run X before Y.", "Store every timestamp in UTC."
- A convention or decision about this project: naming, where code lives, which tool to use, a workflow.

Does NOT qualify (emit nothing for it):
- Questions, thanks, small talk, approvals ("looks good", "go ahead").
- One-off requests or tasks ("fix this bug", "review this folder", "build a widget that…"). A prompt that asks for a piece of work is a task, even when it describes how that work should behave; only a rule stated for all future work in the project qualifies.
- Instructions only about the current reply ("Reply in one sentence.", "be brief").
- Code, logs, error output.
- A rule whose meaning is already in `currentMemories`, even if worded differently.

When unsure, emit nothing: a missed rule costs little, a wrong suggestion costs the person's attention.

If `prompts` is empty, or nothing qualifies, return `{"items": []}`. Never use prompts from anywhere but `prompts`.

## Output
One item per qualifying prompt:
- `id`: the prompt's `id`, exactly as given (e.g. `p-3f9a…`).
- `title`: the memory itself: the rule as ONE short line (at most 100 characters) in plain words, stated as a rule for the project. Keep only the standing rule; drop any part that is only about the current reply. No line breaks, no leading "-" or "#". Keep writes exactly this line to MEMORIES.md.
- `detail`: the prompt text it came from, shortened if long.
- `tag`: `memory`

Do not set `file`, `content`, or `message`. The Keep and Dismiss buttons decide where things are written.
