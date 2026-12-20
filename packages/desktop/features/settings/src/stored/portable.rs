//! Wire projection of committed preferences (`settings/model.tsx` portableSettings).
//! Use the same field names and font conversion as the local settings.v3 store.
use std::sync::atomic::{AtomicU64, Ordering};

use opencode_platform::storage;
use serde_json::{Value, json};

use super::{GLOBAL, LANGUAGE, SHARED, save_inner, shared_value, take};
use crate::{Settings, Worktree};

static REVISION: AtomicU64 = AtomicU64::new(0);

pub(super) fn note_save() {
    REVISION.fetch_add(1, Ordering::Relaxed);
}

/// A theme preview or an incoming preference must never count as a local edit.
pub fn revision() -> u64 {
    REVISION.load(Ordering::Relaxed)
}

pub(super) fn shared(section: &str, key: &str) -> bool {
    match section {
        "general" => true,
        "appearance" => key != "sidebarOpen",
        "dictation" => matches!(key, "language" | "cleanup" | "trigger" | "model" | "variant" | "instructions"),
        "" => matches!(key, "keybinds" | "notifications" | "sounds"),
        _ => false,
    }
}

pub fn snapshot(settings: &Settings) -> Value {
    let Value::Object(mut flat) = settings.to_json() else { unreachable!() };
    let mut doc = json!({
        "general": { "sidebarOrganize": "list", "questionSubmitKey": "enter" },
        "appearance": { "tabLayout": "horizontal" },
        "theme": { "themeId": flat["theme"], "scheme": flat["appearance"] },
        "destination": match settings.worktree {
            Worktree::Default => "local",
            Worktree::New => "new",
            Worktree::LastUsed => "last-used",
        },
    });
    for (name, section, key) in SHARED {
        if !shared(section, key) { continue; }
        let Some(mut value) = take(&mut flat, name) else { continue };
        if name == "notifications" && let Some(fields) = value.as_object_mut() {
            fields.remove("previews");
        }
        let target = if section.is_empty() { &mut doc } else { &mut doc[section] };
        target[key] = shared_value(name, value);
    }
    if let Some(value) = flat.remove("newCodeModeTimeline") {
        doc["general"]["newCodeModeTimeline"] = value;
    }
    doc
}

pub fn language(settings: &Settings) -> Value {
    json!({ "locale": settings.language.as_deref().unwrap_or_else(|| opencode_i18n::detect()) })
}

pub fn adopt_language(remote: &Value) -> Option<Settings> {
    let locale = remote["locale"].as_str()?;
    if !opencode_i18n::locales().iter().any(|l| l.id() == locale) { return None; }
    storage::update_json(GLOBAL, LANGUAGE, |doc| {
        doc.insert("locale".into(), json!(locale));
    });
    Some(super::load())
}

pub fn adopt(remote: &Value) -> Settings {
    let mut flat = super::load().to_json();
    // The old picker removes the variant when the cleanup model changes. Missing
    // fields in a dictation document use its defaults; MLX stays device-local.
    if remote["dictation"].is_object() {
        flat["dictation"] = json!({ "mlx": flat["dictation"]["mlx"] });
    }
    for (name, section, key) in SHARED {
        if !shared(section, key) { continue; }
        let source = if section.is_empty() { remote } else { &remote[section] };
        let Some(value) = source.get(key).filter(|v| !v.is_null()) else { continue };
        match name {
            "notifications" => {
                for field in ["agent", "permissions", "questions", "errors"] {
                    if let Some(enabled) = value[field].as_bool() {
                        flat[name][field] = enabled.into();
                    }
                }
            }
            "sounds" | "timelineDetail" if value.is_object() => overlay(&mut flat[name], value),
            _ if section == "dictation" => flat[section][key] = value.clone(),
            _ => flat[name] = value.clone(),
        }
    }
    if let Some(enabled) = remote["general"]["newCodeModeTimeline"].as_bool() {
        flat["newCodeModeTimeline"] = enabled.into();
    }
    if let Some(theme) = remote["theme"]["themeId"].as_str() { flat["theme"] = json!(theme); }
    if let Some(scheme @ ("light" | "dark" | "system")) = remote["theme"]["scheme"].as_str() {
        flat["appearance"] = json!(scheme);
    }
    if let Some(destination) = remote["destination"].as_str() {
        match destination {
            "local" => flat["workspaces"]["worktree"] = json!("default"),
            "new" | "last-used" => flat["workspaces"]["worktree"] = json!(destination),
            _ => {}
        }
    }
    let settings = Settings::from_json(&flat);
    save_inner(&settings, true);
    settings
}

/// Fixed-shape objects may contain fields added by another client. Dynamic maps such as
/// keybindings and workspace history are replaced separately so deletions stay deleted.
pub(super) fn overlay(target: &mut Value, value: &Value) {
    if let (Some(to), Some(from)) = (target.as_object_mut(), value.as_object()) {
        for (key, child) in from {
            overlay(to.entry(key.clone()).or_insert(Value::Null), child);
        }
        return;
    }
    target.clone_from(value);
}
