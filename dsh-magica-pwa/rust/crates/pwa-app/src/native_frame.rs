//! Native window frame: let the system draw the three window buttons while keeping edge
//! drag-resize.
//!
//! The key trick is **`WM_NCCALCSIZE` returning 0**: keep `WS_CAPTION | WS_THICKFRAME`
//! (buttons drawn by DWM, Snap Layouts work), but make the client area equal the whole window
//! rectangle.
//!
//! Why not `DwmExtendFrameIntoClientArea`: it **shifts the client-area origin** (measured: tab
//! content reaches
//! y=0 and covers the title bar). `WM_NCCALCSIZE` does not change coordinates, so WebView
//! layout needs no compensation.
//!
//! The cost is implementing edge hit-testing ourselves (`WM_NCHITTEST`): once the non-client
//! area is removed,
//! the default implementation no longer returns `HTLEFT/HTRIGHT/...`, so resizing does not work.

/// Thickness of the draggable edge (logical pixels).
#[cfg(windows)]
const RESIZE_BORDER: i32 = 6;

/// Title bar height (logical pixels), matching chrome.html's 32px.
#[cfg(windows)]
// Title bar hot-zone height comes from runtime config: crate::bar_height()
/// Width of a single window button (logical pixels), matching chrome.html's 46px.
#[cfg(windows)]
const BUTTON_WIDTH_LOGICAL: f64 = 46.0;

/// Non-client frame thickness (`SM_CXSIZEFRAME` + `SM_CXPADDEDBORDER`), computed per DPI.
#[cfg(windows)]
unsafe fn frame_thickness(hwnd: *mut core::ffi::c_void) -> i32 {
    use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SM_CXPADDEDBORDER, SM_CXSIZEFRAME};

    // **Do not** use AdjustWindowRectExForDpi: our style includes WS_CAPTION,
    // and it counts the title bar height (~31px) as "frame" too, shrinking the client area an
    // extra strip,
    // which looks like "two title bars" (measured). Only take the real frame thickness here.
    let dpi = GetDpiForWindow(hwnd);
    let frame = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) as i32;
    let padded = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi) as i32;
    (frame + padded).max(1)
}
/// Window DPI scale relative to 96 (button hot zones scale up at high DPI).
#[cfg(windows)]
unsafe fn dpi_scale(hwnd: *mut core::ffi::c_void) -> f64 {
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    let dpi = GetDpiForWindow(hwnd);
    if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 }
}

