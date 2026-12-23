//! CI-only harness. Exercise the migrated desktop database, web sessions, IPC
//! and re-entrant player/shelf requests through a real, isolated OS webview.
use crate::stream;
use crate::{scanner, storage};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};

struct Fixture {
    port: u16,
    media: String,
}

#[tauri::command]
fn fixture_file(state: State<'_, Fixture>) -> String {
    state.media.clone()
}

#[tauri::command]
async fn fixture_request(
    state: State<'_, Fixture>,
    path: String,
    body: Option<Value>,
    token: Option<String>,
) -> Result<Value, String> {
    if !path.starts_with('/') {
        return Err("Missing path".into());
    }
    let url = format!("http://127.0.0.1:{}/api{path}", state.port);
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(24))
        .build()
        .map_err(|e| e.to_string())?;
    let req = match body {
        Some(b) => client
            .post(url)
            .header("content-type", "application/json")
            .body(b.to_string()),
        None => client.get(url),
    };
    let reply = req
        .header("x-tf-token", token.unwrap_or_default())
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = reply.status().as_u16();
    let text = reply.text().await.map_err(|e| e.to_string())?;
    let value: Value = serde_json::from_str(&text).map_err(|e| format!("{path}: {status} {e}"))?;
    Ok(json!({"status":status,"value":value}))
}

#[tauri::command]
fn fixture_done(app: AppHandle, error: Option<String>) {
    if let Some(e) = error {
        eprintln!("Embedded desktop test failed: {e}");
        app.exit(1)
    } else {
        println!(
            "Embedded desktop and HTTP clients shared a library, queue, history and watch party."
        );
        app.exit(0)
    }
}

pub fn run() {
    let url = std::env::var("TF_HOST_SMOKE_URL")
        .unwrap()
        .parse::<Url>()
        .unwrap();
    assert_eq!(url.host_str(), Some("127.0.0.1"));
    let root = PathBuf::from(std::env::var_os("TF_TEST_STORAGE").unwrap());
    std::fs::create_dir_all(&root).unwrap();
    let media = root.join("Waves.mp4");
    std::fs::copy(std::env::var_os("TF_TEST_VIDEO").unwrap(), &media).unwrap();
    let mut context = crate::app_context();
    context.config_mut().identifier = "com.iantruong.truongflix.hostsmoke".into();
    context.config_mut().build.dev_url = Some(url);
    context.config_mut().app.windows.clear();
    tauri::Builder::default()
        .plugin(tauri_plugin_sql::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            storage::library_db_url,
            scanner::check_paths,
            super::configure_library_host,
            super::library_request,
            super::desktop_action_complete,
            super::disconnect_local_player,
            fixture_file,
            fixture_request,
            fixture_done,
        ])
        .setup(move |app| {
            app.manage(storage::Paths {
                config: root.clone(),
                data: root.clone(),
                cache: root.clone(),
                logs: root.clone(),
                art: root.join("art"),
                fonts: root.join("fonts"),
                subtitles: root.join("subtitles"),
                optimized: root.join("optimized"),
                downloads: root.join("downloads"),
                stream_cache: root.join("streams"),
            });
            stream::init(app.handle());
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
            listener.set_nonblocking(true)?;
            app.manage(Fixture {
                port: listener.local_addr()?.port(),
                media: media.to_string_lossy().into_owned(),
            });
            {
                let mut inner = stream::shared()?.inner.lock().unwrap();
                inner.web_enabled = true;
                inner.access_code = "592376".into();
            }
            tauri::async_runtime::spawn(async move {
                let socket = tokio::net::TcpListener::from_std(listener).unwrap();
                while let Ok((client, peer)) = socket.accept().await {
                    tauri::async_runtime::spawn(async move {
                        if let Err(e) = stream::handle(client, peer).await {
                            eprintln!("Test connection: {e}");
                        }
                    });
                }
            });
            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("tests/desktop-host.html".into()),
            )
            .title("TruongFlix desktop host test")
            .visible(false)
            .build()?;
            Ok(())
        })
        .run(context)
        .expect("desktop host test");
}
