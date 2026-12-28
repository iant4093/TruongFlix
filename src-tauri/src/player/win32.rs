//! Windows video surface for the built-in player.
//!
//! WebView2 lives in its own child HWND, and Windows won't let a sibling child HWND show through
//! it (the "airspace" problem). Instead mpv renders (`--wid`) into a borderless popup window that
//! sits directly *behind* the TruongFlix window, matching its client area. The TruongFlix window
//! is transparent on Windows (DWM blur-behind), so wherever the page is transparent the video shows
//! through. While playing full-window, the popup *owns* the main window: Windows always keeps owned
//! windows above their owner, so the UI can never fall behind the video.
//!
//! Mini-player: ownership flips — the popup becomes owned *by* the main window, so it floats above
//! the page in a corner. It is click-through (HTTRANSPARENT), so the page handles all input.

use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Mutex, OnceLock};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};
use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetStockObject, BLACK_BRUSH};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetWindowLongPtrW, IsIconic,
    IsWindowVisible, RegisterClassExW, SetWindowLongPtrW, SetWindowPos, ShowWindow,
    GWLP_HWNDPARENT, GWL_EXSTYLE, HTTRANSPARENT, MA_NOACTIVATE, SWP_NOACTIVATE, SWP_SHOWWINDOW,
    SW_HIDE, SW_SHOWNOACTIVATE, WM_CREATE, WM_MOUSEACTIVATE, WM_NCHITTEST, WM_PARENTNOTIFY,
    WNDCLASSEXW, WS_CLIPCHILDREN, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
};

/// The video popup and the main window it is attached to (as integers so they're `Send`).
static VIDEO: AtomicIsize = AtomicIsize::new(0);
static SECONDARY: AtomicIsize = AtomicIsize::new(0);
static MULTIVIEW: Mutex<Option<(super::MiniRect, super::MiniRect)>> = Mutex::new(None);
static MAIN: AtomicIsize = AtomicIsize::new(0);
/// Mini-player rectangle in CSS pixels relative to the main window's client area.
static MINI: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        // Never take focus away from the TruongFlix window.
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        // Clicks pass through to the TruongFlix window underneath (same thread).
        WM_NCHITTEST => HTTRANSPARENT as LRESULT,
        // mpv made its window in this popup (only sent if it was made without
        // WS_EX_NOPARENTNOTIFY; `video_started` covers it otherwise).
        WM_PARENTNOTIFY if (wparam & 0xFFFF) as u32 == WM_CREATE => {
            disable_for_mouse(lparam as HWND);
            pass_mouse_through(lparam as HWND);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn class_name() -> &'static [u16] {
    static CLASS: OnceLock<Vec<u16>> = OnceLock::new();
    CLASS.get_or_init(|| {
        let name = wide("TruongFlixVideoSurface");
        unsafe {
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: 0,
                lpfnWndProc: Some(wndproc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: GetModuleHandleW(std::ptr::null()),
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: GetStockObject(BLACK_BRUSH),
                lpszMenuName: std::ptr::null(),
                lpszClassName: name.as_ptr(),
                hIconSm: std::ptr::null_mut(),
            };
            RegisterClassExW(&wc);
        }
        name
    })
}

/// Client area of the main window in screen coordinates (physical pixels).
unsafe fn client_rect_on_screen(main: HWND) -> RECT {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    GetClientRect(main, &mut rect);
    let mut origin = POINT { x: 0, y: 0 };
    ClientToScreen(main, &mut origin);
    RECT {
        left: origin.x,
        top: origin.y,
        right: origin.x + rect.right,
        bottom: origin.y + rect.bottom,
    }
}

unsafe fn disable_window_transitions(window: HWND, disabled: bool) {
    let value = i32::from(disabled);
    DwmSetWindowAttribute(
        window,
        DWMWA_TRANSITIONS_FORCEDISABLED as u32,
        std::ptr::from_ref(&value).cast(),
        std::mem::size_of_val(&value) as u32,
    );
}

