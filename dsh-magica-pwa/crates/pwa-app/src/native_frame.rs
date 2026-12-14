//! 原生窗口边框：让系统画那三个窗口按钮，同时保住边缘拖拽缩放。
//!
//! 关键手法是 **`WM_NCCALCSIZE` 返回 0**：保留 `WS_CAPTION | WS_THICKFRAME`
//! （按钮归 DWM 画、Snap Layouts 可用），但让客户区等于整个窗口矩形。
//!
//! 为什么不用 `DwmExtendFrameIntoClientArea`：它会**推偏客户区原点**（实测标签内容顶到
//! y=0、标题栏被盖住）。`WM_NCCALCSIZE` 不改变坐标，WebView 的布局不用做任何补偿。
//!
//! 代价是要自己实现边缘命中测试（`WM_NCHITTEST`）：非客户区被抹掉后，
//! 默认实现不再返回 `HTLEFT/HTRIGHT/...`，拖不起来。

/// 边缘可拖拽的厚度（逻辑像素）。
#[cfg(windows)]
const RESIZE_BORDER: i32 = 6;

/// 标题栏高度（逻辑像素），与 chrome.html 的 32px 一致。
#[cfg(windows)]
const BAR_HEIGHT_LOGICAL: f64 = 32.0;
/// 单个窗口按钮宽度（逻辑像素），与 chrome.html 的 46px 一致。
#[cfg(windows)]
const BUTTON_WIDTH_LOGICAL: f64 = 46.0;

/// 非客户区边框厚度（`SM_CXSIZEFRAME` + `SM_CXPADDEDBORDER`），按 DPI 计算。
#[cfg(windows)]
unsafe fn frame_thickness(hwnd: *mut core::ffi::c_void) -> i32 {
    use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SM_CXPADDEDBORDER, SM_CXSIZEFRAME};

    // **不能**用 AdjustWindowRectExForDpi：我们的样式含 WS_CAPTION，
    // 它会把标题栏高度（约 31px）一起算成"边框"，客户区因此被多缩一条，
    // 看起来就是"两个标题栏"（实测踩过）。这里只取真正的边框厚度。
    let dpi = GetDpiForWindow(hwnd);
    let frame = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) as i32;
    let padded = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi) as i32;
    (frame + padded).max(1)
}
/// 窗口 DPI 相对 96 的缩放比（高 DPI 下按钮热区要按比例放大）。
#[cfg(windows)]
unsafe fn dpi_scale(hwnd: *mut core::ffi::c_void) -> f64 {
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    let dpi = GetDpiForWindow(hwnd);
    if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 }
}

