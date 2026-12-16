// Widget panel. Shows .agents/widgets/<name>/state.json. Applies nothing unless you confirm it:
// an action key first shows exactly what would be sent, written or opened (from `widget.mjs plan`),
// and only y / Enter / the Confirm button runs it (`widget.mjs apply`, which refuses if it changed).
import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, props, readTextFile, writeTextFile, nextCommand, checking, agents } from "herdr";

// Tag -> theme color name. widget.json "colors": {"tag": "theme-name or #hex"} overrides.
const TAG_COLORS = {
  waiting: "blocked", blocked: "blocked", risky: "ansi1", error: "ansi1", failed: "ansi1", high: "ansi1",
  working: "working", running: "working", doing: "working", medium: "ansi3", warn: "ansi3",
  done: "done", ok: "ansi2", good: "ansi2", low: "ansi2", idle: "idle", unknown: "unknown",
};
// Keys the panel uses itself (same list as spec.mjs RESERVED_KEYS): an action with one of these is not shown.
const RESERVED = ["up", "down", "j", "k", "home", "end", "r", "x", "e", "space", " ", "enter", "y", "n", "escape"];
const join = (...p) => p.join("/").replace(/\/+/g, "/");
const WIDGETS = ".agents/widgets";

export default class Widget extends View {
  init(_p, cx) {
    this.p = { name: "(check)", mode: "live", ...(props() ?? {}) };
    this.dir = join(this.p.root ?? "", WIDGETS, this.p.name);
    this.handle = cx.focus_handle();
    this.state = null; this.spec = null; this.sel = 0; this.ov = {}; this.msg = ""; this.busy = false;
    this.confirm = null; // { action, itemId, preview, token } while a preview waits for y / n
    if (checking() || !this.p.root) return;
    cx.spawn(async (cx) => {
      try { this.spec = JSON.parse((await readTextFile(join(this.dir, "widget.json"))) ?? "{}"); }
      catch (e) { this.spec = {}; this.msg = "widget.json is not valid JSON: " + (e.message ?? e); }
      await this.load(cx);
      this.refresh(cx);
      const every = (this.spec.refresh_seconds ?? 0) * 1000;
      if (every > 0) cx.timer.every(every, (cx) => this.refresh(cx));
      // pick up state.json written by /widget refresh, and watch Main's status
      cx.timer.every(1000, (cx) => { this.load(cx); this.watchMain(cx); });
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        else if (c?.startsWith?.("key_")) { const key = c.slice(4); this.onKey({ key }, cx); }
        else if (c === "dump") { await this.dump(cx); }
        cx.notify();
      }
    });
  }

  async load(cx) {
    const t = await readTextFile(join(this.dir, "state.json"));
    if (t == null) return;
    if (t === this.raw) return;
    this.raw = t;
    try { this.state = JSON.parse(t); } catch { return; }
    const items = this.items(), keys = items.map((i) => this.key(i));
    const i = this.selKey ? keys.indexOf(this.selKey) : -1;
    this.sel = i >= 0 ? i : Math.max(0, Math.min(this.sel, items.length - 1));
    for (const k of Object.keys(this.ov)) { const j = keys.indexOf(k); if (j >= 0 && this.ov[k].tag !== this.tag(items[j])) delete this.ov[k]; } // keep overrides for items missing for a refresh
    if (Object.keys(this.ov).length > 100) this.ov = {};
    // a preview for an item that is gone is no longer true
    if (this.confirm && !items.some((it) => String(it.id) === this.confirm.itemId)) { this.confirm = null; this.msg = "That item is gone: the list changed."; }
    cx.notify();
  }

  // The widget's cleanup.mjs runs through widget.mjs, which runs it only if the widget is trusted.
  async close(_cx) {
    if (!this.p.root || !this.p.kit) return;
    if ((await readTextFile(join(this.dir, "cleanup.mjs"))) == null) return;
    await exec("node", [join(this.p.kit, "widget.mjs"), "cleanup", this.p.name, ...this.stateArg()], { cwd: this.p.root, timeout: 30000 }).catch(() => {});
  }

  async dump(_cx) {
    const lines = [`${this.p.name} · ${this.state?.mode ?? this.p.mode} · ${this.state?.status ?? "unknown"} · ${this.state?.at ?? ""}`];
    if (this.busy) lines.push("refreshing…");
    if (this.msg) lines.push(`message: ${this.msg}`);
    if (this.state?.error) lines.push(`error: ${this.state.error}`);
    for (const it of this.items()) {
      const open = this.isOpen(it) ? "▾" : "▸";
      lines.push(`${open} [${it.tag ?? ""}] ${it.title} (id: ${it.id ?? ""})`);
      if (it.detail) lines.push(`  ${it.detail}`);
    }
    if (this.items().length === 0) lines.push("(no items)");
    const acts = this.actions();
    if (acts.length) lines.push("actions: " + acts.map((a) => `${a.label} (${a.key})`).join(", "));
    if (this.spec?.clear) lines.push("Clear all (x)");
    lines.push("Refresh (r)");
    if (this.confirm) lines.push("confirm (y / enter, n / esc):", this.confirm.preview);
    const file = join(this.dir, ".dump.txt");
    // Write the dump via Herdr's API, passing the current content so it does not treat the
    // file as an external draft, and avoiding any shell interpretation of model text.
    const text = lines.join("\n") + "\n";
    const cur = await readTextFile(file);
    writeTextFile(file, text, cur).catch(() => {});
  }

  // Main's status changed: refresh soon, at most every 5 s. Called from the 1 s timer, never from render.
  watchMain(cx) {
    if (!this.spec) return;
    const a = agents().find((x) => x.address === this.p.main);
    const key = a ? `${a.status}:${a.since}` : null;
    if (this.mainKey === undefined) { this.mainKey = key; return; }
    if (key === this.mainKey) return;
    this.mainKey = key;
    if (this.mainPending) return;
    this.mainPending = true;
    const wait = Math.max(500, 5000 - (Date.now() - (this.lastRefresh ?? 0)));
    cx.timer.after(wait, (cx) => {
      this.mainPending = false; this.refresh(cx);
      if (a?.status !== "working") cx.timer.after(4000, (cx) => this.refresh(cx)); // session file can lag the status; unchanged data skips the model
    });
  }

  refresh(cx) {
    if (this.busy) { this.again = true; return; }
    this.lastRefresh = Date.now();
    this.busy = true; cx.notify();
    cx.spawn(async (cx) => {
      const args = [join(this.p.kit, "widget.mjs"), "refresh", this.p.name];
      if (this.p.mode === "sample") args.push("--sample");
      if (this.p.main) args.push(`--main=${this.p.main}`);
      args.push(...this.stateArg());
      try { await exec("node", args, { cwd: this.p.root, timeout: 330000 }); }
      catch (e) { this.msg = "refresh failed: " + e; }
      this.busy = false;
      await this.load(cx);
      cx.notify();
      if (this.clearPending) { this.clearPending = false; await this.clearAll(cx); }
      if (this.again) { this.again = false; this.refresh(cx); }
    });
  }

  tagColor(tag, t) {
    if (!tag) return t.border;
    const k = String(tag).toLowerCase();
    const name = this.spec?.colors?.[tag] ?? this.spec?.colors?.[k] ?? TAG_COLORS[k];
    if (typeof name !== "string") return t.muted;
    return name.startsWith("#") ? name : (t[name] ?? t.muted);
  }

  // The state folder of the Pi that opened the panel (trust, Main's session record).
  stateArg() { return this.p.stateDir ? [`--state-dir=${this.p.stateDir}`] : []; }

  items() { const i = this.state?.items; return Array.isArray(i) ? i.filter((x) => x && typeof x.title === "string") : []; }
  key(it) { return String(it.id ?? it.title); }
  tag(it) { return String(it.tag ?? "").toLowerCase(); }
  // doing = open by default; the user click overrides until the tag changes
  isOpen(it) { const o = this.ov[this.key(it)]; return o && o.tag === this.tag(it) ? o.open : this.tag(it) === "doing"; }
  toggle(it) { this.ov[this.key(it)] = { tag: this.tag(it), open: !this.isOpen(it) }; }
  actions() {
    const all = Array.isArray(this.spec?.actions) ? this.spec.actions : [];
    return all.filter((a) => a && typeof a.key === "string" && !RESERVED.includes(a.key.toLowerCase()));
  }

  // Clear all: hide every current item for 24 h (cleared.json is read by the refresh), empty the list now.
  async clearAll(cx) {
    const items = this.items();
    if (!items.length) { this.msg = "Nothing to clear."; cx.notify(); return; }
    const norm = (x) => String(x ?? "").trim().toLowerCase(), until = Date.now() + 24 * 3600e3;
    const cp = join(this.dir, "cleared.json"), sp = join(this.dir, "state.json");
    try {
      const curC = await readTextFile(cp);
      let old = []; try { old = JSON.parse(curC ?? "[]"); } catch {}
      const next = old.filter((g) => g.until > Date.now()).concat(items.map((i) => ({ id: String(i.id), title: norm(i.title), anyTag: true, until }))).slice(-100);
      await writeTextFile(cp, JSON.stringify(next, null, 2) + "\n", curC);
      const curS = await readTextFile(sp);
      await writeTextFile(sp, JSON.stringify({ ...this.state, items: [] }, null, 2) + "\n", curS);
      this.msg = `Cleared ${items.length} items (hidden for 24 h).`;
      this.confirm = null;
      if (this.busy) this.clearPending = true; // a refresh is running: clear again when it ends
    } catch (e) { this.msg = "Clear failed: " + (e.message ?? e); }
    this.raw = undefined; await this.load(cx); cx.notify();
  }

  // Runs widget.mjs plan|apply and returns its JSON reply.
  async kit(cmd, action, item, extra = []) {
    const args = [join(this.p.kit, "widget.mjs"), cmd, this.p.name, action.id, String(item.id), ...extra];
    if (this.p.main) args.push(`--main=${this.p.main}`);
    args.push(...this.stateArg());
    const r = await exec("node", args, { cwd: this.p.root, timeout: 60000 });
    try { return JSON.parse(r.stdout); } catch { return { ok: false, error: (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 300) }; }
  }

  // Step 1 (key or click): show exactly what the action would do. Nothing runs yet.
  preview(action, cx) {
    const item = this.items()[this.sel];
    if (!item) return;
    cx.spawn(async (cx) => {
      try {
        const r = await this.kit("plan", action, item);
        if (!r.ok) throw new Error(r.error);
        this.confirm = { action, itemId: String(item.id), preview: r.preview, token: r.token };
        this.msg = "";
      } catch (e) { this.confirm = null; this.msg = `${action.label}: ${e.message ?? e}`; }
      cx.notify();
    });
  }

  // Step 2 (y / Enter / Confirm): apply what was shown. widget.mjs refuses if it changed since.
  apply(cx) {
    const c = this.confirm;
    if (!c) return;
    this.confirm = null;
    const item = this.items().find((it) => String(it.id) === c.itemId);
    if (!item) { this.msg = "That item is gone: the list changed."; cx.notify(); return; }
    cx.spawn(async (cx) => {
      try {
        const r = await this.kit("apply", c.action, item, [`--token=${c.token}`]);
        if (!r.ok) throw new Error(r.error);
        this.msg = r.message;
      } catch (e) { this.msg = `${c.action.label} failed: ${e.message ?? e}`; }
      cx.notify();
      this.refresh(cx);
    });
  }

  cancel(cx) { this.confirm = null; this.msg = "Cancelled. Nothing was done."; cx.notify(); }

  onKey(e, cx) {
    if (this.confirm) { // a preview is open: only confirm or cancel
      if (e.key === "y" || e.key === "enter") this.apply(cx);
      else if (e.key === "n" || e.key === "escape") this.cancel(cx);
      cx.stop_propagation(); cx.notify();
      return;
    }
    const n = this.items().length;
    if (e.key === "down" || e.key === "j") this.sel = n ? Math.min(n - 1, this.sel + 1) : 0;
    else if (e.key === "up" || e.key === "k") this.sel = Math.max(0, this.sel - 1);
    else if (e.key === "home") this.sel = 0;
    else if (e.key === "end") this.sel = Math.max(0, n - 1);
    else if (e.key === "r") return this.refresh(cx);
    else if (e.key === "x" && this.spec?.clear) { this.clearAll(cx); cx.stop_propagation(); return; }
    else if (e.key === "space" || e.key === " " || e.key === "e") { const it = this.items()[this.sel]; if (it) this.toggle(it); }
    else {
      const a = this.actions().find((a) => a.key === e.key) ?? (e.key === "enter" ? this.actions().find((x) => x.kind === "message") : null);
      if (a) this.preview(a, cx);
      else return;
    }
    const cur = this.items()[this.sel]; this.selKey = cur ? this.key(cur) : null;
    cx.stop_propagation(); cx.notify();
  }

  renderConfirm(t) {
    const c = this.confirm;
    const btn = (id, label, primary, onClick) => div().id(id).px(8).py(3).rounded(5).cursor_pointer()
      .when(primary, (el) => el.bg(t.solid).text_color(t.solid_foreground))
      .when(!primary, (el) => el.border_1().border_color(t.border))
      .on_click(onClick).child(label);
    return v_flex().flex_none().gap(6).p(10).border_t(1).border_color(t.accent).bg(t.raised)
      .child(div().font_semibold().text_size(12).child(`${c.action.label}: check before it runs`))
      .child(v_flex().id("confirm-text").max_h(220).overflow_y_scrollbar().p(6).rounded(4).bg(t.background)
        .child(div().text_size(12).whitespace_normal().child(c.preview)))
      .child(h_flex().gap(6)
        .child(btn("confirm-yes", "Confirm (y / enter)", true, (_e, cx) => this.apply(cx)))
        .child(btn("confirm-no", "Cancel (n / esc)", false, (_e, cx) => this.cancel(cx))));
  }

  render(_cx) {
    const t = theme(), items = this.items(), s = this.state;
    const age = s?.at ? new Date(s.at).toLocaleTimeString() : "never";
    const keyLegend = (a) => h_flex().gap(4).child(div().px(5).rounded(4).bg(t.raised).child(a.key)).child(div().text_color(t.muted).child(a.label));
    const button = (a) => div().id(`act-${a.id}`).px(8).py(3).rounded(5).bg(t.solid).text_color(t.solid_foreground).cursor_pointer()
      .on_click((_e, cx) => this.preview(a, cx)).child(`${a.label} (${a.key})`);
    return v_flex().id("widget").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx))
      .on_click(() => this.handle.focus())
      .child(h_flex().h(36).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(this.p.name))
        .child(div().px(5).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).child(s?.mode ?? this.p.mode))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(this.busy ? t.working : t.dim).child(this.busy ? "refreshing…" : `${items.length} items · ${age}`)))
      .child(v_flex().id("widget-list").flex_1().min_h(0).overflow_y_scroll().p(6).gap(2)
        .when(s?.status === "error", (el) => el.child(div().p(8).text_size(12).text_color(t.blocked).child("Last refresh failed: " + s.error + (items.length ? " (showing the previous list)" : ""))))
        .when(!s && !this.busy, (el) => el.child(div().p(8).text_color(t.dim).child("No data yet. Press r.")))
        .when(s?.status === "ok" && !items.length, (el) => el.child(div().p(8).text_color(t.dim).child("Nothing to show.")))
        .children(items.map((it, i) => { const c = this.tagColor(it.tag, t); return v_flex().id(`it-${i}`).px(8).py(5).gap(1).rounded(6).cursor_pointer().border_l(3).border_color(c)
          .when(i === this.sel, (el) => el.bg(t.selected)).hover((st) => st.bg(t.hover))
          .on_click((_e, cx) => { if (this.confirm) return; this.sel = i; this.selKey = this.key(it); this.toggle(it); this.handle.focus(); cx.notify(); })
          .child(h_flex().gap(6).items_center()
            .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(this.isOpen(it) ? "▾" : "▸"))
            .when(!!it.tag, (el) => el.child(div().px(5).rounded(3).border_1().border_color(c).text_size(10).text_color(c).font_semibold().child(String(it.tag))))
            .child(div().flex_1().min_w(0).truncate().font_medium().child(it.title)))
          .when(!!it.detail && this.isOpen(it), (el) => el.child(div().text_size(12).text_color(t.muted).child(String(it.detail)))); })))
      .when(!!this.confirm, (el) => el.child(this.renderConfirm(t)))
      .when(!this.confirm, (el) => el.child(v_flex().flex_none().gap(6).p(10).border_t(1).border_color(t.border)
        .child(h_flex().gap(6).children(this.actions().map(button)).when(!!this.spec?.clear, (el) => el.child(div().id("act-clear").px(8).py(3).rounded(5).border_1().border_color(t.border).cursor_pointer().on_click((_e, cx) => this.clearAll(cx)).child("Clear all (x)")))
          .child(div().id("act-refresh").px(8).py(3).rounded(5).border_1().border_color(t.border).cursor_pointer().on_click((_e, cx) => this.refresh(cx)).child("Refresh (r)")))
        .child(h_flex().gap(12).text_size(11).child(div().text_color(t.dim).child("↑↓ select"))
          .child(keyLegend({ key: "space", label: "expand" }))
          .children(this.actions().map(keyLegend))
          .when(!!this.spec?.clear, (el) => el.child(keyLegend({ key: "x", label: "clear all" })))
          .child(keyLegend({ key: "r", label: this.p.mode === "sample" ? "refresh (from sample)" : "refresh" })))))
      .when(!!this.msg, (el) => el.child(div().flex_none().px(10).pb(8).text_size(11).text_color(t.accent).child(this.msg)));
  }
}
