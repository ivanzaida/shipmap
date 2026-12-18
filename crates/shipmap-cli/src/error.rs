/// CLI failures, each mapped to a stable exit code.
#[derive(Debug, thiserror::Error)]
pub enum CliError {
    #[error("{0}")]
    Usage(String),
    #[error("{0}")]
    Local(String),
    #[error("the server rejected the request: HTTP {status} {code}: {message}")]
    Rejected {
        status: u16,
        code: String,
        message: String,
    },
    #[error("server or network error: {0}")]
    Unavailable(String),
    /// Refused locally because something the server reported cannot be
    /// trusted or would need `--allow-changes` (ADR 0021 heads).
    #[error("refused: {0}")]
    Refused(String),
}

impl CliError {
    /// 2 usage, 3 rejected by Shipmap (4xx) or refused locally as unsafe,
    /// 4 server/network, 5 local I/O or key.
    pub fn exit_code(&self) -> u8 {
        match self {
            CliError::Usage(_) => 2,
            CliError::Rejected { .. } | CliError::Refused(_) => 3,
            CliError::Unavailable(_) => 4,
            CliError::Local(_) => 5,
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        match self {
            CliError::Rejected {
                status,
                code,
                message,
            } => serde_json::json!({
                "ok": false, "error": "rejected", "status": status, "code": code, "message": message
            }),
            other => serde_json::json!({ "ok": false, "error": other.to_string() }),
        }
    }
}

impl From<std::io::Error> for CliError {
    fn from(error: std::io::Error) -> Self {
        CliError::Local(error.to_string())
    }
}

impl From<reqwest::Error> for CliError {
    fn from(error: reqwest::Error) -> Self {
        CliError::Unavailable(error.to_string())
    }
}
