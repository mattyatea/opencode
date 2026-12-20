// /context/usage describes the last request. This disclosure estimates the next
// prompt, including changes since that request and the model's input cap.
const ui = require("@opencode/ui");
const palette = require("./palette");
const { LINE, SUB, compact, fmtNum, rText } = require("./tab_shared");

const parts = new Map([
    ["system-prompt", ["systemPrompt", "baseline"]],
    ["system-tools", ["systemTools", "cm_catalog"]],
    ["mcp-tools", ["mcpTools", "mcp"]],
    ["mcp-instructions", ["mcpInstructions", "notices"]],
    ["skills", ["skills", "skills"]],
    ["instructions", ["instructions", "agents_local"]],
    ["references", ["references", "files"]],
    ["session", ["session", "agents"]],
    ["messages", ["messages", "chat"]],
    ["other", ["other", "unattributed"]],
]);
const entries = new Map([
    ["base", "base"], ["user", "user"], ["assistant", "assistant"],
    ["tool", "tool"], ["system", "system"], ["instructions", "instructions"],
    ["core/codemode", "codemode"], ["core/date", "date"], ["core/environment", "environment"],
    ["core/instructions", "instructions"], ["core/mcp-guidance", "mcpInstructions"],
    ["core/skill-guidance", "skills"], ["core/reference-guidance", "references"],
]);

function create() {
    return { request: { kind: "idle" }, rev: 0, agents: 0, open: new Set() };
}

// Retain one answer across refreshes for the same session. Request identity
// fences off completions and timers after a session or revision change.
function step(state, event) {
    const current = state.request;
    if (event.request && current !== event.request) return;
    let next;
    switch (event.kind) {
        case "hide":
            if (current.kind === "idle") return;
            next = { kind: "idle" };
            state.open.clear();
            break;
        case "show":
            if (current.key === event.key) return;
            if (current.scope !== event.scope) state.open.clear();
            next = {
                kind: "loading", key: event.key, scope: event.scope, directory: event.directory, attempt: 0,
                data: current.scope === event.scope ? current.data : null,
            };
            break;
        case "answer":
            if (event.data) {
                next = { ...current, kind: "ready", data: event.data };
            } else if (event.status === 503 && current.attempt < 8) {
                next = { ...current, kind: "waiting", attempt: current.attempt + 1 };
            } else {
                next = { ...current, kind: "error" };
            }
            break;
        case "retry":
            next = { ...current, kind: "retry", attempt: current.kind === "error" ? 0 : current.attempt };
            break;
        case "resume":
            next = { ...current, kind: "loading" };
            break;
        case "toggle":
            if (!state.open.delete(event.id)) state.open.add(event.id);
            state.rev++;
            return;
    }
    state.request = next;
    state.rev++;
    return next;
}

function load(env, props, session) {
    const state = env.state.prompt;
    if (!props.active || !props.sessionId) {
        step(state, { kind: "hide" });
        return state;
    }
    const sid = props.sessionId;
    const server = session && session.serverId;
    const directory = props.directory || (session && session.directory);
    const scope = JSON.stringify([server, sid, directory]);
    const key = JSON.stringify([scope, state.agents, session && session.messagesVersion,
        session && session.agent, session && session.providerId, session && session.modelId]);
    const request = step(state, { kind: "show", scope, key, directory }) ||
        (state.request.kind === "retry" && step(state, { kind: "resume" }));
    if (!request) return state;
    task.spawn(async () => {
        if (state.request !== request) return;
        const path = `/api/experimental/session/${sid}/context-breakdown`;
        let response;
        try {
            response = await env.Server.RequestAsync("GET", path, null, { server, directory, timeout: 8 });
        } catch {
            response = null;
        }
        if (state.request !== request) return;
        const data = response && response.ok && response.json && response.json.data;
        const valid = data && Number.isFinite(data.window) && Number.isFinite(data.used) &&
            Number.isFinite(data.free) && Array.isArray(data.parts) && data.parts.every(part =>
                part && typeof part.id === "string" && Number.isFinite(part.tokens) && Array.isArray(part.entries) &&
                part.entries.every(entry => entry && typeof entry.id === "string" && Number.isFinite(entry.tokens)));
        if (valid) {
            for (const part of data.parts) part.entries.sort((a, b) => b.tokens - a.tokens);
        }
        const next = step(state, {
            kind: "answer", request, status: response && response.status, data: valid ? data : null,
        });
        if (next.kind === "waiting") {
            // Only a visible render can dispatch the retry.
            setTimeout(() => {
                if (step(state, { kind: "retry", request: next })) env.refresh();
            }, next.attempt * 1000);
        } else {
            env.refresh();
        }
    });
    return state;
}

