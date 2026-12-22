//! GTK composites native video underneath the same transparent UI as the
//! other desktops. A source WebView can be placed above that UI, clipped to
//! the requested pane. The application WebView retains keyboard focus.
use gtk::{prelude::*, Overlay, Widget};
use std::cell::RefCell;

thread_local! {
    static COMPOSITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static MINI: std::cell::Cell<Option<(i32,i32,i32,i32)>> = const { std::cell::Cell::new(None) };
    static HOST: RefCell<Option<Overlay>> = const { RefCell::new(None) };
    static VIDEO: RefCell<Option<Overlay>> = const { RefCell::new(None) };
}

pub fn setup(window: &tauri::WebviewWindow) -> Result<(), String> {
    let container = window.default_vbox().map_err(|e| e.to_string())?;
    let web = container
        .children()
        .into_iter()
        .find(|child| child.is::<webkit2gtk::WebView>())
        .ok_or("The main WebView is missing")?;
    use webkit2gtk::WebViewExt;
    let overlay = Overlay::new();
    let video = Overlay::new();
    if let Some(view) = web.downcast_ref::<webkit2gtk::WebView>() {
        view.set_background_color(&gtk::gdk::RGBA::new(0., 0., 0., 0.));
    }
    let background = gtk::DrawingArea::new();
    background.connect_draw(|_, cr| {
        cr.set_source_rgb(0., 0., 0.);
        let _ = cr.paint();
        gtk::glib::Propagation::Stop
    });
    video.add(&background);
    overlay.add(&video);
    container.remove(&web);
    container.pack_start(&overlay, true, true, 0);
    overlay.add_overlay(&web);

    // WebKitGTK uses Cairo's SOURCE operator, so even transparent page pixels
    // erase the underlying video. Draw the page once into a transparent group
    // and composite that group with OVER. Once GTK enables GL on the window
    // it stays enabled even after the video widget is removed.
    let painting = std::cell::Cell::new(false);
    web.connect_draw(move |view, cr| {
        if painting.get() || !COMPOSITE.get() {
            return gtk::glib::Propagation::Proceed;
        }
        painting.set(true);
        cr.push_group();
        view.draw(cr);
        // The page reserves an opaque draggable button for the mini video.
        // Show the native picture through it while keeping its pointer events.
        if let Some((x, y, w, h)) = MINI.get() {
            cr.set_operator(gtk::cairo::Operator::Clear);
            cr.rectangle(x as f64, y as f64, w as f64, h as f64);
            let _ = cr.fill();
        }
        let _ = cr.pop_group_to_source();
        cr.set_operator(gtk::cairo::Operator::Over);
        let _ = cr.paint();
        painting.set(false);
        gtk::glib::Propagation::Stop
    });
    overlay.show_all();
    web.grab_focus();
    HOST.with(|host| *host.borrow_mut() = Some(overlay));
    VIDEO.with(|slot| *slot.borrow_mut() = Some(video));
    Ok(())
}

pub fn mini(video: Option<&Widget>) {
    if let Ok(host) = host() {
        MINI.set(video.map(|widget| {
            let (x, y) = (widget.margin_start(), widget.margin_top());
            (
                x,
                y,
                host.allocated_width() - x - widget.margin_end(),
                host.allocated_height() - y - widget.margin_bottom(),
            )
        }));
        host.queue_draw();
    }
}

pub fn video() -> Result<Overlay, String> {
    COMPOSITE.set(true);
    VIDEO.with(|slot| {
        slot.borrow()
            .clone()
            .ok_or_else(|| "The video surface isn't ready".into())
    })
}

pub fn host() -> Result<Overlay, String> {
    HOST.with(|host| {
        host.borrow()
            .clone()
            .ok_or_else(|| "The desktop surface isn't ready".into())
    })
}

pub fn position(widget: &Widget, bounds: (f64, f64, f64, f64), viewport: Option<(f64, f64)>) {
    let Ok(overlay) = host() else { return };
    let w = overlay.allocated_width().max(1) as f64;
    let h = overlay.allocated_height().max(1) as f64;
    let (vw, vh) = viewport
        .filter(|(x, y)| x.is_finite() && *x > 0. && y.is_finite() && *y > 0.)
        .unwrap_or((w, h));
    let (x, y, width, height) = bounds;
    widget.set_margin_start((x * w / vw).round().clamp(0., w) as i32);
    widget.set_margin_top((y * h / vh).round().clamp(0., h) as i32);
    widget.set_margin_end((w - (x + width) * w / vw).round().clamp(0., w) as i32);
    widget.set_margin_bottom((h - (y + height) * h / vh).round().clamp(0., h) as i32);
}
