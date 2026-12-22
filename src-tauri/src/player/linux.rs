//! Native GTK playback. Each pane owns one libmpv render context, released
//! on GTK's thread before the event loop destroys the associated player.
use super::mpv::{self, RenderParam};
use gtk::{glib, prelude::*, DrawingArea, GLArea, Widget};
use std::{
    cell::RefCell,
    ffi::{c_char, c_int, c_void, CStr},
    ptr,
    sync::atomic::{AtomicBool, Ordering},
};

#[link(name = "GL")]
extern "C" {
    fn glXGetProcAddress(name: *const u8) -> *mut c_void;
    fn glGetIntegerv(key: u32, value: *mut c_int);
    fn glGetString(key: u32) -> *const c_char;
}

unsafe extern "C" fn get_proc(_: *mut c_void, name: *const c_char) -> *mut c_void {
    glXGetProcAddress(name.cast())
}

struct Surface {
    owner: usize,
    widget: Widget,
    context: *mut mpv::RenderContext,
    draw: glib::SignalHandlerId,
}

thread_local! {
    static SURFACES: RefCell<[Option<Surface>; 2]> = const { RefCell::new([None, None]) };
}

static PENDING: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];

// No GTK or libmpv calls on mpv's callback thread, and no references into
// surface state that could outlive the current playback session.
unsafe extern "C" fn update(data: *mut c_void) {
    let index = data as usize;
    if PENDING[index].swap(true, Ordering::AcqRel) {
        return;
    }
    glib::idle_add_once(move || {
        PENDING[index].store(false, Ordering::Release);
        SURFACES.with(|slot| {
            let Ok(surfaces) = slot.try_borrow() else {
                return;
            };
            if let Some(surface) = &surfaces[index] {
                if let Some(gl) = surface.widget.downcast_ref::<GLArea>() {
                    gl.queue_render();
                } else {
                    surface.widget.queue_draw();
                }
            }
        });
    });
}

fn param<T>(kind: i32, value: *mut T) -> RenderParam {
    RenderParam {
        kind,
        data: value.cast(),
    }
}
fn end() -> RenderParam {
    RenderParam {
        kind: mpv::RENDER_PARAM_INVALID,
        data: ptr::null_mut(),
    }
}

fn context(owner: usize, opengl: bool) -> Result<*mut mpv::RenderContext, String> {
    let api = mpv::api()?;
    let mut ctx = ptr::null_mut();
    let mut gl = mpv::OpenGlInitParams {
        get_proc_address: get_proc,
        get_proc_address_ctx: ptr::null_mut(),
    };
    let backend = if opengl { c"opengl" } else { c"sw" };
    let mut params = [
        param(mpv::RENDER_PARAM_API_TYPE, backend.as_ptr().cast_mut()),
        if opengl {
            param(mpv::RENDER_PARAM_OPENGL_INIT_PARAMS, &mut gl)
        } else {
            end()
        },
        end(),
    ];
    api.check(
        unsafe { (api.render_context_create)(&mut ctx, owner as *mut _, params.as_mut_ptr()) },
        "create video surface",
    )?;
    Ok(ctx)
}

const BLOCK_FOR_TARGET_TIME: i32 = 12;
const SW_SIZE: i32 = 17;
const SW_FORMAT: i32 = 18;
const SW_STRIDE: i32 = 19;
const SW_POINTER: i32 = 20;

fn draw_gl(area: &GLArea, ctx: *mut mpv::RenderContext) {
    let Ok(api) = mpv::api() else { return };
    let scale = area.scale_factor().max(1);
    let mut target = mpv::OpenGlFbo {
        fbo: 0,
        w: area.allocated_width() * scale,
        h: area.allocated_height() * scale,
        internal_format: 0,
    };
    if target.w < 1 || target.h < 1 {
        return;
    }
    let mut flip = 1i32;
    let mut block = 0i32;
    let mut params = [
        param(mpv::RENDER_PARAM_OPENGL_FBO, &mut target),
        param(mpv::RENDER_PARAM_FLIP_Y, &mut flip),
        param(BLOCK_FOR_TARGET_TIME, &mut block),
        end(),
    ];
    // GtkGLArea has made its own framebuffer current before this render signal.
    unsafe {
        glGetIntegerv(0x8CA6, &mut target.fbo); // GL_FRAMEBUFFER_BINDING
        (api.render_context_update)(ctx);
        (api.render_context_render)(ctx, params.as_mut_ptr());
    }
}

