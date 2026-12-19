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
const MAX_STRUCTURED_BYTES: usize = 48 * 1024;
const MAX_JSON_BYTES: usize = MAX_TEXT_BYTES + 16 * 1024;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(15);

const READ_PAGE: &str = r##"
(() => {
    const maxBytes = 60 * 1024;
    const encoder = new TextEncoder();
    const bytes = new Uint8Array(maxBytes);
    const excluded = "input, textarea, select, button, script, style, template, noscript, [hidden]";
    let structured;
    const section = /\(\d{4}-\d{4}-[123]\)-\w+-\w+/;
    const state = /待筛选|已选上|已选中?|未选上?|已退|落选|选上/;
    const header = /\d{4}\s*[-–—]\s*\d{4}\s*(?:学年度?)?\s*第?\s*[123一二三]\s*学期|20\d\d-20\d\d-[123]|试选|海选|抢选|补退选|补选|退选|初选|本学期选课要求|剩余\s*\d+\s*小时/g;
    function collect(doc, visible, content) {
        const all = selector => Array.from(doc.querySelectorAll(selector)).filter(n => visible.has(n));
        const text = n => content.get(n) || "";
        const attr = (n, key) => n.getAttribute(key) || "";
        const identifier = (n, key) => {
            const value = attr(n, key);
            return /^[\w.-]{1,128}$/.test(value) ? value : "";
        };
        const name = n => [attr(n,"data-jxbmc"), attr(n,"jxbmc"), attr(n,"title"), text(n)]
            .map(s => s.match(section)?.[0]).find(Boolean) || "";
        function position(n) {
            const cell = n.closest("td,[data-xqj]");
            const coords = cell?.id.match(/^([1-7])[-_](\d+)$/);
            const day = Number(cell?.getAttribute("data-xqj") || coords?.[1]) ||
                " 一二三四五六日".indexOf(text(n).match(/星期([一二三四五六日])/)?.[1] || "");
            const startPeriod = Number(cell?.getAttribute("data-djj") || coords?.[2]) || 0;
            const endPeriod = startPeriod ? Math.min(14, startPeriod + (cell?.rowSpan || 1) - 1) : 0;
            return { day: day >= 1 && day <= 7 ? day : 0, startPeriod: startPeriod <= 14 ? startPeriod : 0, endPeriod };
        }
        const table = all("#tjkbtable")[0];
        const anchors = all("a.link-kc").filter(n => !table || n.closest("#tjkbtable") === table);
        const personal = all(".timetable_con");
        if (!anchors.length && !personal.length) return;
        const pageText = text(doc.body || doc.documentElement);
        const headerText = [...new Set(pageText.match(header))].join(" ");
        const title = s => /姓名|学号|账号|密码|凭证|token|cookie|ticket|\d{8,}/i.test(s) ? "" : s.trim();
        if (anchors.length) {
            const links = anchors.map(n => ({
                jxbId: identifier(n,"data-jxb_id"), kchId: identifier(n,"data-kch_id"),
                kklxdm: identifier(n,"data-kklxdm"), bklxId: identifier(n,"data-bklx_id"),
                ...position(n), text: title(text(n))
            }));
            const sidebar = [];
            const seen = new Set();
            for (const n of all("[right_jxb_id],[data-jxb_id],[data-jxbmc],[jxbmc],[title],li,tr")) {
                if (n.closest("#tjkbtable,a.link-kc") || n.querySelector("a.link-kc")) continue;
                let row = n.closest("li,tr") || n;
                if (row === n && !row.matches("li,tr")) {
                    for (let p = n; p && p !== doc.body && !text(p).includes("选课信息"); p = p.parentElement) {
                        if (state.test(text(p))) { row = p; break; }
                    }
                }
                if (seen.has(row)) continue;
                const children = [row, ...row.querySelectorAll("[right_jxb_id],[data-jxb_id],[data-jxbmc],[jxbmc],[title]")].filter(x => visible.has(x));
                const id = children.find(x => x.matches("[right_jxb_id],[data-jxb_id]"));
                const jxbId = id ? identifier(id,"right_jxb_id") || identifier(id,"data-jxb_id") : "";
                const jxbmc = children.map(name).find(Boolean) || "";
                const status = text(row).match(state)?.[0] || "";
                if (!(jxbId || jxbmc) || (!status && !id?.hasAttribute("right_jxb_id") && !pageText.includes("选课信息"))) continue;
                seen.add(row);
                sidebar.push({ jxbId, jxbmc, status });
            }
            const weekdays = new Set(all("#tjkbtable td[data-xqj]").map(n => attr(n,"data-xqj")));
            const hasWeekdayHeaders = [..."一二三四五"].every(d => pageText.includes("星期" + d)) ||
                [..."12345"].every(d => weekdays.has(d));
            const hasTable = !!table?.matches("table") && all("#tjkbtable tr").length > 0;
            structured = { source: "recommended_selection_grid", headerText, hasTable, hasWeekdayHeaders, links, sidebar };
        } else if (!structured) {
            structured = { source: "personal_timetable", headerText,
                hasWeekdayHeaders: [..."一二三四五"].every(d => pageText.includes("星期" + d)), personal: personal.map(n => ({
                jxbmc: name(n) || Array.from(n.querySelectorAll("[title],[jxbmc],[data-jxbmc]")).filter(x => visible.has(x)).map(name).find(Boolean) || "",
                title: title(text(n.querySelector(".title"))), ...position(n),
                text: (text(n).normalize("NFKC").replace(/\s/g,"").replace(/[–—]/g,"-")
                    .match(/(?:第?\d{1,2}(?:[-~至到]第?\d{1,2})?[,、])*第?\d{1,2}(?:[-~至到]第?\d{1,2})?[周节](?:\([单双]周?\)|[单双]周?)?[,、]?/g) || []).join("")
            })) };
        }
    }
    let used = 0;
    function readVisibleText(doc) {
        const root = doc.body || doc.documentElement;
        const win = doc.defaultView;
        if (!root || !win || !root.getClientRects().length) return;
        const visible = new WeakSet([root]);
        const content = new WeakMap();
        const walker = doc.createTreeWalker(
            root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
            {
                acceptNode(node) {
                    if (node.nodeType === Node.ELEMENT_NODE) {
                        if (node.matches(excluded)) return NodeFilter.FILTER_REJECT;
                        const style = win.getComputedStyle(node);
                        if (style.display === "none" || style.opacity === "0" ||
                            style.contentVisibility === "hidden") return NodeFilter.FILTER_REJECT;
                        if (style.visibility === "visible") visible.add(node);
                        return node.matches("iframe, frame") && style.visibility === "visible"
                            ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
                    }
                    const parent = node.parentElement;
                    return parent && win.getComputedStyle(parent).visibility === "visible"
                        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
                }
            }
        );
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                // contentDocument is available only when the browser permits same-origin access.
                if (node.contentDocument) readVisibleText(node.contentDocument);
                continue;
            }
            const text = node.textContent.trim();
            if (!text) continue;
            for (let p = node.parentElement; p; p = p.parentElement) {
                const old = content.get(p) || "";
                if (old.length < maxBytes) content.set(p, old + text.slice(0, maxBytes - old.length));
            }
            if (maxBytes - used < 5) continue;
            if (used) bytes[used++] = 10;
            const { written } = encoder.encodeInto(text, bytes.subarray(used));
            used += written;
        }
        try { collect(doc, visible, content); } catch { /* keep visible course codes */ }
    }
    readVisibleText(document);
    const page = new URL(location.href);
    page.search = "";
    page.hash = "";
    // Keep the legacy code and selection-period fallback without forwarding arbitrary page text.
    const raw = new TextDecoder().decode(bytes.subarray(0, used)).normalize("NFKC");
    const payload = {
        url: page.href,
        title: document.title.match(/推荐课表|个人课表|教学信息服务网|网上选课|选课系统/)?.[0] || "教务页面",
        text: (raw.match(/\b[a-z]{2,6}\d{3,4}[a-z0-9]{0,4}\b|不\s*属\s*于\s*选\s*课\s*阶\s*段/gi) || []).join(" ")
    };
    if (structured && encoder.encode(JSON.stringify(structured)).length <= 48 * 1024) {
        payload.structured = structured;
    }
    window.location.href = "https://sjtu-course-studio.invalid/jw-extract#" +
        encodeURIComponent(JSON.stringify(payload));
})();
"##;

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
    structured: Option<serde_json::Value>,
}

