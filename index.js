(function (exports, React, commands, metro, common, toasts, plugin, ui) {
  'use strict';

  // Pure logic for the bulk server leaver (no Discord/React imports, so it can be unit tested).

  const PRESETS = {
    safe: {
      label: "Safe (recommended)",
      description: "About 3-6s per server, a 30-60s break every 8 servers.",
      delay: [3000, 6000],
      batch: 8,
      pause: [30000, 60000],
    },
    normal: {
      label: "Normal",
      description: "About 2-4s per server, a 15-30s break every 15 servers.",
      delay: [2000, 4000],
      batch: 15,
      pause: [15000, 30000],
    },
    fast: {
      label: "Fast (higher risk)",
      description: "About 1-2s per server, no breaks.",
      delay: [1000, 2000],
      batch: 0,
      pause: [0, 0],
    },
  };

  const MAX_RATE_LIMIT_STREAK = 3; // consecutive 429s before giving up
  const MAX_ACCEPTED_RETRY_AFTER = 120; // seconds
  const rand = ([a, b]) => a + Math.random() * (b - a);
  const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const msToText = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s % 60}s`;
    return `${s}s`;
  };

  /**
   * Turn Discord's GuildStore.getGuilds() (an object id -> guild) into a sorted list.
   * Servers you own cannot be left (you would have to transfer or delete them), so they are flagged.
   */
  function listGuilds(guildMap, myId) {
    const guilds = Object.values(guildMap ?? {})
      .filter((g) => g && g.id)
      .map((g) => ({
        id: String(g.id),
        name: g.name || "Unnamed server",
        icon: g.icon ?? null,
        owned: !!myId && String(g.ownerId) === String(myId),
      }));
    guilds.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return guilds;
  }

  /** How many servers you are in, how many you picked, how many will be left. */
  function counts(guilds, selected) {
    const ids = new Set(guilds.map((g) => g.id));
    const picked = [...selected].filter((id) => ids.has(id)).length;
    return { total: guilds.length, leaving: picked, remaining: guilds.length - picked };
  }

  /** n random servers you can leave (never owned ones). Unbiased Fisher-Yates shuffle. */
  function pickRandom(guilds, n, rng = Math.random) {
    const pool = guilds.filter((g) => !g.owned).map((g) => g.id);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return new Set(pool.slice(0, Math.max(0, Math.min(n, pool.length))));
  }

  const filterGuilds = (guilds, query) => {
    const q = (query ?? "").trim().toLowerCase();
    return q ? guilds.filter((g) => g.name.toLowerCase().includes(q)) : guilds;
  };

  async function call(fn) {
    try {
      const res = await fn();
      return { status: res?.status ?? 200, body: res?.body };
    } catch (e) {
      return { status: e?.status ?? e?.statusCode ?? 0, body: e?.body, error: e };
    }
  }

  class LeaveJob {
    /**
     * @param {object} o
     * @param {{del: Function}} o.api  client REST layer
     * @param {{id: string, name: string, owned?: boolean}[]} o.guilds  servers to leave
     * @param {number} o.startTotal  how many servers you were in before starting
     */
    constructor({ api, guilds, startTotal, preset = "safe", hooks = {} }) {
      this.api = api;
      // owned servers are never attempted
      this.queue = guilds.filter((g) => !g.owned);
      this.skippedOwned = guilds.length - this.queue.length;
      this.startTotal = startTotal;
      this.preset = PRESETS[preset] ?? PRESETS.safe;
      this.hooks = hooks;

      this.running = false;
      this.reason = null; // done | stopped | aborted | error
      this.abortMessage = null;
      this.left = []; // servers left
      this.failed = []; // {guild, why}
      this.rateLimits = 0;
      this.scale = 1;
      this.current = null;
      this.logs = [];
      this._streak = 0;
      this._sinceBreak = 0;
    }

    get remainingNow() {
      return this.startTotal - this.left.length;
    }
    get done() {
      return this.left.length + this.failed.length;
    }

    log(line) {
      this.logs.push(line);
      if (this.logs.length > 80) this.logs.shift();
      this._update();
    }
    _update() {
      try { this.hooks.onUpdate?.(this); } catch { /* UI errors must not stop the job */ }
    }

    async sleep(ms) {
      const sleep = this.hooks.sleep ?? defaultSleep;
      let left = ms;
      while (left > 0 && this.running) {
        const slice = Math.min(500, left);
        await sleep(slice);
        left -= slice;
      }
    }

    abort(msg) {
      this.log(msg);
      this.reason = "aborted";
      this.abortMessage = msg;
      this.running = false;
    }

    stop() {
      if (!this.running) return;
      this.reason = "stopped";
      this.running = false;
      this.log("Stopped.");
    }

    estimateMs() {
      const avg = (r) => (r[0] + r[1]) / 2;
      const n = this.queue.length;
      const p = this.preset;
      return n * (avg(p.delay) + 400) + (p.batch ? Math.floor(n / p.batch) * avg(p.pause) : 0);
    }

    /** Leave one server. Returns "ok" | "fail" | "abort". */
    async _leave(g) {
      for (let attempt = 0; attempt < 3 && this.running; attempt++) {
        const del = this.api.del ?? this.api.delete;
        const res = await call(() => del.call(this.api, { url: `/users/@me/guilds/${g.id}`, body: { lurking: false } }));
        const s = res.status;
        if (s >= 200 && s < 300) { this._streak = 0; return "ok"; }
        if (s === 404) { this._streak = 0; return "ok"; } // already gone
        if (s === 429) {
          this._streak++;
          this.rateLimits++;
          this.scale = Math.min(this.scale * 1.5, 4);
          const retryAfter = Number(res.body?.retry_after ?? res.body?.data?.retry_after) || 5;
          if (retryAfter > MAX_ACCEPTED_RETRY_AFTER) {
            this.abort("Discord asked for a long cool-down, so I stopped to keep your account safe. Try again later.");
            return "abort";
          }
          if (this._streak > MAX_RATE_LIMIT_STREAK) {
            this.abort("Discord keeps rate limiting you, so I stopped to keep your account safe. Wait a while and try again.");
            return "abort";
          }
          const wait = retryAfter * 1000 * 2 + rand([500, 2000]);
          this.log(`Rate limited. Waiting ${msToText(wait)} and slowing down.`);
          await this.sleep(wait);
          continue;
        }
        if (s === 401) { this.abort("Discord rejected the request (401). Stopped."); return "abort"; }
        if (s === 400 || s === 403) { this._lastWhy = res.body?.message || `status ${s}`; return "fail"; }
        this.log(`Leaving "${g.name}" failed (status ${s}), retrying...`);
        await this.sleep(rand([2000, 4000]) * this.scale);
      }
      this._lastWhy = "failed";
      return this.running ? "fail" : "abort";
    }

    async run() {
      if (this.running) return;
      this.running = true;
      this.reason = null;
      this.startedAt = Date.now();
      this.log(`Started: leaving ${this.queue.length} server${this.queue.length === 1 ? "" : "s"}.`);
      try {
        for (const g of this.queue) {
          if (!this.running) break;
          this.current = g;
          this._update();
          const r = await this._leave(g);
          if (r === "ok") { this.left.push(g); this.log(`Left "${g.name}".`); }
          else if (r === "fail") { this.failed.push({ guild: g, why: this._lastWhy }); this.log(`Could not leave "${g.name}" (${this._lastWhy}).`); }
          else break;
          if (!this.running) break;

          // pause like a human, but not after the last one
          if (g !== this.queue[this.queue.length - 1]) {
            this._sinceBreak++;
            await this.sleep(rand(this.preset.delay) * this.scale);
            if (this.preset.batch && this._sinceBreak >= this.preset.batch) {
              this._sinceBreak = 0;
              const ms = rand(this.preset.pause) * this.scale;
              this.log(`Taking a ${msToText(ms)} break to stay under the radar...`);
              await this.sleep(ms);
            }
          }
        }
        if (this.running) this.reason = "done";
      } catch (e) {
        this.reason = "error";
        this.log(`Unexpected error: ${e?.message ?? e}`);
      } finally {
        this.running = false;
        this.current = null;
        this.endedAt = Date.now();
        if (!this.reason) this.reason = "stopped";
        this._update();
      }
    }

    summary() {
      let s = `Left ${this.left.length} server${this.left.length === 1 ? "" : "s"}. You are now in ${this.remainingNow}.`;
      if (this.failed.length) s += ` ${this.failed.length} could not be left.`;
      if (this.rateLimits) s += ` Rate limited ${this.rateLimits}x.`;
      if (this.reason === "aborted" && this.abortMessage) s += ` ${this.abortMessage}`;
      else if (this.reason === "stopped") s += " Stopped before finishing.";
      return s;
    }
  }

  // Shared state so the panel and the settings page can show the running job live.
  let activeJob = null;
  const listeners = new Set();

  const getActiveJob = () => activeJob;
  function setActiveJob(job) {
    activeJob = job;
    subscribe.emit();
  }
  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  subscribe.emit = () => listeners.forEach((fn) => { try { fn(); } catch { /* ignore */ } });

  /** The client's own REST layer, so requests look like the ones the app makes itself. */
  function makeApi() {
    const rest = metro.findByProps("getAPIBaseURL", "get");
    if (!rest) throw new Error("Could not find Discord's REST module");
    return {
      del: (o) => (rest.del ?? rest.delete).call(rest, o),
    };
  }

  const h$1 = React.createElement;

  // ---- styles (themed when the client supports it, plain dark colours otherwise) ----------------
  let cached;
  function getStyles() {
    if (cached) return cached;
    const { StyleSheet } = common.ReactNative;
    const themed = !!common.stylesheet?.createThemedStyleSheet;
    const c = (key, fallback) => (themed && ui.semanticColors?.[key]) || fallback;
    const make = themed ? common.stylesheet.createThemedStyleSheet : StyleSheet.create;
    cached = {
      c,
      s: make({
        root: { backgroundColor: c("BACKGROUND_SECONDARY", "#2b2d31"), paddingHorizontal: 14, paddingTop: 12, paddingBottom: 14 },
        titleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
        title: { fontSize: 20, fontWeight: "700", color: c("HEADER_PRIMARY", "#fff") },
        text: { fontSize: 14, color: c("TEXT_NORMAL", "#dbdee1") },
        muted: { fontSize: 12, color: c("TEXT_MUTED", "#949ba4") },
        stats: { flexDirection: "row", marginBottom: 10 },
        stat: { flex: 1, borderRadius: 10, paddingVertical: 8, marginHorizontal: 3, alignItems: "center", backgroundColor: c("BACKGROUND_TERTIARY", "#1e1f22") },
        statNum: { fontSize: 22, fontWeight: "700", color: c("HEADER_PRIMARY", "#fff") },
        statNumRed: { fontSize: 22, fontWeight: "700", color: "#ed4245" },
        statNumGreen: { fontSize: 22, fontWeight: "700", color: "#3ba55d" },
        row: { flexDirection: "row", alignItems: "center", marginBottom: 8 },
        input: { flex: 1, height: 40, borderRadius: 8, paddingHorizontal: 12, color: c("TEXT_NORMAL", "#dbdee1"), backgroundColor: c("BACKGROUND_TERTIARY", "#1e1f22") },
        btn: { borderRadius: 8, paddingVertical: 9, paddingHorizontal: 12, marginRight: 6, alignItems: "center", justifyContent: "center", backgroundColor: c("BACKGROUND_MODIFIER_ACCENT", "#4e5058") },
        btnPrimary: { backgroundColor: "#5865f2" },
        btnDanger: { backgroundColor: "#ed4245" },
        btnOff: { opacity: 0.4 },
        btnText: { fontSize: 14, fontWeight: "600", color: "#fff" },
        chip: { borderRadius: 14, paddingVertical: 5, paddingHorizontal: 12, marginRight: 6, backgroundColor: c("BACKGROUND_TERTIARY", "#1e1f22") },
        chipOn: { backgroundColor: "#5865f2" },
        stepper: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: c("BACKGROUND_MODIFIER_ACCENT", "#4e5058") },
        stepNum: { minWidth: 30, textAlign: "center", fontSize: 16, fontWeight: "700", color: c("HEADER_PRIMARY", "#fff") },
        guild: { flexDirection: "row", alignItems: "center", paddingVertical: 10, paddingHorizontal: 8, borderRadius: 8 },
        box: { width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: c("TEXT_MUTED", "#949ba4"), alignItems: "center", justifyContent: "center", marginRight: 12 },
        boxOn: { backgroundColor: "#5865f2", borderColor: "#5865f2" },
        tick: { color: "#fff", fontSize: 15, fontWeight: "700" },
        bar: { height: 10, borderRadius: 5, overflow: "hidden", backgroundColor: c("BACKGROUND_TERTIARY", "#1e1f22"), marginVertical: 8 },
        barFill: { height: 10, backgroundColor: "#5865f2" },
        log: { fontSize: 11, color: c("TEXT_MUTED", "#949ba4"), marginTop: 6 },
        warn: { fontSize: 13, color: "#faa61a", marginTop: 8 },
      }),
    };
    return cached;
  }

  function loadGuilds() {
    const guildStore = metro.findByStoreName("GuildStore");
    const userStore = metro.findByStoreName("UserStore");
    return listGuilds(guildStore.getGuilds(), userStore.getCurrentUser()?.id);
  }

  // ---- small pieces ----------------------------------------------------------------------------
  function Btn({ label, onPress, kind, disabled, flex }) {
    const { s } = getStyles();
    const { TouchableOpacity, Text } = common.ReactNative;
    return h$1(
      TouchableOpacity,
      {
        accessibilityRole: "button",
        accessibilityLabel: label,
        disabled: !!disabled,
        onPress: disabled ? undefined : onPress,
        style: [s.btn, kind === "primary" && s.btnPrimary, kind === "danger" && s.btnDanger, disabled && s.btnOff, flex && { flex: 1 }],
      },
      h$1(Text, { style: s.btnText }, label),
    );
  }

  function Step({ label, onPress, name }) {
    const { s } = getStyles();
    const { TouchableOpacity, Text } = common.ReactNative;
    return h$1(TouchableOpacity, { onPress, accessibilityLabel: name, style: s.stepper }, h$1(Text, { style: s.btnText }, label));
  }

  function Stat({ value, label, tone }) {
    const { s } = getStyles();
    const { View, Text } = common.ReactNative;
    return h$1(
      View,
      { style: s.stat },
      h$1(Text, { style: tone === "red" ? s.statNumRed : tone === "green" ? s.statNumGreen : s.statNum }, String(value)),
      h$1(Text, { style: s.muted }, label),
    );
  }

  function GuildRow({ guild, on, onToggle }) {
    const { s } = getStyles();
    const { TouchableOpacity, View, Text } = common.ReactNative;
    return h$1(
      TouchableOpacity,
      { onPress: guild.owned ? undefined : onToggle, disabled: guild.owned, accessibilityLabel: guild.name, style: [s.guild, guild.owned && s.btnOff] },
      h$1(View, { style: [s.box, on && s.boxOn] }, on ? h$1(Text, { style: s.tick }, "✓") : null),
      h$1(
        View,
        { style: { flex: 1 } },
        h$1(Text, { style: s.text, numberOfLines: 1 }, guild.name),
        guild.owned ? h$1(Text, { style: s.muted }, "You own this server, so it can't be left") : null,
      ),
    );
  }

  // ---- the panel -------------------------------------------------------------------------------
  function Panel({ onClose, height }) {
    const { s, c } = getStyles();
    const { View, Text, FlatList, TextInput } = common.ReactNative;

    const [guilds, setGuilds] = React.useState(loadGuilds);
    const [selected, setSelected] = React.useState(() => new Set());
    const [query, setQuery] = React.useState("");
    const [randomN, setRandomN] = React.useState(5);
    const [preset, setPresetState] = React.useState(() => (PRESETS[plugin.storage.preset] ? plugin.storage.preset : "safe"));
    const [phase, setPhase] = React.useState(() => (getActiveJob() ? "run" : "pick"));
    const [, tick] = React.useReducer((x) => x + 1, 0);
    React.useEffect(() => subscribe(tick), []);

    const job = getActiveJob();
    const leavable = guilds.filter((g) => !g.owned);
    const stats = counts(guilds, selected);
    const visible = filterGuilds(guilds, query);

    const setPreset = (key) => { plugin.storage.preset = key; setPresetState(key); };
    const toggle = (id) => setSelected((prev) => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
    const selectVisible = () => setSelected((prev) => { const n = new Set(prev); visible.filter((g) => !g.owned).forEach((g) => n.add(g.id)); return n; });
    const clamp = (n) => Math.max(1, Math.min(n, Math.max(1, leavable.length)));
    const random = () => setSelected(pickRandom(guilds, randomN));

    function start() {
      if (getActiveJob()?.running) return;
      const chosen = guilds.filter((g) => selected.has(g.id) && !g.owned);
      if (!chosen.length) return;
      let j;
      try {
        j = new LeaveJob({ api: makeApi(), guilds: chosen, startTotal: guilds.length, preset, hooks: { onUpdate: () => subscribe.emit() } });
      } catch (e) {
        toasts.showToast(`Could not start: ${e?.message ?? e}`);
        return;
      }
      setActiveJob(j);
      setPhase("run");
      j.run().then(() => toasts.showToast(`Bulk leaver: ${j.summary()}`));
    }

    function backToPick() {
      if (getActiveJob()?.running) return;
      setActiveJob(null);
      setGuilds(loadGuilds());
      setSelected(new Set());
      setPhase("pick");
    }

    const header = h$1(
      View,
      { style: s.titleRow },
      h$1(Text, { style: s.title }, "Leave servers"),
      onClose ? h$1(Btn, { label: "Close", onPress: onClose }) : null,
    );

    // ---------- running / finished ----------
    if (phase === "run" && job) {
      const total = job.queue.length || 1;
      const pct = Math.min(100, Math.round((job.done / total) * 100));
      const target = job.startTotal - job.queue.length;
      return h$1(
        View,
        { style: [s.root, height ? { height } : { flex: 1 }] },
        header,
        h$1(
          View,
          { style: s.stats },
          h$1(Stat, { value: job.startTotal, label: "were in" }),
          h$1(Stat, { value: job.remainingNow, label: "in now", tone: "green" }),
          h$1(Stat, { value: target, label: "goal", tone: "green" }),
        ),
        h$1(Text, { style: s.text }, job.running ? `Leaving servers... ${job.done} of ${job.queue.length}` : job.summary()),
        h$1(View, { style: s.bar }, h$1(View, { style: [s.barFill, { width: `${pct}%` }] })),
        job.running && job.current ? h$1(Text, { style: s.muted }, `Now: ${job.current.name}`) : null,
        job.running ? h$1(Text, { style: s.muted }, `Keep the app open. Estimated total time: ${msToText(job.estimateMs())}`) : null,
        h$1(Text, { style: s.log }, job.logs.slice(-8).join("\n")),
        h$1(View, { style: { flex: 1 } }),
        h$1(
          View,
          { style: s.row },
          job.running
            ? h$1(Btn, { label: "Stop", kind: "danger", flex: true, onPress: () => job.stop() })
            : h$1(Btn, { label: "Pick more servers", kind: "primary", flex: true, onPress: backToPick }),
        ),
      );
    }

    // ---------- confirm ----------
    if (phase === "confirm") {
      const est = new LeaveJob({ api: {}, guilds: guilds.filter((g) => selected.has(g.id)), startTotal: guilds.length, preset }).estimateMs();
      return h$1(
        View,
        { style: [s.root, height ? { height } : { flex: 1 }] },
        header,
        h$1(
          View,
          { style: s.stats },
          h$1(Stat, { value: stats.total, label: "in now" }),
          h$1(Stat, { value: stats.leaving, label: "leaving", tone: "red" }),
          h$1(Stat, { value: stats.remaining, label: "left after", tone: "green" }),
        ),
        h$1(Text, { style: s.text }, `Leave ${stats.leaving} server${stats.leaving === 1 ? "" : "s"}? You'll go from ${stats.total} to ${stats.remaining}.`),
        h$1(Text, { style: s.muted }, `Speed: ${PRESETS[preset].label}. Estimated time: about ${msToText(est)}.`),
        h$1(Text, { style: s.warn }, "This can't be undone. To come back to a server you need a new invite (private servers may be impossible to rejoin)."),
        h$1(View, { style: { flex: 1 } }),
        h$1(
          View,
          { style: s.row },
          h$1(Btn, { label: "Cancel", flex: true, onPress: () => setPhase("pick") }),
          h$1(Btn, { label: `Leave ${stats.leaving}`, kind: "danger", flex: true, onPress: start }),
        ),
      );
    }

    // ---------- pick ----------
    return h$1(
      View,
      { style: [s.root, height ? { height } : { flex: 1 }] },
      header,
      h$1(
        View,
        { style: s.stats },
        h$1(Stat, { value: stats.total, label: "you're in" }),
        h$1(Stat, { value: stats.leaving, label: "leaving", tone: "red" }),
        h$1(Stat, { value: stats.remaining, label: "left after", tone: "green" }),
      ),
      h$1(View, { style: s.row }, h$1(TextInput, {
        style: s.input, value: query, onChangeText: setQuery, placeholder: "Search your servers",
        placeholderTextColor: c("TEXT_MUTED", "#949ba4"), autoCorrect: false, autoCapitalize: "none",
      })),
      h$1(
        View,
        { style: s.row },
        h$1(Btn, { label: query ? "Select shown" : "Select all", onPress: selectVisible }),
        h$1(Btn, { label: "Clear", onPress: () => setSelected(new Set()), disabled: stats.leaving === 0 }),
        h$1(View, { style: { flex: 1 } }),
        h$1(Step, { label: "-", name: "fewer", onPress: () => setRandomN((n) => clamp(n - 1)) }),
        h$1(Text, { style: s.stepNum }, String(clamp(randomN))),
        h$1(View, { style: { marginRight: 6 } }, h$1(Step, { label: "+", name: "more", onPress: () => setRandomN((n) => clamp(n + 1)) })),
        h$1(Btn, { label: "Random", onPress: random, disabled: leavable.length === 0 }),
      ),
      h$1(
        View,
        { style: s.row },
        ...Object.entries(PRESETS).map(([key, p]) =>
          h$1(
            common.ReactNative.TouchableOpacity,
            { key, onPress: () => setPreset(key), accessibilityLabel: `speed ${key}`, style: [s.chip, key === preset && s.chipOn] },
            h$1(Text, { style: s.btnText }, key[0].toUpperCase() + key.slice(1)),
          ),
        ),
        h$1(Text, { style: [s.muted, { flex: 1 }] }, preset === "safe" ? "slowest, safest" : preset === "fast" ? "risky" : ""),
      ),
      h$1(FlatList, {
        style: { flex: 1 },
        data: visible,
        extraData: selected,
        keyExtractor: (g) => g.id,
        renderItem: ({ item }) => h$1(GuildRow, { guild: item, on: selected.has(item.id), onToggle: () => toggle(item.id) }),
        ListEmptyComponent: h$1(Text, { style: [s.muted, { textAlign: "center", marginTop: 24 }] }, guilds.length ? "No server matches your search." : "No servers found."),
      }),
      h$1(Btn, { label: stats.leaving ? `Leave ${stats.leaving} server${stats.leaving === 1 ? "" : "s"}` : "Pick servers to leave", kind: "danger", disabled: stats.leaving === 0, onPress: () => setPhase("confirm") }),
    );
  }

  const h = React.createElement;
  let unregister = [];

  /** Bottom sheet with the panel in it. */
  function openPanel() {
    const { View, Dimensions } = common.ReactNative;
    const ActionSheet = metro.findByProps("openLazy", "hideActionSheet");
    if (!ActionSheet) throw new Error("no action sheet");
    const hide = () => { try { ActionSheet.hideActionSheet(); } catch { /* ignore */ } };
    const height = Math.round(Dimensions.get("window").height * 0.82);
    const Sheet = () => h(View, { style: { borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: "hidden" } }, h(Panel, { height, onClose: hide }));
    ActionSheet.openLazy(Promise.resolve({ default: Sheet }), "UndiscordBulkServerLeaver", {});
  }

  function Settings() {
    const { Dimensions } = common.ReactNative;
    return h(Panel, { height: Math.round(Dimensions.get("window").height * 0.85) });
  }

  var index = {
    onLoad() {
      plugin.storage.preset ??= "safe";
      unregister.push(
        commands.registerCommand({
          name: "bulkserverleaving",
          displayName: "bulkserverleaving",
          description: "Pick servers (or random ones) and leave them all automatically",
          displayDescription: "Pick servers (or random ones) and leave them all automatically",
          options: [],
          applicationId: "-1",
          inputType: 1,
          type: 1,
          execute: () => {
            try {
              openPanel();
            } catch (e) {
              // the same panel is always available in the plugin's settings page
              toasts.showToast("Open Settings > Plugins > Bulk Server Leaver to pick servers");
            }
          },
        }),
      );
    },
    onUnload() {
      getActiveJob()?.stop();
      unregister.forEach((u) => u());
      unregister = [];
    },
    settings: Settings,
  };

  exports.default = index;

  Object.defineProperty(exports, '__esModule', { value: true });

  return exports;

})({}, window.React, vendetta.commands, vendetta.metro, vendetta.metro.common, vendetta.ui.toasts, vendetta.plugin, vendetta.ui)
