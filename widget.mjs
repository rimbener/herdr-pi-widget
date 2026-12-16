#!/usr/bin/env node
// @ts-check
// /widget as a shell command (also used by the pi extension and by the panel). Never touches Main's conversation.
import readline from "node:readline/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as L from "./lib.mjs";

/**
 * @typedef {{
 *   root: string,
 *   ask: (q: string, sug: string) => Promise<string | undefined>,
 *   say: (m: string) => void,
 *   confirm: (title: string, detail: string) => Promise<boolean>,
 *   projectTrusted?: boolean,
 * }} Io
 */

/** Flags are read only by the subcommands that take them, so a description may contain "--sample". @param {string[]} words */
function flags(words) {
  /** @type {{ sample: boolean, main?: string, token?: string, rest: string[] }} */
  const f = { sample: false, rest: [] };
  for (const w of words) {
    if (w === "--sample") f.sample = true;
    else if (w.startsWith("--main=")) f.main = w.slice(7);
    else if (w.startsWith("--token=")) f.token = w.slice(8);
    else f.rest.push(w);
  }
  return f;
}

/** @param {string} root @param {string} name @param {Io} io */
async function confirmTrust(root, name, io) {
  if (io.projectTrusted === false) throw new Error("Pi does not trust this project, so its widgets cannot be trusted. Trust the project in Pi first.");
  const [title, ...detail] = (await L.trustSummary(root, name)).split("\n");
  if (!(await io.confirm(title, detail.join("\n")))) return false;
  await L.trustWidget(root, name);
  return true;
}

