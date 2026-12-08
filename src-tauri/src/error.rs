use thiserror::Error;

pub type Result<T> = std::result::Result<T, AppError>;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("{0}")]
    Input(&'static str),
    #[error("未找到{0}")]
    NotFound(&'static str),
    #[error("请前往设置，填写并验证个人 JCourse API Key")]
    MissingKey,
    #[error("API Key 无效或已过期")]
    Unauthorized,
    #[error("课评服务拒绝访问，请检查 API Key 与账号状态")]
    Forbidden,
    #[error("课评服务请求过于频繁，请稍后重试")]
    RateLimited,
    #[error("本会话已累计收到 3 次限流响应，批量同步已暂停。可在设置中重新验活以重置计数")]
    PausedRateLimit,
    #[error("同步已取消")]
    Cancelled,
    #[error("已有同步任务正在执行")]
    Busy,
    #[error("无法访问应用状态")]
    State,
    #[error("{0}")]
    SyncFailed(String),
    #[error("网络请求失败，请检查连接后重试")]
    Network,
    #[error("课评服务返回 HTTP {0}")]
    Http(u16),
    #[error("开课目录服务返回 HTTP {0}")]
    CatalogHttp(u16),
    #[error("服务返回的数据格式不正确")]
    Response,
    #[error("AI 服务返回 HTTP {0}")]
    AiHttp(u16),
    #[error("AI 服务返回了空内容")]
    EmptyAi,
    #[error("无法访问本地数据库")]
    Database(#[from] rusqlite::Error),
    #[error("无法读取或写入文件")]
    Io(#[from] std::io::Error),
    #[error("无法读取或写入本地 JSON 数据")]
    Json(#[from] serde_json::Error),
    #[error("无法访问密钥存储")]
    Secrets,
    #[error("无法读取电子表格")]
    Spreadsheet,
    #[error("无法导出电子表格")]
    Export,
}

impl From<AppError> for String {
    fn from(error: AppError) -> Self {
        error.to_string()
    }
}
