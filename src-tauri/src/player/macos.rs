//! macOS video surface for the built-in player.
//!
//! A layer-hosting `NSView` is inserted *below* the WKWebView inside the window's content view.
//! libmpv renders to an accelerated CAOpenGLLayer when available, or a bitmap-backed CALayer
//! on displays without OpenGL. The same transparent webview draws the controls on top.

use super::mpv::{self, OpenGlFbo, OpenGlInitParams, RenderParam};
use super::render;
use libloading::Library;
use objc2::ffi;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::{NSNumber, NSPoint, NSRect, NSString};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};

#[link(name = "QuartzCore", kind = "framework")]
extern "C" {}

// --- OpenGL / CGL (OpenGL.framework) -----------------------------------------------------------

const GL_VIEWPORT: u32 = 0x0BA2;
const GL_FRAMEBUFFER_BINDING: u32 = 0x8CA6;
const GL_COLOR_BUFFER_BIT: u32 = 0x4000;

struct Gl {
    lib: Library,
    get_integerv: unsafe extern "C" fn(u32, *mut c_int),
    clear_color: unsafe extern "C" fn(f32, f32, f32, f32),
    clear: unsafe extern "C" fn(u32),
    flush: unsafe extern "C" fn(),
    cgl_set_current_context: unsafe extern "C" fn(*mut c_void) -> c_int,
    cgl_choose_pixel_format:
        unsafe extern "C" fn(*const c_int, *mut *mut c_void, *mut c_int) -> c_int,
    cgl_create_context: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut *mut c_void) -> c_int,
    cgl_retain_context: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    cgl_release_context: unsafe extern "C" fn(*mut c_void),
    cgl_retain_pixel_format: unsafe extern "C" fn(*mut c_void) -> *mut c_void,
    cgl_release_pixel_format: unsafe extern "C" fn(*mut c_void),
}

unsafe impl Send for Gl {}
unsafe impl Sync for Gl {}

fn gl() -> Result<&'static Gl, String> {
    static GL: OnceLock<Result<Gl, String>> = OnceLock::new();
    GL.get_or_init(|| unsafe {
        let lib = Library::new("/System/Library/Frameworks/OpenGL.framework/OpenGL")
            .map_err(|e| e.to_string())?;
        macro_rules! f {
            ($n:literal) => {
                *lib.get(concat!($n, "\0").as_bytes())
                    .map_err(|e| e.to_string())?
            };
        }
        Ok(Gl {
            get_integerv: f!("glGetIntegerv"),
            clear_color: f!("glClearColor"),
            clear: f!("glClear"),
            flush: f!("glFlush"),
            cgl_set_current_context: f!("CGLSetCurrentContext"),
            cgl_choose_pixel_format: f!("CGLChoosePixelFormat"),
            cgl_create_context: f!("CGLCreateContext"),
            cgl_retain_context: f!("CGLRetainContext"),
            cgl_release_context: f!("CGLReleaseContext"),
            cgl_retain_pixel_format: f!("CGLRetainPixelFormat"),
            cgl_release_pixel_format: f!("CGLReleasePixelFormat"),
            lib,
        })
    })
    .as_ref()
    .map_err(Clone::clone)
}

unsafe extern "C" fn get_proc_address(_ctx: *mut c_void, name: *const c_char) -> *mut c_void {
    let Ok(gl) = gl() else {
        return std::ptr::null_mut();
    };
    let name = CStr::from_ptr(name).to_bytes_with_nul();
    gl.lib
        .get::<*mut c_void>(name)
        .map(|s| *s)
        .unwrap_or(std::ptr::null_mut())
}

// --- Render state ------------------------------------------------------------------------------

#[derive(Default)]
struct RenderState {
    mpv: usize, // *mut mpv::Handle
    ctx: usize, // *mut mpv::RenderContext
    cgl: usize, // our CGLContextObj, shared with the layer
    pf: usize,  // its CGLPixelFormatObj
}

struct Surface {
    render: Mutex<RenderState>,
    // The render thread holds this lock while drawing, so detach cannot free the layer mid-frame.
    layer: Mutex<usize>,
    // Retained NSView, touched only by the main thread.
    view: AtomicUsize,
}

impl Surface {
    const fn new() -> Self {
        Self {
            render: Mutex::new(RenderState {
                mpv: 0,
                ctx: 0,
                cgl: 0,
                pf: 0,
            }),
            layer: Mutex::new(0),
            view: AtomicUsize::new(0),
        }
    }
}

