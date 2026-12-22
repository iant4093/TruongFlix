//! A private WebKitGTK context. Only the top document gets a message
//! forwarder, in its own script world. No native command is exposed.
use super::{event, finish_open, handle_message, pane::PaneRect, publish, Rules, WebviewWindow};
use gtk::{
    gio,
    glib::{self, translate::*},
    prelude::*,
};
use std::{
    cell::RefCell,
    ffi::{c_void, CString},
    ptr,
    sync::Arc,
};
use tauri::{webview::PlatformWebview, Manager};
use webkit2gtk::{
    ffi, UserContentInjectedFrames, UserContentManager, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebView, WebViewExt,
};

const WORLD: &str = "TruongFlixSource";
const HANDLER: &str = "truongflixSource";
const RELAY: &str = r#"
document.addEventListener('truongflix-source-data', e => {
  if (typeof e.detail === 'string' && e.detail.length <= 180000) {
    window.webkit.messageHandlers.truongflixSource.postMessage(JSON.stringify([location.origin, e.detail]));
  }
});"#;

struct Pending {
    window: WebviewWindow,
    manager: UserContentManager,
    url: tauri::Url,
    id: String,
}

fn fail(browser: &WebviewWindow, id: &str, message: &str) {
    let mut failure = event(id, "error");
    failure.message = Some(message.to_owned());
    publish(browser.app_handle(), failure);
}

// gtk-rs doesn't wrap WebKitUserContentFilter yet. The store holds a
// reference through the asynchronous save. The callback owns its Box.
unsafe extern "C" fn compiled(
    store: *mut glib::gobject_ffi::GObject,
    result: *mut gio::ffi::GAsyncResult,
    data: *mut c_void,
) {
    let Pending {
        window,
        manager,
        url,
        id,
    } = *Box::from_raw(data as *mut Pending);
    let mut error = ptr::null_mut();
    let filter =
        ffi::webkit_user_content_filter_store_save_finish(store.cast(), result, &mut error);
    if filter.is_null() {
        if !error.is_null() {
            glib::ffi::g_error_free(error);
        }
        fail(&window, &id, "Could not enable source protection");
        return;
    }
    ffi::webkit_user_content_manager_add_filter(manager.to_glib_none().0, filter);
    ffi::webkit_user_content_filter_unref(filter);
    finish_open(&window, url, &id);
}

pub fn install(
    browser: &WebviewWindow,
    rules: Arc<Rules>,
    url: tauri::Url,
    id: String,
) -> Result<(), String> {
    let window = browser.clone();
    let path = crate::storage::cache(browser.app_handle())
        .map_err(|e| e.to_string())?
        .join("source-content-filters");
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    let path = CString::new(path.as_os_str().as_encoded_bytes()).map_err(|e| e.to_string())?;
    browser
        .with_webview(move |view| {
            let web = view.inner();
            let Some(manager) = web.user_content_manager() else {
                fail(&window, &id, "Source browser unavailable");
                return;
            };
            if !manager.register_script_message_handler_in_world(HANDLER, WORLD) {
                fail(&window, &id, "Could not attach the source browser");
                return;
            }
            let app = window.app_handle().clone();
            let request = id.clone();
            let weak = web.downgrade();
            manager.connect_script_message_received(Some(HANDLER), move |_, msg| {
                let Some(web) = weak.upgrade() else {
                    return;
                };
                let Some(uri) = web.uri() else {
                    return;
                };
                let Some(message) = msg.js_value() else {
                    return;
                };
                let Ok((origin, body)) =
                    serde_json::from_str::<(String, String)>(&message.to_string())
                else {
                    return;
                };
                if tauri::Url::parse(&uri).is_ok_and(|u| u.origin().ascii_serialization() == origin)
                {
                    handle_message(&app, &request, &origin, &body);
                }
            });
            manager.add_script(&UserScript::for_world(
                RELAY,
                UserContentInjectedFrames::TopFrame,
                UserScriptInjectionTime::Start,
                WORLD,
                &[],
                &[],
            ));
            if let Err(e) = prepare(&web) {
                fail(&window, &id, &e);
                return;
            }
            let bytes = glib::Bytes::from(rules.webkit.as_bytes());
            unsafe {
                let store = ffi::webkit_user_content_filter_store_new(path.as_ptr());
                if store.is_null() {
                    fail(&window, &id, "Source protection unavailable");
                    return;
                }
                let task = Box::new(Pending {
                    window,
                    manager,
                    url,
                    id,
                });
                ffi::webkit_user_content_filter_store_save(
                    store,
                    c"truongflix".as_ptr(),
                    bytes.to_glib_none().0,
                    ptr::null_mut(),
                    Some(compiled),
                    Box::into_raw(task).cast(),
                );
                glib::gobject_ffi::g_object_unref(store.cast());
            }
        })
        .map_err(|e| e.to_string())
}

