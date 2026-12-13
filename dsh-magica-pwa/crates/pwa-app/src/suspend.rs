//! 后台标签的挂起与唤醒（内存方案 B）。
//!
//! WebView2 提供 `ICoreWebView2_3::TrySuspend`：真正挂起的 WebView 会释放渲染进
//! 程里的大部分内存（实测能从 150–290 MB 掉到几十 MB），切回来时 `Resume` 再恢复。
//! 这比销毁重建优雅得多——重建会丢滚动位置、丢输入框内容，还要等整页重载。
//!
//! 约束（微软文档 + 实测）：
//! - 只有**不可见**的 WebView 才能挂起，可见的会返回 `E_INVALIDARG`；
//! - `TrySuspend` 是异步的，结果通过 `TrySuspendCompletedHandler` 回调给出，
//!   回调回来之前再次调用可能拿到 `E_PENDING`，所以这里用原子标志去重；
//! - `Resume` 是同步的，切回前台时立刻调用。

#[cfg(windows)]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};

    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;
    use wry::{WebView, WebViewExtWindows};

    /// 挂起：调用后 WebView 进入挂起流程，内存回收由 WebView2 自己完成。
    ///
    /// 返回 `false` 表示这次没发起（已经在挂起中、或者接口不可用），调用方据此决定
    /// 是否要重试；返回 `true` 只代表请求已提交，不代表已挂起。
    pub fn suspend(view: &WebView, busy: &AtomicBool) -> bool {
        if busy.swap(true, Ordering::SeqCst) {
            return false;
        }
        let core = view.webview();
        let Ok(core3) = core.cast::<ICoreWebView2_3>() else {
            busy.store(false, Ordering::SeqCst);
            return false;
        };
        let flag = busy as *const AtomicBool;
        let handler = TrySuspendCompletedHandler::create(Box::new(move |_hr, _suspended| {
            // 回调可能在任意线程：只复位标志，不做 UI 操作。
            unsafe { (*flag).store(false, Ordering::SeqCst) };
            Ok(())
        }));
        let submitted = unsafe { core3.TrySuspend(&handler) }.is_ok();
        if !submitted {
            busy.store(false, Ordering::SeqCst);
        }
        submitted
    }

    /// 唤醒：同步生效，失败说明这个 WebView 本来就没挂起。
    pub fn resume(view: &WebView, busy: &AtomicBool) -> bool {
        let core = view.webview();
        let Ok(core3) = core.cast::<ICoreWebView2_3>() else {
            return false;
        };
        let ok = unsafe { core3.Resume() }.is_ok();
        if ok {
            busy.store(false, Ordering::SeqCst);
        }
        ok
    }
}

#[cfg(not(windows))]
mod imp {
    use std::sync::atomic::AtomicBool;

    use wry::{WebView, WebViewExtWindows};

    pub fn suspend(_view: &WebView, _busy: &AtomicBool) -> bool {
        false
    }

    pub fn resume(_view: &WebView, _busy: &AtomicBool) -> bool {
        false
    }
}

pub use imp::{resume, suspend};
