use super::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Listener;

// Keep this outside the shipping application. The harness uses fresh web storage and
// a separate app identifier, with no library, updater, torrent engine or desktop commands.
pub fn run() {
    let home = server_url(&std::env::var("TF_TEST_ORIGIN").unwrap()).unwrap();
    assert_eq!(home.host_str(), Some("127.0.0.1"));
    let storage = PathBuf::from(std::env::var_os("TF_TEST_STORAGE").unwrap());
    let mut context = crate::app_context();
    context.config_mut().identifier = "com.iantruong.truongflix.clientsmoke".into();
    context.config_mut().app.windows.clear();
    static PASSED: AtomicBool = AtomicBool::new(false);
    tauri::Builder::default()
        .on_window_event(super::on_window_event)
        .setup(move |app| {
            let main = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title("TruongFlix client test")
            .inner_size(1000., 720.);
            #[cfg(windows)]
            let main = main.transparent(true);
            let main = main.build()?;
            #[cfg(target_os = "macos")]
            crate::window::configure_main(&main)?;
            #[cfg(target_os = "linux")]
            crate::linux::setup(&main)?;
            main.on_window_event(crate::player::on_main_window_event);
            let handle = app.handle().clone();
            let root = storage.join("player");
            std::fs::create_dir_all(&root)?;
            app.manage(crate::storage::Paths {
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
            crate::stream::init(&handle);
            tauri::async_runtime::spawn(async move {
                let result = exercise(&handle, main.clone(), home, storage).await;
                if let Err(message) = result {
                    eprintln!("Server client check failed: {message}");
                    handle.exit(1);
                    return;
                }
                // Native playback uses main while the server window is hidden. Closing
                // main must exit normally, even with that second webview still around.
                PASSED.store(true, Ordering::SeqCst);
                if let Err(err) = main.close() {
                    eprintln!("Cannot close the main window: {err}");
                } else {
                    tokio::time::sleep(Duration::from_secs(8)).await;
                    eprintln!("Closing the native player left the app running");
                }
                handle.exit(1);
            });
            Ok(())
        })
        .run(context)
        .expect("server client smoke failed");
    assert!(PASSED.load(Ordering::SeqCst));
}

fn contains_private_data(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(contains_private_data),
        Value::Object(fields) => fields.iter().any(|(key, value)| {
            matches!(
                key.as_str(),
                "token" | "auth" | "key" | "pin" | "headers" | "source" | "url" | "profileKey"
            ) || contains_private_data(value)
        }),
        Value::String(text) => text.contains("/stream/"),
        _ => false,
    }
}

async fn exercise_tools(
    app: &AppHandle,
    main: &WebviewWindow,
    request: &str,
    video: &Value,
    states: &mut tokio::sync::mpsc::Receiver<Value>,
) -> Result<(), String> {
    if video["tools"] != true
        || video["mediaType"] != "movie"
        || video["mediaId"].as_u64().unwrap_or(0) == 0
        || contains_private_data(video)
    {
        return Err("Unexpected native movie identity or private fields".into());
    }
    let (send, mut receive) = tokio::sync::mpsc::channel(4);
    let listener = app.listen_any("server-tool", move |event| {
        if let Ok(reply) = serde_json::from_str::<Value>(event.payload()) {
            let _ = send.try_send(reply);
        }
    });
    let mut tool = async |operation: &str, input: Value| -> Result<Value, String> {
        let id = crate::stream::random_token();
        native::server_video_event(
            main.clone(),
            request.to_owned(),
            "tool".into(),
            Some(json!({"id":id,"operation":operation,"input":input})),
        );
        let reply = tokio::time::timeout(Duration::from_secs(6), receive.recv())
            .await
            .map_err(|_| format!("No native {operation} reply"))?
            .ok_or("The native tools listener closed")?;
        if reply["request"] != request
            || reply["id"] != id
            || !reply["error"].is_null()
            || (operation != "stream" && !reply["path"].is_null())
            || contains_private_data(&reply)
        {
            return Err(format!("Unexpected or private native {operation} reply"));
        }
        if operation == "stream" {
            return Ok(reply);
        }
        Ok(reply["result"].clone())
    };
    let details = tool("details", json!({})).await?;
    if details["mode"] != "direct"
        || details["quality"]["res"] != "original"
        || details["qualities"].as_array().is_none_or(Vec::is_empty)
    {
        return Err("The native player did not receive quality options".into());
    }
    // The standalone host can also run without FFmpeg. When installed, exercise
    // the real viewer bridge and mpv on both sides of a paused quality change.
    if std::env::var_os("TF_TEST_CONVERSION").is_some() {
        crate::player::player_set("pause".into(), "yes".into()).await?;
        for (res, mode, suffix) in [
            ("480", "hls", "/index.m3u8"),
            ("original", "direct", "/file"),
        ] {
            let staged = tool("stream", json!({"quality":{"res":res,"level":"high"}})).await?;
            let path = staged["path"].as_str().ok_or("No staged stream URL")?;
            if !path.starts_with("http://127.0.0.1:")
                || !path.ends_with(suffix)
                || staged["result"]["mode"] != mode
            {
                return Err(format!("Unexpected {mode} player source"));
            }
            let load = crate::stream::random_token();
            crate::player::player_open(
                app.clone(),
                main.clone(),
                path.into(),
                8.5,
                None,
                None,
                None,
                Some(vec![("pause".into(), "yes".into())]),
                None,
                Some(load.clone()),
            )
            .await?;
            let state = tokio::time::timeout(Duration::from_secs(12), async {
                while let Some(state) = states.recv().await {
                    if state["load_id"] == load
                        && state["rendered"] == true
                        && state["loaded"] == true
                        && state["seeking"] != true
                    {
                        return Some(state);
                    }
                }
                None
            })
            .await
            .map_err(|_| format!("No {mode} frame after the quality change"))?
            .ok_or("Player listener closed")?;
            let time = state["time"].as_f64().unwrap_or_default();
            if state["paused"] != true || (time - 8.5).abs() > 0.5 {
                return Err(format!(
                    "The {mode} player lost its pause or position at {time}"
                ));
            }
            if tool("commit", json!({"id":staged["id"]})).await?["mode"] != mode {
                return Err(format!("Could not commit {mode} playback"));
            }
            native::server_video_event(main.clone(), request.into(), "state".into(), Some(state));
        }
        crate::player::player_set("pause".into(), "no".into()).await?;
        eprintln!(
            "Switched from direct playback to converted video and back while paused at 8.5s."
        );
    }
    let skip = video["skip"] != true;
    if tool("skip", json!({"on":skip})).await?["on"] != skip {
        return Err("The viewer did not apply the auto-skip choice".into());
    }
    let room = tool(
        "party",
        json!({"path":"/together/create","body":{"position":0,"playing":false,"rate":1}}),
    )
    .await?;
    let me = &room["members"][0];
    if room["title"]["id"] != video["mediaId"]
        || room["title"]["type"] != video["mediaType"]
        || room["membership"].as_u64().unwrap_or(0) == 0
        || me["name"] != "Test viewer"
        || me["you"] != true
        || me["host"] != true
    {
        return Err("The protected profile could not host this movie's watch party".into());
    }
    let left=tool("party",json!({"path":"/together/leave","body":{"code":room["code"],"membership":room["membership"]}})).await?;
    if left["ok"] != true {
        return Err("The profile did not leave the native watch party".into());
    }
    app.unlisten(listener);
    eprintln!("Verified native quality, auto-skip and watch party tools on the signed-in profile.");
    Ok(())
}

async fn exercise(
    app: &AppHandle,
    main: WebviewWindow,
    home: Url,
    storage: PathBuf,
) -> Result<(), String> {
    check_host(home.clone()).await?;
    let (requests, mut plays) = tokio::sync::mpsc::channel(1);
    app.listen_any("server-video", move |e| {
        if let Ok(v) = serde_json::from_str::<Value>(e.payload()) {
            let _ = requests.try_send(v);
        }
    });
    let (queues, mut pages) = tokio::sync::mpsc::channel(1);
    app.listen_any("server-video-queue", move |e| {
        if let Ok(v) = serde_json::from_str::<Value>(e.payload()) {
            let _ = queues.try_send(v);
        }
    });
    let (states, mut read) = tokio::sync::mpsc::channel(64);
    app.listen_any("player-state", move |e| {
        if let Ok(v) = serde_json::from_str::<Value>(e.payload()) {
            let _ = states.try_send(v);
        }
    });
    app.listen_any("player-error", |e| {
        eprintln!("Native player error: {}", e.payload())
    });
    let handle = app.clone();
    let (done, ready) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = done.send(open(&handle, home, storage));
    })
    .map_err(|e| e.to_string())?;
    ready.await.map_err(|e| e.to_string())??;
    if main.is_visible().unwrap_or(true) {
        return Err("Library did not hide".into());
    }
    let video = tokio::time::timeout(Duration::from_secs(18), plays.recv())
        .await
        .map_err(|_| "No server video requested")?
        .ok_or("No active server video")?;
    let request = video["request"]
        .as_str()
        .ok_or("Missing request")?
        .to_owned();
    let path = video["path"]
        .as_str()
        .ok_or("Missing local path")?
        .to_owned();
    if !path.starts_with("http://127.0.0.1:") || !path.ends_with("/file") {
        return Err("Unexpected playback URL".into());
    }
    native::server_video_event(main.clone(), request.clone(), "open".into(), None);
    crate::player::player_open(
        app.clone(),
        main.clone(),
        path,
        0.,
        None,
        None,
        None,
        None,
        None,
        Some(request.clone()),
    )
    .await?;
    tokio::time::timeout(Duration::from_secs(14), async {
        let mut sought = false;
        let mut resumed = false;
        while let Some(state) = read.recv().await {
            let time = state["time"].as_f64().unwrap_or_default();
            if state["loaded"] != true
                || state["rendered"] != true
                || state["seeking"] == true
                || time < 0.25
            {
                continue;
            }
            if !sought {
                crate::player::player_set("pause".into(), "yes".into()).await?;
                crate::player::player_command(vec!["seek".into(), "3".into(), "absolute".into()])
                    .await?;
                sought = true;
            } else if !resumed && state["paused"] == true && time >= 2.75 {
                crate::player::player_set("pause".into(), "no".into()).await?;
                resumed = true;
            } else if resumed && state["paused"] == false && time >= 3.45 {
                eprintln!("Rendered the remote file after a pause, seek and resume at {time:.2}s");
                native::server_video_event(
                    main.clone(),
                    request.clone(),
                    "state".into(),
                    Some(state),
                );
                return Ok::<(), String>(());
            }
        }
        Err("No frames received".into())
    })
    .await
    .map_err(|_| "Native player did not seek")??;
    let page = tokio::time::timeout(Duration::from_secs(5), pages.recv())
        .await
        .map_err(|_| "Missing server queue")?
        .ok_or("Queue listener closed")?;
    if page["request"] != request
        || page["total"] != 0
        || page["details"]["Playback"] != "Direct play · Desktop player"
    {
        return Err("Incorrect server queue or playback details".into());
    }
    exercise_tools(app, &main, &request, &video, &mut read).await?;
    crate::player::player_close(app.clone()).await?;
    native::server_video_event(main.clone(), request.clone(), "mini".into(), None);
    let expanded = tokio::time::timeout(Duration::from_secs(14), plays.recv())
        .await
        .map_err(|_| "The mini player did not expand")?
        .ok_or("No expanded video")?;
    let next = expanded["request"]
        .as_str()
        .ok_or("Missing request")?
        .to_owned();
    if next == request || expanded["start"].as_f64().unwrap_or_default() < 2.75 {
        return Err("The mini player lost the video position".into());
    }
    native::server_video_event(main.clone(), next.clone(), "open".into(), None);
    native::server_video_event(main.clone(), next, "party".into(), None);
    for _ in 0..300 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if app.get_webview_window(LABEL).is_none() && main.is_visible().unwrap_or(false) {
            WebviewWindowBuilder::new(
                app,
                LABEL,
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .visible(false)
            .build()
            .map_err(|err| format!("Cannot create hidden server window: {err}"))?;
            return Ok(());
        }
    }
    Err("The client did not restore the main window".into())
}
