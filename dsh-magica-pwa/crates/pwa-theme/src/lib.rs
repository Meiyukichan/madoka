//! DSH 的调色板与明暗判定。
//!
//! 标题栏是原生绘制的，拿不到 DSH 页面的 CSS 变量，所以这里按
//! `packages/client/ui-theme/src/styles/design-platform.css` 的 alias token 取同名值。
//! 改动这些值时必须回到那份 CSS 对照——`--dsw-alias-bg-layer-1` 之类不是我们发明的名字。

/// 一个 sRGB 颜色，`[r, g, b, a]`。
pub type Rgba = [u8; 4];

/// 标题栏需要的那一小撮 token。
///
/// 只放**真的会画**的颜色：多放一个值就多一处会和 DSH 走样的地方。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Palette {
    /// 标题栏底色，对应 `--dsw-alias-bg-layer-1`。
    pub bar: Rgba,
    /// 选中标签的底色，对应 `--dsw-alias-bg-layer-2`。
    pub tab_active: Rgba,
    /// 标签悬停底色，对应 `--dsw-alias-interactive-bg-hover`。
    pub tab_hover: Rgba,
    /// 主文字，对应 `--dsw-alias-label-primary`。
    pub label: Rgba,
    /// 次要文字（未选中标签），对应 `--dsw-alias-label-secondary`。
    pub label_dim: Rgba,
    /// 分隔线，对应 `--dsw-alias-border-l1`。
    pub divider: Rgba,
    /// 关闭按钮悬停底色（Windows 惯例的深红）。
    pub close_hover: Rgba,
}

/// 深色（对应 `body[data-ds-dark-theme]`）。
pub const DARK: Palette = Palette {
    bar: [35, 35, 36, 255],
    tab_active: [44, 44, 46, 255],
    tab_hover: [255, 255, 255, 20],
    label: [249, 250, 251, 255],
    label_dim: [160, 166, 175, 255],
    divider: [255, 255, 255, 15],
    close_hover: [196, 43, 28, 255],
};

/// 浅色（`body` 上没有 `data-ds-dark-theme` 时）。
pub const LIGHT: Palette = Palette {
    bar: [255, 255, 255, 255],
    tab_active: [245, 246, 248, 255],
    tab_hover: [38, 49, 72, 15],
    label: [15, 17, 21, 255],
    label_dim: [95, 103, 116, 255],
    divider: [0, 0, 0, 10],
    close_hover: [196, 43, 28, 255],
};

impl Palette {
    /// 按明暗取调色板。
    #[must_use]
    pub const fn of(dark: bool) -> Self {
        if dark { DARK } else { LIGHT }
    }
}

/// DSH 把主题写在三个地方，逐个都有用途：
///
/// | 位置 | 用途 |
/// |---|---|
/// | `body[data-ds-dark-theme]` | 是否存在就是明暗本身 |
/// | `html[data-ds-theme-source]` | `light` / `dark` / `system`，用来决定要不要跟随系统 |
/// | `meta[name="theme-color"]` | 由实际背景算出，可直接拿来当标题栏底色 |
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThemeSource {
    /// 固定浅色。
    Light,
    /// 固定深色。
    Dark,
    /// 跟随系统。
    System,
}

impl ThemeSource {
    /// 从 `html[data-ds-theme-source]` 的字符串解析；未知值按 `System` 处理。
    #[must_use]
    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "light" => Self::Light,
            "dark" => Self::Dark,
            _ => Self::System,
        }
    }

    /// 解析出实际该用哪套调色板。
    #[must_use]
    pub fn palette(self, system_dark: bool) -> Palette {
        match self {
            Self::Light => LIGHT,
            Self::Dark => DARK,
            Self::System => Palette::of(system_dark),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_已知值与未知值() {
        assert_eq!(ThemeSource::parse("dark"), ThemeSource::Dark);
        assert_eq!(ThemeSource::parse(" Light "), ThemeSource::Light);
        assert_eq!(ThemeSource::parse("system"), ThemeSource::System);
        assert_eq!(ThemeSource::parse(""), ThemeSource::System);
        assert_eq!(ThemeSource::parse("whatever"), ThemeSource::System);
    }

    #[test]
    fn system_跟随系统明暗() {
        assert_eq!(ThemeSource::System.palette(true), DARK);
        assert_eq!(ThemeSource::System.palette(false), LIGHT);
        // 固定档位不看系统
        assert_eq!(ThemeSource::Light.palette(true), LIGHT);
        assert_eq!(ThemeSource::Dark.palette(false), DARK);
    }

    #[test]
    fn 深色与浅色必须真的不同() {
        assert_ne!(DARK.bar, LIGHT.bar);
        assert_ne!(DARK.label, LIGHT.label);
    }
}
