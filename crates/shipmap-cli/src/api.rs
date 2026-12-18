//! Minimal authenticated client for the Shipmap administrative API.

use crate::error::CliError;
use serde_json::Value;

pub struct Api {
    base: String,
    api_key: String,
    http: reqwest::Client,
}

impl Api {
    pub fn new(
        endpoint: &str,
        api_key: String,
        allow_insecure_loopback: bool,
    ) -> Result<Self, CliError> {
        let url = reqwest::Url::parse(endpoint)
            .map_err(|_| CliError::Usage("--endpoint is not a URL".into()))?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if url.scheme() != "https"
            && !(url.scheme() == "http" && loopback && allow_insecure_loopback)
        {
            return Err(CliError::Usage(
                "--endpoint must use HTTPS (HTTP only for loopback with --allow-insecure-loopback)"
                    .into(),
            ));
        }
        if !api_key.starts_with("shm_") {
            return Err(CliError::Usage(
                "SHIPMAP_API_KEY must be a Shipmap CI API key (shm_...)".into(),
            ));
        }
        Ok(Self {
            base: endpoint.trim_end_matches('/').to_owned(),
            api_key,
            http: reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(10))
                .timeout(std::time::Duration::from_secs(120))
                .build()?,
        })
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub async fn get(&self, path: &str) -> Result<Value, CliError> {
        let response = self
            .http
            .get(format!("{}{path}", self.base))
            .bearer_auth(&self.api_key)
            .send()
            .await?;
        Self::parse(response).await
    }

    pub async fn put(&self, path: &str, body: &Value) -> Result<Value, CliError> {
        let response = self
            .http
            .put(format!("{}{path}", self.base))
            .bearer_auth(&self.api_key)
            .json(body)
            .send()
            .await?;
        Self::parse(response).await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value, CliError> {
        let response = self
            .http
            .post(format!("{}{path}", self.base))
            .bearer_auth(&self.api_key)
            .json(body)
            .send()
            .await?;
        Self::parse(response).await
    }

    async fn parse(response: reqwest::Response) -> Result<Value, CliError> {
        let status = response.status();
        let text = response.text().await?;
        let value: Value = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).unwrap_or(Value::String(text))
        };
        if status.is_success() {
            return Ok(value);
        }
        let field = |name: &str| {
            value
                .get(name)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        };
        if status.is_client_error() {
            Err(CliError::Rejected {
                status: status.as_u16(),
                code: field("code"),
                message: field("message"),
            })
        } else {
            Err(CliError::Unavailable(format!(
                "HTTP {} {}",
                status.as_u16(),
                field("code")
            )))
        }
    }
}

pub fn str_field<'a>(value: &'a Value, pointer: &str) -> Result<&'a str, CliError> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .ok_or_else(|| CliError::Unavailable(format!("response is missing {pointer}")))
}
