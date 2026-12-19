// //! Window geometry: child WebView lookup, visible area, relayout, logical size conversion.
// This file was split out of main.rs (pure move); shared types/constants/static state remain at the crate root.
use crate::*;

/// Find the child WebView whose height is below a threshold (the title bar strip).
///
/// Tab WebViews are full client-area height, while the title bar is only 32px (up to ~145
/// when a menu is open), so height alone distinguishes them without relying on creation order.
#[cfg(windows)]
/// Find the title-bar WebView: the shortest of all WRY_WEBVIEW child windows.
///
/// No DPI or magic threshold: 32 logical pixels is 64 physical pixels at 200% scaling.
/// The old implementation filtered with "height <= 60", which matched nothing at 200%,
/// so it returned the sentinel 60, raise_child failed silently, and the taller menu/tooltip
/// was covered by the tab WebView.
pub(crate) fn find_chrome_hwnd(window: &tao::window::Window) -> isize {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, GetClassNameW, GetWindowRect,
    };

    struct Ctx {
        best_hwnd: isize,
        best_height: i32,
    }

    unsafe extern "system" fn callback(hwnd: *mut core::ffi::c_void, param: isize) -> i32 {
        let ctx = &mut *(param as *mut Ctx);
        let mut class = [0u16; 64];
        let len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        let name = String::from_utf16_lossy(&class[..len.max(0) as usize]);
        if name == "WRY_WEBVIEW" {
            let mut rect = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            if GetWindowRect(hwnd, &mut rect) != 0 {
                let height = rect.bottom - rect.top;
                if ctx.best_hwnd == 0 || height < ctx.best_height {
                    ctx.best_hwnd = hwnd as isize;
                    ctx.best_height = height;
                }
            }
        }
        1
    }

    let mut ctx = Ctx {
        best_hwnd: 0,
        best_height: i32::MAX,
    };
    let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
    unsafe {
        EnumChildWindows(hwnd, Some(callback), &mut ctx as *mut Ctx as isize);
    }
    ctx.best_hwnd
}

#[cfg(not(windows))]
pub(crate) fn find_chrome_hwnd(_window: &tao::window::Window) -> isize {
    0
}

#[cfg(not(windows))]
pub(crate) fn find_child_hwnd(_window: &tao::window::Window, _max_height: i32) -> isize {
    0
}