static PRIMARY: Surface = Surface::new();
static SECONDARY: Surface = Surface::new();

unsafe fn surface_for_layer(layer: *mut AnyObject) -> &'static Surface {
    let name = (*layer).class().name();
    if name == c"TruongFlixSecondaryVideoLayer" || name == c"TruongFlixSecondaryBitmapLayer" {
        &SECONDARY
    } else {
        &PRIMARY
    }
}

/// Set by mpv's update callback; the render thread waits on it.
static REDRAW: (Mutex<u8>, Condvar) = (Mutex::new(0), Condvar::new());

unsafe extern "C" fn on_mpv_update(ctx: *mut c_void) {
    probe::UPDATES.fetch_add(1, Ordering::Relaxed);
    request_redraw(ctx as usize as u8);
}

fn request_redraw(pane: u8) {
    let (flag, cv) = &REDRAW;
    *flag.lock().unwrap() |= pane;
    cv.notify_one();
}

/// Dedicated render thread (like IINA's): draws the layer whenever mpv has a new frame and
/// flushes the Core Animation transaction so it reaches the screen immediately.
fn ensure_render_thread() {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::Builder::new()
        .name("mpv-render".into())
        .spawn(|| loop {
            let redraw = {
                let (flag, cv) = &REDRAW;
                let mut pending = flag.lock().unwrap();
                while *pending == 0 {
                    pending = cv.wait(pending).unwrap();
                }
                std::mem::take(&mut *pending)
            };
            objc2::rc::autoreleasepool(|_| {
                for (bit, surface) in [(1, &PRIMARY), (2, &SECONDARY)] {
                    if redraw & bit == 0 {
                        continue;
                    }
                    let layer = surface.layer.lock().unwrap();
                    if *layer != 0 {
                        unsafe {
                            let _: () = msg_send![*layer as *mut AnyObject, display];
                        }
                    }
                }
                unsafe {
                    let _: () = msg_send![class!(CATransaction), flush];
                }
            });
        })
        .expect("spawn render thread");
}

/// Debug aid (`TRUONGFLIX_PLAYER_PROBE=1`): reads back the centre pixel of each rendered frame so
/// tests can prove real video frames reach the surface without screen-recording permission.
pub mod probe {
    use super::Gl;
    use std::collections::HashSet;
    use std::ffi::{c_int, c_void};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};

    pub static FRAMES: AtomicU64 = AtomicU64::new(0);
    pub static UPDATES: AtomicU64 = AtomicU64::new(0);
    pub static DRAWS: AtomicU64 = AtomicU64::new(0);
    pub static COLORS: Mutex<Option<HashSet<u32>>> = Mutex::new(None);

    pub fn summary() -> String {
        let window = super::PRIMARY.view.load(Ordering::Acquire) as *mut objc2::runtime::AnyObject;
        let occlusion: usize = if window.is_null() {
            0
        } else {
            unsafe {
                let w: *mut objc2::runtime::AnyObject = objc2::msg_send![window, window];
                if w.is_null() {
                    0
                } else {
                    objc2::msg_send![w, occlusionState]
                }
            }
        };
        format!(
            "updates={} draws={} probed={} window_visible={}",
            UPDATES.load(Ordering::Relaxed),
            DRAWS.load(Ordering::Relaxed),
            FRAMES.load(Ordering::Relaxed),
            occlusion & 2 != 0
        )
    }

    pub(super) fn enabled() -> bool {
        static ON: OnceLock<bool> = OnceLock::new();
        *ON.get_or_init(|| std::env::var_os("TRUONGFLIX_PLAYER_PROBE").is_some())
    }

    pub(super) unsafe fn sample(gl: &Gl, viewport: [c_int; 4], fbo: c_int, rc: c_int) {
        if !enabled() {
            return;
        }
        type ReadPixels = unsafe extern "C" fn(c_int, c_int, c_int, c_int, u32, u32, *mut c_void);
        type BindFramebuffer = unsafe extern "C" fn(u32, u32);
        let Ok(read) = gl.lib.get::<ReadPixels>(b"glReadPixels\0") else {
            return;
        };
        let Ok(bind) = gl.lib.get::<BindFramebuffer>(b"glBindFramebuffer\0") else {
            return;
        };
        // GL_READ_FRAMEBUFFER: read back exactly what mpv drew into.
        (bind)(0x8CA8, fbo as u32);
        // One readback of the whole frame, then hash an 8x8 grid: identical hashes = identical images.
        let (w, h) = (viewport[2].max(1) as usize, viewport[3].max(1) as usize);
        let mut buf = vec![0u8; w * h * 4];
        (read)(
            0,
            0,
            w as c_int,
            h as c_int,
            0x1908,
            0x1401,
            buf.as_mut_ptr().cast(),
        );
        record(buf.as_ptr(), w, h, w * 4, fbo, rc);
    }

    // The X in libmpv's BGRX output and any row padding are unspecified.
    // Sample only the three actual colour bytes of each initialized pixel.
    pub(super) unsafe fn record(
        buf: *const u8,
        w: usize,
        h: usize,
        stride: usize,
        fbo: c_int,
        rc: c_int,
    ) {
        let pixel = |x: usize, y: usize| buf.add(y * stride + x * 4).cast::<[u8; 3]>().read();
        let mut hash: u32 = 2166136261;
        for gy in 1..=8 {
            for gx in 1..=8 {
                for b in pixel(w * gx / 9, h * gy / 9) {
                    hash = (hash ^ b as u32).wrapping_mul(16777619);
                }
            }
        }
        let n = FRAMES.fetch_add(1, Ordering::Relaxed);
        if n.is_multiple_of(20) {
            eprintln!(
                "[probe] frame {n} fbo={fbo} render_rc={rc} viewport={w}x{h} centre={:?}",
                pixel(w / 2, h / 2)
            );
        }
        COLORS
            .lock()
            .unwrap()
            .get_or_insert_with(HashSet::new)
            .insert(hash);
    }
}

