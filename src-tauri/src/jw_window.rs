use crate::{
    error::{AppError, Result},
    models::JwExtractedEvent,
    parser,
};
use serde::Deserialize;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};

const LABEL: &str = "jw-import";
const DEFAULT_URL: &str = "https://i.sjtu.edu.cn/";
const CALLBACK_HOST: &str = "sjtu-course-studio.invalid";
const CALLBACK_PATH: &str = "/jw-extract";
const EVENT: &str = "jw:extracted";
const MAX_TEXT_BYTES: usize = 120 * 1024;
const MAX_JSON_BYTES: usize = MAX_TEXT_BYTES + 16 * 1024;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);

const READ_PAGE: &str = r#"
(() => {
    const maxBytes = 60 * 1024;
    const encoder = new TextEncoder();
    const bytes = new Uint8Array(maxBytes);
    const excluded = "input, textarea, select, button, script, style, template, noscript, [hidden]";
    let used = 0;
    function readVisibleText(doc) {
        const root = doc.body || doc.documentElement;
        const win = doc.defaultView;
        if (!root || !win || !root.getClientRects().length) return;
        const walker = doc.createTreeWalker(
            root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
            {
                acceptNode(node) {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        if (node.matches(excluded)) return NodeFilter.FILTER_REJECT;
                        const style = win.getComputedStyle(node);
                        if (style.display === "none" || style.opacity === "0" ||
                            style.contentVisibility === "hidden") return NodeFilter.FILTER_REJECT;
                        return node.matches("iframe, frame") && style.visibility === "visible"
                            ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
                    }
                    const parent = node.parentElement;
                    return parent && win.getComputedStyle(parent).visibility === "visible"
                        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
                }
            }
        );
        for (let node = walker.nextNode(); node && maxBytes - used >= 5; node = walker.nextNode()) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                // contentDocument is available only when the browser permits same-origin access.
                if (node.contentDocument) readVisibleText(node.contentDocument);
                continue;
            }
            const text = node.textContent.trim();
            if (!text) continue;
            if (used) bytes[used++] = 10;
            const { read, written } = encoder.encodeInto(text, bytes.subarray(used));
            used += written;
            if (read < text.length) return;
        }
    }
    readVisibleText(document);
    const page = new URL(location.href);
    page.search = "";
    page.hash = "";
    const payload = {
        url: page.href,
        title: Array.from(document.title).slice(0, 256).join(""),
        text: new TextDecoder().decode(bytes.subarray(0, used))
    };
    window.location.href = "https://sjtu-course-studio.invalid/jw-extract#" +
        encodeURIComponent(JSON.stringify(payload));
})();
"#;

#[derive(Default)]
pub struct JwImportState {
    pending: Mutex<Option<(Url, Instant)>>,
    lifecycle: tokio::sync::Mutex<()>,
}

fn initial_url(raw: Option<&str>) -> Result<Url> {
    let invalid = || AppError::Input("导入窗口只允许打开 https://i.sjtu.edu.cn/ 下的地址");
    let url = Url::parse(raw.unwrap_or(DEFAULT_URL)).map_err(|_| invalid())?;
    if url.host_str() != Some("i.sjtu.edu.cn") || url.port().is_some() || !allowed_https(&url) {
        return Err(invalid());
    }
    Ok(url)
}

fn allowed_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .is_some_and(|host| host == "sjtu.edu.cn" || host.ends_with(".sjtu.edu.cn"))
}

fn allowed_navigation(url: &Url) -> bool {
    url.as_str() == "about:blank" || allowed_https(url)
}

fn is_callback(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(CALLBACK_HOST)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == CALLBACK_PATH
        && url.query().is_none()
}

fn sanitized_url(mut url: Url) -> Url {
    url.set_query(None);
    url.set_fragment(None);
    url
}

fn decode_fragment(fragment: &str) -> Result<Vec<u8>> {
    let mut input = fragment.bytes();
    if input.len() > MAX_JSON_BYTES * 3 {
        return Err(AppError::Response);
    }
    let mut decoded = Vec::new();
    while let Some(byte) = input.next() {
        let byte = if byte == b'%' {
            let digit = |byte: u8| (byte as char).to_digit(16).ok_or(AppError::Response);
            let high = digit(input.next().ok_or(AppError::Response)?)?;
            let low = digit(input.next().ok_or(AppError::Response)?)?;
            (high * 16 + low) as u8
        } else {
            byte
        };
        if decoded.len() >= MAX_JSON_BYTES {
            return Err(AppError::Response);
        }
        decoded.push(byte);
    }
    Ok(decoded)
}