/// The client area of the window that is **actually visible** (physical pixels, relative
/// to the client-area top-left): (x, y, w, h).
///
/// When maximized, a borderless window extends slightly past the work area (about 8px per
/// side, varying with DWM/DPI). Laying WebViews out over the raw client area pushes the
/// bottom under the taskbar, and the "8px magic number + scale" compensation is unreliable
/// across machines/DPIs. Take the intersection of the client-area screen rectangle and the
/// monitor work area; this is independent of how far DWM extends, DPI scaling, and taskbar
/// position (bottom/left/right/auto-hide). When not maximized it is the whole client area.
#[cfg(windows)]
pub(crate) fn visible_area(window: &tao::window::Window) -> (f64, f64, f64, f64) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::{POINT, RECT};
            use windows_sys::Win32::Graphics::Gdi::{ClientToScreen, GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
        use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;
    unsafe {
        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        let mut cr = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if GetClientRect(hwnd, &mut cr) == 0 {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let (cw, ch) = ((cr.right - cr.left) as f64, (cr.bottom - cr.top) as f64);
        if !window.is_maximized() {
            return (0.0, 0.0, cw, ch);
        }
        let mut origin = POINT { x: 0, y: 0 };
        ClientToScreen(hwnd, &mut origin);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if monitor.is_null() || GetMonitorInfoW(monitor, &mut info) == 0 {
            return (0.0, 0.0, cw, ch);
        }
        let work = info.rcWork;
        let left = work.left.max(origin.x);
        let top = work.top.max(origin.y);
        let right = work.right.min(origin.x + cr.right);
        let bottom = work.bottom.min(origin.y + cr.bottom);
        (
            (left - origin.x) as f64,
            (top - origin.y) as f64,
            (right - left).max(0) as f64,
            (bottom - top).max(0) as f64,
        )
    }
}

#[cfg(not(windows))]
pub(crate) fn visible_area(window: &tao::window::Window) -> (f64, f64, f64, f64) {
    let (w, h) = native_frame::client_size(window);
    (0.0, 0.0, w as f64, h as f64)
}

pub(crate) fn relayout(state: &Rc<RefCell<Shell>>, size: PhysicalSize<u32>) {
    // While minimized Windows sends a tiny client-area size; do not shrink the WebViews with
    // it — Chrome does not reflow content while minimized either. Otherwise, on restore, a
    // batch of WebViews (including suspended ones) would be resized synchronously, which can
    // stall the renderer/compositor. Keep the original size while minimized; on restore the
    // size is unchanged and no relayout is needed.
    let minimized = state.borrow().window.is_minimized();
    if minimized {
        return;
    }

    // Sync maximize/restore state to pages: no resize cursors on the edges when maximized.
    {
        static LAST_MAXIMIZED: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        let maximized = state.borrow().window.is_maximized();
        if LAST_MAXIMIZED.swap(maximized, std::sync::atomic::Ordering::SeqCst) != maximized {
            let script = format!("window.__noResize = {maximized}");
            let shell = state.borrow();
            if let Some(chrome) = shell.chrome.as_ref() {
                let _ = chrome.evaluate_script(&format!(
                    "{script}; window.__setMaximized && window.__setMaximized({maximized})"
                ));
            }
            for tab in &shell.tabs {
                tab.eval(&script);
            }
        }
    }
    let shell = state.borrow();
    let scale = shell.window.scale_factor();
    let _ = size;
    // Actually visible area (physical pixels, relative to the client-area origin):
    // when maximized = client area ∩ monitor work area.
    let (vx, vy, vw, vh) = visible_area(&shell.window);
    // All layout uses **physical pixels**: the title bar's physical bottom edge is measured
    // by the page via devicePixelRatio and reported (bar_phys), and the tab WebView's top edge
    // equals that value. Even if CSS px / window logical px / physical px ratios differ, the
    // title bar is not clipped and no transparent strip covers the page or steals clicks.
    let bar_phys = if shell.bar_phys > 0.0 {
        shell.bar_phys
    } else {
        bar_height() * scale
    };
    let chrome_phys = if shell.chrome_phys > 0.0 {
        shell.chrome_phys.max(bar_phys)
    } else {
        bar_phys
    };
    let body_phys = (vh - bar_phys).max(0.0);
    log(&format!(
        "relayout: 可见 x={vx} y={vy} {vw}x{vh} dpi={scale} bar_phys={bar_phys} chrome_phys={chrome_phys} body={body_phys}"
    ));
    // Give 2 extra pixels of width: when the WebView child window is 1px off from the visible
    // area, that pixel shows the window background (a white edge in light mode).
    let inner_width = (vw + 2.0).max(0.0);
    if let Some(chrome) = shell.chrome.as_ref() {
        let _ = chrome.set_bounds(Rect {
            position: Position::Physical(PhysicalPosition::new(vx as i32, vy as i32)),
            size: Size::Physical(PhysicalSize::new(
                inner_width as u32,
                chrome_phys as u32,
            )),
        });
    }
    for tab in &shell.tabs {
        tab.set_bounds(Rect {
            position: Position::Physical(PhysicalPosition::new(
                vx as i32,
                (vy + bar_phys) as i32,
            )),
            size: Size::Physical(PhysicalSize::new(
                inner_width as u32,
                body_phys as u32,
            )),
        });
    }
    // Tab WebViews are created after the title bar, so they sit naturally higher in z-order;
    // a 1px rounding difference can cover the title bar's bottom line. Raise the title bar
    // back to the front on every layout so pages can never cover it.
    native_frame::raise_child(shell.chrome_hwnd);
}

pub(crate) fn logical_size(size: PhysicalSize<u32>, scale: f64) -> (f64, f64) {
    let safe_scale = if scale > 0.0 { scale } else { 1.0 };
    (
        size.width as f64 / safe_scale,
        size.height as f64 / safe_scale,
    )
}