/** @param {string[]} argv @param {Io} io */
export async function dispatch(argv, io) {
  const { root, ask, say } = io;
  // The panel passes the state folder of the Pi that opened it (trust, Main's session), whatever env it runs in.
  const sd = argv.find((w) => w.startsWith("--state-dir="));
  if (sd) process.env.WIDGET_STATE_DIR = sd.slice(12);
  const [cmd, ...words] = argv.filter((w) => !w.startsWith("--state-dir="));
  if (!cmd) return say(L.formatList(await L.listWidgets(root)));
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return say(L.HELP);
  switch (cmd) {
    case "list": return say(L.formatList(await L.listWidgets(root)));
    case "add": {
      if (!words.length) throw new Error(`Usage: /widget add <name|all>. Bundled: ${(await L.bundledWidgets()).join(", ")}`);
      const { added, skipped } = await L.addBundled(root, words);
      const out = [];
      if (added.length) out.push(`Added ${added.join(", ")} to ${L.WIDGETS_REL}/ (trusted). Open one: /widget open ${added[0]}`);
      if (skipped.length) out.push(`Already there, left as is: ${skipped.join(", ")}`);
      return say(out.join("\n"));
    }
    case "new": {
      const [name, ...rest] = words;
      if (!name) throw new Error("Usage: /widget new <name> <description>");
      L.checkName(name);
      const desc = rest.join(" ").trim() || (await ask("Describe the widget", "")) || "";
      if (!desc.trim()) throw new Error("A description is needed.");
      const { dir } = await L.createWidget(root, name, desc, ask, say);
      const trusted = await confirmTrust(root, name, io);
      return say(`Saved ${dir}/ (widget.json, instructions.md)${trusted ? "" : `, not trusted yet: /widget trust ${name} when you are ready`}.\nNext: /widget sample ${name}   then   /widget open ${name} [--sample]`);
    }
    case "trust": {
      const [name] = words;
      if (!name) throw new Error("Usage: /widget trust <name>");
      await L.loadSpec(root, name);
      return say((await confirmTrust(root, name, io)) ? `Trusted "${name}". It needs trust again if widget.json or a script in its folder changes.` : "Not trusted. Nothing changed.");
    }
    case "open": {
      const f = flags(words), [name] = f.rest;
      if (!name) throw new Error("Usage: /widget open <name> [--sample]");
      const r = await L.openWidget(root, name, { sample: f.sample });
      return say(r.reused ? `"${name}" already open (pane ${r.pane}), focused.` : `Opened "${name}" beside Main (pane ${r.pane}), ${f.sample ? "on its saved sample" : "live"}. Press r in the panel to refresh.`);
    }
    case "close": {
      const [name] = words;
      if (!name) throw new Error("Usage: /widget close <name>");
      return say(`Closed "${name}" (pane ${await L.closeWidget(root, name)}).`);
    }
    case "refresh": {
      const f = flags(words), [name] = f.rest;
      if (!name) throw new Error("Usage: /widget refresh <name> [--sample]");
      const s = await L.refresh(root, name, { sample: f.sample, main: f.main });
      return say(s.status === "ok" ? `${name}: ${s.items.length} items (${s.mode}), written to ${L.WIDGETS_REL}/${name}/state.json` : `${name}: error: ${s.error}`);
    }
    case "sample": {
      const f = flags(words), [name] = f.rest;
      if (!name) throw new Error("Usage: /widget sample <name>");
      return say(`Saved ${await L.saveSample(root, name, f.main)} bytes to ${L.WIDGETS_REL}/${name}/sample.json`);
    }
    // Used by the panel: JSON out, errors included, so the panel can show them.
    case "plan":
    case "apply": {
      const f = flags(words), [name, action, item] = f.rest;
      try {
        if (!name || !action || item == null) throw new Error(`Usage: widget.mjs ${cmd} <name> <action-id> <item-id> [--main=t1]${cmd === "apply" ? " --token=<from plan>" : ""}`);
        if (cmd === "plan") return say(JSON.stringify({ ok: true, ...(await L.planAction(root, name, action, item, { main: f.main })) }));
        return say(JSON.stringify({ ok: true, message: await L.applyAction(root, name, action, item, { main: f.main, token: f.token ?? "" }) }));
      } catch (e) { return say(JSON.stringify({ ok: false, error: String(/** @type {any} */ (e)?.message ?? e) })); }
    }
    case "cleanup": {
      const [name] = words;
      if (!name) throw new Error("Usage: widget.mjs cleanup <name>");
      return say((await L.cleanup(root, name)) ? `Ran cleanup.mjs of "${name}".` : `"${name}" has no cleanup.mjs.`);
    }
    case "install": {
      const r = await L.installMod();
      return say(r.already ? `Mod already linked: ${r.dest}` : `Linked mod: ${r.dest} -> ${new URL("./mod", import.meta.url).pathname}. The Herdr app reloads it live.`);
    }
    default: throw new Error(`Unknown subcommand "${cmd}". /widget --help`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  /** @type {Io["ask"]} */
  let ask;
  /** @type {readline.Interface | undefined} */
  let rl;
  if (process.stdin.isTTY) {
    const r = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl = r;
    ask = async (q, sug) => { const a = await r.question(`${q}\n  [Enter = ${sug || "none"}] > `); return a.trim() || sug; };
  } else { // piped answers, one per line, read only when a question is asked
    /** @type {string[] | undefined} */
    let lines;
    ask = async (q, sug) => {
      lines ??= (await new Promise((/** @type {(v: string) => void} */ r) => { let b = ""; process.stdin.on("data", (d) => (b += d)).on("end", () => r(b)); })).split("\n");
      const a = ((lines ?? []).shift() ?? "").trim(); console.log(`${q}\n  > ${a || sug + " (suggestion)"}`); return a || sug;
    };
  }
  /** @type {Io["confirm"]} */
  const confirm = async (title, detail) => /^y(es)?$/i.test(((await ask(`${title}\n${detail}\nType yes to confirm`, "no")) ?? "").trim());
  try { await dispatch(process.argv.slice(2), { root: process.env.WIDGET_ROOT || process.cwd(), ask, say: (m) => console.log(m), confirm }); }
  catch (e) { console.error("widget: " + /** @type {Error} */ (e).message); process.exitCode = 1; }
  rl?.close();
}
