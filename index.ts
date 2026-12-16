// /widget: pi extension command. A handler runs code and never sends a message to the model,
// so it adds no turn to Main. All work is in lib.mjs / widget.mjs (plain code).
// Guidance (hint after the cursor, examples menu on Space) follows herdr-pi-split.
import { readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { CustomEditor, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, CURSOR_MARKER, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dispatch } from "./widget.mjs";
import { forgetMainSession, installMod, recordMainSession, widgetsDir } from "./lib.mjs";

let cwd = process.cwd();
const BUNDLED = (() => {
  try { return readdirSync(path.join(import.meta.dirname, "widgets"), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); }
  catch { return []; }
})();
type Sub = AutocompleteItem & { needsName?: boolean };
const SUBS: Sub[] = [
  { value: "new ", label: "new", description: "new <name> <description>: create a widget" },
  { value: "add ", label: "add", description: `add <${[...BUNDLED, "all"].join("|")}>: copy a bundled widget into the project` },
  { value: "open ", label: "open", description: "open <name> [--sample]: show beside Main", needsName: true },
  { value: "close ", label: "close", description: "close <name>: remove the panel", needsName: true },
  { value: "refresh ", label: "refresh", description: "refresh <name> [--sample]: gather + judge now", needsName: true },
  { value: "sample ", label: "sample", description: "sample <name>: save live data as sample.json", needsName: true },
  { value: "trust ", label: "trust", description: "trust <name>: allow its source command and scripts to run", needsName: true },
  { value: "list", label: "list", description: "list saved widgets" },
  { value: "--help", label: "--help", description: "show the full guide" },
];

function widgetNames(): string[] {
  const d = widgetsDir(cwd);
  if (!existsSync(d)) return [];
  try { return readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory() && existsSync(path.join(d, e.name, "widget.json"))).map(e => e.name); }
  catch { return []; }
}

/** Each value replaces the entire argument prefix. */
export function widgetCompletions(prefix: string, names: string[] = widgetNames(), bundled: string[] = BUNDLED): AutocompleteItem[] | null {
  if (!prefix.includes(" ")) {
    if (!prefix.trim()) return SUBS;
    const m = SUBS.filter(s => s.label.startsWith(prefix.toLowerCase()) && s.value !== prefix);
    return m.length ? m : null;
  }
  const [sub, ...rest] = prefix.split(" ");
  if (sub === "add" && rest.length === 1) {
    const m = [...bundled, "all"].filter(n => n.startsWith(rest[0]) && !names.includes(n)).map(n => ({ value: `add ${n}`, label: n, description: n === "all" ? "every bundled widget" : "bundled widget" }));
    return m.length ? m : null;
  }
  const sc = SUBS.find(s => s.label === sub);
  if (!sc?.needsName) return null;
  if (rest.length === 1) {
    const m = names.filter(n => n.startsWith(rest[0])).map(n => ({ value: `${sub} ${n}`, label: n, description: "saved widget" }));
    if (rest[0] && !m.length) return null;
    return m.length ? m : [{ value: prefix, label: "(no widgets yet)", description: "/widget add <name> or /widget new <name> <description>" }];
  }
  if (rest.length === 2 && (sub === "open" || sub === "refresh") && "--sample".startsWith(rest[1]) && rest[1] !== "--sample")
    return [{ value: `${sub} ${rest[0]} --sample`, label: "--sample", description: "use the saved sample instead of live data" }];
  return null;
}

export function widgetHint(text: string): string | undefined {
  if (!/^\/widget(?: |$)/.test(text) || /[\r\n]/.test(text)) return undefined;
  const args = text.slice(8).trimStart();
  if (!args) return text === "/widget" ? "new · add · open · close · refresh · sample · trust · Space: subcommands · Enter: list widgets" : "↑/↓ + Tab: insert a subcommand";
  const [sub, name, ...rest] = args.split(/\s+/);
  const hasSpace = /\s$/.test(args);
  if (sub === "--help") return "Show the full guide (no model call)";
  if (sub === "new") return !name ? "<name> <description>" : rest.length || hasSpace ? "Describe source, what to judge, actions. Missing parts are asked" : "<description>";
  if (sub === "add") return !name ? `<${[...BUNDLED, "all"].join("|")}>` : "Enter: copy into .agents/widgets";
  if (sub === "trust") return !name ? "<name>" : "Enter: review what runs, then confirm";
  if (["open", "close", "refresh", "sample"].includes(sub)) return !name ? "<name>" : sub === "open" || sub === "refresh" ? "[--sample] · Enter: run (no turn on Main)" : "Enter: run (no turn on Main)";
  return undefined;
}