/// Add a draggable edge to a borderless window.
///
/// Borderless (`decorations(false)`) removes `WS_THICKFRAME` along with it, so the window
/// cannot be resized by its edges.
/// Add that bit back and Windows provides eight-way resize, shadow, and snapping again — but
/// **does not** draw a title bar
/// (no `WS_CAPTION`), so there is still only our one row.
pub fn enable_resize_border(window: &tao::window::Window) {
    #[cfg(windows)]
    unsafe {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GWL_STYLE, SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SetWindowLongW,
            SetWindowPos, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_THICKFRAME,
        };

        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        if hwnd.is_null() {
            return;
        }
        // Give the window an opaque background brush: otherwise the DWM frame margin shows the
        // desktop through (looks like white edges).
        use windows_sys::Win32::Graphics::Gdi::CreateSolidBrush;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GCLP_HBRBACKGROUND, SetClassLongPtrW};
        let brush = CreateSolidBrush(0x001D1816);
        SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, brush as isize);

        let style = SetWindowLongW(hwnd, GWL_STYLE, 0);
        // **Do not add WS_THICKFRAME**: it makes DWM draw a 1px border around the window (a white
        // line in light theme).
        // Drag-resize is already done by page detection + cursor polling ourselves
        // (begin_manual_resize), so this style is unnecessary.
        // tao creates the window with WS_THICKFRAME, so it must be **explicitly cleared**: it
        // brings DWM's 1px border.
        let wanted =
            (style & !(WS_THICKFRAME as i32)) | (WS_MINIMIZEBOX as i32) | (WS_MAXIMIZEBOX as i32);
        SetWindowLongW(hwnd, GWL_STYLE, wanted);
        // FRAMECHANGED: make the system recompute the frame with the new style immediately,
        // otherwise it takes effect on the next move/resize.
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
        );

        // Adding WS_THICKFRAME manually turns off DWM rounded corners and exposes a 1px sizing
        // border:
        // ① Corners: DWMWCP_ROUND makes Win11 clip with system rounded corners again
        // ② Border: DWMWA_COLOR_NONE suppresses drawing that line (resize hot zones still work,
        // just not drawn)
        use windows_sys::Win32::Graphics::Dwm::{
            DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            DwmSetWindowAttribute,
        };
        let corner: i32 = DWMWCP_ROUND;
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            &corner as *const i32 as *const core::ffi::c_void,
            core::mem::size_of::<i32>() as u32,
        );
        let no_border: u32 = DWMWA_COLOR_NONE;
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as u32,
            &no_border as *const u32 as *const core::ffi::c_void,
            core::mem::size_of::<u32>() as u32,
        );
        crate::log(&format!(
            "native_frame: 边缘缩放已开启（style 0x{style:X} -> 0x{wanted:X}）"
        ));
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// Install the native frame strategy on the window. Silent on failure: it is only a
/// visual/interaction enhancement and must not prevent the shell from starting.
pub fn install(window: &tao::window::Window) {
    #[cfg(windows)]
    unsafe {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::UI::Shell::SetWindowSubclass;

        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        if hwnd.is_null() {
            crate::log("native_frame: hwnd 为空，跳过");
            return;
        }
        // Use SetWindowSubclass instead of replacing WNDPROC: it chains without overwriting
        // tao's own
        // window procedure (with SetWindowLongPtrW, measurements showed not a single message
        // arrived).
        let ok = SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0);
        if ok == 0 {
            crate::log("native_frame: 子类化失败，退回默认边框行为");
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// Raise a child window to the top of its z-order band.
///
/// Use: tab WebViews are created after the title bar and naturally sit above it; when the title
/// bar temporarily grows to draw the dropdown menu,
/// the menu gets covered by content — raise it to the front when growing; no need to restore on
/// close (same-band order is harmless).
#[cfg(windows)]
/// Raise a child window to the top. Returns whether it succeeded (failures are logged, not silent).
#[cfg(windows)]
pub fn raise_child(hwnd: isize) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos,
    };
    if hwnd == 0 {
        crate::log("raise_child: 窗口句柄为 0，跳过");
        return false;
    }
    let ok = unsafe {
        SetWindowPos(
            hwnd as *mut core::ffi::c_void,
            HWND_TOP,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    } != 0;
    if !ok {
        crate::log("raise_child: SetWindowPos 失败");
    }
    ok
}

#[cfg(not(windows))]
pub fn raise_child(_hwnd: isize) -> bool {
    false
}

#[cfg(not(windows))]
pub fn raise_child(_hwnd: isize) {}

/// Real client area size (physical pixels).
///
/// **Do not use `window.inner_size()`**: it returns stale values while dragging/maximizing
/// (measured: the window was
/// 1296×829 but it still reported 1280×820), and laying out by it leaves a blank strip on the right.
#[cfg(windows)]
#[allow(dead_code)] // Layout now uses visible_area (client area ∩ work area); kept for other platforms/debugging
pub fn client_size(window: &tao::window::Window) -> (u32, u32) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;

    let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe { GetClientRect(hwnd, &mut rect) };
    if ok == 0 {
        let size = window.inner_size();
        return (size.width, size.height);
    }
    (
        (rect.right - rect.left).max(0) as u32,
        (rect.bottom - rect.top).max(0) as u32,
    )
}

#[cfg(not(windows))]
pub fn client_size(window: &tao::window::Window) -> (u32, u32) {
    let size = window.inner_size();
    (size.width, size.height)
}

/// Our own drag-resize state.
///
/// Why not use the system modal sizing loop: while dragging the edge, the window size does not
/// change **until release**
/// (measured: 900x600 → still 900x600 while dragging → 750x600 only on release),
/// so users clearly feel the window is "stuck". Handle press/move/release here and call
/// SetWindowPos directly.
#[cfg(windows)]
struct ResizeState {
    /// Direction being dragged (HTLEFT etc.); 0 means idle.
    code: i32,
    start_cursor: (i32, i32),
    start_rect: Rect,
}

