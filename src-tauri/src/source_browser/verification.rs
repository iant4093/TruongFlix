//! Forward a single viewer tap or one image of the isolated verification surface.
//! No OS screen capture, desktop input, user-provided script or navigation.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use tokio::{
    sync::oneshot,
    time::{timeout, Duration},
};

const CLOSED: &str = "Verification is no longer available";
const MAX_FRAME: usize = 512 * 1024;
type Reply = oneshot::Sender<Result<Vec<u8>, String>>;

fn allowed(app: &tauri::AppHandle, id: &str) -> Option<String> {
    app.state::<SourceState>()
        .0
        .lock()
        .unwrap()
        .as_ref()
        .filter(|s| s.remote && !s.manual && s.challenge_shown && s.request_id == id)
        .map(|s| s.origin.clone())
}

// A navigation can finish before the source adapter publishes its next results.
// Never send an image from a results page, even on the same origin.
async fn viewport(browser: &WebviewWindow, origin: &str) -> Result<[f64; 2], String> {
    if browser
        .url()
        .map_err(|_| CLOSED)?
        .origin()
        .ascii_serialization()
        != origin
    {
        return Err(CLOSED.into());
    }
    let (tx, rx) = oneshot::channel();
    let tx = Mutex::new(Some(tx));
    browser.eval_with_callback(r#"(() => {
      if (!(/just a moment|security verification|attention required/i.test(document.title)
        || document.querySelector('#challenge-running, #challenge-stage, form#challenge-form'))) return null;
      return [innerWidth, innerHeight];
    })()"#, move |raw| {
        if let Some(tx) = tx.lock().unwrap().take() { let _ = tx.send(raw); }
    }).map_err(|_| CLOSED)?;
    let raw = rx.await.map_err(|_| CLOSED)?;
    let size: [f64; 2] = serde_json::from_str(&raw).map_err(|_| CLOSED)?;
    if size.iter().all(|n| (1.0..=8192.0).contains(n)) {
        Ok(size)
    } else {
        Err(CLOSED.into())
    }
}

#[tauri::command]
pub async fn source_verification(
    app: tauri::AppHandle,
    window: WebviewWindow,
    request_id: String,
    tap: Option<[f64; 2]>,
) -> Result<String, String> {
    main_only(&window)?;
    if tap.is_some_and(|p| !p.iter().all(|c| (0.0..1.0).contains(c))) {
        return Err(CLOSED.into());
    }
    timeout(Duration::from_secs(5), async {
        let origin = allowed(&app, &request_id).ok_or(CLOSED)?;
        let browser = app.get_webview_window(LABEL).ok_or(CLOSED)?;
        let size = viewport(&browser, &origin).await?;
        let (tx, rx) = oneshot::channel();
        let handle = app.clone();
        let id = request_id.clone();
        browser
            .with_webview(move |view| {
                if allowed(&handle, &id).is_none() || tx.is_closed() {
                    return;
                }
                #[cfg(target_os = "macos")]
                mac(&view, tap, tx);
                #[cfg(target_os = "windows")]
                win(&view, tap, size, tx);
            })
            .map_err(|_| CLOSED)?;
        let bytes = rx.await.map_err(|_| CLOSED)??;
        if tap.is_some() {
            return Ok(String::new());
        }
        if bytes.is_empty()
            || bytes.len() > MAX_FRAME
            || viewport(&browser, &origin).await? != size
            || allowed(&app, &request_id).is_none()
        {
            return Err(CLOSED.into());
        }
        Ok(STANDARD.encode(bytes))
    })
    .await
    .map_err(|_| CLOSED)?
}