// --- CAOpenGLLayer subclass --------------------------------------------------------------------

unsafe extern "C-unwind" fn can_draw(
    _this: *mut AnyObject,
    _sel: Sel,
    _ctx: *mut c_void,
    _pf: *mut c_void,
    _t: f64,
    _ts: *const c_void,
) -> Bool {
    Bool::YES
}

/// OpenGL 3.2 core, accelerated, double-buffered (what mpv's renderer and VideoToolbox interop want).
unsafe fn choose_pixel_format(gl: &Gl) -> *mut c_void {
    let attrs: [c_int; 12] = [99, 0x3200, 73, 5, 8, 24, 11, 8, 96, 101, 0, 0];
    let mut pf = std::ptr::null_mut();
    let mut n = 0;
    (gl.cgl_choose_pixel_format)(attrs.as_ptr(), &mut pf, &mut n);
    if pf.is_null() {
        let fallback: [c_int; 4] = [73, 5, 0, 0];
        (gl.cgl_choose_pixel_format)(fallback.as_ptr(), &mut pf, &mut n);
    }
    pf
}

// The layer renders with *our* context, so the mpv render context can be created up front.
unsafe extern "C-unwind" fn copy_pixel_format(
    this: *mut AnyObject,
    _sel: Sel,
    _mask: u32,
) -> *mut c_void {
    let Ok(gl) = gl() else {
        return std::ptr::null_mut();
    };
    let pf = surface_for_layer(this).render.lock().unwrap().pf as *mut c_void;
    if pf.is_null() {
        choose_pixel_format(gl)
    } else {
        (gl.cgl_retain_pixel_format)(pf)
    }
}

unsafe extern "C-unwind" fn copy_context(
    this: *mut AnyObject,
    _sel: Sel,
    _pf: *mut c_void,
) -> *mut c_void {
    let Ok(gl) = gl() else {
        return std::ptr::null_mut();
    };
    let cgl = surface_for_layer(this).render.lock().unwrap().cgl as *mut c_void;
    if cgl.is_null() {
        std::ptr::null_mut()
    } else {
        (gl.cgl_retain_context)(cgl)
    }
}

