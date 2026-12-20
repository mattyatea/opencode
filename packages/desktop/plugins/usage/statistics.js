// Server.Resource owns request lifetimes and invalidates the settings surface on completion.
const ui = require("@opencode/ui");
const DAY = 86400000;
const PATH = "/api/experimental/session/stats";
const periods = ["today", "sevenDays", "thirtyDays", "ninetyDays"];
const views = ["providers", "models", "sessions", "tools", "skills"];
const categories = ["input", "output", "reasoning", "cacheRead", "cacheWrite"];
const totals = ["steps", "tokens", "cost", ...categories];

function tokenValues(row) {
    const t = row.tokens;
    return {
        steps: row.steps, cost: row.cost,
        input: t.input, output: t.output, reasoning: t.reasoning, cacheRead: t.cache.read, cacheWrite: t.cache.write,
        tokens: t.input + t.output + t.reasoning + t.cache.read + t.cache.write,
    };
}

function breakdown(data, view) {
    if (view === "tools") return (data.tools.usage || []).map((t) => ({
        name: t.name, calls: t.calls, success: t.calls ? t.succeeded / t.calls : 0,
        failedCalls: t.failed, unfinished: t.unfinished, duration: t.durationP50,
    }));
    if (view === "skills") return (data.skills || []).map((s) => ({ name: s.id, calls: s.calls }));
    if (view === "sessions") return (data.sessionUsage || []).map((s) => ({
        name: s.title || s.sessionID, ...tokenValues(s),
    }));
    if (view === "models") return data.models.map((r) => ({
        name: `${r.model.providerID}/${r.model.id}${r.model.variant ? ` #${r.model.variant}` : ""}`,
        provider: r.model.providerID, model: r.model.id, ...tokenValues(r),
    }));
    const groups = new Map();
    for (const r of data.models) {
        const name = r.model.providerID;
        const values = tokenValues(r);
        const group = groups.get(name);
        if (!group) groups.set(name, { name, provider: name, ...values });
        else for (const k of totals) group[k] += values[k];
    }
    return Array.from(groups.values());
}

function range(System, period, to) {
    const days = [1, 7, 30, 90][periods.indexOf(period)];
    // Rune exposes the UTC offset, not the IANA zone name. Use the equivalent fixed
    // zone for whole-hour offsets, falling back to UTC across DST or fractional offsets.
    const offset = System.UtcOffset(to);
    const hours = offset % 3600 === 0 && System.UtcOffset(to - days * DAY) === offset ? offset / 3600 : 0;
    const zone = hours ? `Etc/GMT${hours > 0 ? "-" : "+"}${Math.abs(hours)}` : "UTC";
    const first = (Math.floor((to + hours * 3600000) / DAY) - days + 1) * DAY;
    return { days, first, from: first - hours * 3600000, to, zone };
}