/// Creates the video popup behind `main` and returns its HWND for mpv's `wid`. Main thread only.
/// A previous player that's still shutting down keeps drawing into its own window, so that window
/// is only hidden here; its player destroys it once it has stopped (`destroy_window`).
pub fn attach(main_hwnd: isize) -> Result<isize, String> {
    release();
    let old = VIDEO.swap(0, Ordering::AcqRel) as HWND;
    if !old.is_null() {
        unsafe {
            ShowWindow(old, SW_HIDE);
        }
    }
    *MINI.lock().unwrap() = None;
    *MULTIVIEW.lock().unwrap() = None;
    unsafe {
        let main = main_hwnd as HWND;
        let video = create_popup(client_rect_on_screen(main))?;
        disable_window_transitions(main, true);
        VIDEO.store(video as isize, Ordering::Release);
        MAIN.store(main_hwnd, Ordering::Release);
        // Owned windows normally lose their taskbar button; keep TruongFlix in the taskbar.
        let ex = GetWindowLongPtrW(main, GWL_EXSTYLE);
        SetWindowLongPtrW(main, GWL_EXSTYLE, ex | WS_EX_APPWINDOW as isize);
        apply_ownership(false);
        ShowWindow(video, SW_SHOWNOACTIVATE);
        sync();
        Ok(video as isize)
    }
}

unsafe fn create_popup(rect: RECT) -> Result<HWND, String> {
    let title = wide("TruongFlix Video");
    let video = CreateWindowExW(
        WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
        class_name().as_ptr(),
        title.as_ptr(),
        WS_POPUP | WS_CLIPCHILDREN,
        rect.left,
        rect.top,
        (rect.right - rect.left).max(1),
        (rect.bottom - rect.top).max(1),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        GetModuleHandleW(std::ptr::null()),
        std::ptr::null(),
    );
    if video.is_null() {
        Err("Couldn’t create the video window".into())
    } else {
        disable_window_transitions(video, true);
        Ok(video)
    }
}

pub fn attach_secondary() -> Result<isize, String> {
    unsafe {
        let main = MAIN.load(Ordering::Acquire) as HWND;
        if main.is_null() {
            return Err("No active video window".into());
        }
        let client = client_rect_on_screen(main);
        let pane = create_popup(RECT {
            right: client.left + 1,
            bottom: client.top + 1,
            ..client
        })?;
        SECONDARY.store(pane as isize, Ordering::Release);
        apply_ownership(false);
        Ok(pane as isize)
    }
}

/// Hides a retired pane and removes it from the main window's ownership chain.
pub fn release_secondary() {
    let secondary = SECONDARY.swap(0, Ordering::AcqRel) as HWND;
    if !secondary.is_null() {
        unsafe {
            apply_ownership(false);
            ShowWindow(secondary, SW_HIDE);
        }
    }
}

pub fn destroy_secondary(pane: isize) {
    if pane != 0 {
        unsafe {
            DestroyWindow(pane as HWND);
        }
    }
}

pub fn set_multiview(primary: super::MiniRect, secondary: super::MiniRect) {
    *MULTIVIEW.lock().unwrap() = Some((primary, secondary));
    *MINI.lock().unwrap() = None;
    unsafe {
        apply_ownership(false);
    }
    sync();
}

/// Full-window: the popup owns the main window (UI above video).
/// Mini: the main window owns the popup (video above UI).
unsafe fn apply_ownership(mini: bool) {
    let (video, main) = (
        VIDEO.load(Ordering::Acquire) as HWND,
        MAIN.load(Ordering::Acquire) as HWND,
    );
    if video.is_null() || main.is_null() {
        return;
    }
    if mini {
        // Dragging the mini player moves it every frame: only flip ownership when it changes.
        if GetWindowLongPtrW(video, GWLP_HWNDPARENT) == main as isize
            && GetWindowLongPtrW(main, GWLP_HWNDPARENT) == 0
        {
            return;
        }
        SetWindowLongPtrW(main, GWLP_HWNDPARENT, 0);
        SetWindowLongPtrW(video, GWLP_HWNDPARENT, main as isize);
    } else {
        // The main window stays above both video popups.
        SetWindowLongPtrW(video, GWLP_HWNDPARENT, SECONDARY.load(Ordering::Acquire));
        SetWindowLongPtrW(main, GWLP_HWNDPARENT, video as isize);
    }
}

/// Switches between full-window and mini-player (`rect` in CSS pixels). Main thread only.
pub fn set_layout(mini: Option<(f64, f64, f64, f64)>) {
    *MINI.lock().unwrap() = mini;
    *MULTIVIEW.lock().unwrap() = None;
    unsafe { apply_ownership(mini.is_some()) };
    sync();
}

