//! dsh web 进程的管理：启动、取 token、重启、**准确且尽量优雅地**停止。
//!
//! 为什么单独一个 crate：这部分很容易伤到用户数据（杀错进程），
//! 需要独立单测——`token` 解析、进程识别的判定条件、重启顺序都能脱离窗口测。

#![allow(clippy::missing_errors_doc)]

/// 默认端口：本壳负责的那一个（与开发常用的 3080 分开）。
pub const DEFAULT_PORT: u16 = 3081;
/// 默认可被识别为「dsh web」的端口范围（含两端）。
pub const PORT_RANGE: (u16, u16) = (3080, 3090);

/// 从 `dsh web` 的 stdout 里认出带 token 的地址。
///
/// dsh 启动后会打印形如 `http://127.0.0.1:3081/?token=xxxx` 的一行；
/// 也兼容只有 `token=...` 的行。
///
/// @param line - 一行 stdout。
/// @returns token（若该行包含）。
#[must_use]
pub fn parse_token(line: &str) -> Option<String> {
    let at = line.find("token=")?;
    let rest = &line[at + "token=".len()..];
    let token: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if token.is_empty() { None } else { Some(token) }
}

/// 一条「疑似 dsh web 进程」的记录（由平台层枚举后填进来）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// 进程 id。
    pub pid: u32,
    /// 可执行文件名（应为 `node.exe`）。
    pub exe: String,
    /// 命令行。
    pub cmdline: String,
    /// 监听端口（若有）。
    pub port: Option<u16>,
}

impl Candidate {
    /// 是否**确定**是 dsh web。
    ///
    /// 三条同时成立才算，避免误杀：
    /// 1. 进程是 `node`
    /// 2. 命令行含 `dsh` 且含 `web`
    /// 3. 监听端口落在 {@link PORT_RANGE}（端口未知时不参与判定，但会降级为「疑似」）
    #[must_use]
    pub fn is_dsh_web(&self) -> bool {
        let exe = self.exe.to_ascii_lowercase();
        if !(exe == "node.exe" || exe == "node" || exe == "dsh.exe" || exe == "dsh") {
            return false;
        }
        let cmd = self.cmdline.to_ascii_lowercase();
        if !cmd.contains("dsh") || !cmd.contains("web") {
            return false;
        }
        match self.port {
            Some(port) => port >= PORT_RANGE.0 && port <= PORT_RANGE.1,
            // 端口未知：仍算疑似（命令行已经足够具体），但要由调用方决定是否强杀。
            None => true,
        }
    }

    /// 是否是本壳负责的那个端口。
    #[must_use]
    pub fn is_ours(&self, port: u16) -> bool {
        self.port == Some(port)
    }
}

/// 停止策略：能优雅就优雅，不能就明说。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopMode {
    /// 我们启动的实例：关掉它的 stdin（dsh 的 `exitOnStdinEnd` 只在 acp/sdk app 生效，
    /// 因此这里仅作为「尽量礼貌」的尝试，随后仍要等待与兜底）。
    CloseStdin,
    /// 外部启动的实例：Windows 没有真正的 SIGTERM，只能结束进程。
    Terminate,
}

/// 重启计划：先杀哪些、再起哪个。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestartPlan {
    /// 要停止的进程。
    pub stop: Vec<(u32, StopMode)>,
    /// 停止后重新拉起的端口。
    pub start_port: u16,
}

impl RestartPlan {
    /// 按候选列表生成计划。
    ///
    /// @param candidates - 枚举到的候选进程。
    /// @param our_pid - 本壳启动的那个进程（有则走 `CloseStdin`）。
    /// @param port - 本壳负责的端口。
    /// @param all - `true` 表示「重启全部」（连别人的 dsh web 一起停）。
    #[must_use]
    pub fn build(candidates: &[Candidate], our_pid: Option<u32>, port: u16, all: bool) -> Self {
        let stop = candidates
            .iter()
            .filter(|c| c.is_dsh_web())
            .filter(|c| all || c.is_ours(port))
            .map(|c| {
                let mode = if Some(c.pid) == our_pid {
                    StopMode::CloseStdin
                } else {
                    StopMode::Terminate
                };
                (c.pid, mode)
            })
            .collect();
        Self {
            stop,
            start_port: port,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_从启动行里解出() {
        assert_eq!(
            parse_token("  http://127.0.0.1:3081/?token=abc123-XY_z  "),
            Some("abc123-XY_z".to_string())
        );
        assert_eq!(parse_token("token="), None);
        assert_eq!(parse_token("no token here"), None);
        // 只取合法字符，遇到 & 或空格就停
        assert_eq!(parse_token("token=abc&x=1"), Some("abc".to_string()));
    }

    fn cand(pid: u32, exe: &str, cmd: &str, port: Option<u16>) -> Candidate {
        Candidate {
            pid,
            exe: exe.into(),
            cmdline: cmd.into(),
            port,
        }
    }

    #[test]
    fn 只认_dsh_web_不误伤别的_node() {
        let ok = cand(1, "node.exe", "node .../dsh web --port 3081", Some(3081));
        assert!(ok.is_dsh_web());
        let dev = cand(2, "node.exe", "node vite dev server", Some(5173));
        assert!(!dev.is_dsh_web(), "vite 不能被当成 dsh web");
        let other = cand(3, "node.exe", "node .../dsh build", None);
        assert!(!other.is_dsh_web(), "dsh build 不是 web");
        let py = cand(4, "python.exe", "python dsh web", Some(3081));
        assert!(!py.is_dsh_web(), "非 node/dsh 可执行文件");
    }

    #[test]
    fn 端口不在范围时不算() {
        let c = cand(9, "node.exe", "node .../dsh web", Some(1234));
        assert!(!c.is_dsh_web());
        // 端口未知仍算疑似
        let unknown = cand(10, "node.exe", "node .../dsh web", None);
        assert!(unknown.is_dsh_web());
    }

    #[test]
    fn 计划_默认只停自己那个端口() {
        let cs = vec![
            cand(1, "node.exe", "node .../dsh web", Some(3080)),
            cand(2, "node.exe", "node .../dsh web", Some(3081)),
            cand(3, "node.exe", "node vite dev", Some(5173)),
        ];
        let plan = RestartPlan::build(&cs, Some(2), 3081, false);
        assert_eq!(plan.stop, vec![(2, StopMode::CloseStdin)]);
        assert_eq!(plan.start_port, 3081);
    }

    #[test]
    fn 计划_全部时连别人的一起停但标明强杀() {
        let cs = vec![
            cand(1, "node.exe", "node .../dsh web", Some(3080)),
            cand(2, "node.exe", "node .../dsh web", Some(3081)),
        ];
        let plan = RestartPlan::build(&cs, Some(2), 3081, true);
        assert_eq!(
            plan.stop,
            vec![(1, StopMode::Terminate), (2, StopMode::CloseStdin)]
        );
    }
}