function create({ I18n, Server, Servers, System, search, changed }) {
    const t = (key) => I18n.T(`stats.${key}`);
    const s = {
        server: null, period: "sevenDays", provider: "", model: "", metric: "steps", view: "models",
        sort: "cost", dir: "desc", limit: 20, range: null, daily: "chart",
    };
    function update(patch) {
        Object.assign(s, { limit: 20 }, patch);
        changed.Fire();
    }

    function refresh() {
        Server.Invalidate(PATH);
        update({ range: range(System, s.period, System.Now()) });
    }

    function format(key, value) {
        if (value == null) return "—";
        if (key === "cost" || key === "perRequest" || key === "perDay") {
            return I18n.Number(value, { style: "currency", currency: "USD", maxFraction: 5 });
        }
        if (key === "success" || key === "cacheRate") return I18n.Number(value, { style: "percent", maxFraction: 1 });
        if (key === "duration") return `${I18n.Number(value, { maxFraction: 0 })} ms`;
        return I18n.Number(value);
    }

    function select(key, value, options, change) {
        return ui.select({
            key: `stats-${key}`, label: t(key), value, options, shrink: true, minW: 0,
            onChange: (ev) => change(ev.value),
        });
    }
    function options(keys) {
        return keys.map((value) => ({ value, label: t(value) }));
    }
    function filters(key, names) {
        const items = Array.from(new Set(names)).sort().map((name) => ({ value: name, label: name }));
        items.unshift({ value: "", label: t(key === "provider" ? "allProviders" : "allModels") });
        return select(key, s[key], items, (value) =>
            update(key === "provider" ? { provider: value, model: "" } : { model: value }));
    }
    function row(children) {
        return ui.row({ w: "full", wrap: true, gap: 8, align: "center" }, children);
    }
    function text(value) {
        return ui.text(value, { size: 12, lineHeight: 18, color: "text-muted", wrap: true });
    }

    function activity(data) {
        const daily = data.activity.every((a) => a.tokens && a.cost != null);
        const metric = daily ? s.metric : "steps";
        const records = new Map();
        for (const a of data.activity) records.set(a.date, daily ? tokenValues(a)[metric] : a.steps);
        const labels = [];
        const values = [];
        for (let i = 0; i < s.range.days; i++) {
            const date = new Date(s.range.first + i * DAY).toISOString().slice(0, 10);
            labels.push(date.slice(5));
            values.push(records.get(date) || 0);
        }
        const peak = Math.max(...values);
        const controls = [
            select("metric", metric, options(daily ? ["steps", "tokens", "cost"] : ["steps"]),
                (value) => update({ metric: value })),
            select("daily", s.daily, options(["chart", "values"]), (daily) => update({ daily })),
        ];
        if (peak > 0) controls.push(text(`${t("peak")} ${labels[values.indexOf(peak)]} · ${format(metric, peak)}`));
        return ui.col({ w: "full", gap: 8 }, [
            row(controls),
            s.daily === "values" ? ui.col({ key: "stats-dates", w: "full", maxH: 220, scrollY: true }, [
                ui.table({
                    key: "stats-values", w: "full", compact: true, striped: true,
                    columns: [{ key: "id", title: t("daily"), width: 100 }, { key: "value", title: t(metric) }],
                    rows: labels.map((id, i) => ({ id, value: format(metric, values[i]) })),
                }),
            ]) : ui.chart({
                key: "stats-daily", w: "full", kind: "bar", labels, height: 148,
                range: [0, peak || 1], series: [{ name: t(metric), values }],
            }),
        ]);
    }

    function table(data) {
        const controls = [
            select("view", s.view, options(views), (view) => {
                search.SetText("");
                update({ view, sort: view === "tools" || view === "skills" ? "calls" : "cost", dir: "desc" });
            }),
            ui.field({ key: "stats-search", editor: search, placeholder: t("search"), clearable: true, grow: 1, minW: 100 }),
        ];
        const body = [row(controls)];
        const keys = s.view === "tools" ? ["calls", "success", "failedCalls", "unfinished", "duration"]
            : s.view === "skills" ? ["calls"] : totals;
        const query = search.Text().trim().toLowerCase();
        const rows = breakdown(data, s.view).filter((r) => !query || r.name.toLowerCase().includes(query));
        rows.sort((a, b) => {
            const direction = s.dir === "desc" ? -1 : 1;
            const name = a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
            if (s.sort === "name") return direction * name;
            return direction * ((a[s.sort] ?? -1) - (b[s.sort] ?? -1)) || name;
        });
        if (!rows.length) {
            const missing = (s.view === "sessions" && !data.sessionUsage) || (s.view === "skills" && !data.skills);
            body.push(text(t(missing ? "unavailable" : query ? "noMatches" : "empty")));
            return body;
        }
        const columns = [{ key: "name", title: t("name"), width: 220, sortable: true }];
        for (const key of keys) columns.push({ key, title: t(key), width: 116, align: "end", sortable: true });
        const visible = rows.slice(0, s.limit);
        const props = {
            key: `stats-table-${s.view}`, w: 236 + keys.length * 124, columns, compact: true, striped: true,
            sortKey: s.sort, sortDir: s.dir,
            rows: visible.map((r, index) => {
                const record = { id: String(index), name: r.name };
                for (const k of keys) record[k] = format(k, r[k]);
                return record;
            }),
            onSort: (ev) => update({ sort: ev.key, dir: ev.dir }),
        };
        if (s.view === "providers" || s.view === "models") {
            props.onRowPress = (ev) => {
                const r = visible[ev.index];
                if (r) update({ provider: r.provider, model: r.model || "" });
            };
        }
        body.push(ui.row({ key: "stats-scroll", w: "full", scrollX: true }, [ui.table(props)]));
        if (rows.length > s.limit) body.push(ui.button({
            key: "stats-more", text: t("more"), size: "small", onPress: () => update({ limit: s.limit + 20 }),
        }));
        return body;
    }

    function render() {
        const server = Servers.Current() || "local";
        const now = System.Now();
        if (server !== s.server) {
            s.server = server;
            s.provider = "";
            s.model = "";
            s.range = null;
        }
        if (!s.range || now - s.range.to >= 300000) s.range = range(System, s.period, now);
        const r = s.range;
        const base = `${PATH}?from=${r.from}&to=${r.to}&timezone=${Server.EncodeUri(r.zone)}&tools=detail`;
        const all = Server.Resource(base, r.to, { server });
        const filtered = s.provider ? Server.Resource(`${base}&provider=${Server.EncodeUri(s.provider)}` +
            (s.model ? `&model=${Server.EncodeUri(s.model)}` : ""), r.to, { server }) : all;
        const current = Servers.List().find((item) => item.key === server);
        const controls = [
            select("period", s.period, options(periods), (period) =>
                update({ period, range: null, provider: "", model: "" })),
            ui.button({ key: "stats-refresh", text: I18n.T("refresh"), size: "small", onPress: refresh }),
            text(`${current ? current.name : server} · ${r.zone}`),
        ];
        const body = [row(controls)];
        if (all.status === "ready" && all.json && all.json.data) {
            const models = all.json.data.models;
            const selectors = [filters("provider", models.map((m) => m.model.providerID))];
            if (s.provider) selectors.push(filters("model", models.filter((m) =>
                m.model.providerID === s.provider).map((m) => m.model.id)));
            body.push(row(selectors));
        }
        const data = filtered.json && filtered.json.data;
        if (filtered.status === "loading") body.push(ui.loader({}));
        else if (filtered.status === "error" || !data) body.push(text(t("error")));
        else {
            const values = tokenValues(data);
            values.sessions = data.sessions + data.subagents;
            values.prompts = data.prompts;
            values.activeDays = data.activeDays;
            values.streak = data.streak;
            values.calls = data.tools.totals && data.tools.totals.calls;
            values.success = values.calls ? data.tools.totals.succeeded / values.calls : null;
            values.perRequest = data.steps ? data.cost / data.steps : null;
            values.perDay = data.cost / r.days;
            const prompt = values.input + values.cacheRead + values.cacheWrite;
            values.cacheRate = prompt ? values.cacheRead / prompt : null;
            const skill = (data.tools.usage || []).find((tool) => tool.name === "skill");
            values.skillCalls = skill ? skill.calls : 0;
            const summary = (keys) => row(keys.map((k) => text(`${t(k)}  ${format(k, values[k])}`)));
            body.push(summary(["steps", "sessions", "prompts", "tokens", "cost", "calls", "skillCalls"]),
                summary(["activeDays", "streak", "cacheRate", "perRequest", "perDay", "success"]),
                summary(categories), text(t(s.provider ? "filtered" : "note")), activity(data), ...table(data));
        }
        return ui.col({ key: "usage-statistics", w: "full", gap: 14 }, body);
    }

    return { render, resetPage: () => update({}) };
}

module.exports = { create };
