// //! 窗口几何：子 WebView 查找、可见区域、relayout、逻辑尺寸换算。
// 本文件由 main.rs 拆分而来（纯搬移）；共享类型/常量/静态状态仍在 crate 根。
use crate::*;

/// 找「高度小于阈值」的子 WebView（标题栏那一条）。
///
/// 标签 WebView 是整块客户区高度，标题栏只有 32px（菜单展开时会到 ~145），
/// 用高度区分即可，不必依赖创建顺序。
#[cfg(windows)]
/// 找标题栏的 WebView：所有 WRY_WEBVIEW 子窗口里**最矮**的那个。
///
/// 不依赖 DPI 或魔法阈值：32 逻辑像素在 200% 缩放下是 64 物理像素，旧实现用
/// 「高度 ≤ 60」过滤，在 200% 缩放下一个都匹配不到，于是返回 60 这个哨兵值，
/// raise_child 静默失败 → 增高出来的菜单/tooltip 被标签 WebView 盖住。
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

/// 窗口里**真正可见**的客户区（物理像素，相对客户区左上角）：(x, y, w, h)。
///
/// 最大化时无边框窗口会向工作区外扩一圈（各边约 8px，具体随 DWM/DPI 变）。
/// 直接按客户区铺 WebView 会让底部落到任务栏下面，用「8px 魔法数 + scale」补偿在不同
/// 机器/DPI 下都不稳。这里直接取「客户区屏幕矩形 ∩ 监视器工作区」，与 DWM 外扩多少无关，
/// 也不受 DPI 缩放、任务栏方位（底/左/右/自动隐藏）影响。非最大化时就是整块客户区。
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
    // 最小化时 Windows 会发一个极小的客户区尺寸；不能把 WebView 跟着缩小 ——
    // Chrome 最小化时也不重排内容；否则恢复时要把一批 WebView（含挂起的）同步放大，
    // 渲染器/合成器容易卡死。最小化期间保持原尺寸，恢复时尺寸不变、无需重排。
    let minimized = state.borrow().window.is_minimized();
    if minimized {
        return;
    }

    // 最大化/还原切换时同步给页面：最大化后四边不该出现拉伸光标。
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
    // 实际可见区域（物理像素，相对客户区原点）：最大化时 = 客户区 ∩ 监视器工作区。
    let (vx, vy, vw, vh) = visible_area(&shell.window);
    // 布局全部用**物理像素**：标题栏物理底边由页面按 devicePixelRatio 量好上报（bar_phys），
    // 标签 WebView 的顶边 == 这个物理值。纵使 CSS px / 窗口逻辑 px / 物理 px 比例不一致，
    // 标题栏也不会被裁，也不会多出一段透明区域盖住页面、抢走点击。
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
    // 宽度多给 2px：WebView 子窗口与可见区差 1px 时那 1px 会露出窗口背景（浅色就是白边）。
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
    // 标签 WebView 比标题栏晚创建，z 序天然更高；取整差 1px 就可能压住标题栏的下边线。
    // 每次布局都把标题栏提回最前，页面永远盖不住它。
    native_frame::raise_child(shell.chrome_hwnd);
}

pub(crate) fn logical_size(size: PhysicalSize<u32>, scale: f64) -> (f64, f64) {
    let safe_scale = if scale > 0.0 { scale } else { 1.0 };
    (
        size.width as f64 / safe_scale,
        size.height as f64 / safe_scale,
    )
}