#[cfg(windows)]
thread_local! {
    static RESIZE_STATE: std::cell::RefCell<ResizeState> = const {
        std::cell::RefCell::new(ResizeState {
            code: 0,
            start_cursor: (0, 0),
            start_rect: Rect { left: 0, top: 0, right: 0, bottom: 0 },
        })
    };
}

#[cfg(windows)]
const SUBCLASS_ID: usize = 0x5A17;

// Relayout callback on window size change (registered by main; internally calls relayout).
// WM_SIZE is still delivered during the system modal sizing loop; relayouting here makes
// WebViews follow in real time.
#[cfg(windows)]
thread_local! {
    static RELAYOUT_HOOK: std::cell::RefCell<Option<std::rc::Rc<dyn Fn()>>> =
        const { std::cell::RefCell::new(None) };
}

/// Drive one drag-resize ourselves (independent of the system modal loop).
///
/// Why not the system loop: measured, it does not update the window rectangle during the drag
/// (applies only on release),
/// and synthetic/programmatic mouse input cannot drive it. Poll the cursor here and call
/// `SetWindowPos` while dragging.
///
/// `direction` values: left / right / top / bottom / top-left / top-right /
/// bottom-left / bottom-right.
pub fn begin_manual_resize(window: &tao::window::Window, direction: &str) {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetCursorPos, SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos,
        };

        let left = direction.contains("left");
        let right = direction.contains("right");
        let top = direction.contains("top");
        let bottom = direction.contains("bottom");
        if !(left || right || top || bottom) {
            return;
        }

        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        let mut start = Rect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let mut cursor = windows_sys::Win32::Foundation::POINT { x: 0, y: 0 };
        unsafe {
            if window_rect(hwnd, &mut start) == 0 || GetCursorPos(&mut cursor) == 0 {
                return;
            }
        }
        let (sx, sy) = (cursor.x, cursor.y);

        // Poll until the left button is released; compute the new rectangle from cursor delta
        // and apply immediately.
        loop {
            let down = unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } as u16 & 0x8000 != 0;
            if !down {
                break;
            }
            let mut now = windows_sys::Win32::Foundation::POINT { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut now) } == 0 {
                break;
            }
            let dx = now.x - sx;
            let dy = now.y - sy;
            let mut rect = Rect {
                left: start.left,
                top: start.top,
                right: start.right,
                bottom: start.bottom,
            };
            if left {
                rect.left += dx;
            }
            if right {
                rect.right += dx;
            }
            if top {
                rect.top += dy;
            }
            if bottom {
                rect.bottom += dy;
            }
            if rect.right - rect.left < 480 {
                if left {
                    rect.left = rect.right - 480;
                } else {
                    rect.right = rect.left + 480;
                }
            }
            if rect.bottom - rect.top < 320 {
                if top {
                    rect.top = rect.bottom - 320;
                } else {
                    rect.bottom = rect.top + 320;
                }
            }
            unsafe {
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
    }
    #[cfg(not(windows))]
    let _ = (window, direction);
}

// Resize callback for an edge press (registered by main).
#[cfg(windows)]
thread_local! {
    static RESIZE_HOOK: std::cell::RefCell<Option<std::rc::Rc<dyn Fn(i32)>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(windows)]
pub fn set_resize_hook(hook: std::rc::Rc<dyn Fn(i32)>) {
    RESIZE_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(hook);
    });
}

/// Register the relayout callback. Caller guarantees: the callback only computes size and calls
/// `set_bounds`, no re-entry.
#[cfg(windows)]
pub fn set_relayout_hook(hook: std::rc::Rc<dyn Fn()>) {
    RELAYOUT_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(hook);
    });
}

#[cfg(windows)]
fn run_relayout_hook() {
    // Take it out before calling: the callback may trigger WM_SIZE again, avoiding a borrow
    // conflict.
    let hook = RELAYOUT_HOOK.with(|slot| slot.borrow().clone());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(windows)]