fn draw_cpu(area: &DrawingArea, cr: &gtk::cairo::Context, ctx: *mut mpv::RenderContext) {
    let Ok(api) = mpv::api() else { return };
    let (w, h) = (area.allocated_width(), area.allocated_height());
    if w < 1 || h < 1 {
        return;
    }
    // Directly render into a Cairo RGB24 buffer (little-endian BGRX on
    // amd64/arm64). Bound the fallback's memory on oversized displays.
    let scale = (area.scale_factor() as f64)
        .min(3840. / w as f64)
        .min(2160. / h as f64);
    let mut size = [
        ((w as f64 * scale) as i32).max(1),
        ((h as f64 * scale) as i32).max(1),
    ];
    let Ok(mut image) =
        gtk::cairo::ImageSurface::create(gtk::cairo::Format::Rgb24, size[0], size[1])
    else {
        return;
    };
    let mut stride = image.stride() as usize;
    {
        let Ok(mut pixels) = image.data() else { return };
        let mut block = 0i32;
        let mut params = [
            param(SW_SIZE, size.as_mut_ptr()),
            param(SW_FORMAT, c"bgr0".as_ptr().cast_mut()),
            param(SW_STRIDE, &mut stride),
            param(SW_POINTER, pixels.as_mut_ptr()),
            param(BLOCK_FOR_TARGET_TIME, &mut block),
            end(),
        ];
        unsafe {
            (api.render_context_update)(ctx);
            if (api.render_context_render)(ctx, params.as_mut_ptr()) < 0 {
                return;
            }
        }
    }
    image.mark_dirty();
    let _ = cr.save();
    cr.scale(w as f64 / size[0] as f64, h as f64 / size[1] as f64);
    let _ = cr.set_source_surface(&image, 0., 0.);
    let _ = cr.paint();
    let _ = cr.restore();
}

fn mount(host: &gtk::Overlay, widget: &Widget) {
    widget.set_can_focus(false);
    widget.set_hexpand(true);
    widget.set_vexpand(true);
    host.add_overlay(widget);
    host.set_overlay_pass_through(widget, true);
    widget.show();
}

// A software rasterizer has to composite GL into Cairo on the CPU. Use
// mpv's direct software path there. This also avoids corrupt YUV sampling
// with Mesa's vectorized llvmpipe on virtual displays.
fn accelerated() -> bool {
    // Called only with a current GL context on the GTK thread.
    let renderer = unsafe { glGetString(0x1F01) }; // GL_RENDERER
    if renderer.is_null() {
        return false;
    }
    let name = unsafe { CStr::from_ptr(renderer) }
        .to_string_lossy()
        .to_ascii_lowercase();
    if super::debug_enabled() {
        eprintln!("[player] OpenGL renderer: {name}");
    }
    ![
        "llvmpipe",
        "softpipe",
        "swrast",
        "software rasterizer",
        "swiftshader",
    ]
    .iter()
    .any(|driver| name.contains(driver))
}

// Realizing a GLArea in the main window permanently changes how GTK
// composites WebKit and Cairo. Probe once on a separate, never mapped
// surface so a software fallback starts with a clean window.
fn prefer_gl() -> bool {
    if let Ok(preference) = std::env::var("TRUONGFLIX_SOFTWARE_VIDEO") {
        return preference == "0";
    }
    static ACCELERATED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ACCELERATED.get_or_init(|| {
        let previous = gtk::gdk::GLContext::current();
        let window = gtk::Window::new(gtk::WindowType::Popup);
        window.realize();
        let available = window
            .window()
            .and_then(|w| w.create_gl_context().ok())
            .is_some_and(|ctx| {
                ctx.set_required_version(3, 2);
                if ctx.realize().is_err() {
                    return false;
                }
                ctx.make_current();
                let usable = gtk::gdk::GLContext::current().as_ref() == Some(&ctx) && accelerated();
                if let Some(old) = previous {
                    old.make_current();
                } else {
                    gtk::gdk::GLContext::clear_current();
                }
                usable
            });
        // The isolated probe has no children, outstanding callbacks or other owners.
        unsafe { window.destroy() };
        available
    })
}

