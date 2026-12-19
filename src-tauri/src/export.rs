use crate::{
    db::CourseData,
    error::{AppError, Result},
    models::{CourseItem, ExportFormat, ExportResult},
};
use chrono::{SecondsFormat, Utc};
use rust_xlsxwriter::{Color, Format, Workbook, Worksheet, XlsxError};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Write,
    path::Path,
};
use tempfile::NamedTempFile;

const SOURCE: &str = "course.sjtu.plus";
const OVERVIEW: &[&str] = &[
    "课号",
    "课程",
    "老师",
    "职称",
    "院系",
    "学分",
    "语言",
    "最近开课",
    "综合评分",
    "平均评分",
    "评分数",
    "1 星",
    "2 星",
    "3 星",
    "4 星",
    "5 星",
    "缓存评价数",
    "来源",
    "生成时间",
    "AI 摘要",
];
const REVIEW_HEADERS: &[&str] = &[
    "课号",
    "课程",
    "老师",
    "学期",
    "填报成绩",
    "星级",
    "点赞",
    "点踩",
    "创建时间",
    "更新时间",
    "来源",
    "生成时间",
    "评价正文",
];

enum Cell<'a> {
    Text(&'a str),
    Number(f64),
    Count(i64),
    Rating(f64, i64),
}

fn overview<'a>(item: &'a CourseData, generated: &'a str) -> Vec<Cell<'a>> {
    let course = &item.course;
    let teacher = course.main_teacher.as_ref();
    let rating = &course.rating;
    let mut cells = vec![
        Cell::Text(&course.code),
        Cell::Text(&course.name),
        Cell::Text(teacher_name(course)),
        Cell::Text(teacher.map_or("", |teacher| &teacher.title)),
        Cell::Text(&course.department),
        Cell::Number(course.credit),
        Cell::Text(&course.language),
        Cell::Text(&course.last_semester),
        Cell::Rating(rating.score, rating.count),
        Cell::Rating(rating.avg, rating.count),
        Cell::Count(rating.count),
    ];
    cells.extend(rating.distribution.into_iter().map(Cell::Count));
    cells.extend([
        Cell::Count(course.cached_review_count),
        Cell::Text(SOURCE),
        Cell::Text(generated),
        Cell::Text(
            item.ai_summary
                .as_ref()
                .map_or("", |summary| summary.content.as_str()),
        ),
    ]);
    cells
}

fn teacher_name(course: &CourseItem) -> &str {
    course
        .main_teacher
        .as_ref()
        .map_or("", |teacher| &teacher.name)
}

fn save_file(path: &Path, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp = NamedTempFile::new_in(parent)?;
    write(temp.as_file_mut())?;
    temp.as_file().sync_all()?;
    // tempfile uses MoveFileExW with MOVEFILE_REPLACE_EXISTING on Windows.
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn sanitize_windows_stem(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control()
            {
                ' '
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        return "课表".into();
    }
    let stem = trimmed.split('.').next().unwrap_or("").trim_end();
    let upper = stem.to_ascii_uppercase();
    let is_reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.chars().count() == 4
            && matches!(upper.chars().last(), Some('1'..='9' | '¹' | '²' | '³')));
    let mut safe = trimmed.to_owned();
    if is_reserved {
        safe.insert(stem.len(), '_');
    }
    safe.chars()
        .take(64)
        .collect::<String>()
        .trim_end_matches(['.', ' '])
        .to_owned()
}

#[tauri::command]
pub async fn save_timetable(
    app: tauri::AppHandle,
    name: String,
    bytes: Vec<u8>,
) -> std::result::Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;

    let filename = Path::new(&name);
    let extension = filename.extension().and_then(|ext| ext.to_str());
    let (label, ext) = match extension {
        Some("png") => ("课表图片", "png"),
        Some("ics") => ("手机日历", "ics"),
        _ => return Err("请选择图片或日历格式".into()),
    };
    let stem = filename
        .file_stem()
        .and_then(|s| s.to_str())
        .map(sanitize_windows_stem)
        .unwrap_or_else(|| "课表".into());
    let safe_name = format!("{stem}.{ext}");
    let dialog = app
        .dialog()
        .file()
        .add_filter(label, &[ext])
        .set_file_name(&safe_name);
    let Some(selected) = dialog.blocking_save_file() else {
        return Ok(false);
    };
    let path = selected
        .into_path()
        .map_err(|_| AppError::Input("请选择保存位置"))?;
    save_file(&path, |file| Ok(file.write_all(&bytes)?))?;
    Ok(true)
}