unsafe extern "C-unwind" fn draw(
    this: *mut AnyObject,
    _sel: Sel,
    _cgl: *mut c_void,
    _pf: *mut c_void,
    _t: f64,
    _ts: *const c_void,
) {
    probe::DRAWS.fetch_add(1, Ordering::Relaxed);
    let (Ok(gl), Ok(api)) = (gl(), mpv::api()) else {
        return;
    };
    let st = surface_for_layer(this).render.lock().unwrap();

    let mut viewport = [0 as c_int; 4];
    (gl.get_integerv)(GL_VIEWPORT, viewport.as_mut_ptr());
    if st.ctx != 0 && st.cgl != 0 {
        let ctx = st.ctx as *mut mpv::RenderContext;
        (api.render_context_update)(ctx);
        let mut fbo_id: c_int = 0;
        (gl.get_integerv)(GL_FRAMEBUFFER_BINDING, &mut fbo_id);
        let mut fbo = OpenGlFbo {
            fbo: fbo_id,
            w: viewport[2],
            h: viewport[3],
            internal_format: 0,
        };
        let mut flip: c_int = 1;
        let mut params = [
            RenderParam {
                kind: mpv::RENDER_PARAM_OPENGL_FBO,
                data: (&mut fbo as *mut OpenGlFbo).cast(),
            },
            RenderParam {
                kind: mpv::RENDER_PARAM_FLIP_Y,
                data: (&mut flip as *mut c_int).cast(),
            },
            RenderParam {
                kind: mpv::RENDER_PARAM_INVALID,
                data: std::ptr::null_mut(),
            },
        ];
        let rc = (api.render_context_render)(ctx, params.as_mut_ptr());
        probe::sample(gl, viewport, fbo_id, rc);
    } else {
        (gl.clear_color)(0.0, 0.0, 0.0, 1.0);
        (gl.clear)(GL_COLOR_BUFFER_BIT);
    }
    (gl.flush)();
}

/// Use a fresh bitmap for each frame. Core Animation keeps the image until
/// compositing is complete, so the next frame must not overwrite its pixels.
unsafe extern "C-unwind" fn display_bitmap(this: *mut AnyObject, _sel: Sel) {
    use objc2_core_graphics::{
        CGBitmapContextCreate, CGBitmapContextCreateImage, CGBitmapContextGetData, CGColorSpace,
        CGImage, CGImageAlphaInfo, CGImageByteOrderInfo,
    };
    let Ok(api) = mpv::api() else { return };
    let bounds: NSRect = msg_send![this, bounds];
    let scale: f64 = msg_send![this, contentsScale];
    let Some(size) = render::bitmap_size(bounds.size.width, bounds.size.height, scale) else {
        return;
    };
    let (w, h) = (size[0] as usize, size[1] as usize);
    let stride = (w * 4).next_multiple_of(64);
    let Some(space) = CGColorSpace::new_device_rgb() else {
        return;
    };
    let format = CGImageByteOrderInfo::Order32Little.0 | CGImageAlphaInfo::NoneSkipFirst.0;
    let Some(bitmap) =
        CGBitmapContextCreate(std::ptr::null_mut(), w, h, 8, stride, Some(&space), format)
    else {
        return;
    };
    let pixels = CGBitmapContextGetData(Some(&bitmap)).cast::<u8>();
    if pixels.is_null() {
        return;
    }
    {
        let st = surface_for_layer(this).render.lock().unwrap();
        if st.ctx == 0 || st.cgl != 0 {
            return;
        }
        if !render::draw_bitmap(api, st.ctx as *mut _, size, stride, pixels, stride * h) {
            return;
        }
    }
    let Some(image) = CGBitmapContextCreateImage(Some(&bitmap)) else {
        return;
    };
    // CALayer retains the CGImage. Suppress the default fade between frames.
    let _: () = msg_send![class!(CATransaction), begin];
    let _: () = msg_send![class!(CATransaction), setDisableActions: true];
    let _: () = msg_send![this, setContents: (&*image as *const CGImage) as *mut AnyObject];
    let _: () = msg_send![class!(CATransaction), commit];
    probe::DRAWS.fetch_add(1, Ordering::Relaxed);
    if probe::enabled() {
        let contents: *mut AnyObject = msg_send![this, contents];
        let data = CGBitmapContextGetData(Some(&bitmap));
        if !contents.is_null() && !data.is_null() {
            probe::record(data.cast(), w, h, stride, -1, 0);
        }
    }
}