/// mpv draws into a child window of its own (made on its thread), and that window takes the mouse:
/// in the mini player only the page's bar could be dragged, not the picture. A disabled child's
/// mouse input goes to its parent, the popup, which passes it through to the page (HTTRANSPARENT).
unsafe fn pass_mouse_through(video: HWND) {
    unsafe extern "system" fn disable(child: HWND, _: LPARAM) -> windows_sys::core::BOOL {
        disable_for_mouse(child);
        1
    }
    if !video.is_null() {
        windows_sys::Win32::UI::WindowsAndMessaging::EnumChildWindows(video, Some(disable), 0);
    }
}

unsafe fn disable_for_mouse(window: HWND) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, IsWindowEnabled};
    if !window.is_null() && IsWindowEnabled(window) != 0 {
        EnableWindow(window, 0);
    }
}

/// mpv makes its own window once video starts, after `attach` (and its `sync`) has run, and
/// nothing else calls `sync` until the main window next moves: until then that window took the
/// mouse. The player's event loops call this when video starts. Main thread only.
pub fn video_started() {
    unsafe {
        pass_mouse_through(VIDEO.load(Ordering::Acquire) as HWND);
        pass_mouse_through(SECONDARY.load(Ordering::Acquire) as HWND);
    }
}

/// Keeps the popup glued to the main window (move/resize/fullscreen/minimize, and hidden while
/// TruongFlix runs in the background).
pub fn sync() {
    let (video, main) = (
        VIDEO.load(Ordering::Acquire) as HWND,
        MAIN.load(Ordering::Acquire) as HWND,
    );
    if video.is_null() || main.is_null() {
        return;
    }
    unsafe {
        let secondary = SECONDARY.load(Ordering::Acquire) as HWND;
        if IsIconic(main) != 0 || IsWindowVisible(main) == 0 {
            ShowWindow(video, SW_HIDE);
            if !secondary.is_null() {
                ShowWindow(secondary, SW_HIDE);
            }
            return;
        }
        pass_mouse_through(video);
        pass_mouse_through(secondary);
        let client = client_rect_on_screen(main);
        if let Some((left, right)) = *MULTIVIEW.lock().unwrap() {
            position_pane(video, main, main, client, left);
            if !secondary.is_null() {
                position_pane(secondary, video, main, client, right);
            }
            return;
        }
        let mini = *MINI.lock().unwrap();
        let (x, y, w, h, insert_after) = match mini {
            Some((mx, my, mw, mh)) => {
                let scale = GetDpiForWindow(main).max(96) as f64 / 96.0;
                // Above the main window: insert at the top of the owner's z-order group.
                (
                    client.left + (mx * scale).round() as i32,
                    client.top + (my * scale).round() as i32,
                    (mw * scale).round() as i32,
                    (mh * scale).round() as i32,
                    std::ptr::null_mut(), // HWND_TOP
                )
            }
            None => (
                client.left,
                client.top,
                client.right - client.left,
                client.bottom - client.top,
                main,
            ),
        };
        SetWindowPos(
            video,
            insert_after,
            x,
            y,
            w.max(1),
            h.max(1),
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
    }
}

unsafe fn position_pane(pane: HWND, after: HWND, main: HWND, client: RECT, rect: super::MiniRect) {
    let dpi = GetDpiForWindow(main).max(96) as f64 / 96.0;
    let (sx, sy) = rect
        .viewport()
        .map(|(vw, vh)| {
            (
                (client.right - client.left) as f64 / vw,
                (client.bottom - client.top) as f64 / vh,
            )
        })
        .unwrap_or((dpi, dpi));
    let (x, y, w, h) = rect.coords();
    SetWindowPos(
        pane,
        after,
        client.left + (x * sx).round() as i32,
        client.top + (y * sy).round() as i32,
        (w * sx).round().max(1.0) as i32,
        (h * sy).round().max(1.0) as i32,
        SWP_NOACTIVATE | SWP_SHOWWINDOW,
    );
}

/// Detaches the UI from the video popup and hides it (playback is stopping). Main thread only.
pub fn release() {
    let main = MAIN.swap(0, Ordering::AcqRel) as HWND;
    let video = VIDEO.load(Ordering::Acquire) as HWND;
    unsafe {
        if !main.is_null() {
            SetWindowLongPtrW(main, GWLP_HWNDPARENT, 0);
            disable_window_transitions(main, false);
        }
        if !video.is_null() {
            SetWindowLongPtrW(video, GWLP_HWNDPARENT, 0);
            ShowWindow(video, SW_HIDE);
        }
    }
}

/// Destroys the popup once mpv no longer renders into it. Main thread only.
pub fn destroy() {
    let video = VIDEO.swap(0, Ordering::AcqRel) as HWND;
    if !video.is_null() {
        unsafe {
            DestroyWindow(video);
        }
    }
}

/// Destroys one player's own video window after that player has stopped (clearing it as the
/// current window if it still is). Main thread only.
pub fn destroy_window(window: isize) {
    if window == 0 {
        return;
    }
    let _ = VIDEO.compare_exchange(window, 0, Ordering::AcqRel, Ordering::Acquire);
    unsafe {
        DestroyWindow(window as HWND);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        WindowFromPoint, WS_CHILD, WS_EX_NOPARENTNOTIFY, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };

    /// With real windows: a child inside the video popup that takes clicks (as mpv's own window
    /// does) gets the mouse until it's disabled; then a point over the picture reaches the window
    /// underneath (the page). Shows windows for a moment, so it's run by hand:
    /// `cargo test --lib mouse_reaches_the_page -- --ignored`
    #[test]
    #[ignore]
    fn mouse_reaches_the_page_through_the_mini_player_picture() {
        unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            // Windows that take clicks, standing in for the page and for mpv's window.
            let button = wide("Button");
            let main = CreateWindowExW(
                0,
                button.as_ptr(),
                wide("page").as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                200,
                200,
                600,
                400,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                instance,
                std::ptr::null(),
            );
            assert!(!main.is_null());
            let mut origin = POINT { x: 0, y: 0 };
            ClientToScreen(main, &mut origin);
            let video = create_popup(RECT {
                left: origin.x + 50,
                top: origin.y + 50,
                right: origin.x + 350,
                bottom: origin.y + 250,
            })
            .unwrap();
            SetWindowLongPtrW(video, GWLP_HWNDPARENT, main as isize);
            ShowWindow(video, SW_SHOWNOACTIVATE);
            // Made without telling the popup (else the popup disables it at once).
            let mpv = CreateWindowExW(
                WS_EX_NOPARENTNOTIFY,
                button.as_ptr(),
                wide("mpv").as_ptr(),
                WS_CHILD | WS_VISIBLE,
                0,
                0,
                300,
                200,
                video,
                std::ptr::null_mut(),
                instance,
                std::ptr::null(),
            );
            let over_picture = POINT {
                x: origin.x + 200,
                y: origin.y + 150,
            };
            let before = WindowFromPoint(over_picture);
            pass_mouse_through(video);
            let after = WindowFromPoint(over_picture);
            DestroyWindow(video);
            DestroyWindow(main);
            assert_eq!(before, mpv, "before: mpv's window takes the mouse");
            assert_eq!(after, main, "after: the point reaches the page");
        }
    }

    /// A hidden popup with a child window in it, as mpv makes when video starts.
    unsafe fn popup_with_child(ex_style: u32) -> (HWND, HWND) {
        let video = create_popup(RECT {
            left: 0,
            top: 0,
            right: 300,
            bottom: 200,
        })
        .unwrap();
        let child = CreateWindowExW(
            ex_style,
            wide("Button").as_ptr(),
            wide("mpv").as_ptr(),
            WS_CHILD,
            0,
            0,
            300,
            200,
            video,
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        );
        assert!(!child.is_null());
        (video, child)
    }

    #[test]
    fn a_window_made_in_the_popup_never_takes_the_mouse() {
        unsafe {
            let (video, child) = popup_with_child(0);
            let enabled = IsWindowEnabled(child);
            DestroyWindow(video);
            assert_eq!(enabled, 0, "disabled as it's made, with no sync after it");
        }
    }

    #[test]
    fn video_starting_disables_a_window_made_without_telling_the_popup() {
        unsafe {
            let (video, child) = popup_with_child(WS_EX_NOPARENTNOTIFY);
            assert_ne!(IsWindowEnabled(child), 0);
            let previous = VIDEO.swap(video as isize, Ordering::AcqRel);
            video_started();
            let enabled = IsWindowEnabled(child);
            let _ = VIDEO.compare_exchange(
                video as isize,
                previous,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
            DestroyWindow(video);
            assert_eq!(enabled, 0);
        }
    }
}