// A hidden toplevel isn't drawn. An offscreen window gives quick searches
// a mapped viewport and keeps the source out of the desktop task switcher.
struct Pane {
    web: WebView,
    original: gtk::Container,
    offscreen: gtk::OffscreenWindow,
}
thread_local! {
    static PANE: RefCell<Option<Pane>>=const{RefCell::new(None)};
}

fn remove(web: &WebView) {
    if let Some(parent) = web
        .parent()
        .and_then(|p| p.downcast::<gtk::Container>().ok())
    {
        parent.remove(web);
    }
}

fn prepare(web: &WebView) -> Result<(), String> {
    let original = web
        .parent()
        .and_then(|p| p.downcast::<gtk::Container>().ok())
        .ok_or("Missing source container")?;
    let offscreen = gtk::OffscreenWindow::new();
    offscreen.set_default_size(800, 600);
    remove(web);
    offscreen.add(web);
    offscreen.show_all();
    PANE.with(|s| {
        *s.borrow_mut() = Some(Pane {
            web: web.clone(),
            original,
            offscreen,
        })
    });
    Ok(())
}

pub fn pane_parent(_: &PlatformWebview) -> Result<(), String> {
    crate::linux::host().map(|_| ())
}

pub fn place_pane(view: &PlatformWebview, _: (), rect: PaneRect) -> Result<(), String> {
    let web = view.inner();
    let host = crate::linux::host()?;
    if !PANE.with(|s| s.borrow().as_ref().is_some_and(|pane| pane.web == web)) {
        return Err("The source is closed".into());
    }
    if web.parent().as_ref() != Some(host.upcast_ref()) {
        remove(&web);
        host.add_overlay(&web);
    }
    crate::linux::position(
        web.upcast_ref(),
        (rect.x, rect.y, rect.width, rect.height),
        Some((rect.viewport_width, rect.viewport_height)),
    );
    web.show();
    Ok(())
}

pub fn hide_pane(view: &PlatformWebview, detach: bool) -> Result<(), String> {
    let web = view.inner();
    PANE.with(|s| {
        let mut state = s.borrow_mut();
        let Some(pane) = state.as_ref().filter(|p| p.web == web) else {
            return;
        };
        if !detach && web.parent().as_ref() == Some(pane.offscreen.upcast_ref()) {
            return;
        }
        remove(&web);
        web.set_margin_start(0);
        web.set_margin_end(0);
        web.set_margin_top(0);
        web.set_margin_bottom(0);
        if detach {
            pane.original.add(&web);
            pane.offscreen.close();
            state.take();
        } else {
            pane.offscreen.add(&web);
            web.show();
        }
        if let Ok(host) = crate::linux::host() {
            if let Some(main) = host
                .children()
                .into_iter()
                .find(|child| child.is::<WebView>())
            {
                main.grab_focus();
            }
        }
    });
    Ok(())
}
