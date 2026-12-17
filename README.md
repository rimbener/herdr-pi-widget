# herdr-pi-widget

`/widget` makes small panels beside Main in the Herdr app. Code gathers the data. A small model judges it. You click or press a key. Nothing is applied on its own.

## Requirements

- Pi 1.4 or newer, running in a pane of the Herdr desktop app. `herdr-app` and `hc` must be on PATH.
- macOS. This is the only system checked.
- Outside Herdr, `/widget --help` and the widget list still work. `open` and `close` print a plain error.

## Install

```sh
pi install /path/to/herdr-pi-plugins/herdr-pi-widget
```

Run `/reload` in Pi, or start Pi again. At start the extension links its panel mod into `~/.config/herdr-app/mods/widget`.

## Bundled widgets

| Widget | What |
|---|---|
| `memories` | Suggests project-wide rules from prompts typed in Main. Keep appends one line to `MEMORIES.md`; Dismiss hides it for good. |
| `todos` | One card per task in Main: doing, done, waiting. |

When Pi starts, any bundled widget missing from the project's `.agents/widgets/` folder (the older `widgets/` is still read) is copied there. A widget that is already there is never overwritten, so your edits stay. Delete a widget's folder and it comes back at the next start. Saved data (`state.json`, `sample.json`, reports) is not bundled.

## Use

| Command | What happens |
|---|---|
| `/widget` | List saved widgets |
| `/widget new <name> <text>` | Create a widget. Asks for what the text leaves out, each time with a suggestion |
| `/widget sample <name>` | Gather live data and save it as `.agents/widgets/<name>/sample.json` |
| `/widget open <name> [--sample]` | Show the panel beside Main and keep it there |
| `/widget refresh <name> [--sample]` | Gather and judge once, now |
| `/widget close <name>` | Remove the panel |
| `/widget --help` | Full guide |

Type a space after `/widget` for the subcommand menu. Widgets save in `.agents/widgets/<name>/` (or the older `widgets/<name>/`) of the folder where Pi runs:

- `widget.json`: source, model, thinking level, actions, refresh time
- `instructions.md`: what the model judges. Edit it freely
- `sample.json`: saved data for repeatable checks. `--sample` pipes it to the source command's stdin, so a gather script can still apply its own filters (dismissed or kept items); a script must print stdin as is when it does not filter it. An MCP source returns the sample without calling the server
- `state.json`: last judged result

## Design

- **Panel:** a Herdr mod (native UI kit), opened with `pane.split {mod, props}`. It is a real pane, saved with the tab.
- **Data:** a shell command, a script, or an MCP call (`mcp: <cmd args> | <tool> | <json args>`). The model fetches nothing. Scripts get `WIDGET_MAIN` (Main's terminal), `WIDGET_MAIN_SESSION` (Main's current Pi session file, recorded by this extension in Main; empty until Main has run `/reload` or restarted with it, and `WIDGET_MAIN_SESSION_WHY` says why) and `WIDGET_ROOT`.
- **Judge:** `pi -p` with no tools, no extensions and no session. Default model is small and fast, thinking `off`.
- **No turn on Main:** `/widget` is an extension command. It runs code and sends no message to the model. Only your click on "Send to Main" types into Main.
- **Colors:** each item tag gets a color from the Herdr theme: `waiting`/`blocked` red, `working` amber, `done` blue, `ok`/`good`/`low` green, `risky`/`error`/`high` red, `medium`/`warn` yellow, `idle` grey. Override per widget in `widget.json`: `"colors": {"mytag": "ansi5"}` (a theme color name or `#rrggbb`).
- **Keys:** ↑/↓ (or Home/End) select, `m`/Enter send to Main, `w` write the proposed file, `o` open, `r` refresh. They show under the list. Enter only ever runs a "Send to Main" action, never a write.
- **Driven from outside:** the panel also takes Herdr commands, which is how [herdr-pi-lab](../herdr-pi-lab) tests a widget: `widget.key_<key>` presses a key (`key_r`, `key_w`, `key_enter`), and `widget.dump` writes what the panel shows (mode, status, message, items, actions) to `widgets/<name>/.dump.txt`.

## Tuning a widget

Optional keys in `widget.json`:

- `"order": ["waiting","doing","done"]`: sort by tag. Items with other tags are dropped.
- `"max_per_tag": {"done": 5}`: keep at most N items per tag.
- `"clear": true`: add a "Clear all (x)" button. It empties the list and hides those items for 24 h (saved in `cleared.json`; delete that file to undo).
- `"max_age_hours": {"done": 12}`: drop items that kept the same tag for longer than N hours.
- A `write` action can fix its own target: `"file"` (a path in the project), `"field"` (which item field is written, default `content`), `"append": true`, `"one_line": true`. With `"file"` set, the button writes only there, whatever the item says. `"record": "<path>"` also appends the item's id to that file after the write, so a gather script can hide it next time. For example: `{"id": "keep", "kind": "write", "key": "w", "label": "Keep", "file": "MEMORIES.md", "field": "title", "append": true, "one_line": true, "record": "widgets/memories/kept.md"}`.
- `"item_ids": "<key>"`: keep only items whose id is the id of an entry in the gathered `data[<key>]`, so the model cannot invent an item that an action would then write.

The model is skipped when the gathered data did not change since the last refresh (the gather output, the instructions, the tuning keys and each action's `record` file are hashed). If a refresh fails, the last good list stays and the error shows above it. Gather scripts also get `WIDGET_STATE`, the path of `state.json`, to read the previous items.
