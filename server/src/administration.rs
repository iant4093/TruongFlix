//! Owner-only preferences common to both hosts. This allowlist deliberately
//! excludes credentials, bind addresses, startup options and filesystem paths.
use crate::{
    models::{ServerConfiguration, ServerPreferences},
    *,
};
use parking_lot::{Mutex, RwLock};
use tokio::sync::watch;

fn clean_name(name: &str) -> String {
    static CONTROL: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"[\p{Cc}\p{Cf}\s]+").unwrap());
    CONTROL
        .replace_all(name, " ")
        .trim()
        .chars()
        .take(64)
        .collect::<String>()
        .trim()
        .to_owned()
}

fn validate(settings: &ServerPreferences) -> Result<()> {
    require(
        settings.name.chars().count() <= 64,
        400,
        "Choose a shorter server name.",
    )?;
    require(
        matches!(settings.ask_after, 0 | 2..=5),
        400,
        "Choose a valid episode count.",
    )
}

/// Both transports decode the complete before/after pair. Missing fields or
/// unknown settings are errors, never implicit resets to factory defaults.
pub(super) fn request(input: &Value) -> Result {
    let valid = input.as_object().is_some_and(|fields| {
        fields
            .keys()
            .all(|k| matches!(k.as_str(), "profile" | "key" | "settings" | "expected"))
    });
    require(valid, 400, "Unknown server setting.")?;
    if input.get("settings").is_none() && input.get("expected").is_none() {
        return Ok(json!({}));
    }
    let decode = |key: &str| -> Result<ServerPreferences> {
        let settings: ServerPreferences = serde_json::from_value(input[key].clone())
            .map_err(|_| Error::bad("Invalid server settings."))?;
        validate(&settings)?;
        Ok(settings)
    };
    let expected = decode("expected")?;
    let mut settings = decode("settings")?;
    settings.name = clean_name(&settings.name);
    Ok(json!({"expected":expected,"settings":settings}))
}

const AREA: &str = "serverPreferences";
pub(crate) struct Configuration {
    value: RwLock<ServerConfiguration>,
    updates: Mutex<()>,
    discovery: watch::Sender<bool>,
}

impl Configuration {
    pub fn open(db: &Store, options: &Value) -> Result<Self> {
        let mut base = json!({
            "name":"","discovery":true,"autoScan":options["scanMinutes"] != 0,
            "detectIntros":true,"skipIntro":false,"askAfter":options["askAfter"].as_u64().unwrap_or(3),
            "downloads":true,"approvals":false,"paused":false,"prepareNext":true
        });
        let saved = db.read(AREA, 0, "");
        let mut locked = Vec::new();
        for (field, value) in base.as_object_mut().unwrap() {
            // A host operator's explicit configuration always wins. Never
            // copy those overrides into the user-editable database record.
            if matches!(
                field.as_str(),
                "name" | "discovery" | "approvals" | "detectIntros"
            ) && !options[field].is_null()
            {
                *value = options[field].clone();
                locked.push(field.clone());
            } else if let Some(stored) = saved.get(field) {
                *value = stored.clone();
            }
        }
        let mut settings: ServerPreferences = serde_json::from_value(base)?;
        settings.name = clean_name(&settings.name);
        validate(&settings)?;
        let (discovery, _) = watch::channel(settings.discovery);
        Ok(Self {
            value: RwLock::new(ServerConfiguration { settings, locked }),
            updates: Mutex::new(()),
            discovery,
        })
    }

    pub fn settings(&self) -> ServerPreferences {
        self.value.read().settings.clone()
    }
    pub fn observe_discovery(&self) -> watch::Receiver<bool> {
        self.discovery.subscribe()
    }
    pub fn apply(&self, db: &Store, input: &Value) -> Result {
        if let Some(next) = input.get("settings") {
            let _update = self.updates.lock();
            let current = self.value.read().clone();
            let original = json!(current.settings);
            require(
                input["expected"] == original,
                409,
                "Server settings changed. Reopen settings and try again.",
            )?;
            let settings: ServerPreferences = serde_json::from_value(next.clone())?;
            if current.settings != settings {
                let mut saved = db.read(AREA, 0, "");
                for (field, value) in next.as_object().unwrap() {
                    if original[field] == *value {
                        continue;
                    }
                    require(
                        !current.locked.contains(field),
                        403,
                        "This setting is managed on the host.",
                    )?;
                    saved[field] = value.clone();
                }
                db.put(AREA, 0, "", &saved)?;
                let discovery = settings.discovery;
                self.value.write().settings = settings;
                if discovery != current.settings.discovery {
                    self.discovery.send_replace(discovery);
                }
            }
        }
        Ok(json!(self.value.read().clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn changes_are_explicit_and_cannot_target_private_host_options() {
        let value = json!({"name":"Den","discovery":true,"autoScan":true,"detectIntros":true,"skipIntro":false,
            "askAfter":3,"downloads":false,"approvals":false,"paused":false,"prepareNext":false});
        for patch in [
            json!({"tmdbKey":"secret"}),
            json!({"name":"x".repeat(65)}),
            json!({"downloads":1}),
            json!({"askAfter":1}),
            json!({"autoScan":null}),
        ] {
            let mut updated = value.clone();
            for (k, v) in patch.as_object().unwrap() {
                updated[k] = v.clone();
            }
            assert!(request(&json!({"expected":value, "settings":updated})).is_err());
        }
        assert!(request(&json!({"settings":value})).is_err());
        assert!(request(&json!({"port":7869})).is_err());
        let mut next = value.clone();
        next["name"] = json!("  Family\n\u{202e} Room   ");
        let reply =
            request(&json!({"profile":1,"key":"pin-grant","expected":value,"settings":next}))
                .unwrap();
        assert!(reply.get("key").is_none());
        assert_eq!(reply["settings"]["name"], "Family Room");
    }
}
