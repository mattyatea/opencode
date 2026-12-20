// The selected model's subscription, separate from the Console budget dialog.
const ui = require("@opencode/ui");

function providerFor(model) {
    switch (model && model.providerId) {
        case "claude-agent":
        case "anthropic": return "claude";
        case "opencode-go": return "opencode";
        case "openai": return "openai";
        case "xai": return "xai";
        case "antigravity-acp": return "antigravity";
        default: return null;
    }
}

function highest(meters) {
    return meters.reduce((best, m) => !best || m.usedPercent > best.usedPercent ? m : best, null);
}

function binding(accounts, model) {
    if (model.providerId !== "antigravity-acp") {
        return highest(accounts.flatMap((a) => a.meters));
    }
    // ACP rotates accounts in file order, independently for the two quota pools.
    const id = model.modelId.toLowerCase();
    const pool = id.startsWith("claude") || id.startsWith("gpt") ? "3p-" : "gemini-";
    const meters = accounts.map((a) => highest(a.meters.filter((m) => m.id.startsWith(pool)))).filter(Boolean);
    return meters.find((m) => m.usedPercent < 100) || highest(meters);
}

function pace(m, now) {
    if (!(m.windowSeconds > 0 && m.resetsAt > now && m.usedPercent > 0 && m.usedPercent < 100) || m.limited) return null;
    const windowMs = m.windowSeconds * 1000;
    const elapsed = windowMs - (m.resetsAt - now);
    if (elapsed < windowMs * 0.02) return null;
    const expected = 100 * elapsed / windowMs;
    const ratio = m.usedPercent / expected;
    return { expected, ratio, exhausts: now + elapsed * (100 - m.usedPercent) / m.usedPercent };
}

function step(state, event) {
    switch (event.type) {
        case "reset": return { kind: "idle", fresh: event.fresh };
        case "load":
            if (state.kind === "loading") return state;
            return { kind: "loading", server: event.server, snapshot: state.snapshot, retry: state.retry || 5 };
        case "result":
            if (state !== event.request) return state;
            if (event.snapshot) return { kind: "ready", server: state.server, snapshot: event.snapshot };
            return { kind: "failed", server: state.server, snapshot: state.snapshot, retry: Math.min(300, state.retry * 2) };
    }
}

