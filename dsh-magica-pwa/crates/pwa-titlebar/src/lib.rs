//! 原生标题栏的**几何**：尺寸、布局、命中测试。
//!
//! 这里只算矩形，不碰 GDI/WebView——于是它可以在没有窗口的情况下单测。
//! 绘制（`softbuffer` + `tiny-skia` + `cosmic-text`）在后续模块里接上，
//! 消费的就是本模块算出来的 `Rect`。
//!
//! 尺寸依据：本机实测 Chrome `--app` 标题栏 **31–32px**（像素扫描，96 DPI），
//! 系统 `SM_CYCAPTION = 23`、`SM_CXSIZE = 36`。取 32px。

use pwa_theme::Palette;

/// 标题栏高度（逻辑像素）。
pub const HEIGHT: f64 = 32.0;
/// 标签高度。
pub const TAB_HEIGHT: f64 = 28.0;
/// 标签圆角（DSH 的 --dsw-radius-sm）。
pub const TAB_RADIUS: f64 = 8.0;
/// 标签左右内边距。
pub const TAB_PADDING: f64 = 8.0;
/// 标签之间的间距。
pub const TAB_GAP: f64 = 2.0;
/// 单个标签的最大宽度（超出省略）。
pub const TAB_MAX_WIDTH: f64 = 200.0;
/// 单个标签的最小宽度（保证关闭按钮放得下）。
pub const TAB_MIN_WIDTH: f64 = 72.0;
/// 左侧 logo 边长。
pub const LOGO_SIZE: f64 = 16.0;
/// logo 左边距。
pub const LOGO_MARGIN: f64 = 10.0;
/// 末尾的 `＋` 按钮宽度。
pub const PLUS_WIDTH: f64 = 28.0;
/// `⋯` 按钮宽度。
pub const MORE_WIDTH: f64 = 32.0;
/// 关闭按钮边长。
pub const CLOSE_SIZE: f64 = 14.0;

/// 一个矩形区域。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    /// 左边。
    pub x: f64,
    /// 上边。
    pub y: f64,
    /// 宽。
    pub w: f64,
    /// 高。
    pub h: f64,
}

impl Rect {
    /// 构造。
    #[must_use]
    pub const fn new(x: f64, y: f64, w: f64, h: f64) -> Self {
        Self { x, y, w, h }
    }

    /// 点是否落在矩形内（左闭右开，避免相邻区域重叠时双命中）。
    #[must_use]
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

/// 一个标签的绘制信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TabView {
    /// 稳定 id。
    pub id: u64,
    /// 标题（已截断到能放下的长度）。
    pub title: String,
    /// 是否是当前激活标签。
    pub active: bool,
}

/// 命中结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hit {
    /// 点在空白拖动区。
    Drag,
    /// 点在 logo 上。
    Logo,
    /// 点在第 N 个标签上。
    Tab(u64),
    /// 点在某标签的关闭按钮上。
    CloseTab(u64),
    /// 点了 `＋`。
    Plus,
    /// 点了 `⋯`。
    More,
    /// 点在窗口按钮区（交给 DWM，不归我们处理）。
    WindowControls,
}

/// 一次布局的结果：既是绘制指令，也是命中表。
#[derive(Debug, Clone)]
pub struct Layout {
    /// 标题栏整体。
    pub bar: Rect,
    /// logo。
    pub logo: Rect,
    /// 每个标签的可见区域。
    pub tabs: Vec<(u64, Rect)>,
    /// 每个标签的关闭按钮。
    pub closes: Vec<(u64, Rect)>,
    /// `＋`。
    pub plus: Rect,
    /// `⋯`。
    pub more: Rect,
    /// 右侧窗口按钮区（系统绘制）。
    pub controls: Rect,
    /// 能用于拖动的空白区（`＋` 之后到 `⋯` 之前）。
    pub drag: Rect,
}

/// 计算布局。
///
/// @param width - 窗口逻辑宽度。
/// @param controls_width - 系统窗口按钮占用的宽度（由 DWM 度量给出）。
/// @param tabs - 当前标签。
#[must_use]
pub fn layout(width: f64, controls_width: f64, tabs: &[TabView]) -> Layout {
    let bar = Rect::new(0.0, 0.0, width, HEIGHT);
    let controls = Rect::new(width - controls_width, 0.0, controls_width, HEIGHT);
    let logo = Rect::new(
        LOGO_MARGIN,
        (HEIGHT - LOGO_SIZE) / 2.0,
        LOGO_SIZE,
        LOGO_SIZE,
    );

    let mut x = logo.x + LOGO_SIZE + LOGO_MARGIN;
    let right_limit = controls.x - MORE_WIDTH;
    let mut placed: Vec<(u64, Rect)> = Vec::with_capacity(tabs.len());
    let mut closes: Vec<(u64, Rect)> = Vec::with_capacity(tabs.len());

    for (index, tab) in tabs.iter().enumerate() {
        let remaining = tabs.len() - index;
        // 剩余宽度平均分，避免长标题把后面的标签挤出可视区。
        let available = (right_limit - PLUS_WIDTH - x - TAB_GAP * tabs.len() as f64).max(0.0);
        let share = (available / remaining as f64).clamp(TAB_MIN_WIDTH, TAB_MAX_WIDTH);
        if x + share > right_limit - PLUS_WIDTH {
            break;
        }
        let rect = Rect::new(x, (HEIGHT - TAB_HEIGHT) / 2.0, share, TAB_HEIGHT);
        let close = Rect::new(
            rect.x + rect.w - TAB_PADDING - CLOSE_SIZE,
            rect.y + (TAB_HEIGHT - CLOSE_SIZE) / 2.0,
            CLOSE_SIZE,
            CLOSE_SIZE,
        );
        placed.push((tab.id, rect));
        closes.push((tab.id, close));
        x += share + TAB_GAP;
    }

    let plus = Rect::new(x, (HEIGHT - TAB_HEIGHT) / 2.0, PLUS_WIDTH, TAB_HEIGHT);
    let more = Rect::new(controls.x - MORE_WIDTH, 0.0, MORE_WIDTH, HEIGHT);
    let drag = Rect::new(
        plus.x + plus.w,
        0.0,
        (more.x - (plus.x + plus.w)).max(0.0),
        HEIGHT,
    );

    Layout {
        bar,
        logo,
        tabs: placed,
        closes,
        plus,
        more,
        controls,
        drag,
    }
}

