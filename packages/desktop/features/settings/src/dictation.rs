use opencode_i18n::t;
use opencode_kit::client::Server;
use opencode_ui::palette::Pal;
use opencode_ui::popup::PopupHost;
use rune::{El, TextEdit};
use serde_json::{Value, json};

use crate::{SettingsHost, SettingsJob, SettingsRequest, change_settings, list, pages, setting, switch};

#[derive(Clone, Debug, PartialEq)]
pub struct DictationSettings {
    pub mlx: bool,
    pub language: String,
    pub cleanup: bool,
    pub button: bool,
    pub model: String,
    pub variant: String,
    pub instructions: String,
}

impl Default for DictationSettings {
    fn default() -> Self {
        Self::from_json(&Value::Null)
    }
}

impl DictationSettings {
    pub(super) fn from_json(v: &Value) -> Self {
        Self {
            mlx: v["mlx"].as_bool().unwrap_or(cfg!(all(target_os = "macos", target_arch = "aarch64"))),
            language: v["language"].as_str().unwrap_or("auto").into(),
            cleanup: v["cleanup"].as_bool().unwrap_or(false),
            button: v["trigger"] == "button",
            model: v["model"].as_str().unwrap_or_default().into(),
            variant: v["variant"].as_str().unwrap_or_default().into(),
            instructions: v["instructions"].as_str().unwrap_or_default().into(),
        }
    }

    pub(super) fn to_json(&self) -> Value {
        json!({
            "mlx": self.mlx, "language": self.language, "cleanup": self.cleanup,
            "trigger": if self.button { "button" } else { "stop" },
            "model": self.model, "variant": self.variant, "instructions": self.instructions
        })
    }
}

pub(super) fn open(host: &mut dyn SettingsHost) {
    let edit = TextEdit::new(&host.settings().dictation.instructions);
    host.settings_pages_mut().dictation_instructions = edit;
    if host.settings().dictation.mlx {
        let local = host.dictation_local_server().map(Box::new);
        host.spawn_job(SettingsJob::ActiveServer(SettingsRequest::DictationCatalog(local)));
    }
}

#[derive(Clone, Debug, Default)]
pub struct DictationCatalog {
    languages: Vec<String>,
    // The active picker already has the session's models. Only load a separate list for a different target.
    local_models: Option<Vec<CleanupModel>>,
}

#[derive(Clone, Debug)]
struct CleanupModel {
    key: String,
    label: String,
    variants: Vec<String>,
}

pub(super) async fn catalog(own: Option<&Server>, session: &Server) -> DictationCatalog {
    let Some(server) = Server::dictation_target(own, Some(session)).await else { return DictationCatalog::default() };
    let reply = server.get("/api/experimental/dictation/languages").await.unwrap_or_default();
    let languages = reply["data"]["languages"].as_array().into_iter().flatten()
        .filter_map(|s| s.as_str().map(str::to_owned)).collect();
    if server.base == session.base {
        return DictationCatalog { languages, local_models: None };
    }
    let reply = server.get("/api/model").await.unwrap_or_default();
    let models = reply["data"].as_array().into_iter().flatten().filter(|m| m["enabled"] == true)
        .filter_map(|m| {
            let provider = m["providerID"].as_str()?;
            let id = m["id"].as_str()?;
            Some(CleanupModel {
                key: format!("{provider}/{id}"),
                label: format!("{} · {provider}", m["name"].as_str().unwrap_or(id)),
                variants: m["variants"].as_array().into_iter().flatten()
                    .filter_map(|v| v["id"].as_str().map(str::to_owned)).collect(),
            })
        }).collect();
    DictationCatalog { languages, local_models: Some(models) }
}