pub fn attach(owner: usize, index: usize) -> Result<(), String> {
    let host = crate::linux::video()?;
    let api = mpv::api()?;
    retire(index, None);
    let area = GLArea::new();
    area.set_auto_render(false);
    area.set_has_alpha(true);
    area.set_required_version(3, 2);
    let try_gl = prefer_gl();
    if try_gl {
        mount(&host, area.upcast_ref());
        area.make_current();
    }
    let gpu = try_gl && area.error().is_none() && area.context().is_some();
    if gpu && !accelerated() {
        // Forced OpenGL on virtual displays can corrupt intermediate framebuffers
        // on the first play with a cold Mesa shader cache. Keep the GL surface
        // but use a single pass there. Real GPUs retain the full video pipeline.
        if let Err(e) = api.set_property(owner as *mut _, "gpu-dumb-mode", "yes") {
            eprintln!("[player] {e}");
        }
    }
    let surface = if let Some(ctx) = gpu.then(|| context(owner, true).ok()).flatten() {
        if super::debug_enabled() {
            eprintln!("[player] Using OpenGL video");
        }
        let draw = area.connect_render(move |gl, _| {
            draw_gl(gl, ctx);
            glib::Propagation::Stop
        });
        Surface {
            owner,
            widget: area.upcast(),
            context: ctx,
            draw,
        }
    } else {
        if try_gl {
            host.remove(&area);
        }
        let ctx = context(owner, false)?;
        if super::debug_enabled() {
            eprintln!("[player] Using software video");
        }
        let cpu = DrawingArea::new();
        let draw = cpu.connect_draw(move |area, cr| {
            draw_cpu(area, cr, ctx);
            glib::Propagation::Stop
        });
        mount(&host, cpu.upcast_ref());
        Surface {
            owner,
            widget: cpu.upcast(),
            context: ctx,
            draw,
        }
    };
    let ctx = surface.context;
    SURFACES.with(|s| s.borrow_mut()[index] = Some(surface));
    unsafe {
        (api.render_context_set_update_callback)(ctx, Some(update), index as *mut _);
    }
    Ok(())
}

fn retire(index: usize, owner: Option<usize>) {
    let surface = SURFACES.with(|s| {
        let mut surfaces = s.borrow_mut();
        let current = surfaces[index].as_ref()?;
        if owner.is_some_and(|o| o != current.owner) {
            return None;
        }
        surfaces[index].take()
    });
    if let Some(surface) = surface {
        if index == 0 {
            crate::linux::mini(None);
        }
        surface.widget.disconnect(surface.draw);
        if let Some(gl) = surface.widget.downcast_ref::<GLArea>() {
            gl.make_current();
        }
        if let Ok(api) = mpv::api() {
            unsafe {
                (api.render_context_set_update_callback)(surface.context, None, ptr::null_mut());
                (api.render_context_free)(surface.context);
            }
        }
        if let Ok(host) = crate::linux::video() {
            host.remove(&surface.widget);
        }
    }
}

pub fn detach_for(owner: usize) {
    for index in 0..2 {
        retire(index, Some(owner));
    }
}

pub fn layout(index: usize, rect: Option<super::MiniRect>, mini: bool) {
    SURFACES.with(|s| {
        if let Some(surface) = &s.borrow()[index] {
            let bounds = rect.map_or((0., 0., 1., 1.), |r| r.coords());
            let viewport = rect.map_or(Some((1., 1.)), |r| r.viewport());
            crate::linux::position(&surface.widget, bounds, viewport);
            if index == 0 {
                crate::linux::mini(mini.then_some(&surface.widget));
            }
            if let Some(gl) = surface.widget.downcast_ref::<GLArea>() {
                gl.queue_render();
            }
            surface.widget.queue_draw();
        }
    });
}