function registerSubscriptions({ ctx, I18n, Composer, Server, Servers, System }) {
    const Popover = ctx.GetService("Popover");
    const mode = ctx.GetService("Store").Value("display", "used");
    const changed = ctx.CreateSignal();
    const key = "subscription-trigger";
    let state = { kind: "idle" };
    let timer = null;
    let minute = null;
    let others = false;

    function reset(fresh = false) {
        if (timer) task.cancel(timer);
        timer = null;
        state = step(state, { type: "reset", fresh });
        others = false;
        changed.Fire();
    }

    function load(fresh) {
        const server = Servers.Current() || "local";
        if (state.server && state.server !== server) reset();
        if (!Server.IsLive() || !providerFor(Composer.Model()) || state.kind === "loading") return;
        if (timer) task.cancel(timer);
        const request = step(state, { type: "load", server });
        state = request;
        changed.Fire();
        task.spawn(async () => {
            const res = await Server.RpcAsync("opencode.provider-usage", "snapshot", { fresh },
                { server, directory: Composer.Directory(), timeout: 45 });
            const snapshot = res.ok && res.json && (res.json.data || res.json).output;
            if (state !== request) return;
            state = step(state, { type: "result", request, snapshot });
            timer = task.delay(snapshot ? 300 : request.retry, () => {
                timer = null;
                if (providerFor(Composer.Model())) load(false);
                else reset();
            });
            changed.Fire();
        });
    }

    function accounts() {
        const server = Servers.Current() || "local";
        const id = providerFor(Composer.Model());
        if (!state.snapshot || state.server !== server || !id) return [];
        return state.snapshot.providers.filter((p) => p.state !== "signed-out" &&
            (p.id === id || p.id.startsWith(`${id}:`)));
    }

    Server.Connected.Connect(() => reset());
    for (const event of ["credential.switched", "credential.updated", "integration.updated"]) {
        Server.OnEvent(event).Connect(() => reset(true));
    }
    ctx.AddSlot({
        id: "subscription",
        at: "composer.toolbar",
        render(view, props) {
            const model = Composer.Model();
            if (!providerFor(model) || !Server.IsLive()) return null;
            if (state.server !== (Servers.Current() || "local")) {
                task.defer(() => load(state.kind === "idle" && state.fresh === true));
                return null;
            }
            const selected = accounts();
            if (!selected.length) return null;
            const m = binding(selected, model);
            const value = m ? shown(m.usedPercent) : 0;
            const label = m ? `${Math.round(value)}%` : "—";
            const title = `${I18n.T("plan.title")} · ${I18n.T(`mode.${mode.Get()}`)} ${label}`;
            const rate = m && pace(m, System.Now());
            const progress = m && (m.limited || m.usedPercent >= 95) ? "status-danger-strong"
                : m && (m.usedPercent >= 80 || (rate && rate.ratio >= 1)) ? "status-warning"
                : mode.Get() === "remaining" && Math.round(value) === 100 ? "status-success" : "icon-base";
            const children = [ui.progressCircle({ percentage: value, size: 16, appearance: "indicator", progress })];
            if (!props.compact) children.push(text(label));
            return ui.row({
                key, label: title, help: title, role: "button", focusable: true, gap: 4, h: 28,
                px: 4, radius: 6, align: "center", hover: "surface-hover",
                onPress: () => {
                    others = false;
                    Popover.Toggle({ id: "subscription", anchorKey: key, triggerKey: key, side: "top", gap: 6 });
                    if (minute) task.cancel(minute);
                    minute = task.delay(60, tick);
                },
            }, children);
        },
    });

    function shown(used) {
        return mode.Get() === "used" ? used : 100 - used;
    }

    function text(value, color = "text-base") {
        return ui.text(value, { size: 12, lineHeight: 18, color });
    }

    function section(account, now) {
        const children = [text(account.name + (account.detail ? ` · ${account.detail}` : ""))];
        for (const m of account.meters) {
            const reset = !m.resetsAt ? "" : m.resetsAt <= now ? I18n.T("reset")
                : I18n.T("resetsAt", { time: I18n.Date(m.resetsAt, "monthDayTime") });
            const value = shown(m.usedPercent);
            children.push(ui.row({ w: "full", gap: 8, justify: "between", wrap: true }, [
                text(m.label), text(`${reset}  ${Math.round(value)}%`, "text-muted"),
            ]));
            const rate = pace(m, now);
            const tone = m.limited || m.usedPercent >= 95 ? "danger" : m.usedPercent >= 80 ? "warning" : "accent";
            children.push(ui.progressBar({ w: "full", value, tone }));
            if (!rate) continue;
            const ratio = rate.ratio.toFixed(1);
            const forecast = rate.ratio >= 1
                ? I18n.T("pace.over", { time: I18n.Date(rate.exhausts, "monthDayTime"), ratio })
                : I18n.T(`pace.${mode.Get()}`, { percent: Math.round(shown(rate.ratio * 100)), ratio });
            children.push(text(`${forecast} · ${I18n.T("pace.even", { percent: Math.round(shown(rate.expected)) })}`,
                rate.ratio >= 1 ? "status-danger-strong" : rate.ratio >= 0.8 ? "status-warning" : "text-muted"));
        }
        return ui.col({ gap: 5, w: "full" }, children);
    }

    function tick() {
        minute = null;
        if (!Popover.IsOpen("subscription")) return;
        changed.Fire();
        minute = task.delay(60, tick);
    }

    let popover;
    function register() {
        if (popover) popover.Withdraw();
        popover = ctx.AddPopover({
            id: "subscription", title: I18n.T("plan.title"), width: 360,
            render() {
                const selected = accounts();
                const now = System.Now();
                const body = selected.map((a) => section(a, now));
                const rest = selected.length ? state.snapshot.providers.filter((p) =>
                    p.state !== "signed-out" && !selected.some((a) => a.id === p.id)) : [];
                if (rest.length) {
                    body.push(ui.button({
                        key: "usage-others", text: I18n.T("otherProviders"), size: "small", variant: "ghost-muted",
                        onPress: () => { others = !others; changed.Fire(); },
                    }));
                    if (others) for (const account of rest) body.push(section(account, now));
                }
                const status = state.kind === "failed" ? I18n.T("failed")
                    : !selected.length || state.kind === "loading" ? I18n.T("loading")
                    : I18n.T("checkedAt", { time: I18n.Date(state.snapshot.checkedAt, "time") });
                body.push(ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
                    text(status, "text-muted"),
                    ui.button({ key: "usage-mode", size: "small", text: I18n.T(`mode.${mode.Get()}`),
                        onPress: () => mode.Set(mode.Get() === "used" ? "remaining" : "used") }),
                    ui.button({ key: "usage-refresh", size: "small", text: I18n.T("refresh"),
                        disabled: state.kind === "loading", onPress: () => load(true) }),
                ]));
                return ui.col({ key: "subscription-details", w: "full", maxH: 420, scrollY: true,
                    pad: 14, gap: 14, radius: 10, fill: "bg-base", shadow: "floating" }, body);
            },
        });
    }
    register();
    I18n.Changed.Connect(register);
}

module.exports = { register: registerSubscriptions };
