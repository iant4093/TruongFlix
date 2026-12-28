//! Shared libmpv render API for the Mac and GTK video surfaces.
use super::mpv::{self, RenderParam};
use std::ptr;

pub(super) const BLOCK_FOR_TARGET_TIME: i32 = 12;
const SW_SIZE: i32 = 17;
const SW_FORMAT: i32 = 18;
const SW_STRIDE: i32 = 19;
const SW_POINTER: i32 = 20;

pub(super) fn param<T>(kind: i32, value: *mut T) -> RenderParam {
    RenderParam {
        kind,
        data: value.cast(),
    }
}

pub(super) fn end() -> RenderParam {
    RenderParam {
        kind: mpv::RENDER_PARAM_INVALID,
        data: ptr::null_mut(),
    }
}

/// The owner is live. For OpenGL, the caller also holds the current context.
pub(super) unsafe fn context(
    api: &mpv::Api,
    owner: *mut mpv::Handle,
    mut gl: Option<mpv::OpenGlInitParams>,
) -> Result<*mut mpv::RenderContext, String> {
    let mut ctx = ptr::null_mut();
    let backend = if gl.is_some() { c"opengl" } else { c"sw" };
    let mut params = [
        param(mpv::RENDER_PARAM_API_TYPE, backend.as_ptr().cast_mut()),
        match &mut gl {
            Some(init) => param(mpv::RENDER_PARAM_OPENGL_INIT_PARAMS, init),
            None => end(),
        },
        end(),
    ];
    api.check(
        (api.render_context_create)(&mut ctx, owner, params.as_mut_ptr()),
        "create video surface",
    )?;
    if ctx.is_null() {
        return Err("No video render context".into());
    }
    Ok(ctx)
}

/// Keep the window aspect ratio and bound allocations on large HiDPI screens.
pub(super) fn bitmap_size(width: f64, height: f64, scale: f64) -> Option<[i32; 2]> {
    if [width, height, scale]
        .iter()
        .any(|v| !v.is_finite() || *v <= 0.)
    {
        return None;
    }
    let factor = scale.min(3840. / width).min(2160. / height);
    Some([
        ((width * factor) as i32).max(1),
        ((height * factor) as i32).max(1),
    ])
}

/// Draw into a BGRX bitmap. The caller holds exclusive access to the live
/// context and a writable allocation of at least `len` bytes. Do not make
/// a Rust byte slice over uninitialized pixels or libmpv's padding bytes.
pub(super) unsafe fn draw_bitmap(
    api: &mpv::Api,
    ctx: *mut mpv::RenderContext,
    mut size: [i32; 2],
    mut stride: usize,
    pixels: *mut u8,
    len: usize,
) -> bool {
    if size[0] <= 0
        || size[1] <= 0
        || stride < size[0] as usize * 4
        || len / stride < size[1] as usize
        || pixels.is_null()
        || !stride.is_multiple_of(4)
        || !(pixels as usize).is_multiple_of(4)
    {
        return false;
    }
    // Core Animation has a render thread. GTK draws on its UI thread and
    // requests frames at display time with video-timing-offset=0.
    let mut block = i32::from(cfg!(target_os = "macos"));
    let mut params = [
        param(SW_SIZE, size.as_mut_ptr()),
        param(SW_FORMAT, c"bgr0".as_ptr().cast_mut()),
        param(SW_STRIDE, &mut stride),
        param(SW_POINTER, pixels),
        param(BLOCK_FOR_TARGET_TIME, &mut block),
        end(),
    ];
    (api.render_context_update)(ctx);
    (api.render_context_render)(ctx, params.as_mut_ptr()) >= 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn software_frames_respect_scale_and_limit_memory() {
        assert_eq!(bitmap_size(800., 450., 2.), Some([1600, 900]));
        assert_eq!(bitmap_size(4000., 2000., 2.), Some([3840, 1920]));
        assert_eq!(bitmap_size(2000., 4000., 1.), Some([1080, 2160]));
        assert_eq!(bitmap_size(0., 100., 1.), None);
        assert_eq!(bitmap_size(1280., 720., f64::NAN), None);
    }
}
