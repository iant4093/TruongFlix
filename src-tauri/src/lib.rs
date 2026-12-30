mod audio;
mod auto_update;
mod background;
mod backup;
mod cast;
mod data_home;
mod error_log;
mod files;
#[cfg(windows)]
mod games;
mod imdb;
mod live;
mod nearby;
mod portable;
mod ratings;
mod server_client;
mod server_tools;
mod storage;
mod uninstall;
mod updater;
use truongflix_server::intro;
mod media;
mod music;
mod music_catalog;
mod nas;
mod nowplaying;
mod player;
mod playlist_reader;
mod playlists;
mod power;
use truongflix_server::process;
mod disk;
#[cfg(target_os = "linux")]
mod linux;
mod remote_guard;
mod scanner;
mod secrets;
mod soulseek;
mod source_blocker;
mod source_browser;
mod stream;
mod subsync;
mod subtitle_fonts;
mod subtitles;
mod tailscale;
mod torrent;
mod trailer;
mod tray_popover;
mod vlc;
mod watcher;
#[cfg(target_os = "macos")]
mod window;

#[cfg(target_os = "macos")]
#[doc(hidden)]
pub use player::smoke_test as player_smoke_test;

#[cfg(feature = "playlist-reader-smoke")]
pub use playlist_reader::smoke as playlist_reader_smoke;
#[cfg(feature = "source-browser-smoke")]
#[doc(hidden)]
pub use server_client::smoke::run as server_client_smoke;
#[cfg(feature = "source-browser-smoke")]
#[doc(hidden)]
pub use source_browser::smoke::run as source_browser_smoke;
#[cfg(feature = "source-browser-smoke")]
pub use stream::desktop::smoke::run as desktop_host_smoke;

use tauri::Manager;

/// `%SystemRoot%` (the Windows folder). System programs are started by full path so a same-named
/// file on PATH or in the working folder is never run instead.
#[cfg(windows)]
pub(crate) fn windows_dir() -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| r"C:\Windows".into())
}

#[cfg(windows)]
pub(crate) fn system32(program: &str) -> std::path::PathBuf {
    windows_dir().join("System32").join(program)
}

#[cfg(any(windows, target_os = "linux"))]
pub(crate) fn playback_probe_dir() -> Option<std::path::PathBuf> {
    if !std::env::args_os().any(|arg| arg == "--playback-smoke") {
        return None;
    }
    let dir = std::path::PathBuf::from(std::env::var_os("TRUONGFLIX_PLAYBACK_PROBE")?);
    (dir.is_absolute() && dir.is_dir()).then_some(dir)
}

/// Starts playback at launch in development or in an explicitly requested packaged playback probe.
#[tauri::command]
fn startup_autoplay() -> Option<String> {
    #[cfg(any(windows, target_os = "linux"))]
    let diagnostic = playback_probe_dir().is_some();
    #[cfg(target_os = "macos")]
    let diagnostic = false;
    if !cfg!(debug_assertions) && !diagnostic {
        return None;
    }
    std::env::var("TRUONGFLIX_AUTOPLAY")
        .ok()
        .filter(|p| std::path::Path::new(p).is_file())
}

/// The updater only reports "no valid release JSON" when the feed fails, so this fetches the feed
/// itself to tell the user what actually happened (offline, HTTP 403/404/429, …).
#[tauri::command]
async fn update_feed_status(app: tauri::AppHandle) -> String {
    let url = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(|e| e.get(0))
        .and_then(|e| e.as_str())
        .unwrap_or_default()
        .to_owned();
    if url.is_empty() {
        return "no update feed is configured".into();
    }
    let client = match reqwest::Client::builder()
        .user_agent("tauri-updater")
        .timeout(std::time::Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => return e.to_string(),
    };
    match client.get(&url).send().await {
        Ok(res) if res.status().is_success() => "ok".into(),
        Ok(res) => format!("GitHub answered HTTP {}", res.status()),
        Err(e) if e.is_timeout() => "GitHub didn’t answer within 15 seconds".into(),
        Err(e) if e.is_connect() => "couldn’t connect to GitHub (offline, VPN or firewall?)".into(),
        Err(e) => e.to_string(),
    }
}