fn result(path: &Path, row_count: usize, format: ExportFormat) -> ExportResult {
    ExportResult {
        file_path: path.to_string_lossy().into_owned(),
        row_count: row_count as i64,
        format,
    }
}

pub fn markdown(path: &Path, content: &str) -> Result<ExportResult> {
    save_file(path, |file| Ok(file.write_all(content.as_bytes())?))?;
    Ok(result(path, content.lines().count(), ExportFormat::Md))
}

fn csv_text(text: &str) -> String {
    // These prefixes can turn untrusted CSV text into formulas when opened in a spreadsheet.
    let first = text
        .trim_start_matches(|ch: char| ch.is_whitespace() || ch.is_control() || ch == '\u{feff}');
    if first.starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠'])
        || text.starts_with(['\t', '\r', '\n'])
    {
        format!("'{text}")
    } else {
        text.into()
    }
}

pub fn csv(path: &Path, data: &[CourseData]) -> Result<ExportResult> {
    let generated = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    save_file(path, |file| {
        file.write_all(&[0xef, 0xbb, 0xbf])?;
        let mut writer = csv::WriterBuilder::new()
            .terminator(csv::Terminator::CRLF)
            .from_writer(file);
        writer
            .write_record(OVERVIEW)
            .map_err(|_| AppError::Export)?;
        for item in data {
            let fields = overview(item, &generated)
                .into_iter()
                .map(|cell| match cell {
                    Cell::Text(text) => csv_text(text),
                    Cell::Count(count) => count.to_string(),
                    Cell::Number(value) => value.to_string(),
                    Cell::Rating(value, count) if count > 0 && value > 0.0 => format!("{value:.2}"),
                    Cell::Rating(..) => String::new(),
                });
            writer.write_record(fields).map_err(|_| AppError::Export)?;
        }
        Ok(writer.flush()?)
    })?;
    Ok(result(path, data.len(), ExportFormat::Csv))
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
pub enum PlanCell {
    Text(String),
    Number(f64),
}

pub fn excel(
    path: &Path,
    data: &[CourseData],
    plan_rows: &[[PlanCell; 9]],
) -> Result<ExportResult> {
    let (mut book, rows) = workbook(data, plan_rows).map_err(|_| AppError::Export)?;
    save_file(path, |file| {
        book.save_to_writer(file).map_err(|_| AppError::Export)
    })?;
    Ok(result(path, rows, ExportFormat::Xlsx))
}

struct SheetFormats {
    header: Format,
    ratings: [Format; 3],
    wrapped: Format,
}

impl SheetFormats {
    fn new() -> Self {
        Self {
            header: Format::new()
                .set_bold()
                .set_background_color(Color::RGB(0x19344a))
                .set_font_color(Color::White),
            ratings: [0xf7d7da, 0xffedbe, 0xd8efdf].map(|color| {
                Format::new()
                    .set_num_format("0.00")
                    .set_background_color(Color::RGB(color))
            }),
            wrapped: Format::new().set_text_wrap(),
        }
    }

    fn rating(&self, score: f64) -> &Format {
        match score {
            score if score >= 4.5 => &self.ratings[2],
            score if score >= 3.5 => &self.ratings[1],
            _ => &self.ratings[0],
        }
    }
}

fn workbook(
    data: &[CourseData],
    plan_rows: &[[PlanCell; 9]],
) -> std::result::Result<(Workbook, usize), XlsxError> {
    let generated = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    let mut book = Workbook::new();
    book.set_properties(
        &rust_xlsxwriter::DocProperties::new()
            .set_comment(format!("来源 {SOURCE} · 生成时间 {generated}")),
    );
    let styles = SheetFormats::new();
    let widths = [
        14, 32, 15, 13, 20, 8, 12, 16, 12, 12, 10, 8, 8, 8, 8, 8, 14, 20, 24, 64,
    ];
    let sheet = book.add_worksheet();
    setup_sheet(sheet, "课程与老师总览", OVERVIEW, &widths, &styles)?;
    for (index, item) in data.iter().enumerate() {
        write_row(sheet, index as u32 + 1, overview(item, &generated), &styles)?;
    }
    sheet.autofilter(0, 0, data.len() as u32, OVERVIEW.len() as u16 - 1)?;

    let mut teachers = BTreeMap::<&str, BTreeSet<i64>>::new();
    for item in data {
        if let Some(teacher) = &item.course.main_teacher {
            teachers
                .entry(&item.course.code)
                .or_default()
                .insert(teacher.id);
        }
    }
    let sheet = book.add_worksheet();
    setup_sheet(sheet, "同课多老师对比", OVERVIEW, &widths, &styles)?;
    let mut comparison_rows = 0;
    for item in data.iter().filter(|item| {
        item.course.main_teacher.is_some()
            && teachers
                .get(item.course.code.as_str())
                .is_some_and(|ids| ids.len() >= 2)
    }) {
        comparison_rows += 1;
        write_row(sheet, comparison_rows, overview(item, &generated), &styles)?;
    }
    sheet.autofilter(0, 0, comparison_rows, OVERVIEW.len() as u16 - 1)?;

    let sheet = book.add_worksheet();
    setup_sheet(
        sheet,
        "评价明细",
        REVIEW_HEADERS,
        &[14, 32, 15, 16, 12, 8, 8, 8, 24, 24, 20, 24, 76],
        &styles,
    )?;
    let mut review_rows = 0;
    for item in data {
        for review in &item.reviews {
            review_rows += 1;
            let course = &item.course;
            write_row(
                sheet,
                review_rows,
                [
                    Cell::Text(&course.code),
                    Cell::Text(&course.name),
                    Cell::Text(teacher_name(course)),
                    Cell::Text(&review.semester),
                    Cell::Text(&review.score),
                    Cell::Count(review.rating),
                    Cell::Count(review.like_count),
                    Cell::Count(review.dislike_count),
                    Cell::Text(&review.created_at),
                    Cell::Text(&review.updated_at),
                    Cell::Text(SOURCE),
                    Cell::Text(&generated),
                    Cell::Text(&review.content),
                ],
                &styles,
            )?;
        }
    }
    sheet.autofilter(0, 0, review_rows, REVIEW_HEADERS.len() as u16 - 1)?;
    if !plan_rows.is_empty() {
        let sheet = book.add_worksheet();
        setup_sheet(
            sheet,
            "选课方案",
            &[
                "课号",
                "课程名",
                "学分",
                "状态",
                "教学班",
                "授课教师",
                "上课时间",
                "地点",
                "社区评分",
            ],
            &[14, 32, 8, 12, 32, 20, 54, 24, 12],
            &styles,
        )?;
        for (i, row) in plan_rows.iter().enumerate() {
            let cells = row.iter().map(|cell| match cell {
                PlanCell::Text(s) => Cell::Text(s),
                PlanCell::Number(n) => Cell::Number(*n),
            });
            write_row(sheet, i as u32 + 1, cells, &styles)?;
        }
        sheet.autofilter(0, 0, plan_rows.len() as u32, 8)?;
    }
    Ok((
        book,
        plan_rows.len() + data.len() + comparison_rows as usize + review_rows as usize,
    ))
}

fn setup_sheet(
    sheet: &mut Worksheet,
    name: &str,
    headers: &[&str],
    widths: &[u16],
    styles: &SheetFormats,
) -> std::result::Result<(), XlsxError> {
    sheet.set_name(name)?.set_freeze_panes(1, 0)?;
    for (column, (header, width)) in headers.iter().zip(widths).enumerate() {
        sheet
            .set_column_width(column as u16, *width)?
            .write_string_with_format(0, column as u16, *header, &styles.header)?;
    }
    Ok(())
}

fn write_row<'a>(
    sheet: &mut Worksheet,
    row: u32,
    cells: impl IntoIterator<Item = Cell<'a>>,
    styles: &SheetFormats,
) -> std::result::Result<(), XlsxError> {
    let mut cells = cells.into_iter().peekable();
    let mut column = 0;
    while let Some(cell) = cells.next() {
        match cell {
            Cell::Text(text) if cells.peek().is_none() => {
                write_long_text(sheet, row, column, text, styles)?
            }
            Cell::Text(text) => {
                sheet.write_string(row, column, text.chars().take(16383).collect::<String>())?;
            }
            Cell::Count(count) => {
                sheet.write_number(row, column, count as f64)?;
            }
            Cell::Number(value) => {
                sheet.write_number(row, column, value)?;
            }
            Cell::Rating(score, count) if score > 0.0 && count > 0 => {
                sheet.write_number_with_format(row, column, score, styles.rating(score))?;
            }
            Cell::Rating(..) => (),
        }
        column += 1;
    }
    Ok(())
}

