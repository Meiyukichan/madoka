//! WebView2 的生命周期与内存策略。
//!
//! 一个标签一个 WebView；**决定内存的不是壳，而是同时活着几个渲染进程**
//! （实测：单个 dsh web 渲染进程 private ≈ 172 MB）。
//! 所以这里把「什么时候降档、什么时候挂起、什么时候直接销毁」收成一处策略，
//! 由 app 层在标签切换时调用，而不是散落在各处。

#![allow(clippy::missing_errors_doc)]

/// 一个 WebView 当前该处于什么状态。
///
/// 顺序是有讲究的：`Hidden` → `Low` → `Suspended` 逐级加深，恢复时反向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SuspendPolicy {
    /// 前台可见：正常内存档位。
    Active,
    /// 刚切走（还在 LRU 窗口内）：只降档，不挂起——切回来要瞬时。
    Hidden,
    /// 空闲较久：`MemoryUsageLevel::Low` + `TrySuspend`，渲染进程被回收。
    Suspended,
    /// 超出驻留上限或空闲过久：直接销毁 WebView，回来时按 URL 重建。
    Unloaded,
}

impl SuspendPolicy {
    /// 是否还需要保留 WebView 实例。
    #[must_use]
    pub const fn keeps_webview(self) -> bool {
        !matches!(self, Self::Unloaded)
    }

    /// 是否需要调用 `TrySuspend`。
    #[must_use]
    pub const fn wants_suspend(self) -> bool {
        matches!(self, Self::Suspended)
    }

    /// 是否该用 `MemoryUsageLevel::Low`。
    #[must_use]
    pub const fn wants_low_memory(self) -> bool {
        matches!(self, Self::Hidden | Self::Suspended)
    }

    /// 按「是否可见 + 空闲时长 + 当前驻留数」推导策略。
    ///
    /// @param visible - 是否是当前激活标签。
    /// @param idle_ms - 距上次激活的毫秒数。
    /// @param live_count - 当前驻留的 WebView 数（含自己）。
    /// @param max_live - 允许驻留的上限。
    #[must_use]
    pub fn decide(visible: bool, idle_ms: u64, live_count: usize, max_live: usize) -> Self {
        if visible {
            return Self::Active;
        }
        // 超过驻留上限时，最久未用的直接卸载（调用方按 idle_ms 从大到小排序后逐条调用）。
        if live_count > max_live {
            return Self::Unloaded;
        }
        if idle_ms >= IDLE_UNLOAD_MS {
            Self::Unloaded
        } else if idle_ms >= IDLE_SUSPEND_MS {
            Self::Suspended
        } else {
            Self::Hidden
        }
    }
}

/// 切走后多久降档到 `Low` + 挂起。
pub const IDLE_SUSPEND_MS: u64 = 30_000;
/// 切走后多久直接销毁 WebView。
pub const IDLE_UNLOAD_MS: u64 = 10 * 60_000;
/// 默认驻留上限。
pub const DEFAULT_MAX_LIVE: usize = 4;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 可见永远是最优先档() {
        assert_eq!(SuspendPolicy::decide(true, 0, 99, 4), SuspendPolicy::Active);
        assert_eq!(
            SuspendPolicy::decide(true, u64::MAX, 99, 4),
            SuspendPolicy::Active
        );
    }

    #[test]
    fn 刚切走不挂起_保证切回来瞬时() {
        assert_eq!(
            SuspendPolicy::decide(false, 1_000, 2, 4),
            SuspendPolicy::Hidden
        );
        assert!(!SuspendPolicy::Hidden.wants_suspend());
        assert!(SuspendPolicy::Hidden.wants_low_memory());
    }

    #[test]
    fn 空闲够久才挂起() {
        assert_eq!(
            SuspendPolicy::decide(false, IDLE_SUSPEND_MS, 2, 4),
            SuspendPolicy::Suspended
        );
        assert!(SuspendPolicy::Suspended.wants_suspend());
    }

    #[test]
    fn 空闲过久直接卸载() {
        let p = SuspendPolicy::decide(false, IDLE_UNLOAD_MS, 2, 4);
        assert_eq!(p, SuspendPolicy::Unloaded);
        assert!(!p.keeps_webview());
    }

    #[test]
    fn 超出驻留上限时最久未用的卸载() {
        // 5 个驻留、上限 4：空闲的那个必须卸载，否则策略等于没生效。
        assert_eq!(
            SuspendPolicy::decide(false, 5_000, 5, 4),
            SuspendPolicy::Unloaded
        );
        // 没超上限时它只是 Hidden。
        assert_eq!(
            SuspendPolicy::decide(false, 5_000, 4, 4),
            SuspendPolicy::Hidden
        );
    }

    #[test]
    fn 档位深浅单调_恢复顺序可反推() {
        assert!(SuspendPolicy::Active < SuspendPolicy::Hidden);
        assert!(SuspendPolicy::Hidden < SuspendPolicy::Suspended);
        assert!(SuspendPolicy::Suspended < SuspendPolicy::Unloaded);
    }
}