impl Layout {
    /// 命中测试。顺序即优先级：关闭按钮 > 标签 > 按钮 > 窗口按钮 > 拖动区。
    #[must_use]
    pub fn hit(&self, x: f64, y: f64) -> Hit {
        if self.controls.contains(x, y) {
            return Hit::WindowControls;
        }
        for (id, rect) in &self.closes {
            if rect.contains(x, y) {
                return Hit::CloseTab(*id);
            }
        }
        for (id, rect) in &self.tabs {
            if rect.contains(x, y) {
                return Hit::Tab(*id);
            }
        }
        if self.plus.contains(x, y) {
            return Hit::Plus;
        }
        if self.more.contains(x, y) {
            return Hit::More;
        }
        if self.logo.contains(x, y) {
            return Hit::Logo;
        }
        Hit::Drag
    }
}

/// 标题截断：按字符宽度估算（中文按 2 个宽度算），留出关闭按钮的位置。
///
/// 精确排版要等 `cosmic-text` 接入；这里只保证「不会把关闭按钮挤没」。
#[must_use]
pub fn ellipsize(title: &str, tab_width: f64) -> String {
    // 12.5px 字号下，ASCII 约 7px/字，中文约 12.5px/字。
    let budget = (tab_width - TAB_PADDING * 2.0 - CLOSE_SIZE - 4.0).max(0.0);
    let mut used = 0.0;
    let mut out = String::new();
    for ch in title.chars() {
        let w = if ch.is_ascii() { 7.0 } else { 12.5 };
        if used + w > budget {
            out.push('…');
            return out;
        }
        used += w;
        out.push(ch);
    }
    out
}

/// 调色板（供绘制层使用；这里只做转发，保持调用方只依赖一个 crate）。
#[must_use]
pub const fn palette(dark: bool) -> Palette {
    Palette::of(dark)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tabs(n: usize) -> Vec<TabView> {
        (0..n)
            .map(|i| TabView {
                id: i as u64 + 1,
                title: format!("tab-{i}"),
                active: i == 0,
            })
            .collect()
    }

    #[test]
    fn 高度与实测的_chrome_app_一致() {
        // 实测 Chrome --app 标题栏 31–32px，取 32。
        assert!((HEIGHT - 32.0).abs() < 0.001);
    }

    #[test]
    fn 单个标签_各区域不重叠且都在栏内() {
        let l = layout(1280.0, 138.0, &tabs(1));
        assert_eq!(l.tabs.len(), 1);
        assert!(l.bar.contains(1.0, 1.0));
        let (_, tab) = l.tabs[0];
        assert!(tab.x >= l.logo.x + l.logo.w, "标签在 logo 右边");
        assert!(tab.x + tab.w <= l.plus.x + 0.001, "标签在 + 左边");
        assert!(
            l.more.x + l.more.w <= l.controls.x + 0.001,
            "⋯ 在窗口按钮左边"
        );
        // 关闭按钮落在标签内
        let (_, close) = l.closes[0];
        assert!(close.x >= tab.x && close.x + close.w <= tab.x + tab.w);
    }

    #[test]
    fn 命中优先级_关闭按钮压过标签() {
        let l = layout(1280.0, 138.0, &tabs(2));
        let (id, close) = l.closes[1];
        assert_eq!(l.hit(close.x + 1.0, close.y + 1.0), Hit::CloseTab(id));
        let (id2, tab) = l.tabs[1];
        assert_eq!(l.hit(tab.x + 2.0, tab.y + 2.0), Hit::Tab(id2));
    }

    #[test]
    fn 窗口按钮区交给系统() {
        let l = layout(1280.0, 138.0, &tabs(1));
        assert_eq!(l.hit(1270.0, 16.0), Hit::WindowControls);
    }

    #[test]
    fn 空白处可拖动_加号与更多各自命中() {
        let l = layout(1280.0, 138.0, &tabs(1));
        assert_eq!(l.hit(l.plus.x + 2.0, l.plus.y + 2.0), Hit::Plus);
        assert_eq!(l.hit(l.more.x + 2.0, 8.0), Hit::More);
        assert_eq!(l.hit(l.drag.x + l.drag.w / 2.0, 8.0), Hit::Drag);
    }

    #[test]
    fn 标签很多时不会溢出到按钮区() {
        for n in 1..20 {
            let l = layout(1280.0, 138.0, &tabs(n));
            for (_, tab) in &l.tabs {
                assert!(tab.x + tab.w <= l.plus.x + 0.001, "{n} 个标签时溢出");
            }
        }
    }

    #[test]
    fn 截断_长标题加省略号_短标题原样() {
        assert_eq!(ellipsize("DSH", 120.0), "DSH");
        let long = "这是一个非常非常长的会话标题用来测试省略行为";
        let cut = ellipsize(long, 120.0);
        assert!(cut.ends_with('…'));
        assert!(cut.chars().count() < long.chars().count());
    }
}
