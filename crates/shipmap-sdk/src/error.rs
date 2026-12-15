use shipmap_updater::UpdateError;

/// SDK errors. None of them should stop the host application: treat any error
/// as "no update right now" and try again later.
#[derive(Debug, thiserror::Error)]
pub enum SdkError {
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    #[error("refusing a non-HTTPS endpoint (HTTP is allowed only for an explicitly enabled loopback endpoint)")]
    InsecureEndpoint,
    #[error("network error: {0}")]
    Network(#[from] reqwest::Error),
    #[error("server returned HTTP {status} ({code})")]
    Http { status: u16, code: String },
    #[error("unexpected server response: {0}")]
    Protocol(String),
    #[error("update rejected: {0}")]
    Update(#[from] UpdateError),
    #[error("the update is no longer authorized: {0}")]
    NotAuthorized(String),
    #[error("local state error: {0}")]
    State(String),
}