fn layer_class(secondary: bool, bitmap: bool) -> Result<&'static AnyClass, String> {
    static CLASSES: [OnceLock<usize>; 4] = [const { OnceLock::new() }; 4];
    let index = usize::from(secondary) + 2 * usize::from(bitmap);
    let name = [
        c"TruongFlixVideoLayer",
        c"TruongFlixSecondaryVideoLayer",
        c"TruongFlixBitmapLayer",
        c"TruongFlixSecondaryBitmapLayer",
    ][index];
    let ptr = *CLASSES[index].get_or_init(|| unsafe {
        let Some(superclass) = AnyClass::get(if bitmap { c"CALayer" } else { c"CAOpenGLLayer" })
        else {
            return 0;
        };
        let cls = ffi::objc_allocateClassPair(superclass, name.as_ptr(), 0);
        if cls.is_null() {
            return AnyClass::get(name)
                .map(|c| c as *const AnyClass as usize)
                .unwrap_or(0);
        }
        // Registered through the raw runtime so CGL/CVTimeStamp pointer types need no Encode impls.
        let add = |name: Sel, imp: Imp, types: &CStr| {
            ffi::class_addMethod(cls, name, imp, types.as_ptr());
        };
        if bitmap {
            type Display = unsafe extern "C-unwind" fn(*mut AnyObject, Sel);
            add(
                sel!(display),
                std::mem::transmute::<Display, Imp>(display_bitmap),
                c"v@:",
            );
            ffi::objc_registerClassPair(cls);
            return cls as usize;
        }
        type DrawFn = unsafe extern "C-unwind" fn(
            *mut AnyObject,
            Sel,
            *mut c_void,
            *mut c_void,
            f64,
            *const c_void,
        );
        type CanDrawFn = unsafe extern "C-unwind" fn(
            *mut AnyObject,
            Sel,
            *mut c_void,
            *mut c_void,
            f64,
            *const c_void,
        ) -> Bool;
        type PixelFormatFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, u32) -> *mut c_void;
        add(
            sel!(canDrawInCGLContext:pixelFormat:forLayerTime:displayTime:),
            std::mem::transmute::<CanDrawFn, Imp>(can_draw),
            c"B@:^v^vd^v",
        );
        add(
            sel!(drawInCGLContext:pixelFormat:forLayerTime:displayTime:),
            std::mem::transmute::<DrawFn, Imp>(draw),
            c"v@:^v^vd^v",
        );
        add(
            sel!(copyCGLPixelFormatForDisplayMask:),
            std::mem::transmute::<PixelFormatFn, Imp>(copy_pixel_format),
            c"^v@:I",
        );
        type ContextFn =
            unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut c_void) -> *mut c_void;
        add(
            sel!(copyCGLContextForPixelFormat:),
            std::mem::transmute::<ContextFn, Imp>(copy_context),
            c"^v@:^v",
        );

        ffi::objc_registerClassPair(cls);
        cls as usize
    });
    if ptr == 0 {
        return Err("Couldn’t create the video layer".into());
    }
    Ok(unsafe { &*(ptr as *const AnyClass) })
}

/// NSView subclass that never takes mouse events: clicks fall through to the webview, which owns
/// all interaction (important once the mini-player floats *above* the page).
fn view_class() -> Result<&'static AnyClass, String> {
    static CLASS: OnceLock<usize> = OnceLock::new();
    let ptr = *CLASS.get_or_init(|| unsafe {
        let Some(superclass) = AnyClass::get(c"NSView") else {
            return 0;
        };
        let cls = ffi::objc_allocateClassPair(superclass, c"TruongFlixVideoView".as_ptr(), 0);
        if cls.is_null() {
            return AnyClass::get(c"TruongFlixVideoView")
                .map(|c| c as *const AnyClass as usize)
                .unwrap_or(0);
        }
        unsafe extern "C-unwind" fn hit_test(
            _this: *mut AnyObject,
            _sel: Sel,
            _point: NSPoint,
        ) -> *mut AnyObject {
            std::ptr::null_mut()
        }
        type HitFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, NSPoint) -> *mut AnyObject;
        ffi::class_addMethod(
            cls,
            sel!(hitTest:),
            std::mem::transmute::<HitFn, Imp>(hit_test),
            c"@@:{CGPoint=dd}".as_ptr(),
        );
        ffi::objc_registerClassPair(cls);
        cls as usize
    });
    if ptr == 0 {
        return Err("NSView is unavailable".into());
    }
    Ok(unsafe { &*(ptr as *const AnyClass) })
}

/// Switches between the full-window surface (below the page) and the mini-player (a small
/// rectangle floating above the page). `rect` is in CSS pixels from the top-left. Main thread only.
pub fn set_layout(mini: Option<(f64, f64, f64, f64)>, viewport: Option<(f64, f64)>) {
    layout_surface(&PRIMARY, mini, viewport, true);
}

pub fn set_multiview(primary: super::MiniRect, secondary: super::MiniRect) {
    layout_surface(&PRIMARY, Some(primary.coords()), primary.viewport(), false);
    layout_surface(
        &SECONDARY,
        Some(secondary.coords()),
        secondary.viewport(),
        false,
    );
}