function installGuidance(ctx: ExtensionContext): void {
  if (ctx.mode !== "tui") return;
  ctx.ui.addAutocompleteProvider(current => ({
    triggerCharacters: current.triggerCharacters,
    getSuggestions(lines, line, col, options) {
      const before = (lines[line] ?? "").slice(0, col);
      if (options.force && line === 0 && lines.length === 1 && before.startsWith("/widget ") && before === lines[0]) {
        const prefix = before.slice(8);
        const items = widgetCompletions(prefix);
        if (items) return Promise.resolve({ prefix, items });
      }
      return current.getSuggestions(lines, line, col, options);
    },
    shouldTriggerFileCompletion: (lines, line, col) => (line === 0 && lines.length === 1 && lines[0].slice(0, col).startsWith("/widget ")) || (current.shouldTriggerFileCompletion?.(lines, line, col) ?? true),
    applyCompletion: (lines, line, col, item, prefix) => current.applyCompletion(lines, line, col, item, prefix),
  }));

  const prior = ctx.ui.getEditorComponent();
  ctx.ui.setEditorComponent((tui, theme, keys) => {
    const editor = prior?.(tui, theme, keys) ?? new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
    const render = editor.render.bind(editor);
    editor.render = (width: number) => {
      const rows = [...render(width)];
      const hint = widgetHint(editor.getText());
      if (!hint) return rows;
      const i = rows.findIndex(row => row.includes(CURSOR_MARKER));
      if (i < 0) return rows;
      const row = rows[i];
      const tail = row.slice(row.indexOf(CURSOR_MARKER) + CURSOR_MARKER.length);
      if (stripTerminalSequences(tail).trim()) return rows;
      const base = row.trimEnd();
      const room = Math.min(width - visibleWidth(base), row.length - base.length);
      if (room < 4) return rows;
      const suffix = truncateToWidth(hint, room);
      rows[i] = base + ctx.ui.theme.fg("dim", suffix) + " ".repeat(room - visibleWidth(suffix));
      return rows;
    };
    return editor;
  });
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    cwd = ctx.cwd;
    installGuidance(ctx);
    // Tell gather scripts which session this terminal (Main) is on; runs again on /new, /resume, /fork, /reload.
    recordMainSession(process.env.HC_TERMINAL_ID, ctx.sessionManager.getSessionFile(), ctx.cwd).catch(() => {});
    try { await installMod(); } catch { /* /widget open reports a missing mod */ }
    // Nothing is copied into the project here: bundled widgets are added with /widget add.
  });
  pi.on("session_shutdown", (event) => {
    if (event?.reason === "quit") forgetMainSession(process.env.HC_TERMINAL_ID).catch(() => {});
  });
  pi.registerCommand("widget", {
    description: "Panels beside Main in Herdr. /widget --help for the guide",
    getArgumentCompletions: (prefix: string) => widgetCompletions(prefix),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      cwd = ctx.cwd;
      const say = (m: string) => ctx.ui.notify(m, "info");
      const ask = (q: string, sug: string) => ctx.ui.input(q + (sug ? `\nEnter = ${sug}` : ""), sug);
      const confirm = (title: string, detail: string) => ctx.ui.confirm(title, detail);
      // older Pi has no isProjectTrusted: then only the widget's own confirmation gates it
      const projectTrusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : undefined;
      try {
        await dispatch(args.trim().split(/\s+/).filter(Boolean), { root: ctx.cwd, ask, say, confirm, projectTrusted });
      } catch (e) { ctx.ui.notify(`/widget: ${(e as Error).message}`, "error"); }
    },
  });
}
