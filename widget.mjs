#!/usr/bin/env node
// /widget as a shell command (also used by the pi extension). Never touches Main's conversation.
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import * as L from "./lib.mjs";

export async function dispatch(argv, { root, ask, say }) {
  const mainArg = argv.find((a) => a.startsWith("--main="))?.slice(7);
  const args = argv.filter((a) => a !== "--sample" && !a.startsWith("--main="));
  const sample = argv.includes("--sample");
  const [cmd, name, ...rest] = args;
  if (!cmd) return say(L.formatList(await L.listWidgets(root)));
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return say(L.HELP);
  switch (cmd) {
    case "list": return say(L.formatList(await L.listWidgets(root)));
    case "new": {
      if (!name) throw new Error("Usage: /widget new <name> <description>");
      const desc = rest.join(" ").trim() || (await ask("Describe the widget", "")) || "";
      if (!desc.trim()) throw new Error("A description is needed.");
      const { dir } = await L.createWidget(root, name, desc, ask, say);
      return say(`Saved ${dir}/ (widget.json, instructions.md).\nNext: /widget sample ${name}   then   /widget open ${name} [--sample]`);
    }
    case "open": {
      if (!name) throw new Error("Usage: /widget open <name> [--sample]");
      const r = await L.openWidget(root, name, { sample });
      return say(r.reused ? `"${name}" already open (pane ${r.pane}), focused.` : `Opened "${name}" beside Main (pane ${r.pane}), ${sample ? "on its saved sample" : "live"}. Press r in the panel to refresh.`);
    }
    case "close": {
      if (!name) throw new Error("Usage: /widget close <name>");
      return say(`Closed "${name}" (pane ${await L.closeWidget(root, name)}).`);
    }
    case "refresh": {
      if (!name) throw new Error("Usage: /widget refresh <name> [--sample]");
      const s = await L.refresh(root, name, { sample, main: mainArg });
      return say(s.status === "ok" ? `${name}: ${s.items.length} items (${s.mode}), written to .agents/widgets/${name}/state.json` : `${name}: error: ${s.error}`);
    }
    case "sample": {
      if (!name) throw new Error("Usage: /widget sample <name>");
      return say(`Saved ${await L.saveSample(root, name, mainArg)} bytes to .agents/widgets/${name}/sample.json`);
    }
    case "install": {
      const r = await L.installMod();
      return say(r.already ? `Mod already linked: ${r.dest}` : `Linked mod: ${r.dest} -> ${new URL("./mod", import.meta.url).pathname}. The Herdr app reloads it live.`);
    }
    default: throw new Error(`Unknown subcommand "${cmd}". /widget --help`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let ask, rl;
  if (process.stdin.isTTY) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    ask = async (q, sug) => { const a = await rl.question(`${q}\n  [Enter = ${sug || "none"}] > `); return a.trim() || sug; };
  } else { // piped answers, one per line, read only when a question is asked
    let lines;
    ask = async (q, sug) => {
      lines ??= (await new Promise((r) => { let b = ""; process.stdin.on("data", (d) => (b += d)).on("end", () => r(b)); })).split("\n");
      const a = (lines.shift() ?? "").trim(); console.log(`${q}\n  > ${a || sug + " (suggestion)"}`); return a || sug;
    };
  }
  try { await dispatch(process.argv.slice(2), { root: process.env.WIDGET_ROOT || process.cwd(), ask, say: (m) => console.log(m) }); }
  catch (e) { console.error("widget: " + e.message); process.exitCode = 1; }
  rl?.close();
}
