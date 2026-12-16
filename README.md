# herdr-pi-widget

`/widget` makes small panels beside Main in the Herdr app. Code gathers the data. A small model judges it. You pick an item and an action, the panel shows exactly what would happen, and only your confirmation runs it. Nothing is applied on its own.

## Requirements

- Pi 1.4 or newer, running in a pane of the Herdr desktop app. `herdr-app` and `hc` must be on PATH.
- macOS. This is the only system checked.
- Outside Herdr, `/widget --help` and the widget list still work. `open` and `close` print a plain error.

## Install

```sh
pi install git:github.com/rimbener/herdr-pi-widget
```

Run `/reload` in Pi, or start Pi again. At start the extension links its panel mod into `~/.config/herdr-app/mods/widget`. It writes nothing into your project until you ask.

## Bundled widgets

| Widget | What |
|---|---|
| `memories` | Suggests project-wide rules from prompts typed in Main. Keep appends one line to `MEMORIES.md`; Dismiss hides it for good. |
| `todos` | One card per task in Main: doing, done, waiting. |

They are not copied anywhere on their own. `/widget add memories` (or `todos`, or `all`) copies one into the project's `.agents/widgets/` folder and trusts it. A widget that is already there is never overwritten, so your edits stay. Saved data (`state.json`, `sample.json`, reports) is not bundled.

## Use

| Command | What happens |
|---|---|
| `/widget` | List saved widgets, and bundled ones you can add |
| `/widget add <name\|all>` | Copy a bundled widget into `.agents/widgets/` |
| `/widget new <name> <text>` | Create a widget. Asks for what the text leaves out, each time with a suggestion, then asks to trust it |
| `/widget trust <name>` | Show what the widget runs, and allow it after you confirm |
| `/widget sample <name>` | Gather live data and save it as `.agents/widgets/<name>/sample.json` |
| `/widget open <name> [--sample]` | Show the panel beside Main and keep it there |
| `/widget refresh <name> [--sample]` | Gather and judge once, now |
| `/widget close <name>` | Remove the panel |
| `/widget --help` | Full guide |

Type a space after `/widget` for the subcommand menu. Widgets save in `.agents/widgets/<name>/` of the folder where Pi runs:

- `widget.json`: source, model, thinking level, actions, refresh time
- `instructions.md`: what the model judges. Edit it freely
- `sample.json`: saved data for repeatable checks. `--sample` pipes it to the source command's stdin, so a gather script can still apply its own filters (dismissed or kept items); a script must print stdin as is when it does not filter it. An MCP source returns the sample without calling the server
- `state.json`: last judged result
- `cleanup.mjs` (optional): runs when the panel closes

Earlier versions used `widgets/` at the project root. `/widget` points out widgets still there; move them to `.agents/widgets/` and update the paths in their `widget.json`.

## Trust

A widget's `widget.json` and the scripts in its folder are code that runs on your machine: the source command on every refresh, an MCP server, `cleanup.mjs` when the panel closes. None of it runs until you trust the widget. `/widget trust <name>` shows the source command, the scripts and what each write action may touch, and asks you to confirm. Trust stores a hash of `widget.json` and every script in the widget folder (in `state/widget/trust.json` of your Pi profile: `~/.pi/agent`, or `PI_CODING_AGENT_DIR`, so a separate profile such as a lab keeps its own trust). A change to any of them needs trust again; data files (`state.json`, `kept.md`, `instructions.md`, ...) do not. If Pi does not trust the project, widgets in it cannot be trusted.

Trust does not cover a script outside the widget folder that the source command calls. Keep a widget's scripts in its folder.

## Design