fn layout_surface(
    surface: &Surface,
    rect: Option<(f64, f64, f64, f64)>,
    viewport: Option<(f64, f64)>,
    above: bool,
) {
    let view = surface.view.load(Ordering::Acquire) as *mut AnyObject;
    if view.is_null() {
        return;
    }
    unsafe {
        let content: *mut AnyObject = msg_send![view, superview];
        if content.is_null() {
            return;
        }
        let bounds: NSRect = msg_send![content, bounds];
        let webview = find_webview(content);
        let _: () = msg_send![view, removeFromSuperview];
        match rect {
            Some((x, y, w, h)) => {
                // CSS coordinates start at the webview, which can be inset below the title bar.
                // Convert through NSView instead of treating the content view as the same origin.
                let origin = if webview.is_null() { content } else { webview };
                let local_bounds: NSRect = msg_send![origin, bounds];
                // WKWebView can include the title-bar safe area in its bounds while excluding it
                // from window.innerHeight. Also account for webview zoom when converting CSS px.
                let (scale, top_inset) = viewport
                    .filter(|(w, h)| *w > 0.0 && *h > 0.0)
                    .map(|(vw, vh)| {
                        let scale = local_bounds.size.width / vw;
                        (scale, (local_bounds.size.height - vh * scale).max(0.0))
                    })
                    .unwrap_or((1.0, 0.0));
                let (x, y, w, h) = (x * scale, y * scale + top_inset, w * scale, h * scale);
                let flipped: bool = msg_send![origin, isFlipped];
                let oy = if flipped {
                    y
                } else {
                    local_bounds.size.height - y - h
                };
                let local = NSRect::new(NSPoint::new(x, oy), objc2_foundation::NSSize::new(w, h));
                let frame: NSRect = msg_send![content, convertRect: local, fromView: origin];
                let _: () = msg_send![view, setAutoresizingMask: 0usize];
                let _: () = msg_send![view, setFrame: frame];
                let order = if above { 1isize } else { -1isize };
                let _: () =
                    msg_send![content, addSubview: view, positioned: order, relativeTo: webview];
            }
            None => {
                let _: () = msg_send![view, setFrame: bounds];
                let _: () = msg_send![view, setAutoresizingMask: 18usize];
                let _: () =
                    msg_send![content, addSubview: view, positioned: -1isize, relativeTo: webview];
            }
        }
    }
    request_redraw(if std::ptr::eq(surface, &PRIMARY) {
        1
    } else {
        2
    });
}

// --- Attach / detach (main thread only) --------------------------------------------------------

fn find_webview(content: *mut AnyObject) -> *mut AnyObject {
    unsafe {
        let subviews: *mut AnyObject = msg_send![content, subviews];
        let count: usize = msg_send![subviews, count];
        for i in 0..count {
            let v: *mut AnyObject = msg_send![subviews, objectAtIndex: i];
            if (*v).class().name().to_string_lossy().contains("WebView") {
                return v;
            }
        }
        std::ptr::null_mut()
    }
}

/// Inserts the video view below the webview and points it at `handle`. Must run on the main thread.
/// Draws once synchronously so the render context exists before any file is loaded (otherwise
/// mpv's video init would fail).
pub fn attach(ns_window: *mut c_void, handle: *mut mpv::Handle) -> Result<(), String> {
    attach_surface(ns_window, handle, false, None)
}

pub fn attach_secondary(ns_window: *mut c_void, handle: *mut mpv::Handle) -> Result<(), String> {
    attach_surface(ns_window, handle, true, Some(NSRect::default()))
}

unsafe fn accelerated_renderer(
    api: &mpv::Api,
    handle: *mut mpv::Handle,
) -> Result<RenderState, String> {
    let gl = gl()?;
    let pf = choose_pixel_format(gl);
    if pf.is_null() {
        return Err("No accelerated OpenGL pixel format".into());
    }
    let mut cgl = std::ptr::null_mut();
    if (gl.cgl_create_context)(pf, std::ptr::null_mut(), &mut cgl) != 0 || cgl.is_null() {
        (gl.cgl_release_pixel_format)(pf);
        return Err("Couldn’t create an OpenGL context".into());
    }
    let result = if (gl.cgl_set_current_context)(cgl) == 0 {
        let init = OpenGlInitParams {
            get_proc_address,
            get_proc_address_ctx: std::ptr::null_mut(),
        };
        let result = render::context(api, handle, Some(init));
        (gl.cgl_set_current_context)(std::ptr::null_mut());
        result
    } else {
        Err("Couldn’t make the OpenGL context current".into())
    };
    match result {
        Ok(ctx) => Ok(RenderState {
            mpv: handle as usize,
            ctx: ctx as usize,
            cgl: cgl as usize,
            pf: pf as usize,
        }),
        Err(e) => {
            (gl.cgl_release_context)(cgl);
            (gl.cgl_release_pixel_format)(pf);
            Err(e)
        }
    }
}

