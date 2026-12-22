use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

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
        .setup(move |app| {
            let main = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title("TruongFlix client test")
            .inner_size(1000., 720.)
            .build()?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let result = exercise(&handle, main, home, storage).await;
                if let Err(message) = &result {
                    eprintln!("Server client check failed: {message}");
                }
                PASSED.store(result.is_ok(), Ordering::SeqCst);
                handle.exit(if result.is_ok() { 0 } else { 1 });
            });
            Ok(())
        })
        .run(context)
        .expect("server client smoke failed");
    assert!(PASSED.load(Ordering::SeqCst));
}

async fn exercise(
    app: &AppHandle,
    main: WebviewWindow,
    home: Url,
    storage: PathBuf,
) -> Result<(), String> {
    check_host(home.clone()).await?;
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
    for _ in 0..300 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if app.get_webview_window(LABEL).is_none() && main.is_visible().unwrap_or(false) {
            return Ok(());
        }
    }
    Err("The client did not restore the main window".into())
}
