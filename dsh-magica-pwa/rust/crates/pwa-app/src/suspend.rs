//! Suspending and waking background tabs (memory approach B).
//!
//! WebView2 provides `ICoreWebView2_3::TrySuspend`: a truly suspended WebView releases most of
//! the renderer process's memory (measured: 150–290 MB down to tens of MB), and `Resume`
//! restores it when switching back. This is much cleaner than destroy-and-recreate, which
//! loses scroll position and input contents and requires a full page reload.
//!
//! Constraints (Microsoft docs + measurements):
//! - Only **invisible** WebViews can be suspended; a visible one returns `E_INVALIDARG`;
//! - `TrySuspend` is asynchronous; the result arrives via the `TrySuspendCompletedHandler` callback;
//! - `Resume` is synchronous and is called immediately when switching back to the foreground;
//! - The callback runs on an arbitrary thread, so state uses `Arc<AtomicBool>` (Tab moves between
//!   Vec and the reuse pool, where a raw pointer would dangle; measurements showed a ghost state
//!   of "WebView suspended but flag false").

#[cfg(windows)]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;
    use wry::{WebView, WebViewExtWindows};

    /// Suspend: after the call the WebView enters the suspend flow, and WebView2 reclaims memory itself.
    ///
    /// Meaning of `busy`: `true` = suspend request in flight or already suspended; `false` = active.
    /// Returning `false` means no request was started this time (already suspending, or the interface is unavailable).
    pub fn suspend(view: &WebView, busy: &Arc<AtomicBool>) -> bool {
        if busy.swap(true, Ordering::SeqCst) {
            return false;
        }
        let core = view.webview();
        let Ok(core3) = core.cast::<ICoreWebView2_3>() else {
            busy.store(false, Ordering::SeqCst);
            return false;
        };
        let flag = Arc::clone(busy);
        let handler = TrySuspendCompletedHandler::create(Box::new(move |result, suspended| {
            // Keep true only after actually entering the suspended state (until Resume succeeds);
            // on failure / not suspended, reset so a retry is possible.
            flag.store(result.is_ok() && suspended, Ordering::SeqCst);
            Ok(())
        }));
        let submitted = unsafe { core3.TrySuspend(&handler) }.is_ok();
        if !submitted {
            busy.store(false, Ordering::SeqCst);
        }
        submitted
    }

    /// Resume: takes effect synchronously. Failure means this WebView was not suspended
    /// (or is still suspending). Clear the flag only on success; on failure keep it so a
    /// later activation/timer policy can retry.
    pub fn resume(view: &WebView, busy: &Arc<AtomicBool>) -> bool {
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
    use std::sync::Arc;

    use wry::{WebView, WebViewExtWindows};

    pub fn suspend(_view: &WebView, _busy: &Arc<AtomicBool>) -> bool {
        false
    }

    pub fn resume(_view: &WebView, _busy: &Arc<AtomicBool>) -> bool {
        false
    }
}

pub use imp::{resume, suspend};