/// 给无边框窗口补上可拖拽的边缘。
///
/// 无边框（`decorations(false)`）会把 `WS_THICKFRAME` 一起去掉，于是窗口没法拖边缘改大小。
/// 把这一位加回去，Windows 就会重新提供八向缩放、阴影与贴边——但**不会**画出标题栏
/// （没有 `WS_CAPTION`），所以仍然只有我们那一行。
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
        // 给窗口一个不透明的背景刷：DWM 那圈 frame margin 否则会透出桌面（看起来就是白边）。
        use windows_sys::Win32::Graphics::Gdi::CreateSolidBrush;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GCLP_HBRBACKGROUND, SetClassLongPtrW};
        let brush = CreateSolidBrush(0x001D1816);
        SetClassLongPtrW(hwnd, GCLP_HBRBACKGROUND, brush as isize);

        let style = SetWindowLongW(hwnd, GWL_STYLE, 0);
        // **不加 WS_THICKFRAME**：它会让 DWM 给窗口画一圈 1px 边框（浅色主题下是白线）。
        // 拖拽缩放已经改由页面判定 + 自己轮询光标（begin_manual_resize），不需要这个样式。
        // tao 建窗时带了 WS_THICKFRAME，必须**显式清掉**：它会带来 DWM 的 1px 边框。
        let wanted =
            (style & !(WS_THICKFRAME as i32)) | (WS_MINIMIZEBOX as i32) | (WS_MAXIMIZEBOX as i32);
        SetWindowLongW(hwnd, GWL_STYLE, wanted);
        // FRAMECHANGED：让系统立刻按新样式重算边框，否则要等下一次移动/缩放才生效。
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
        );

        // 手动加 WS_THICKFRAME 会把 DWM 的圆角关掉，并且露出 1px 的 sizing 边框：
        // ① 圆角：DWMWCP_ROUND 让 Win11 重新按系统圆角裁切
        // ② 边框：DWMWA_COLOR_NONE 把那条线设为不画（缩放热区仍然有效，只是不画线）
        use windows_sys::Win32::Graphics::Dwm::{
            DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
            DwmSetWindowAttribute,
        };
        let corner: i32 = DWMWCP_ROUND;
        unsafe {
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
        }
        crate::log(&format!(
            "native_frame: 边缘缩放已开启（style 0x{style:X} -> 0x{wanted:X}）"
        ));
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// 给窗口装上原生边框策略。失败时静默：这只是外观/交互增强，不能让壳起不来。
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
        // 用 SetWindowSubclass 而不是替换 WNDPROC：它按链式组合，不会和 tao 自己的
        // 窗口过程互相覆盖（换成 SetWindowLongPtrW 时实测一次都收不到消息）。
        let ok = SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0);
        if ok == 0 {
            crate::log("native_frame: 子类化失败，退回默认边框行为");
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// 把子窗口提到同层最前（z-order 顶部）。
///
/// 用途：标签 WebView 是在标题栏之后创建的，天然压在标题栏上方；标题栏为了画下拉菜单
/// 临时增高后，菜单就被内容盖住 —— 增高时把它抬到最前，关闭时不必还原（同层顺序无副作用）。
#[cfg(windows)]
/// 把子窗口提到同层最前。返回是否成功（失败会打印日志，不再静默）。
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

/// 客户区真实尺寸（物理像素）。
///
/// **不要用 `window.inner_size()`**：它在拖拽/最大化过程中会返回陈旧值（实测窗口已是
/// 1296×829，它仍报 1280×820），按它布局会在右边留一条空白。
#[cfg(windows)]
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

/// 自己实现的拖拽缩放状态。
///
/// 为什么不用系统的模态 sizing 循环：拖边缘时窗口尺寸在**松手前完全不变**
/// （实测 900x600 → 拖动中仍 900x600 → 松手才变 750x600），
/// 用户能明显感到"拖不动"。这里接管按下/移动/松开，直接 SetWindowPos。
#[cfg(windows)]
struct ResizeState {
    /// 正在拖的方向（HTLEFT 等），0 表示空闲。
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
fn is_resize_code(code: i32) -> bool {
    // 10..17 就是 HTLEFT/HTRIGHT/HTTOP/HTBOTTOM 与四个角（这里用数字避免常量未导入的问题）。
    (10..=17).contains(&code)
}

#[cfg(windows)]
const SUBCLASS_ID: usize = 0x5A17;

/// 窗口尺寸变化时的重排回调（由 main 注册，内部就是调 relayout）。
///
/// 为什么需要它：拖边缘缩放时 Windows 会进入**模态 sizing 循环**，把事件循环挡住，
/// tao 的 `Resized` 事件要等松手才送达 —— 那之前 WebView 一直停在旧尺寸，
/// 看上去就是「窗口不动、松手才跳」。`WM_SIZE` 在模态循环里照样送达，
/// 在这里直接重排就能实时跟随。
#[cfg(windows)]
thread_local! {
    static RELAYOUT_HOOK: std::cell::RefCell<Option<std::rc::Rc<dyn Fn()>>> =
        const { std::cell::RefCell::new(None) };
}

/// 自己驱动一次拖拽缩放（不依赖系统模态循环）。
///
/// 为什么不用系统循环：实测它在拖拽过程中不更新窗口矩形（松手才应用），
/// 且合成/程序化鼠标输入无法驱动它。这里直接轮询光标位置，边拖边 `SetWindowPos`。
///
/// `direction` 取值：left / right / top / bottom / top-left / top-right /
/// bottom-left / bottom-right。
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
            if GetWindowRect(hwnd, &mut start) == 0 || GetCursorPos(&mut cursor) == 0 {
                return;
            }
        }
        let (sx, sy) = (cursor.x, cursor.y);

        // 轮询到左键松开为止；每次按光标位移算出新矩形并立即应用。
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

/// 边缘按下时的缩放回调（由 main 注册，内部调 tao 的 `drag_resize_window`）。
///
/// 参数是 HT* 方向码（10=左 11=右 12=上 13=左上 14=右上 15=下 16=左下 17=右下）。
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

#[cfg(windows)]
fn run_resize_hook(code: i32) {
    let hook = RESIZE_HOOK.with(|slot| slot.borrow().clone());
    if let Some(hook) = hook {
        hook(code);
    }
}

/// 注册重排回调。调用方保证：回调里只做尺寸计算与 `set_bounds`，不重入。
#[cfg(windows)]
pub fn set_relayout_hook(hook: std::rc::Rc<dyn Fn()>) {
    RELAYOUT_HOOK.with(|slot| {
        *slot.borrow_mut() = Some(hook);
    });
}

#[cfg(windows)]
fn run_relayout_hook() {
    // 先取出再调用：回调内部可能再次触发 WM_SIZE，避免借用冲突。
    let hook = RELAYOUT_HOOK.with(|slot| slot.borrow().clone());
    if let Some(hook) = hook {
        hook();
    }
}

#[cfg(windows)]
type SubclassProc =
    unsafe extern "system" fn(*mut core::ffi::c_void, u32, usize, isize, usize, usize) -> isize;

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
        HTRIGHT, HTTOP, HTTOPLEFT, HTTOPRIGHT, MINMAXINFO, NCCALCSIZE_PARAMS, WM_GETMINMAXINFO,
        WM_NCCALCSIZE, WM_NCHITTEST, WM_SIZE,
    };

    // 探针：确认子类过程真的在收消息（最多 8 条，避免刷屏）。
    {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        if N.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < 8 {
            crate::log(&format!("subclass: msg=0x{message:04X}"));
        }
    }
    match message {
        // wParam = TRUE：把客户区收缩掉一圈边框厚度再返回 0。
        //
        // 系统标题栏因此消失（只剩我们那一行），但那圈 frame margin 交给 DWM 画
        // （颜色由 DWMWA_BORDER_COLOR 控制、跟随主题），内容不再压到窗口最外沿 ——
        // 之前"透出桌面形成白边"就是因为内容铺到边、而最外 1~2px 没有东西覆盖。
        WM_NCCALCSIZE if wparam == 1 => {
            // 客户区铺满整个窗口：不再留那 1px 给系统当缩放边框。
            //
            // 之前留 1px 是为了让系统自己处理拖拽缩放，但会在浅色主题下露出
            // 一条很窄的白边（关闭按钮 hover 的红底一衬托就很明显）。
            // 现在缩放改由页面判定 + 自己轮询光标驱动（begin_manual_resize），
            // 不再依赖系统边框，所以这里直接返回 0。
            let _ = lparam;
            0
        }
        // 标题栏因此被顶出屏幕（看起来"偏上"）。把最大化尺寸/位置按边框厚度补回来。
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
        // 自己接管拖拽缩放：按下记录起点并捕获鼠标，移动时直接改窗口矩形。
        // 边缘那 3px 既不属于 WebView、父窗口又收不到 WM_NCHITTEST（实测恒为 HTCLIENT），
        // 但 WM_LBUTTONDOWN 会送到父窗口：在这里启动自定义缩放。
        // 边缘那几像素既不属于 WebView、父窗口又收不到 WM_NCHITTEST，
        // 但 WM_LBUTTONDOWN 会到这里：直接请宿主调 tao 的 drag_resize_window，
        // 走系统 sizing 循环（不依赖鼠标捕获，避免 WebView2 抢 capture）。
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
                // 最小尺寸兜底，避免拖成 0 宽后再也拉不回来。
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
        // 缩放/最大化时实时重排 WebView：模态 sizing 循环里事件循环被挡住，
        // 只有这里能把新尺寸立刻交给 WebView，否则表现为「拖动时不动、松手才变」。
        WM_SIZE => {
            let result = DefSubclassProc(hwnd, message, wparam, lparam);
            run_relayout_hook();
            result
        }
        // 无边框窗口在「非激活」状态下，第一次点击会被系统用来激活窗口而丢掉，
        // 表现就是「点了没反应，再点才行」。返回 MA_ACTIVATE 让首击直接生效。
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
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return result;
            }

            // **先判最外圈**：窗口按钮热区一直铺到右边缘，若不先判边角，
            // 右上角会被 HTCLOSE 吃掉，右上角就永远拖不动（实测）。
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

            // 三个窗口按钮：区域与 HTML 里画的完全一致（46 逻辑像素宽、标题栏高）。
            // 返回 HTMINBUTTON / HTMAXBUTTON / HTCLOSE 之后，点击、双击、以及 **Snap Layouts**
            // 的悬停弹窗全部由系统负责 —— 这是自绘按钮拿不到的能力。
            let scale = dpi_scale(hwnd);
            let bar_height = (BAR_HEIGHT_LOGICAL * scale).round() as i32;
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
            // 非客户区被抹掉后默认实现不再认边框，这里自己判边角。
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
static OLD_PROC: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