function render(env, view, state, pal, narrow) {
    const request = state.request;
    const data = request.data;
    const nodes = [];
    const title = env.I18n.T("contextWindow.next");
    const small = { ...SUB, color: "text-muted", noWrap: true, tabular: true };
    const label = { ...LINE, color: "text-chrome", grow: 1, minW: 0, truncate: true };
    const count = n => env.I18n.Number(n, { notation: "compact", maxFraction: 1 });
    const percent = n => data.window > 0 ? `${env.I18n.Number(100 * n / data.window, { maxFraction: 1 })}%` : "—";
    const toggle = id => view.Handler(() => {
        step(state, { kind: "toggle", id });
        env.refresh();
    });
    const arrow = id => ui.icon(state.open.has(id) ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" });
    if (data) {
        const total = data.window > 0 ? `${count(data.used)} / ${count(data.window)}` : count(data.used);
        nodes.push(ui.row({
            key: "next-prompt", w: "full", h: 28, align: "center", gap: 6, role: "button",
            label: title, hover: "surface-hover", onPress: toggle("next"),
            help: data.window > 0 ? `${fmtNum(env, data.used)} / ${fmtNum(env, data.window)}` : fmtNum(env, data.used),
        }, compact([
            arrow("next"), ui.text(title, label),
            (!narrow || !data.window) && ui.text(`~${total}`, small),
            data.window > 0 && ui.text(percent(data.used), small),
        ])));
    } else if (request.kind !== "error") {
        nodes.push(ui.row({ w: "full", h: 28, align: "center" }, [
            ui.text(title, label), ui.text(env.I18n.T("contextWindow.loading"), small),
        ]));
    }
    if (request.kind === "error") {
        nodes.push(ui.row({ w: "full", align: "center", gap: 6 }, [
            ui.text(env.I18n.T("contextWindow.unavailable"), { ...SUB, wrap: true, grow: 1, minW: 0, color: "text-muted" }),
            ui.row({ role: "button", h: 26, px: 6, hover: "surface-hover", center: true, onPress: view.Handler(() => {
                if (step(state, { kind: "retry", request })) env.refresh();
            }) }, [ui.text(env.I18n.T("action.retry"), small)]),
        ]));
    }
    if (data && state.open.has("next")) {
        const amount = tokens => rText(percent(tokens), 52, small);
        for (const part of data.parts) {
            const meta = parts.get(part.id);
            const name = meta ? env.I18n.T(`part.${meta[0]}`) : part.id;
            const expandable = part.entries.length > 1;
            nodes.push(ui.row({
                key: `next-${part.id}`, w: "full", h: 28, align: "center", gap: 6, help: name,
                ...(expandable ? { role: "button", label: name, hover: "surface-hover", onPress: toggle(part.id) } : {}),
            }, compact([
                ui.box({ w: 8, h: 8, radius: 2, fill: palette.cat(pal, meta ? meta[1] : "unattributed").dotHex }),
                ui.text(name, label), expandable && arrow(part.id),
                ui.text(count(part.tokens), small), amount(part.tokens),
            ])));
            if (!expandable || !state.open.has(part.id)) continue;
            for (const entry of part.entries) {
                const key = entries.get(entry.id);
                nodes.push(ui.row({ w: "full", h: 24, pl: 14, gap: 6, align: "center", help: entry.id }, [
                    ui.text(key ? env.I18n.T(`entry.${key}`) : entry.id, { ...label, ...SUB, color: "text-muted" }),
                    ui.text(fmtNum(env, entry.tokens), small), amount(entry.tokens),
                ]));
            }
        }
        if (data.window > 0) {
            nodes.push(ui.row({ w: "full", h: 28, align: "center", gap: 6 }, [
                ui.box({ w: 8, h: 8, radius: 2, fill: "surface-3" }),
                ui.text(env.I18n.T("contextWindow.free"), label), ui.text(count(data.free), small), amount(data.free),
            ]));
        }
    }
    return ui.col({ key: "next-window", w: "full", px: 8, py: 4, radius: 6, fill: "surface-1" }, nodes);
}

module.exports = { create, load, render };