pub(super) fn section<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> El {
    let prefs = &s.settings().dictation;
    let mut rows = vec![setting(p, "dictation-mlx", "MLX", t!("settings.dictation.description"),
        switch(p, "dictation-mlx-switch", prefs.mlx).on_press(|host: &mut H| {
            change_settings(host, |x| x.dictation.mlx = !x.dictation.mlx);
            open(host);
        }))];
    if prefs.mlx {
        let mut options = vec![("auto".into(), t!("settings.dictation.language.auto").to_owned())];
        options.extend(s.settings_pages().dictation_catalog.languages.iter().map(|l| (l.clone(), l.clone())));
        if !options.iter().any(|(id, _)| id == &prefs.language) {
            options.push((prefs.language.clone(), prefs.language.clone()));
        }
        let title = t!("settings.dictation.language.title");
        rows.push(setting(p, "dictation-language", title, t!("settings.dictation.language.description"),
            pages::select(s, p, "dictation-language-select", title, options, &prefs.language,
                |host, id, _| change_settings(host, |x| x.dictation.language = id.into()))));
        rows.push(setting(p, "dictation-cleanup", t!("settings.dictation.cleanup.title"), t!("settings.dictation.cleanup.description"),
            switch(p, "dictation-cleanup-switch", prefs.cleanup).on_press(|host: &mut H| {
                change_settings(host, |x| x.dictation.cleanup = !x.dictation.cleanup);
            })));
        if prefs.cleanup {
            cleanup_rows(s, p, &mut rows);
        }
    }
    pages::section(p, "dictation", Some(t!("settings.tab.dictation")), list(p, "dictation-list", rows))
}

fn cleanup_rows<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal, rows: &mut Vec<El>) {
    let prefs = &s.settings().dictation;
    let title = t!("settings.dictation.trigger.title");
    let triggers = vec![
        ("stop".into(), t!("settings.dictation.trigger.stop").into()),
        ("button".into(), t!("settings.dictation.trigger.button").into()),
    ];
    rows.push(setting(p, "dictation-trigger", title, t!("settings.dictation.trigger.description"),
        pages::select(s, p, "dictation-trigger-select", title, triggers, if prefs.button { "button" } else { "stop" },
            |host, id, _| change_settings(host, |x| x.dictation.button = id == "button"))));
    let mut models = vec![(String::new(), t!("settings.dictation.model.default").into())];
    let mut variants = vec![(String::new(), t!("settings.dictation.variant.default").into())];
    let mut push = |key: String, label: String, levels: &[String]| {
        if key == prefs.model {
            variants.extend(levels.iter().map(|v| (v.clone(), v.clone())));
        }
        models.push((key, label));
    };
    if let Some(local) = &s.settings_pages().dictation_catalog.local_models {
        for model in local {
            push(model.key.clone(), model.label.clone(), &model.variants);
        }
    } else {
        for model in s.models().iter().filter(|m| s.model_visible(m)) {
            push(format!("{}/{}", model.provider(), model.id()), format!("{} · {}", model.name, model.provider()), model.variants.as_slice());
        }
    }
    let title = t!("settings.dictation.model.title");
    rows.push(setting(p, "dictation-model", title, t!("settings.dictation.model.description"),
        pages::select(s, p, "dictation-model-select", title, models, &prefs.model,
            |host, id, _| change_settings(host, |x| {
                x.dictation.model = id.into();
                x.dictation.variant.clear();
            }))));
    if variants.len() > 1 {
        let title = t!("settings.dictation.variant.title");
        rows.push(setting(p, "dictation-variant", title, t!("settings.dictation.variant.description"),
            pages::select(s, p, "dictation-variant-select", title, variants, &prefs.variant,
                |host, id, _| change_settings(host, |x| x.dictation.variant = id.into()))));
    }
    let title = t!("settings.dictation.instructions.title");
    rows.push(setting(p, "dictation-instructions", title, t!("settings.dictation.instructions.description"),
        pages::text_field::<H>(p, "dictation-instructions-input", title, "", &s.settings_pages().dictation_instructions,
            pages::DESCRIPTION, |pages| &mut pages.dictation_instructions, |host, _| {
                let text = host.settings_pages().dictation_instructions.text.clone();
                change_settings(host, |x| x.dictation.instructions = text);
            })));
}