fn attach_surface(
    ns_window: *mut c_void,
    handle: *mut mpv::Handle,
    secondary: bool,
    initial_frame: Option<NSRect>,
) -> Result<(), String> {
    let surface = if secondary { &SECONDARY } else { &PRIMARY };
    detach(surface);
    let view_class = view_class()?;
    let api = mpv::api()?;
    let window = ns_window as *mut AnyObject;
    let content: *mut AnyObject = unsafe { msg_send![window, contentView] };
    if content.is_null() {
        return Err("Window has no content view".into());
    }

    // Create the renderer before attaching its layer. A virtual display can
    // have OpenGL.framework installed but no accelerated pixel formats.
    let force_software = std::env::var("TRUONGFLIX_SOFTWARE_VIDEO").is_ok_and(|v| v != "0");
    let accelerated = if force_software {
        None
    } else {
        layer_class(secondary, false)
            .and_then(|cls| unsafe { accelerated_renderer(api, handle).map(|state| (cls, state)) })
            .map_err(|err| eprintln!("[player] {err}. Using software video."))
            .ok()
    };
    let (cls, state) = match accelerated {
        Some(renderer) => renderer,
        None => {
            let cls = layer_class(secondary, true)?;
            let ctx = unsafe { render::context(api, handle, None) }?;
            (
                cls,
                RenderState {
                    mpv: handle as usize,
                    ctx: ctx as usize,
                    ..RenderState::default()
                },
            )
        }
    };
    let bitmap = state.cgl == 0;
    *surface.render.lock().unwrap() = state;

    unsafe {
        let bounds: NSRect = initial_frame.unwrap_or_else(|| msg_send![content, bounds]);
        let scale: f64 = msg_send![window, backingScaleFactor];

        let layer: Retained<AnyObject> = msg_send![cls, new];
        if !bitmap {
            let _: () = msg_send![&*layer, setAsynchronous: false];
        }
        let _: () = msg_send![&*layer, setNeedsDisplayOnBoundsChange: true];
        let _: () = msg_send![&*layer, setContentsScale: scale];

        let view: Allocated<AnyObject> = msg_send![view_class, alloc];
        let view: Retained<AnyObject> = msg_send![view, initWithFrame: bounds];
        let _: () = msg_send![&*view, setLayer: &*layer];
        let _: () = msg_send![&*view, setWantsLayer: true];
        // NSViewWidthSizable | NSViewHeightSizable
        let mask = if secondary { 0usize } else { 18usize };
        let _: () = msg_send![&*view, setAutoresizingMask: mask];

        let webview = find_webview(content);
        if !webview.is_null() {
            // Make sure the webview never paints an opaque background over the video.
            let no = NSNumber::numberWithBool(false);
            let key = NSString::from_str("drawsBackground");
            let _: () = msg_send![webview, setValue: &*no, forKey: &*key];
            let sel = sel!(setUnderPageBackgroundColor:);
            let responds: bool = msg_send![webview, respondsToSelector: sel];
            if responds {
                let clear: *mut AnyObject = msg_send![class!(NSColor), clearColor];
                let _: () = msg_send![webview, setUnderPageBackgroundColor: clear];
            }
        }
        // NSWindowBelow = -1
        let _: () =
            msg_send![content, addSubview: &*view, positioned: -1isize, relativeTo: webview];
        if std::env::var_os("TRUONGFLIX_PLAYER_DEBUG").is_some()
            || std::env::var_os("TRUONGFLIX_PLAYER_PROBE").is_some()
        {
            let content_cls = (*content).class().name().to_string_lossy().into_owned();
            eprintln!(
                "[player] attached {} video under webview={} in {content_cls} ({}x{} @{scale}x)",
                if bitmap { "software" } else { "OpenGL" },
                !webview.is_null(),
                bounds.size.width,
                bounds.size.height
            );
        }

        let _: () = msg_send![&*layer, setNeedsDisplay];
        // Keep our own references; released in detach() after the render context is gone.
        *surface.layer.lock().unwrap() = Retained::into_raw(layer) as usize;
        surface
            .view
            .store(Retained::into_raw(view) as usize, Ordering::Release);
        ensure_render_thread();
        let ctx = surface.render.lock().unwrap().ctx as *mut mpv::RenderContext;
        let redraw = if secondary { 2 } else { 1 };
        (api.render_context_set_update_callback)(ctx, Some(on_mpv_update), redraw as *mut c_void);
    }
    Ok(())
}