- **Panel:** a Herdr mod (native UI kit), opened with `pane.split {mod, props}`. It is a real pane, saved with the tab.
- **Data:** a shell command, a script, or an MCP call: `mcp: <cmd args> | <tool> | <json args>` (arguments may be quoted, the JSON may contain `|`), or `mcp: {"command": .., "args": [..], "tool": .., "arguments": {..}}`. The model fetches nothing. Scripts get `WIDGET_MAIN` (Main's terminal), `WIDGET_MAIN_SESSION` (Main's current Pi session file, recorded by this extension in Main; empty until Main has run `/reload` or restarted with it, and `WIDGET_MAIN_SESSION_WHY` says why), `WIDGET_ROOT` and `WIDGET_STATE`.
- **Judge:** `pi -p` with no tools, no extensions and no session. If the model comes from an extension (for example `claude-bridge/...`), the judge asks `pi --list-models` which installed package provides it and loads only that one. `WIDGET_PI_EXTENSIONS` (paths split by `:`) replaces that search. Default model is small and fast, thinking `off`. Model output is checked: only items with a text title, only text fields, each with a length cap.
- **Privacy:** both bundled gather scripts remove secret-looking text (API keys, tokens, passwords, private keys) before the model sees it.
- **No turn on Main:** `/widget` is an extension command. It runs code and sends no message to the model. Only a confirmed "Send to Main" types into Main.
- **Colors:** each item tag gets a color from the Herdr theme: `waiting`/`blocked` red, `working` amber, `done` blue, `ok`/`good`/`low` green, `risky`/`error`/`high` red, `medium`/`warn` yellow, `idle` grey. Override per widget in `widget.json`: `"colors": {"mytag": "ansi5"}` (a theme color name or `#rrggbb`).
- **Keys:** ↑/↓ (or Home/End) select, space expands, `r` refreshes, `x` clears (when on). An action's key (`m`, `w`, `o`, ...), or Enter for a "Send to Main" action, opens a preview of exactly what would be sent, written (path and full text) or opened. `y` or Enter confirms, `n` or Esc cancels. The panel's own keys (`r x e j k y n`) cannot be action keys.
- **Driven from outside:** the panel also takes Herdr commands, which is how [herdr-pi-lab](https://github.com/rimbener/herdr-pi-lab) tests a widget: `widget.key_<key>` presses a key (`key_r`, `key_w`, `key_y`, `key_enter`), and `widget.dump` writes what the panel shows (mode, status, message, items, actions, an open preview) to `.agents/widgets/<name>/.dump.txt`.

## Actions

- **Send to Main** (`"kind": "message"`): types `item.message` into Main. Escape and control characters are removed first.
- **Write** (`"kind": "write"`) needs a target in `widget.json`, one of:
  - `"file"`: a fixed path in the project. The button writes only there, whatever the item says.
  - `"dir"`: a project folder. The model picks `item.file` inside it; `.git`, `.pi`, `.agents`, `.claude`, `.github`, `.vscode`, `node_modules` and `.env` files are refused.

  Also: `"field"` (which item field is written, default `content`), `"append": true`, `"one_line": true`, `"max_length": N` (longer text is refused, never cut), `"record": "<path>"` (after the write, appends the item's id there, so a gather script can hide it next time; if that fails, the write is undone). Paths are checked after following symlinks, so a link cannot carry a write out of the project. A full replace is refused if the file changed after you saw the preview.
- **Open** (`"kind": "open"`): opens `item.url` if it is an `http`/`https` link. A project file is opened in its viewer if it is a document or image (`.md`, `.txt`, `.json`, `.pdf`, `.png`, ...), otherwise only shown in Finder, never run.

Example: `{"id": "keep", "kind": "write", "key": "w", "label": "Keep", "file": "MEMORIES.md", "field": "title", "append": true, "one_line": true, "max_length": 100, "record": ".agents/widgets/memories/kept.md"}`.

## Tuning a widget

Optional keys in `widget.json`:

- `"order": ["waiting","doing","done"]`: sort by tag. Items with other tags are dropped.
- `"max_per_tag": {"done": 5}`: keep at most N items per tag.
- `"clear": true`: add a "Clear all (x)" button. It empties the list and hides those items for 24 h (saved in `cleared.json`; delete that file to undo).
- `"max_age_hours": {"done": 12}`: drop items that kept the same tag for longer than N hours.
- `"item_ids": "<key>"`: keep only items whose id is the id of an entry in the gathered `data[<key>]`, so the model cannot invent an item that an action would then write.

The model is skipped when the gathered data did not change since the last refresh (the gather output, the instructions, the model, the tuning keys and each action's `record` file are hashed). If a refresh fails, the last good list stays and the error shows above it. Gather scripts also get `WIDGET_STATE`, the path of `state.json`, to read the previous items.

## Development

```sh
npm install
npm run check       # typecheck (tsc, JSDoc types in the .mjs files) + tests (node --test)
npm run check:mod   # load the panel mod in Herdr (needs herdr-app)
```

`widget.mjs` is also a CLI: `node widget.mjs <subcommand>` in a project folder (or with `WIDGET_ROOT`). The panel uses its `plan`, `apply` and `cleanup` subcommands.