fn validated_grid(value: serde_json::Value, codes: &mut String) -> Option<String> {
    let json = serde_json::to_string(&value).ok()?;
    if json.len() > MAX_STRUCTURED_BYTES {
        return None;
    }
    let obj = value.as_object()?;
    let groups: &[(&str, &[&str])] = match value["source"].as_str()? {
        "recommended_selection_grid" => &[
            ("links", &["jxbId", "kchId", "kklxdm", "bklxId", "text"]),
            ("sidebar", &["jxbId", "jxbmc", "status"]),
        ],
        "personal_timetable" => &[("personal", &["jxbmc", "title", "text"])],
        _ => return None,
    };
    let safe = |s: &str| {
        let lower = s.to_ascii_lowercase();
        s.len() <= 1024
            && !["姓名", "学号", "密码", "cookie", "token", "ticket="]
                .iter()
                .any(|word| lower.contains(word))
    };
    for (key, v) in obj {
        match key.as_str() {
            "source" => (),
            "headerText" if safe(v.as_str()?) => (),
            "hasWeekdayHeaders" if v.is_boolean() => (),
            "hasTable" if groups.len() == 2 && v.is_boolean() => (),
            _ if groups.iter().any(|(name, _)| key == name) => (),
            _ => return None,
        }
    }
    let mut extra = String::new();
    for &(group, strings) in groups {
        if group == "sidebar" && !obj.contains_key(group) {
            continue;
        }
        let rows = value[group].as_array()?;
        if group != "sidebar" && rows.is_empty() {
            return None;
        }
        for row in rows {
            let fields = row.as_object()?;
            if group == "sidebar" {
                if !["jxbId", "jxbmc"]
                    .iter()
                    .any(|key| row[key].as_str().is_some_and(|s| !s.is_empty()))
                {
                    return None;
                }
            } else {
                row["text"].as_str()?;
                let start = row["startPeriod"].as_u64().unwrap_or(0);
                if row["endPeriod"].as_u64().is_some_and(|end| end < start) {
                    return None;
                }
            }
            for (key, v) in fields {
                match key.as_str() {
                    "day" if group != "sidebar" && v.as_u64()? <= 7 => (),
                    "startPeriod" | "endPeriod" if group != "sidebar" && v.as_u64()? <= 14 => (),
                    field if strings.contains(&field) && safe(v.as_str()?) => {
                        let text = v.as_str()?;
                        if matches!(field, "jxbId" | "kchId" | "kklxdm" | "bklxId")
                            && (text.len() > 128
                                || !text
                                    .bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)))
                        {
                            return None;
                        }
                        if matches!(field, "kchId" | "jxbmc") {
                            extra.push('\n');
                            extra.push_str(text);
                        }
                    }
                    _ => return None,
                }
            }
        }
    }
    codes.push_str(&extra);
    Some(json)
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
    let mut code_text = text.to_owned();
    let structured_json = page
        .structured
        .and_then(|v| validated_grid(v, &mut code_text));
    Ok(JwExtractedEvent {
        structured_json,
        url: source.to_string(),
        page_title: page.title.chars().take(256).collect(),
        codes: parser::parse_course_codes(&code_text).codes,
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
        assert!(event.structured_json.is_none());
        assert!(serde_json::to_value(&event)
            .unwrap()
            .get("structuredJson")
            .is_none());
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

    #[test]
    fn structured_callback_is_bounded_and_allowlisted() {
        let source = Url::parse(DEFAULT_URL).unwrap();
        let read = |grid| {
            let raw =
                json!({"url": DEFAULT_URL, "title": "", "text": "CS1501", "structured": grid});
            extracted_event(Some(&encode(raw.to_string().as_bytes())), &source).unwrap()
        };
        let grid = json!({"source":"recommended_selection_grid","headerText":"试选",
            "links":[{"jxbId":"a","kchId":"ME2234","day":1,"text":"系统模型"}],
            "sidebar":[{"jxbmc":"(2026-2027-2)-PE004C02-07","status":"待筛选"}]});
        let event = read(grid.clone());
        assert_eq!(event.codes, ["CS1501", "ME2234", "PE004C02"]);
        assert_eq!(
            serde_json::to_value(event).unwrap()["structuredJson"],
            grid.to_string()
        );
        let row = json!({"jxbmc":"(2026-2027-2)-PE004C02-07","text":"2-17周"});
        assert!(
            read(json!({"source":"personal_timetable","personal":[row.clone()]}))
                .structured_json
                .is_some()
        );
        let oversized = json!({"source":"personal_timetable","personal":vec![row;1000]});
        assert!(oversized.to_string().len() > MAX_STRUCTURED_BYTES);
        let mut forbidden = grid.clone();
        forbidden["links"][0]["cookie"] = json!("secret");
        let mut long = grid;
        long["headerText"] = json!("课".repeat(500));
        for invalid in [forbidden, long, oversized, json!({"source":"other"})] {
            let event = read(invalid);
            assert!(event.structured_json.is_none());
            assert_eq!(event.codes, ["CS1501"]);
        }
    }
}