#[cfg(target_os = "macos")]
fn mac(view: &tauri::webview::PlatformWebview, tap: Option<[f64; 2]>, reply: Reply) {
    use objc2::{class, msg_send, runtime::AnyObject};
    use objc2_foundation::{NSPoint, NSRect};
    unsafe {
        let web = view.inner().cast::<AnyObject>();
        if let Some([x, y]) = tap {
            let bounds: NSRect = msg_send![web, bounds];
            let flipped: bool = msg_send![web, isFlipped];
            let local = NSPoint::new(
                x * bounds.size.width,
                (if flipped { y } else { 1.0 - y }) * bounds.size.height,
            );
            let nil = std::ptr::null_mut::<AnyObject>();
            let point: NSPoint = msg_send![web, convertPoint:local, toView:nil];
            let window: *mut AnyObject = msg_send![web, window];
            if window.is_null() {
                return;
            }
            let number: isize = msg_send![window, windowNumber];
            let process: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
            let time: f64 = msg_send![process, systemUptime];
            for kind in [1usize, 2] {
                let event: *mut AnyObject = msg_send![class!(NSEvent), mouseEventWithType:kind, location:point,
                    modifierFlags:0usize, timestamp:time, windowNumber:number, context:nil, eventNumber:0isize,
                    clickCount:1isize, pressure:1.0f32];
                if event.is_null() {
                    return;
                }
                if kind == 1 {
                    let _: () = msg_send![web, mouseDown:event];
                } else {
                    let _: () = msg_send![web, mouseUp:event];
                }
            }
            let _ = reply.send(Ok(vec![]));
            return;
        }
        let reply = Mutex::new(Some(reply));
        let done = block2::RcBlock::new(move |image: *mut AnyObject, error: *mut AnyObject| {
            let Some(reply) = reply.lock().unwrap().take() else {
                return;
            };
            if image.is_null() || !error.is_null() {
                return;
            }
            let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
            if tiff.is_null() {
                return;
            }
            let bitmap: *mut AnyObject = msg_send![class!(NSBitmapImageRep), imageRepWithData:tiff];
            if bitmap.is_null() {
                return;
            }
            let props: *mut AnyObject = msg_send![class!(NSDictionary), dictionary];
            let jpeg: *mut AnyObject =
                msg_send![bitmap, representationUsingType:3usize, properties:props];
            if jpeg.is_null() {
                return;
            }
            let len: usize = msg_send![jpeg, length];
            let ptr: *const u8 = msg_send![jpeg, bytes];
            if !ptr.is_null() && (1..=MAX_FRAME).contains(&len) {
                let _ = reply.send(Ok(std::slice::from_raw_parts(ptr, len).to_vec()));
            }
        });
        let _: () = msg_send![web, takeSnapshotWithConfiguration:std::ptr::null_mut::<AnyObject>(), completionHandler:&*done];
    }
}

#[cfg(target_os = "windows")]
fn win(
    view: &tauri::webview::PlatformWebview,
    tap: Option<[f64; 2]>,
    size: [f64; 2],
    reply: Reply,
) {
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
    };
    use windows_webview::{
        core::{w, HSTRING},
        Win32::System::Com::{StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_SET},
    };
    unsafe {
        let controller = view.controller();
        let Ok(web) = controller.CoreWebView2() else {
            return;
        };
        if let Some([x, y]) = tap {
            // WebView2's windowed controller has no SendMouseInput. Keep delivery
            // scoped to this WebView2 instance, never the system cursor.
            for kind in ["mousePressed", "mouseReleased"] {
                let params = serde_json::json!({"type":kind,"x":x*size[0],"y":y*size[1],"button":"left","clickCount":1});
                let handler =
                    CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|status, _| {
                        status
                    }));
                if web
                    .CallDevToolsProtocolMethod(
                        w!("Input.dispatchMouseEvent"),
                        &HSTRING::from(params.to_string()),
                        &handler,
                    )
                    .is_err()
                {
                    return;
                }
            }
            let _ = reply.send(Ok(vec![]));
            return;
        }
        if controller.SetIsVisible(true).is_err() {
            return;
        }
        let Ok(stream) = CreateStreamOnHGlobal(Default::default(), true) else {
            return;
        };
        let source = stream.clone();
        let done = CapturePreviewCompletedHandler::create(Box::new(move |status| {
            status?;
            source.Seek(0, STREAM_SEEK_SET, None)?;
            let mut bytes = vec![0u8; MAX_FRAME + 1];
            let mut read = 0;
            source
                .Read(
                    bytes.as_mut_ptr().cast(),
                    bytes.len() as u32,
                    Some(&mut read),
                )
                .ok()?;
            bytes.truncate(read as usize);
            let _ = reply.send(Ok(bytes));
            Ok(())
        }));
        let _ = web.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
            &stream,
            &done,
        );
    }
}
