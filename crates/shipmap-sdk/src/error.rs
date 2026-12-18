use shipmap_updater::UpdateError;
use std::time::Duration;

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
    /// The server sent a response body larger than `max_response_size`; it
    /// was not read further (ADR 0021).
    #[error("server response larger than {limit} bytes")]
    ResponseTooLarge { limit: u64 },
    #[error("update rejected: {0}")]
    Update(#[from] UpdateError),
    #[error("the update is no longer authorized: {0}")]
    NotAuthorized(String),
    #[error("local state error: {0}")]
    State(String),
    /// Shipmap refused to register the installation for now (its per-IP
    /// limit or the application's registration quota). The SDK makes no
    /// registration request until `retry_after` has passed, including across
    /// restarts; nothing else is affected.
    #[error("registration deferred by the server; retry in {} s", retry_after.as_secs())]
    RegistrationDeferred { retry_after: Duration },
}

impl SdkError {
    /// How long to wait before trying again, when the server said so.
    pub fn retry_after(&self) -> Option<Duration> {
        match self {
            Self::RegistrationDeferred { retry_after } => Some(*retry_after),
            _ => None,
        }
    }
}