fn stop_external_services(app: &tauri::AppHandle) {
    vlc::close_on_exit(app);
    soulseek::close_on_exit();
}

const WINDOW_STATE: tauri_plugin_window_state::StateFlags =
    tauri_plugin_window_state::StateFlags::SIZE
        .union(tauri_plugin_window_state::StateFlags::POSITION)
        .union(tauri_plugin_window_state::StateFlags::MAXIMIZED);

fn save_window(app: &tauri::AppHandle) {
    if app
        .get_webview_window("main")
        .is_some_and(|w| !w.is_fullscreen().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
    {
        let _ = tauri_plugin_window_state::AppHandleExt::save_window_state(app, WINDOW_STATE);
    }
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if uninstall::requested() {
        return;
    }
    // The elevated game-installer helper is this same executable started with `--games-helper`.
    #[cfg(windows)]
    if let Some(code) = games::helper::run_from_args() {
        std::process::exit(code);
    }
    backup::install_sql_guard();
    let mut context = app_context();
    let mut state = tauri_plugin_window_state::Builder::default()
        .with_state_flags(WINDOW_STATE)
        .with_filter(|label| label == "main");
    if let Some(root) = portable::root() {
        let config = context.config_mut();
        config.identifier.push_str(".portable");
        // WebviewWindowBuilder accepts an absolute profile directory. The
        // JSON window option only accepts a relative app-local subfolder.
        let main = config
            .app
            .windows
            .iter_mut()
            .find(|w| w.label == "main")
            .expect("Main window configuration");
        main.create = false;
        state = state.with_filename(root.join("data/window-state.json").to_string_lossy());
    }

    tauri::Builder::default()
        .on_window_event(server_client::on_window_event)
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            torrent::handle_cli_args(app, &argv);
            // Opening TruongFlix (or a link or file with it) while it runs in the background.
            background::show_if_hidden(app);
        }))
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("backup-startup")
                .setup(|app, _| {
                    storage::initialize(app)?;
                    let log = error_log::ErrorLog::open(storage::paths(app).logs.clone());
                    error_log::install_panic_hook(log.clone());
                    app.manage(log);
                    backup::restore_at_startup(app);
                    if let Some(root) = portable::root() {
                        tauri::async_runtime::block_on(backup::portable::relocate(root))
                            .map_err(std::io::Error::other)?;
                    }
                    Ok(())
                })
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .args(["--background"])
                .build(),
        )
        .plugin(state.build())
        .manage(source_browser::SourceState::default())
        .manage(backup::BackupState::default())
        .manage(vlc::VlcState::default())
        .manage(subtitles::SubtitleState::default())
        .setup(|app| {
            if let Some(root) = portable::root() {
                let main = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|w| w.label == "main")
                    .expect("Main window configuration");
                tauri::WebviewWindowBuilder::from_config(app, main)?
                    .data_directory(root.join("data/webview"))
                    .initialization_script("window.__TRUONGFLIX_PORTABLE__ = true;")
                    .build()?;
            }
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                window::configure_main(&window)?;
                #[cfg(target_os = "linux")]
                linux::setup(&window)?;
                window.on_window_event(player::on_main_window_event);
            }
            updater::init(app.handle(), &app.state::<data_home::Home>().root);
            power::start(app.handle());
            stream::init(app.handle());
            music::init(app.handle());
            soulseek::init_staging_cleanup(app.handle());
            let args: Vec<String> = std::env::args().collect();
            torrent::capture_startup_args(app.handle(), &args);
            Ok(())
        })
        .invoke_handler({
            let dispatch: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                startup_autoplay,
                storage::library_db_url,
                error_log::log_error,
                torrent::torrent_stream_cache,
                background::login_start,
                disk::stream_free_bytes,
                background::background_mode_set,
                background::tray_command,
                background::background_paused_magnets,
                backup::backup_export,
                backup::backup_inspect,
                backup::backup_stage_restore,
                backup::backup_restore_result,
                backup::backup_ack_restore,
                backup::backup_recovery_path,
                secrets::secret_get,
                secrets::secret_set,
                secrets::secret_delete,
                source_browser::source_browser_open,
                source_browser::verification::source_verification,
                source_browser::source_browser_control,
                source_browser::pane::source_browser_place,
                live::live_import,
                live::live_check_begin,
                live::live_check,
                live::live_sports,
                live::live_artwork,
                trailer::trailer_resolve,
                update_feed_status,
                updater::check_update_feed,
                updater::install_native_update,
                auto_update::get_auto_update,
                auto_update::set_auto_update,
                power::keep_awake,
                power::is_on_battery,
                cast::cast_discover,
                cast::cast_start,
                cast::cast_server_video,
                cast::cast_control,
                stream::stream_probe,
                stream::stream_video_plan,
                stream::stream_encoder,
                stream::stream_register,
                stream::stream_live,
                stream::stream_url,
                stream::stream_release,
                stream::stream_touch,
                stream::stream_download_status,
                stream::remote_access_set,
                stream::web_trailer_grant,
                stream::music_private_cover_grant,
                stream::music_revoke_private_cover_grants,
                stream::server_info,
                stream::desktop::desktop_action_complete,
                stream::desktop::library_collections_changed,
                stream::desktop::configure_library_host,
                stream::desktop::library_request,
                stream::desktop::disconnect_local_player,
                stream::remote_sessions,
                stream::remote_session_revoke,
                tailscale::tailscale_status,
                tailscale::tailscale_serve,
                audio::audio_devices,
                audio::default_audio_device,
                nas::share_info,
                nas::connect_share,
                nowplaying::media_session_update,
                nowplaying::media_session_clear,
                scanner::scan_media_folders,
                server_tools::clean_optimized,
                server_tools::server_usage,
                server_tools::companions,
                server_tools::local_metadata,
                server_tools::notify_hook,
                stream::optimize_video,
                scanner::check_paths,
                disk::download_free_bytes,
                scanner::check_path_status,
                scanner::completed_file_stats,
                scanner::folder_ids,
                scanner::scan_file_identities,
                scanner::migrate_recovery_checkpoints,
                scanner::rematch_series,
                music::music_scan,
                music::music_art_dir,
                music::music_lyrics_fetch,
                music::music_cover_download,
                music::music_cover_store,
                music::music_mark_private_covers,
                music::music_trim_art,
                vlc::detect_vlc,
                vlc::install_vlc,
                vlc::launch_vlc,
                vlc::launch_server_vlc,
                vlc::stop_vlc,
                vlc::pause_vlc,
                vlc::control_vlc,
                subtitle_fonts::subtitle_fonts,
                subtitle_fonts::import_subtitle_font,
                subtitle_fonts::preview_subtitle_font,
                subtitle_fonts::remove_subtitle_font,
                subtitles::subtitle_hash,
                subtitles::opensubtitles_verify,
                subtitles::opensubtitles_search,
                subtitles::opensubtitles_download,
                subtitles::list_local_subtitles,
                subtitles::sidecar_subtitle_languages,
                subsync::sync_subtitle,
                subsync::undo_subtitle_sync,
                subsync::subtitle_sync_backup_exists,
                subtitles::subtitle_download_hashes,
                subtitles::delete_subtitle_file,
                files::organize_loose_files,
                files::trash_media,
                files::trash_music,
                files::restore_trash,
                files::reconcile_trash,
                files::purge_trash,
                files::reveal_in_file_manager,
                imdb::imdb_lookup,
                ratings::public_scores,
                player::player_status,
                player::player_open,
                player::player_command,
                player::player_set,
                player::player_reload_subtitle,
                player::player_close,
                player::player_layout,
                music_catalog::music_catalog,
                music_catalog::music_artist_photo,
                playlists::music_playlist,
                playlists::music_spotify_songs,
                soulseek::slsk_status,
                soulseek::slsk_connect,
                soulseek::slsk_set_sharing,
                soulseek::slsk_disconnect,
                soulseek::slsk_download_album,
                soulseek::slsk_jobs,
                soulseek::slsk_cancel,
                soulseek::slsk_dismiss,
                soulseek::slsk_download_folder,
                soulseek::slsk_download_song,
                soulseek::slsk_download_album_songs,
                soulseek::slsk_activity,
                soulseek::slsk_search,
                soulseek::slsk_search_stop,
                player::multiview::player_multiview_open,
                player::multiview::player_multiview_layout,
                player::multiview::player_multiview_audio,
                media::media_probe,
                media::extract_frames,
                media::remote_preview,
                server_client::connect_server,
                server_client::native::server_video_event,
                nearby::nearby_servers,
                stream::link_device,
                stream::revoke_device_links,
                media::detect_intros,
                watcher::watch_folders,
                files::apply_moves,
                files::confirm_file_moves,
                torrent::torrent_configure,
                torrent::torrent_start,
                torrent::torrent_inspect,
                torrent::torrent_inspect_files,
                torrent::torrent_add,
                torrent::torrent_list,
                torrent::torrent_action,
                torrent::torrent_set_only_files,
                torrent::torrent_stream_url,
                torrent::torrent_prime,
                torrent::torrent_take_pending_links,
                torrent::torrent_check_os_handler,
                torrent::torrent_register_os_handler,
                #[cfg(windows)]
                games::games_source_get,
                #[cfg(windows)]
                games::games_cache_image,
                #[cfg(windows)]
                games::games_inspect_installer,
                #[cfg(windows)]
                games::games_pin_installer,
                #[cfg(windows)]
                games::games_previous_job,
                #[cfg(windows)]
                games::games_forget_job,
                #[cfg(windows)]
                games::games_install,
                #[cfg(windows)]
                games::games_uninstall,
                #[cfg(windows)]
                games::games_cancel,
                #[cfg(windows)]
                games::games_verify,
                #[cfg(windows)]
                games::games_launch,
                #[cfg(windows)]
                games::games_is_running,
                #[cfg(windows)]
                games::games_running_since,
                #[cfg(windows)]
                games::games_find_executables,
                #[cfg(windows)]
                games::games_disk_free,
                #[cfg(windows)]
                games::games_folder_size,
                #[cfg(windows)]
                games::games_delete_folder,
                #[cfg(windows)]
                games::games_known_folders,
                #[cfg(windows)]
                games::games_total_memory_gb,
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                let label = invoke.message.webview_ref().label();
                if label == server_client::LABEL
                    || (label == tray_popover::POPOVER_LABEL)
                        != (invoke.message.command() == "tray_command")
                {
                    invoke
                        .resolver
                        .reject("Desktop commands are restricted to the local library.");
                    return true;
                }
                if updater::stopping()
                    && !matches!(
                        invoke.message.command(),
                        "desktop_action_complete"
                            | "set_auto_update"
                            | "stream_release"
                            | "player_close"
                            | "stop_vlc"
                    )
                {
                    invoke
                        .resolver
                        .reject("An update is finishing. Please try again shortly.");
                    return true;
                }
                dispatch(invoke)
            }
        })
        .build(context)
        .expect("error while building TruongFlix")
        .run(|app, event| {
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } = &event
            {
                if label == "main" {
                    save_window(app);
                }
                match background::close_action_now(app, label) {
                    background::CloseAction::Quit => {
                        tray_popover::remove(app);
                        source_browser::close_with_library(app);
                        // A playlist being read in its off-screen window would keep the app running.
                        playlist_reader::close(app);
                    }
                    // Settings → Devices → Keep running when closed: the window hides and
                    // everything carries on (a playlist being read finishes by itself; quitting
                    // from the icon or Cmd+Q ends it with the app).
                    background::CloseAction::Hide => {
                        api.prevent_close();
                        source_browser::close_for_hidden_library(app);
                        background::hide_main(app);
                    }
                    background::CloseAction::NotMain => {}
                }
            }
            if let tauri::RunEvent::Exit = &event {
                stop_external_services(app);
            }
            // Clicking the Dock icon while the window is hidden.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event {
                background::show_if_hidden(app);
            }
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = event {
                torrent::handle_opened_urls(app, urls.iter().map(|u| u.as_str()));
                background::show_if_hidden(app);
            }
            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
            let _ = (app, event);
        });
}