/// Test helper: a plain window to render into (used by the smoke-test example).
#[doc(hidden)]
pub fn test_window() -> *mut c_void {
    use objc2_foundation::NSSize;
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let _: bool = msg_send![app, setActivationPolicy: 0isize];
        let rect = NSRect::new(NSPoint::new(60.0, 60.0), NSSize::new(480.0, 270.0));
        let w: Allocated<AnyObject> = msg_send![class!(NSWindow), alloc];
        let w: Retained<AnyObject> = msg_send![w, initWithContentRect: rect, styleMask: 3usize, backing: 2usize, defer: false];
        let _: () = msg_send![app, finishLaunching];
        let _: () = msg_send![&*w, makeKeyAndOrderFront: std::ptr::null_mut::<AnyObject>()];
        let _: () = msg_send![app, activateIgnoringOtherApps: true];
        let ptr = Retained::into_raw(w);
        TEST_WINDOW.store(ptr as usize, Ordering::Release);
        ptr.cast()
    }
}

static TEST_WINDOW: AtomicUsize = AtomicUsize::new(0);

/// Test helper: runs a real AppKit event loop for `seconds` and returns the window's occlusion state.
#[doc(hidden)]
pub fn pump(seconds: f64) -> String {
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let mode = NSString::from_str("kCFRunLoopDefaultMode");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs_f64(seconds);
        while std::time::Instant::now() < deadline {
            objc2::rc::autoreleasepool(|_| {
                let until: *mut AnyObject =
                    msg_send![class!(NSDate), dateWithTimeIntervalSinceNow: 0.01f64];
                let ev: *mut AnyObject = msg_send![app, nextEventMatchingMask: u64::MAX, untilDate: until, inMode: &*mode, dequeue: true];
                if !ev.is_null() {
                    let _: () = msg_send![app, sendEvent: ev];
                }
                let _: () = msg_send![app, updateWindows];
            });
        }
        let w = TEST_WINDOW.load(Ordering::Acquire) as *mut AnyObject;
        let occlusion: usize = if w.is_null() {
            0
        } else {
            msg_send![w, occlusionState]
        };
        format!("window visible={}", occlusion & 2 != 0)
    }
}

/// Detaches only if the surface still belongs to `handle` (a newer session may have replaced it).
pub fn detach_for(handle: usize) {
    for surface in [&PRIMARY, &SECONDARY] {
        if surface.render.lock().unwrap().mpv == handle {
            detach(surface);
        }
    }
}

/// Frees the render context (with its GL context current) and removes the view. Main thread only.
/// Must happen before the mpv core is destroyed.
fn detach(surface: &Surface) {
    let Ok(api) = mpv::api() else { return };
    // Taking the lock waits for any in-flight frame on the render thread to finish.
    let layer = std::mem::take(&mut *surface.layer.lock().unwrap()) as *mut AnyObject;
    {
        let mut st = surface.render.lock().unwrap();
        if st.cgl == 0 {
            if st.ctx != 0 {
                unsafe { (api.render_context_free)(st.ctx as *mut mpv::RenderContext) };
            }
        } else if let Ok(gl) = gl() {
            unsafe {
                (gl.cgl_set_current_context)(st.cgl as *mut c_void);
                (api.render_context_free)(st.ctx as *mut mpv::RenderContext);
                (gl.cgl_set_current_context)(std::ptr::null_mut());
                (gl.cgl_release_context)(st.cgl as *mut c_void);
                (gl.cgl_release_pixel_format)(st.pf as *mut c_void);
            }
        }
        *st = RenderState::default();
    }
    let view = surface.view.swap(0, Ordering::AcqRel) as *mut AnyObject;
    unsafe {
        if !view.is_null() {
            let _: () = msg_send![view, removeFromSuperview];
            drop(Retained::from_raw(view));
        }
        if !layer.is_null() {
            drop(Retained::from_raw(layer));
        }
    }
}