fn write_long_text(
    sheet: &mut Worksheet,
    row: u32,
    mut column: u16,
    text: &str,
    styles: &SheetFormats,
) -> std::result::Result<(), XlsxError> {
    let mut start = 0;
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        if units + ch.len_utf16() > 32767 {
            sheet.write_string_with_format(row, column, &text[start..index], &styles.wrapped)?;
            column += 1;
            sheet
                .set_column_width(column, 64)?
                .write_string_with_format(0, column, "续文", &styles.header)?;
            start = index;
            units = 0;
        }
        units += ch.len_utf16();
    }
    sheet.write_string_with_format(row, column, &text[start..], &styles.wrapped)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{RatingInfo, ReviewItem, TeacherInfo};
    use calamine::{open_workbook_auto, Reader};

    #[test]
    fn exports_plan_times_without_review_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plan.xlsx");
        let rows = serde_json::from_str::<Vec<[PlanCell; 9]>>(
            r#"[["A","编程",2,"已选","01","张老师","星期二第3-4节","上院",""]]"#,
        )
        .unwrap();
        assert_eq!(excel(&path, &[], &rows).unwrap().row_count, 1);
        let mut book = open_workbook_auto(&path).unwrap();
        let sheet = book.worksheet_range("选课方案").unwrap();
        assert_eq!(sheet[(1, 6)].to_string(), "星期二第3-4节");
    }

    #[test]
    fn exports_typed_cells_full_review_text_and_safe_bom_csv() {
        let dir = tempfile::tempdir().unwrap();
        let content = "评".repeat(35_000);
        let data = [1, 2].map(|id| CourseData {
            course: CourseItem {
                id,
                code: "CS1501".into(),
                name: "=课程".into(),
                rating: RatingInfo {
                    count: 1,
                    score: 4.9,
                    ..RatingInfo::default()
                },
                main_teacher: Some(TeacherInfo {
                    id,
                    name: format!("老师{id}"),
                    ..TeacherInfo::default()
                }),
                ..CourseItem::default()
            },
            reviews: if id == 1 {
                vec![ReviewItem {
                    content: content.clone(),
                    course_id: id,
                    ..ReviewItem::default()
                }]
            } else {
                vec![]
            },
            ai_summary: None,
        });

        let xlsx = dir.path().join("courses.xlsx");
        assert_eq!(excel(&xlsx, &data, &[]).unwrap().row_count, 5);
        let mut workbook = open_workbook_auto(&xlsx).unwrap();
        assert_eq!(
            workbook.sheet_names(),
            ["课程与老师总览", "同课多老师对比", "评价明细"]
        );
        let overview = workbook.worksheet_range("课程与老师总览").unwrap();
        assert_eq!(overview[(1, 1)], calamine::Data::String("=课程".into()));
        assert_eq!(overview[(1, 8)], calamine::Data::Float(4.9));
        let reviews = workbook.worksheet_range("评价明细").unwrap();
        let output = reviews[(1, 12)].to_string() + &reviews[(1, 13)].to_string();
        assert_eq!(output, content);

        let csv_path = dir.path().join("courses.csv");
        assert_eq!(csv(&csv_path, &data).unwrap().row_count, 2);
        let bytes = std::fs::read(csv_path).unwrap();
        assert!(bytes.starts_with(&[0xef, 0xbb, 0xbf]));
        let mut reader = csv::Reader::from_reader(bytes.as_slice());
        let row = reader.records().next().unwrap().unwrap();
        assert_eq!(&row[1], "'=课程");
        assert_eq!(&row[17], SOURCE);

        assert_eq!(sanitize_windows_stem("CON.backup"), "CON_.backup");
        assert_eq!(sanitize_windows_stem("LPT²"), "LPT²_");
        assert_eq!(sanitize_windows_stem("com³.jpg"), "com³_.jpg");
        assert_eq!(sanitize_windows_stem(&"😀".repeat(65)), "😀".repeat(64));
        assert_eq!(sanitize_windows_stem("CON"), "CON_");
        assert_eq!(sanitize_windows_stem("com1"), "com1_");
        assert_eq!(sanitize_windows_stem("我的课表... "), "我的课表");
        assert_eq!(sanitize_windows_stem("a/b:c*d?e"), "a b c d e");
        assert_eq!(sanitize_windows_stem("..."), "课表");
    }
}