#[cfg(windows)]
type WndProc = unsafe extern "system" fn(*mut core::ffi::c_void, u32, usize, isize) -> isize;

#[cfg(windows)]
#[cfg(windows)]
#[repr(C)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[cfg(windows)]
unsafe fn GetWindowRect(hwnd: *mut core::ffi::c_void, rect: &mut Rect) -> i32 {
    windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect(
        hwnd,
        rect as *mut Rect as *mut windows_sys::Win32::Foundation::RECT,
    )
}

/// 把窗口背景刷设成标题栏同色。
///
/// 客户区被 `WM_NCCALCSIZE` 内缩了一圈边框，那圈由背景刷填充 —— 写死深色的话，
/// 切到浅色主题就会在窗口四周露出一条黑边（实测）。所以主题变化时一起更新。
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
        // COLORREF 是 0x00BBGGRR。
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

/// 把窗口那 1px 边框设成和标题栏同色：`DWMWA_COLOR_NONE` 在部分 Win11 版本上不生效，
/// 而调成背景色在任何版本上都能"看不见"。
///
/// @param rgb - 形如 `#16181d`（也接受 `rgb(...)`，解析失败就跳过）。
pub fn set_border_color(window: &tao::window::Window, rgb: &str) {
    #[cfg(windows)]
    {
        use tao::platform::windows::WindowExtWindows;
        use windows_sys::Win32::Graphics::Dwm::{DWMWA_BORDER_COLOR, DwmSetWindowAttribute};

        let Some((r, g, b)) = parse_rgb(rgb) else {
            return;
        };
        // COLORREF 是 0x00BBGGRR。
        let color: u32 = (u32::from(b) << 16) | (u32::from(g) << 8) | u32::from(r);
        let hwnd = window.hwnd() as isize as *mut core::ffi::c_void;
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR as u32,
                &color as *const u32 as *const core::ffi::c_void,
                core::mem::size_of::<u32>() as u32,
            );
        }
    }
    #[cfg(not(windows))]
    let _ = (window, rgb);
}

/// 解析 `#rrggbb` 或 `rgb(r,g,b)`。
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

/// 运行时切换深色边框（DSH 主题变化时调用）。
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