#[derive(Deserialize)]
struct ExtractedPage {
    url: String,
    title: String,
    text: String,
}

fn extracted_event(fragment: Option<&str>, source: &Url) -> Result<JwExtractedEvent> {
    let bytes = decode_fragment(fragment.ok_or(AppError::Response)?)?;
    let page: ExtractedPage = serde_json::from_slice(&bytes).map_err(|_| AppError::Response)?;
    let url = Url::parse(&page.url).map_err(|_| AppError::Response)?;
    if !allowed_https(&url) || &sanitized_url(url) != source {
        return Err(AppError::Response);
    }
    let text = &page.text[..page.text.floor_char_boundary(MAX_TEXT_BYTES)];
    let snippet = text
        .split_whitespace()
        .flat_map(|word| word.chars().chain(std::iter::once(' ')))
        .take(400)
        .collect::<String>();
    Ok(JwExtractedEvent {
        url: source.to_string(),
        page_title: page.title.chars().take(256).collect(),
        codes: parser::parse_course_codes(text).codes,
        is_not_selection_period: text
            .split_whitespace()
            .collect::<String>()
            .contains("不属于选课阶段"),
        snippet: snippet.trim_end().to_owned(),
        error: None,
    })
}

pub async fn open_jw_import_window(app: &AppHandle, raw_url: Option<&str>) -> Result<()> {
    let url = initial_url(raw_url)?;
    let state = app.state::<JwImportState>();
    let _guard = state.lifecycle.lock().await;
    let failed = || AppError::Input("无法打开教务网导入窗口");
    if let Some(window) = app.get_webview_window(LABEL) {
        if raw_url.is_some() {
            window.navigate(url).map_err(|_| failed())?;
        }
        window.show().map_err(|_| failed())?;
        return window.set_focus().map_err(|_| failed());
    }
    *state.pending.lock().map_err(|_| AppError::State)? = None;
    let app_handle = app.clone();
    let popup_handle = app.clone();
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("交大教学信息服务网（只读导入）")
        .inner_size(1160.0, 780.0)
        .incognito(true)
        .on_new_window(move |url, _| {
            // Keep approved links inside the same isolated webview.
            if allowed_https(&url) {
                if let Some(window) = popup_handle.get_webview_window(LABEL) {
                    let _ = window.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_navigation(move |url| {
            if is_callback(url) {
                let state = app_handle.state::<JwImportState>();
                let pending = state
                    .pending
                    .lock()
                    .ok()
                    .and_then(|mut request| request.take());
                if let Some((source, _)) = pending {
                    let event = extracted_event(url.fragment(), &source).unwrap_or_else(|_| {
                        JwExtractedEvent {
                            url: source.to_string(),
                            error: Some("无法读取教务网页面的提取结果".into()),
                            ..JwExtractedEvent::default()
                        }
                    });
                    let _ = app_handle.emit(EVENT, event);
                }
                return false;
            }
            allowed_navigation(url)
        })
        .build()
        .map_err(|_| failed())?;
    Ok(())
}

pub async fn read_jw_import_window(app: &AppHandle) -> Result<()> {
    let state = app.state::<JwImportState>();
    let _guard = state.lifecycle.lock().await;
    let window = app
        .get_webview_window(LABEL)
        .ok_or(AppError::NotFound("教务网导入窗口"))?;
    let failed = || AppError::Input("无法读取教务网页面");
    let url = window.url().map_err(|_| failed())?;
    if !allowed_https(&url) {
        return Err(failed());
    }
    let started = Instant::now();
    *state.pending.lock().map_err(|_| AppError::State)? = Some((sanitized_url(url), started));
    if window.eval(READ_PAGE).is_err() {
        *state.pending.lock().map_err(|_| AppError::State)? = None;
        return Err(failed());
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(RESPONSE_TIMEOUT).await;
        let state = app.state::<JwImportState>();
        let expired = state.pending.lock().ok().and_then(|mut pending| {
            if pending
                .as_ref()
                .is_some_and(|(_, request)| *request == started)
            {
                pending.take()
            } else {
                None
            }
        });
        if let Some((source, _)) = expired {
            let _ = app.emit(
                EVENT,
                JwExtractedEvent {
                    url: source.to_string(),
                    error: Some("读取教务网页面超时，请确认页面已加载后重试".into()),
                    ..JwExtractedEvent::default()
                },
            );
        }
    });
    Ok(())
}

pub async fn close_jw_import_window(app: &AppHandle) -> Result<()> {
    let state = app.state::<JwImportState>();
    let _guard = state.lifecycle.lock().await;
    *state.pending.lock().map_err(|_| AppError::State)? = None;
    if let Some(window) = app.get_webview_window(LABEL) {
        window
            .close()
            .map_err(|_| AppError::Input("无法关闭教务网导入窗口"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn encode(raw: &[u8]) -> String {
        raw.iter().map(|byte| format!("%{byte:02X}")).collect()
    }

    #[test]
    fn only_opens_the_teaching_host_and_allows_sjtu_https_navigation() {
        assert_eq!(initial_url(None).unwrap().as_str(), DEFAULT_URL);
        assert!(initial_url(Some("https://i.sjtu.edu.cn/xtgl/index")).is_ok());
        for invalid in [
            "http://i.sjtu.edu.cn/",
            "https://jaccount.sjtu.edu.cn/",
            "https://i.sjtu.edu.cn.example.test/",
            "https://i.sjtu.edu.cn@example.test/",
            "https://user:secret@i.sjtu.edu.cn/",
            "https://i.sjtu.edu.cn:8443/",
            "about:blank",
            "",
        ] {
            assert!(initial_url(Some(invalid)).is_err(), "{invalid}");
        }
        for allowed in [
            "https://sjtu.edu.cn/",
            "https://jaccount.sjtu.edu.cn/login",
            "about:blank",
        ] {
            assert!(
                allowed_navigation(&Url::parse(allowed).unwrap()),
                "{allowed}"
            );
        }
        for invalid in [
            "https://evilsjtu.edu.cn",
            "https://sjtu.edu.cn.example.test/",
            "http://jaccount.sjtu.edu.cn/",
            "https://user@jaccount.sjtu.edu.cn/",
            "https://tauri.localhost/",
            "https://sjtu-course-studio.invalid/jw-extract#fake",
            "data:text/html,hello",
        ] {
            assert!(
                !allowed_navigation(&Url::parse(invalid).unwrap()),
                "{invalid}"
            );
        }
    }

    #[test]
    fn decodes_the_callback_without_forwarding_session_parameters() {
        let source = Url::parse("https://i.sjtu.edu.cn/course").unwrap();
        let raw = json!({
            "url": "https://i.sjtu.edu.cn/course?ticket=mock#session",
            "title": "课表 📚",
            "text": " CS1501；math1205h +%# \n 不属于 选课阶段 "
        });
        let fragment = encode(raw.to_string().as_bytes());
        let callback = Url::parse(&format!(
            "https://{CALLBACK_HOST}{CALLBACK_PATH}#{fragment}"
        ))
        .unwrap();
        assert!(is_callback(&callback));
        assert!(!is_callback(
            &Url::parse("https://sjtu-course-studio.invalid/jw-extract/fake").unwrap()
        ));
        assert!(!is_callback(
            &Url::parse("https://sjtu-course-studio.invalid/jw-extract?x=1#fake").unwrap()
        ));
        let event = extracted_event(callback.fragment(), &source).unwrap();
        assert_eq!(event.url, source.as_str());
        assert_eq!(event.codes, ["CS1501", "MATH1205H"]);
        assert!(event.is_not_selection_period);
        assert_eq!(event.snippet, "CS1501；math1205h +%# 不属于 选课阶段");
        assert_eq!(event.page_title, "课表 📚");
        assert!(event.error.is_none());
        assert!(extracted_event(Some(&fragment), &Url::parse(DEFAULT_URL).unwrap()).is_err());
    }

    #[test]
    fn rejects_malformed_callbacks_and_limits_text_without_cutting_utf8() {
        let source = Url::parse(DEFAULT_URL).unwrap();
        for invalid in [
            None,
            Some("%"),
            Some("%0"),
            Some("%Z2"),
            Some("%FF"),
            Some("not-json"),
        ] {
            assert!(extracted_event(invalid, &source).is_err());
        }
        assert!(decode_fragment(&"x".repeat(MAX_JSON_BYTES + 1)).is_err());
        assert!(decode_fragment(&"%25".repeat(MAX_JSON_BYTES + 1)).is_err());
        assert_eq!(decode_fragment("a+b%2Bc").unwrap(), b"a+b+c");

        let text = format!("CS1501 {}🚀 MATH1205H", "课".repeat(40_957));
        assert!(text.len() > MAX_TEXT_BYTES);
        let raw = json!({"url": DEFAULT_URL, "title": "课表", "text": text});
        let event = extracted_event(Some(&encode(raw.to_string().as_bytes())), &source).unwrap();
        assert_eq!(event.codes, ["CS1501"]);
        assert_eq!(event.snippet.chars().count(), 400);
    }
}