unsafe extern "system" fn subclass_proc(
    hwnd: *mut core::ffi::c_void,
    message: u32,
    wparam: usize,
    lparam: isize,
    _id: usize,
    _data: usize,
) -> isize {
    use windows_sys::Win32::UI::Shell::DefSubclassProc;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HTBOTTOM, HTBOTTOMLEFT, HTBOTTOMRIGHT, HTCLIENT, HTCLOSE, HTLEFT, HTMAXBUTTON, HTMINBUTTON,
        HTRIGHT, HTTOP, HTTOPLEFT, HTTOPRIGHT, MINMAXINFO, WM_GETMINMAXINFO, WM_LBUTTONUP,
        WM_MOUSEACTIVATE, WM_MOUSEMOVE, WM_NCCALCSIZE, WM_NCHITTEST, WM_SIZE,
    };

    // Probe: confirm the subclass procedure really receives messages (max 8, to avoid spam).
    {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        if N.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 8 {
            crate::log(&format!("subclass: msg=0x{message:04X}"));
        }
    }

    match message {
        // wParam = TRUE: shrink the client area by a frame's thickness, then return 0.
        //
        // The system title bar thus disappears (only our row remains), and the client area fills
        // the window;
        // the DWM window border stays undrawn (DWMWA_COLOR_NONE) and does not follow the title
        // bar theme color.
        WM_NCCALCSIZE if wparam == 1 => {
            // Client area fills the whole window: no longer leave 1px for the system as a resize
            // border.
            //
            // Leaving 1px previously let the system handle drag-resize, but in light theme it
            // exposed
            // a very narrow white edge (very visible against the close button's red hover
            // background).
            // Now resizing is driven by page detection + cursor polling (begin_manual_resize),
            // no longer depending on the system border, so return 0 directly here.
            let _ = lparam;
            0
        }
        // The title bar is thus pushed above the screen (looks "too high"). Add back the frame
        // thickness to the maximized size/position.
        WM_GETMINMAXINFO => {
            let info = lparam as *mut MINMAXINFO;
            if !info.is_null() {
                let border = frame_thickness(hwnd);
                (*info).ptMaxSize.x -= border * 2;
                (*info).ptMaxSize.y -= border * 2;
                (*info).ptMaxPosition.x += border;
                (*info).ptMaxPosition.y += border;
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        // Take over drag-resize: record the start point and capture the mouse on press; move
        // changes the window rectangle directly.
        // The outermost 3px belong neither to the WebView nor receive WM_NCHITTEST from the parent
        // (measured: always HTCLIENT),
        // but WM_LBUTTONDOWN is delivered to the parent: start custom resizing here.
        // The outermost pixels belong neither to the WebView nor receive WM_NCHITTEST from the
        // parent,
        // but WM_LBUTTONDOWN reaches here: ask the host to call tao's drag_resize_window,
        // going through the system sizing loop (no mouse capture, avoiding WebView2 stealing
        // capture).
        WM_MOUSEMOVE => {
            let code = RESIZE_STATE.with(|slot| slot.borrow().code);
            if code != 0 {
                crate::log("resize: move 触发");
                let mut point = windows_sys::Win32::Foundation::POINT { x: 0, y: 0 };
                let _ = windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut point);
                let (mut rect, dx, dy) = RESIZE_STATE.with(|slot| {
                    let state = slot.borrow();
                    (
                        Rect {
                            left: state.start_rect.left,
                            top: state.start_rect.top,
                            right: state.start_rect.right,
                            bottom: state.start_rect.bottom,
                        },
                        point.x - state.start_cursor.0,
                        point.y - state.start_cursor.1,
                    )
                });
                let c = code as u32;
                let left = matches!(c, HTLEFT | HTTOPLEFT | HTBOTTOMLEFT);
                let right = matches!(c, HTRIGHT | HTTOPRIGHT | HTBOTTOMRIGHT);
                let top = matches!(c, HTTOP | HTTOPLEFT | HTTOPRIGHT);
                let bottom = matches!(c, HTBOTTOM | HTBOTTOMLEFT | HTBOTTOMRIGHT);
                if left {
                    rect.left += dx;
                }
                if right {
                    rect.right += dx;
                }
                if top {
                    rect.top += dy;
                }
                if bottom {
                    rect.bottom += dy;
                }
                // Minimum size fallback, so it cannot be dragged to zero width and never
                // recover.
                if rect.right - rect.left < 480 {
                    if left {
                        rect.left = rect.right - 480
                    } else {
                        rect.right = rect.left + 480
                    }
                }
                if rect.bottom - rect.top < 320 {
                    if top {
                        rect.top = rect.bottom - 320
                    } else {
                        rect.bottom = rect.top + 320
                    }
                }
                use windows_sys::Win32::UI::WindowsAndMessaging::{
                    SWP_NOACTIVATE, SWP_NOZORDER, SetWindowPos,
                };
                unsafe {
                    SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        rect.left,
                        rect.top,
                        rect.right - rect.left,
                        rect.bottom - rect.top,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
                return 0;
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        WM_LBUTTONUP => {
            let code = RESIZE_STATE.with(|slot| slot.borrow().code);
            if code != 0 {
                RESIZE_STATE.with(|slot| slot.borrow_mut().code = 0);
                use windows_sys::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
                let _ = ReleaseCapture();
                return 0;
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        // Relayout WebViews in real time on resize/maximize: the event loop is blocked in the
        // modal sizing loop,
        // so only here can the new size be handed to the WebView; otherwise it appears as
        // "does not move while dragging, changes only on release".
        WM_SIZE => {
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            run_relayout_hook();
            result
        }
        // For a borderless window in the "inactive" state, the first click is consumed by the
        // system to activate the window,
        // showing as "click does nothing, second click works". Returning MA_ACTIVATE makes the
        // first click take effect.
        WM_MOUSEACTIVATE => {
            use windows_sys::Win32::UI::WindowsAndMessaging::MA_ACTIVATE;
            MA_ACTIVATE as isize
        }
        WM_NCHITTEST => {
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            let x = (lparam & 0xffff) as i16 as i32;
            let y = ((lparam >> 16) & 0xffff) as i16 as i32;
            let mut rect = Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            if window_rect(hwnd, &mut rect) == 0 {
                return result;
            }

            // **Check the outermost ring first**: the window button hot zone extends to the right
            // edge; without checking corners first,
            // the top-right corner would be swallowed by HTCLOSE and could never drag-resize
            // (measured).
            let edge = RESIZE_BORDER;
            let near_left0 = x - rect.left < edge;
            let near_right0 = rect.right - x < edge;
            let near_top0 = y - rect.top < edge;
            let near_bottom0 = rect.bottom - y < edge;
            if near_left0 || near_right0 || near_top0 || near_bottom0 {
                let vertical = if y - rect.top < edge {
                    HTTOP
                } else if rect.bottom - y < edge {
                    HTBOTTOM
                } else {
                    HTCLIENT
                };
                let horizontal = if x - rect.left < edge {
                    HTLEFT
                } else if rect.right - x < edge {
                    HTRIGHT
                } else {
                    HTCLIENT
                };
                let corner = match (vertical, horizontal) {
                    (HTTOP, HTLEFT) => HTTOPLEFT,
                    (HTTOP, HTRIGHT) => HTTOPRIGHT,
                    (HTBOTTOM, HTLEFT) => HTBOTTOMLEFT,
                    (HTBOTTOM, HTRIGHT) => HTBOTTOMRIGHT,
                    (HTTOP, _) => HTTOP,
                    (HTBOTTOM, _) => HTBOTTOM,
                    (_, HTLEFT) => HTLEFT,
                    (_, HTRIGHT) => HTRIGHT,
                    _ => HTCLIENT,
                };
                if corner != HTCLIENT {
                    crate::log(&format!("resize: hittest corner={corner}"));
                    return corner as isize;
                }
            }

            // Three window buttons: exactly the regions drawn in HTML (46 logical px wide, title
            // bar tall).
            // After returning HTMINBUTTON / HTMAXBUTTON / HTCLOSE, clicks, double-clicks, and
            // **Snap Layouts**
            // hover flyouts are all handled by the system — capabilities self-drawn buttons cannot
            // get.
            let scale = dpi_scale(hwnd);
            let bar_height = (crate::bar_height() * scale).round() as i32;
            let button_width = (BUTTON_WIDTH_LOGICAL * scale).round() as i32;
            let top = rect.top;
            if y >= top && y < top + bar_height {
                let from_right = rect.right - x;
                if from_right >= 0 && from_right < button_width {
                    return HTCLOSE as isize;
                }
                if from_right >= button_width && from_right < button_width * 2 {
                    return HTMAXBUTTON as isize;
                }
                if from_right >= button_width * 2 && from_right < button_width * 3 {
                    return HTMINBUTTON as isize;
                }
            }

            if result != HTCLIENT as isize {
                return result;
            }
            // With the non-client area removed, the default implementation no longer recognizes
            // edges; check corners here ourselves.
            let near_left = x - rect.left < RESIZE_BORDER;
            let near_right = rect.right - x < RESIZE_BORDER;
            let near_top = y - rect.top < RESIZE_BORDER;
            let near_bottom = rect.bottom - y < RESIZE_BORDER;
            match (near_left, near_right, near_top, near_bottom) {
                (true, _, true, _) => HTTOPLEFT as isize,
                (_, true, true, _) => HTTOPRIGHT as isize,
                (true, _, _, true) => HTBOTTOMLEFT as isize,
                (_, true, _, true) => HTBOTTOMRIGHT as isize,
                (true, _, _, _) => HTLEFT as isize,
                (_, true, _, _) => HTRIGHT as isize,
                (_, _, true, _) => HTTOP as isize,
                (_, _, _, true) => HTBOTTOM as isize,
                _ => result,
            }
        }
        _ => DefSubclassProc(hwnd, message, wparam, lparam),
    }
}

#[cfg(windows)]
#[repr(C)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[cfg(windows)]
unsafe fn window_rect(hwnd: *mut core::ffi::c_void, rect: &mut Rect) -> i32 {
    windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect(
        hwnd,
        rect as *mut Rect as *mut windows_sys::Win32::Foundation::RECT,
    )
}

/// Set the window background brush to the title bar color.
///
/// The client area is inset by a frame via `WM_NCCALCSIZE`, and that ring is filled by the
/// background brush — if hardcoded dark,
/// switching to light theme would show a black edge around the window (measured). So update it
/// on theme changes too.
pub fn set_background(window: &tao::window::Window, rgb: &str) {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::Graphics::Gdi::CreateSolidBrush;
        use windows_sys::Win32::Graphics::Gdi::InvalidateRect;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GCLP_HBRBACKGROUND, SetClassLongPtrW};

        let Some((r, g, b)) = parse_rgb(rgb) else {
            return;
        };
        // COLORREF is 0x00BBGGRR.
        let color: u32 = (u32::from(b) << 16) | (u32::from(g) << 8) | u32::from(r);
        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        unsafe {
            let brush = CreateSolidBrush(color);
            SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, brush as isize);
            InvalidateRect(hwnd, std::ptr::null(), 1);
        }
    }
    #[cfg(not(windows))]
    let _ = (window, rgb);
}


/// Parse `#rrggbb` or `rgb(r,g,b)`.
#[cfg(windows)]
fn parse_rgb(text: &str) -> Option<(u8, u8, u8)> {
    let t = text.trim();
    if let Some(hex) = t.strip_prefix('#') {
        if hex.len() >= 6 {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            return Some((r, g, b));
        }
        return None;
    }
    let inner = t.strip_prefix("rgb(")?.strip_suffix(')')?;
    let mut parts = inner.split(',').map(|p| p.trim().parse::<u8>());
    Some((
        parts.next()?.ok()?,
        parts.next()?.ok()?,
        parts.next()?.ok()?,
    ))
}

/// Toggle the dark border at runtime (called when the DSH theme changes).
pub fn set_dark(window: &tao::window::Window, dark: bool) {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::Graphics::Dwm::{
            DWMWA_USE_IMMERSIVE_DARK_MODE, DwmSetWindowAttribute,
        };

        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        let flag: i32 = i32::from(dark);
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                &flag as *const i32 as *const core::ffi::c_void,
                core::mem::size_of::<i32>() as u32,
            );
        }
    }
    #[cfg(not(windows))]
    let _ = (window, dark);
}

/// Make closing go through native WM_CLOSE → tao CloseRequested → exit (the same path as the
/// system menu / Alt+F4 / taskbar close).
/// When the title bar renderer is hung the HTML button no longer responds, but these native
/// close entries still work.
pub fn post_close(window: &tao::window::Window) {
    use tao::platform::windows::WindowExtWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
    let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
    unsafe {
        let _ = PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }
}
