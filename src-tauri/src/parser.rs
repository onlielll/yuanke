use crate::{
    error::{AppError, Result},
    models::ParsedCodesResult,
};
use calamine::{open_workbook_auto, Reader};
use regex::Regex;
use std::{collections::BTreeSet, fs, path::Path, sync::LazyLock};

static COURSE_CODE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?-u:\b)(?i-u:[A-Z]{2,6}[0-9]{3,4}[A-Z0-9]{0,4})(?-u:\b)")
        .expect("valid course code pattern")
});

pub(crate) fn repair_teacher_name(name: String) -> String {
    // Course+ ships this spelling with replacement question marks.
    if name.contains("Miko？aj？Bojańczyk") || name.contains("Miko?aj?Bojańczyk") {
        name.replace("Miko？aj？Bojańczyk", "Mikołaj Bojańczyk")
            .replace("Miko?aj?Bojańczyk", "Mikołaj Bojańczyk")
    } else {
        name
    }
}

pub fn parse_course_codes(raw_text: &str) -> ParsedCodesResult {
    let mut codes = BTreeSet::new();
    let mut raw_count = 0;
    scan_codes(raw_text, &mut codes, &mut raw_count);
    ParsedCodesResult {
        codes: codes.into_iter().collect(),
        raw_count,
    }
}

fn normalize_fullwidth_ascii(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.chars().any(|ch| ('\u{FF01}'..='\u{FF5E}').contains(&ch)) {
        return std::borrow::Cow::Borrowed(text);
    }
    let converted: String = text
        .chars()
        .map(|ch| {
            if ('\u{FF01}'..='\u{FF5E}').contains(&ch) {
                char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch)
            } else {
                ch
            }
        })
        .collect();
    std::borrow::Cow::Owned(converted)
}

fn scan_codes(text: &str, codes: &mut BTreeSet<String>, raw_count: &mut i64) {
    let normalized = normalize_fullwidth_ascii(text);
    for matched in COURSE_CODE.find_iter(&normalized) {
        let code = matched.as_str().to_ascii_uppercase();
        if !is_non_course_token(&code) {
            *raw_count += 1;
            codes.insert(code);
        }
    }
}

fn is_non_course_token(code: &str) -> bool {
    let prefix = code.trim_end_matches(|ch: char| ch.is_ascii_digit());
    prefix.len() < code.len() && matches!(prefix, "UTF" | "ISO" | "HTTP" | "HTML" | "XLSX" | "DOCX")
}

pub fn normalize_code(code: &str) -> String {
    code.chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<String>()
        .to_ascii_uppercase()
}

pub fn is_course_code(code: &str) -> bool {
    COURSE_CODE.find(code).is_some_and(|matched| {
        matched.as_str() == code && !is_non_course_token(&code.to_ascii_uppercase())
    })
}

fn read_text(path: &Path) -> Result<String> {
    let bytes = fs::read(path)?;
    let invalid = || AppError::Input("无法识别文本编码，请使用 UTF-8 或带 BOM 的 UTF-16 文件");
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little_endian = bytes[0] == 0xff;
        let units = bytes[2..].chunks_exact(2);
        if !units.remainder().is_empty() {
            return Err(invalid());
        }
        let units = units
            .map(|bytes| {
                let pair = [bytes[0], bytes[1]];
                if little_endian {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            })
            .collect::<Vec<_>>();
        return String::from_utf16(&units).map_err(|_| invalid());
    }
    String::from_utf8(bytes).map_err(|_| invalid())
}

const MAX_IMPORT_FILE_BYTES: u64 = 50 * 1024 * 1024;

pub fn parse_course_codes_from_file(path: &Path) -> Result<ParsedCodesResult> {
    let metadata = fs::metadata(path)?;
    if metadata.len() > MAX_IMPORT_FILE_BYTES {
        return Err(AppError::Input("导入文件超过 50 MB 大小上限"));
    }
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut codes = BTreeSet::new();
    let mut raw_count = 0;
    match extension.as_str() {
        "txt" => return Ok(parse_course_codes(&read_text(path)?)),
        "csv" => {
            let text = read_text(path)?;
            let mut reader = csv::ReaderBuilder::new()
                .has_headers(false)
                .flexible(true)
                .from_reader(text.as_bytes());
            for record in reader.records() {
                let record = record.map_err(|_| AppError::Spreadsheet)?;
                for field in &record {
                    scan_codes(field, &mut codes, &mut raw_count);
                }
            }
        }
        "xls" | "xlsx" => {
            let mut workbook = open_workbook_auto(path).map_err(|_| AppError::Spreadsheet)?;
            for name in workbook.sheet_names() {
                let range = workbook
                    .worksheet_range(&name)
                    .map_err(|_| AppError::Spreadsheet)?;
                for (_, _, cell) in range.used_cells() {
                    scan_codes(&cell.to_string(), &mut codes, &mut raw_count);
                }
            }
        }
        _ => return Err(AppError::Input("文件格式须为 TXT、CSV、XLS 或 XLSX")),
    }
    Ok(ParsedCodesResult {
        codes: codes.into_iter().collect(),
        raw_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_codes_without_matching_larger_identifiers_or_years() {
        let result = parse_course_codes(
            "课程math1205h、CS1501, se2322, PE001 MARX1205 EE1204 ENGL1401 NIS1331 AU2301 cs1501 hello 2026 ABCDEFG1234 X1234 X_CS1501 CS1501HELLO"
        );
        assert_eq!(
            result.codes,
            [
                "AU2301",
                "CS1501",
                "EE1204",
                "ENGL1401",
                "MARX1205",
                "MATH1205H",
                "NIS1331",
                "PE001",
                "SE2322"
            ]
        );
        assert_eq!(result.raw_count, 10);
    }

    #[test]
    fn reads_spreadsheet_all_sheets_and_csv() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("courses.XLSX");
        let mut workbook = rust_xlsxwriter::Workbook::new();
        workbook
            .add_worksheet()
            .write_string(0, 0, "CS1501")
            .unwrap();
        workbook
            .add_worksheet()
            .write_string(2, 1, "MATH1205H")
            .unwrap();
        workbook.save(&path).unwrap();
        assert_eq!(
            parse_course_codes_from_file(&path).unwrap().codes,
            ["CS1501", "MATH1205H"]
        );
        let path = dir.path().join("codes.csv");
        fs::write(&path, "\u{feff}课号,说明\ncs1501,选修").unwrap();
        assert_eq!(
            parse_course_codes_from_file(&path).unwrap().codes,
            ["CS1501"]
        );
    }

    #[test]
    fn reads_utf16_csv_and_matches_the_paste_preview() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("codes.csv");
        let mut bytes = vec![0xff, 0xfe];
        for unit in "课号,说明\r\nCS123456,\"math1205h, ISO9001\"".encode_utf16() {
            bytes.extend(unit.to_le_bytes());
        }
        fs::write(&path, bytes).unwrap();
        let parsed = parse_course_codes_from_file(&path).unwrap();
        assert_eq!(parsed.codes, ["CS123456", "MATH1205H"]);
        assert_eq!(parsed.raw_count, 2);
        assert!(is_course_code("CS123456"));
        assert!(!is_course_code("ISO9001"));
    }
}
