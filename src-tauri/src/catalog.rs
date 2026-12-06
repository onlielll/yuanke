use crate::{
    api_client::{http_client, response_json},
    error::{AppError, Result},
    models::{CatalogLesson, CatalogSemester, TimeSlot},
    parser::{normalize_code, repair_teacher_name},
};
use regex::Regex;
use reqwest::Client;
use serde::{de::DeserializeOwned, Deserialize, Deserializer};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, str::FromStr, sync::LazyLock, time::Duration};

const BASE_URL: &str = "https://geek.sjtu.edu.cn/course-plus-data";
const DEFAULT_WEEK_MASK: u32 = 0xFFFF;
const MAX_PERIOD: u8 = 14;
static TERM_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[0-9]{4}-[0-9]{4}_[123]\z").expect("valid term ID pattern"));
static SCHEDULE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:星期|礼拜|周)(?<day>[一二三四五六日天1-7])(?<periods>[第0-9至到~节,、-]+节)(?:\{(?<brace>[^}]*)\}|\((?<paren>(?:[^()]|\([单双]周?\))*)\))?")
        .expect("valid schedule pattern")
});
static PERIOD_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A第?([0-9]{1,2})(?:[-~至到]第?([0-9]{1,2}))?节?\z").expect("valid period range")
});
static WEEK_RANGE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A第?(?<start>[0-9]{1,2})周?(?:[-~至到]第?(?<end>[0-9]{1,2})周?)?(?:\((?<paren_parity>[单双])周?\)|(?<bare_parity>[单双]))?周?\z")
        .expect("valid week pattern")
});

pub fn validate_term_id(term_id: &str) -> Result<()> {
    if !TERM_ID.is_match(term_id) {
        return Err(AppError::Input("学期格式无效"));
    }
    Ok(())
}

pub fn group_names(groups: &str) -> impl Iterator<Item = &str> {
    groups
        .split([';', '；'])
        .map(str::trim)
        .filter(|name| !name.is_empty() && *name != "无")
}

pub struct CatalogClient {
    client: Client,
}

impl CatalogClient {
    pub fn new() -> Result<Self> {
        Ok(Self {
            client: http_client(Duration::from_secs(45))?,
        })
    }

    async fn get<T: DeserializeOwned>(&self, file: &str) -> Result<T> {
        let response = self
            .client
            .get(format!("{BASE_URL}/{file}"))
            .send()
            .await
            .map_err(|_| AppError::Network)?;
        if !response.status().is_success() {
            return Err(AppError::CatalogHttp(response.status().as_u16()));
        }
        response_json(response).await
    }

    pub async fn semesters(&self) -> Result<Vec<CatalogSemester>> {
        let entries: Vec<SemesterApi> = self.get("lessonData_index.json").await?;
        entries.into_iter().map(CatalogSemester::try_from).collect()
    }

    pub async fn lessons(&self, term_id: &str) -> Result<Vec<CatalogLesson>> {
        validate_term_id(term_id)?;
        let entries: Vec<LessonApi> = self.get(&format!("lessonData_{term_id}.json")).await?;
        aggregate_lessons(entries, term_id)
    }
}

fn aggregate_lessons(entries: Vec<LessonApi>, term_id: &str) -> Result<Vec<CatalogLesson>> {
    let mut groups: BTreeMap<String, (CatalogLesson, Vec<LessonApi>)> = BTreeMap::new();
    for row in entries {
        let key = row.jxb_id.as_deref().unwrap_or("").trim();
        if let Some((_, rows)) = groups.get_mut(key) {
            rows.push(row);
        } else {
            let lesson = row.clone().into_lesson(term_id)?;
            groups
                .entry(lesson.jxb_id.clone())
                .or_insert_with(|| (lesson, Vec::new()))
                .1
                .push(row);
        }
    }
    Ok(groups
        .into_values()
        .map(|(mut lesson, rows)| {
            lesson.time_slots = class_slots(&rows);
            lesson
        })
        .collect())
}

fn class_slots(rows: &[LessonApi]) -> Vec<TimeSlot> {
    let mut exact: Vec<TimeSlot> = Vec::new();
    let mut descriptions = Vec::new();
    for row in rows {
        let room = row.cdmc.as_deref().unwrap_or("").trim();
        let has_masks = matches!(row.xqj, Some(1..=7))
            && row.jc.unwrap_or_default() & 0x3fff != 0
            && row.zcd.unwrap_or_default() != 0;
        if has_masks {
            for mut slot in parse_schedule_slots("", "", "", row.xqj, row.jc, row.zcd) {
                slot.location = room.to_owned();
                if let Some(same) = exact.iter_mut().find(|s| {
                    s.day == slot.day
                        && s.start_period == slot.start_period
                        && s.end_period == slot.end_period
                        && s.location == room
                }) {
                    same.week_mask |= slot.week_mask;
                } else {
                    exact.push(slot);
                }
            }
        }
        let slots = parse_schedule_slots(
            row.sksj.as_deref().unwrap_or(""),
            if has_masks {
                ""
            } else {
                row.jxdd.as_deref().unwrap_or("")
            },
            if has_masks { "" } else { room },
            if has_masks { None } else { row.xqj },
            row.jc,
            row.zcd,
        );
        for slot in slots {
            if !descriptions.contains(&slot) {
                descriptions.push(slot);
            }
        }
    }
    // Some historical records only describe a meeting in the readable schedule.
    let mut extra = Vec::new();
    for slot in descriptions {
        let mut runs: Vec<TimeSlot> = Vec::new();
        for p in slot.start_period..=slot.end_period {
            let mut missing = slot.week_mask;
            for known in &mut exact {
                if known.day == slot.day && (known.start_period..=known.end_period).contains(&p) {
                    if known.week_mask == slot.week_mask {
                        known.weeks_text.clone_from(&slot.weeks_text);
                    }
                    missing = if slot.weeks_text.is_empty() {
                        0
                    } else {
                        missing & !known.week_mask
                    };
                }
            }
            if missing == 0 {
                continue;
            }
            if let Some(last) = runs
                .last_mut()
                .filter(|s| s.end_period + 1 == p && s.week_mask == missing)
            {
                last.end_period = p;
            } else {
                runs.push(TimeSlot {
                    start_period: p,
                    end_period: p,
                    week_mask: missing,
                    weeks_text: if missing == slot.week_mask {
                        slot.weeks_text.clone()
                    } else {
                        String::new()
                    },
                    ..slot.clone()
                });
            }
        }
        extra.extend(runs);
    }
    exact.extend(extra);
    exact
}

#[derive(Deserialize)]
struct SemesterApi {
    year: String,
    semester: String,
    updated_at: Option<String>,
    first_day: Option<String>,
}

impl TryFrom<SemesterApi> for CatalogSemester {
    type Error = AppError;

    fn try_from(entry: SemesterApi) -> Result<Self> {
        let term_id = format!("{}_{}", entry.year, entry.semester);
        validate_term_id(&term_id).map_err(|_| AppError::Response)?;
        Ok(Self {
            term_id,
            year: entry.year,
            semester: entry.semester,
            updated_at: entry.updated_at.unwrap_or_default(),
            first_day: entry.first_day.unwrap_or_default(),
            ..Self::default()
        })
    }
}

#[derive(Clone, Deserialize)]
struct LessonApi {
    kch: String,
    kcmc: String,
    jxb_id: Option<String>,
    jxbmc: Option<String>,
    #[serde(default, deserialize_with = "optional_number")]
    xf: Option<f64>,
    kkxy: Option<String>,
    zjs: Option<String>,
    #[serde(default, deserialize_with = "optional_number")]
    main_teacher_id: Option<i64>,
    #[serde(default, deserialize_with = "optional_number")]
    zjsgh: Option<String>,
    jszc: Option<String>,
    sksj: Option<String>,
    jxdd: Option<String>,
    cdmc: Option<String>,
    xqmc: Option<String>,
    jxbzc: Option<String>,
    kcxzmc: Option<String>,
    xkbz: Option<String>,
    #[serde(default, deserialize_with = "optional_number")]
    xkrs: Option<i64>,
    #[serde(default, deserialize_with = "optional_number")]
    jxbrs: Option<i64>,
    #[serde(default, deserialize_with = "optional_number")]
    xqj: Option<u8>,
    #[serde(default, deserialize_with = "optional_number")]
    jc: Option<u32>,
    #[serde(default, deserialize_with = "optional_number")]
    zcd: Option<u32>,
}

fn optional_number<'de, T: FromStr, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    Ok(match Value::deserialize(deserializer)? {
        Value::Number(number) => number.to_string().parse().ok(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    })
}

impl LessonApi {
    fn into_lesson(self, term_id: &str) -> Result<CatalogLesson> {
        let code = normalize_code(&self.kch);
        if code.is_empty() {
            return Err(AppError::Response);
        }
        let jxbmc = self.jxbmc.unwrap_or_default();
        let main_teacher = self.zjs.unwrap_or_default();
        let schedule_text = self.sksj.unwrap_or_default();
        let jxdd = self.jxdd.unwrap_or_default();
        let cdmc = self.cdmc.unwrap_or_default();
        let location = if jxdd.trim().is_empty() {
            cdmc.trim()
        } else {
            jxdd.trim()
        };
        let teachers = self.jszc.unwrap_or_default();
        let jxb_id = self
            .jxb_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!(
                    "class:{}",
                    serde_json::json!([
                        term_id,
                        code,
                        jxbmc.trim(),
                        main_teacher.trim(),
                        teachers.trim(),
                        schedule_text.trim(),
                        self.xqj,
                        self.jc,
                        self.zcd,
                        location
                    ])
                )
            });
        let credit = self
            .xf
            .filter(|value| value.is_finite())
            .unwrap_or_default();
        Ok(CatalogLesson {
            term_id: term_id.into(),
            jxb_id,
            jxbmc,
            code,
            name: self.kcmc,
            credit,
            department: self.kkxy.unwrap_or_default(),
            main_teacher: repair_teacher_name(main_teacher),
            main_teacher_id: self.main_teacher_id.filter(|id| *id > 0),
            main_teacher_code: self.zjsgh.unwrap_or_default(),
            teachers: repair_teacher_name(teachers),
            schedule_text,
            time_slots: Vec::new(),
            location: location.into(),
            campus: self.xqmc.unwrap_or_default(),
            jxbzc: self.jxbzc.unwrap_or_default(),
            course_nature: self.kcxzmc.unwrap_or_default(),
            note: self.xkbz.unwrap_or_default(),
            enrolled_count: self.xkrs.unwrap_or_default(),
            capacity: self.jxbrs.unwrap_or_default(),
        })
    }
}

// Recognize picks saved with the previous desktop fallback when the term is reinstalled.
pub fn legacy_class_id(lesson: &CatalogLesson) -> String {
    if !lesson.jxbmc.trim().is_empty() {
        return lesson.jxbmc.trim().to_owned();
    }
    let key = serde_json::json!([lesson.code, lesson.main_teacher, lesson.schedule_text]);
    hex::encode(Sha256::digest(key.to_string()))
}

fn normalize_schedule(text: &str) -> String {
    text.chars()
        .filter(|ch| !ch.is_whitespace())
        .map(|ch| match ch {
            '０'..='９' => {
                char::from_u32(ch as u32 - '０' as u32 + '0' as u32).expect("ASCII digit")
            }
            '－' | '–' | '—' | '−' => '-',
            '～' | '〜' => '~',
            '｛' => '{',
            '｝' => '}',
            '，' => ',',
            '（' => '(',
            '）' => ')',
            ch => ch,
        })
        .collect()
}

fn parse_week_mask(weeks: &str) -> Option<u32> {
    let weeks = normalize_schedule(weeks);
    let mut mask = 0;
    for range in weeks.split([',', '，', '、']) {
        let fields = WEEK_RANGE.captures(range)?;
        let start: u8 = fields["start"].parse().ok()?;
        let end = fields
            .name("end")
            .map_or(Some(start), |field| field.as_str().parse().ok())?;
        if start == 0 || start > end || end > 32 {
            return None;
        }
        let parity = fields
            .name("paren_parity")
            .or_else(|| fields.name("bare_parity"))
            .map(|field| field.as_str());
        for week in start..=end {
            if parity.is_none() || (week % 2 == 1) == (parity == Some("单")) {
                mask |= 1u32 << (week - 1);
            }
        }
    }
    Some(mask)
}

pub fn parse_schedule_slots(
    sksj: &str,
    jxdd: &str,
    cdmc: &str,
    xqj: Option<u8>,
    jc: Option<u32>,
    zcd: Option<u32>,
) -> Vec<TimeSlot> {
    let fallback_weeks = zcd.unwrap_or(DEFAULT_WEEK_MASK);
    let locations: Vec<_> = jxdd.split([';', '；', '\n']).map(str::trim).collect();
    let rooms: Vec<_> = cdmc.split([';', '；', '\n']).map(str::trim).collect();
    let segments = sksj.split([';', '；', '\n']).count();
    let aligned = locations.len() == segments;
    let location = |index: usize| {
        locations
            .get(index)
            .filter(|room| aligned && !room.is_empty())
            .or_else(|| rooms.get(index).filter(|_| rooms.len() == segments))
            .or_else(|| (rooms.len() == 1).then(|| &rooms[0]))
            .copied()
            .unwrap_or("")
            .to_owned()
    };
    let mut slots = Vec::new();
    let mut incomplete = false;
    for (index, segment) in sksj.split([';', '；', '\n']).enumerate() {
        let normalized = normalize_schedule(segment);
        if normalized.is_empty() {
            continue;
        }
        let Some(fields) = SCHEDULE.captures(&normalized) else {
            incomplete = true;
            continue;
        };
        let day = match &fields["day"] {
            "一" | "1" => 1,
            "二" | "2" => 2,
            "三" | "3" => 3,
            "四" | "4" => 4,
            "五" | "5" => 5,
            "六" | "6" => 6,
            _ => 7,
        };
        let weeks_text = fields
            .name("brace")
            .or_else(|| fields.name("paren"))
            .map_or("", |m| m.as_str());
        let parsed_weeks = parse_week_mask(weeks_text);
        incomplete |= fields[0] != normalized || (!weeks_text.is_empty() && parsed_weeks.is_none());
        for part in fields["periods"].split([',', '、']) {
            let Some(bounds) = PERIOD_RANGE.captures(part) else {
                incomplete = true;
                continue;
            };
            let start_period: u8 = bounds[1].parse().expect("one or two digits");
            let end_period = bounds.get(2).map_or(start_period, |m| {
                m.as_str().parse().expect("one or two digits")
            });
            if start_period == 0 || start_period > end_period || end_period > MAX_PERIOD {
                incomplete = true;
                continue;
            }
            slots.push(TimeSlot {
                day,
                start_period,
                end_period,
                weeks_text: weeks_text.into(),
                week_mask: parsed_weeks.unwrap_or(fallback_weeks),
                location: location(index),
            });
        }
    }
    if !incomplete && !slots.is_empty() {
        return slots;
    }
    if let Some(day) = xqj.filter(|day| (1..=7).contains(day)) {
        let mut extra: Vec<TimeSlot> = Vec::new();
        for p in 1..=MAX_PERIOD {
            if jc.unwrap_or_default() & (1 << (p - 1)) == 0 {
                continue;
            }
            let missing = slots
                .iter()
                .filter(|s| s.day == day && (s.start_period..=s.end_period).contains(&p))
                .fold(fallback_weeks, |mask, s| mask & !s.week_mask);
            if missing == 0 {
                continue;
            }
            if let Some(previous) = extra
                .last_mut()
                .filter(|s| s.end_period + 1 == p && s.week_mask == missing)
            {
                previous.end_period = p;
            } else {
                extra.push(TimeSlot {
                    day,
                    start_period: p,
                    end_period: p,
                    weeks_text: String::new(),
                    week_mask: missing,
                    location: location(0),
                });
            }
        }
        slots.extend(extra);
    }
    slots
}

pub fn slots_conflict(a: &[TimeSlot], b: &[TimeSlot]) -> bool {
    a.iter().any(|a| {
        b.iter().any(|b| {
            a.day == b.day
                && a.start_period <= b.end_period
                && b.start_period <= a.end_period
                && a.week_mask & b.week_mask != 0
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn real_classrooms_follow_each_rows_day_period_and_weeks() {
        let file = std::fs::File::open(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../public/catalog/2026-2027_1.json"
        ))
        .unwrap();
        let rows: Vec<LessonApi> = serde_json::from_reader(file).unwrap();
        let lessons = aggregate_lessons(
            rows.into_iter()
                .filter(|r| r.kch == "ECE2700J" || r.kch == "MATH1560J")
                .collect(),
            "2026-2027_1",
        )
        .unwrap();
        let meetings = |id: &str| {
            let lesson = lessons.iter().find(|l| l.jxb_id == id).unwrap();
            lesson
                .time_slots
                .iter()
                .map(|s| {
                    (
                        s.day,
                        s.start_period,
                        s.end_period,
                        s.week_mask,
                        s.location.as_str(),
                    )
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            meetings("52B303BA8022B0F0E065F8163EE1DCCC"),
            [
                (1, 9, 10, 16383, "东上院212"),
                (3, 9, 10, 1092, ""),
                (3, 9, 10, 2184, "下院114"),
                (3, 9, 10, 13107, "东上院315"),
            ]
        );
        assert_eq!(
            meetings("526015C2500E2491E065F8163EE1DCCC"),
            [
                (1, 1, 2, 8191, "东下院405"),
                (3, 1, 2, 255, "东上院100"),
                (3, 1, 2, 7936, "东中院1-107"),
                (4, 11, 12, 2730, "下院115"),
            ]
        );
    }

    #[test]
    fn validates_term_ids_before_request_paths_are_built() {
        for id in ["2026-2027_1", "2027-2028_2", "2025-2026_3"] {
            assert!(validate_term_id(id).is_ok(), "{id}");
        }
        for id in [
            "2026-2027_1\n",
            "2026-2027_1/../secret",
            "2026-2027_1%2F",
            "2026-2027_1?x=y",
            "2026-2027_4",
            "２０２６-2027_1",
            "../2026-2027_1",
        ] {
            assert!(validate_term_id(id).is_err(), "{id}");
        }
    }

    #[test]
    fn parses_multiple_days_single_periods_and_mixed_week_masks() {
        let slots = parse_schedule_slots(
            "星期一第1-2节{1-3周,5-15周(单)};星期四第9-10节{4-16周}；星期天 第３节｛2～16周（双）｝",
            " 东上院 A100 ；; 东中院 B3",
            "备用教室",
            Some(3),
            Some(0b10000),
            Some(0),
        );
        assert_eq!(slots.len(), 3);
        assert_eq!(
            slots[0],
            TimeSlot {
                day: 1,
                start_period: 1,
                end_period: 2,
                weeks_text: "1-3周,5-15周(单)".into(),
                week_mask: 0x5557,
                location: "东上院 A100".into(),
            }
        );
        assert_eq!(
            (slots[1].day, slots[1].start_period, slots[1].end_period),
            (4, 9, 10)
        );
        assert_eq!(slots[1].week_mask, 0xfff8);
        assert_eq!(slots[1].location, "备用教室");
        assert_eq!(
            (slots[2].day, slots[2].start_period, slots[2].end_period),
            (7, 3, 3)
        );
        assert_eq!(slots[2].week_mask, 0xaaaa);
        assert_eq!(slots[2].location, "东中院 B3");

        let all_weeks = parse_schedule_slots("星期二第4节{1-16周}", "", "", None, None, None);
        assert_eq!(all_weeks[0].week_mask, 0xffff);
        assert_eq!(parse_week_mask("1周、3周、32周"), Some(0x8000_0005));
    }

    #[test]
    fn falls_back_to_explicit_week_masks_and_contiguous_period_runs() {
        let slots = parse_schedule_slots(
            "待定",
            "",
            "教室",
            Some(7),
            Some(0b0010_1100_1000_1011),
            Some(0x12),
        );
        assert_eq!(
            slots
                .iter()
                .map(|s| (s.start_period, s.end_period))
                .collect::<Vec<_>>(),
            [(1, 2), (4, 4), (8, 8), (11, 12), (14, 14)]
        );
        assert!(slots
            .iter()
            .all(|s| s.day == 7 && s.week_mask == 0x12 && s.location == "教室"));
        let slots = parse_schedule_slots("星期五第2节{未知}", "", "", Some(1), Some(1), Some(5));
        assert_eq!(
            (slots[0].day, slots[0].start_period, slots[0].week_mask),
            (5, 2, 5)
        );
        let slots = parse_schedule_slots("星期五第2节", "", "", None, None, None);
        assert_eq!(slots[0].week_mask, 0xffff);
        assert!(parse_schedule_slots("星期一第0节", "", "", Some(8), Some(7), None).is_empty());
        assert!(parse_schedule_slots("星期一第15节", "", "", Some(1), Some(0), None).is_empty());
    }

    #[test]
    fn multiple_periods_share_week_parity_and_keep_the_other_segments() {
        for (text, mask) in [
            ("星期一第1-2,9-10节(1-16周(单))", 0x5555),
            ("星期一第1-2节,9-10节{1-16周(双)}", 0xaaaa),
        ] {
            let text = format!("{text}；星期三第3-4节(1-16周)\n待公布");
            let slots = parse_schedule_slots(&text, "", "", Some(5), Some(8), Some(3));
            assert_eq!(
                slots
                    .iter()
                    .map(|s| (s.day, s.start_period, s.end_period, s.week_mask))
                    .collect::<Vec<_>>(),
                [
                    (1, 1, 2, mask),
                    (1, 9, 10, mask),
                    (3, 3, 4, 0xffff),
                    (5, 4, 4, 3)
                ]
            );
            let monday = parse_schedule_slots("星期一第10节(1周)", "", "", None, None, None);
            assert_eq!(slots_conflict(&slots, &monday), mask == 0x5555);
        }
    }

    #[test]
    fn detects_conflicts_only_when_day_period_and_week_all_intersect() {
        let slots = |text| parse_schedule_slots(text, "", "", None, None, None);
        let a = slots("星期一第1-2节{1-16周(单)};星期三第3节{2-16周(双)}");
        assert!(slots_conflict(&a, &slots("星期一第2-3节{3周}")));
        assert!(slots_conflict(&slots("星期三第2-3节{2周}"), &a));
        assert!(!slots_conflict(&a, &slots("星期一第2节{1-16周(双)}")));
        assert!(!slots_conflict(&a, &slots("星期一第3节{1周}")));
        assert!(!slots_conflict(&a, &slots("星期二第2节{1周}")));
        assert!(!slots_conflict(&a, &[]));
    }

    #[test]
    fn converts_course_plus_rows_with_nullable_fields_and_stable_id_fallbacks() {
        let convert = |value| {
            aggregate_lessons(vec![serde_json::from_value(value).unwrap()], "2026-2027_1")
                .unwrap()
                .remove(0)
        };
        let lesson = convert(json!({
            "kch": " math 1205h ", "kcmc": "数学分析", "xf": " 3.5 ",
            "jxb_id": null, "jxbmc": " (2026-2027-1)-MATH1205H-01 ",
            "zjs": null, "xqj": 1, "jc": 3, "zcd": 0xffff, "cdmc": "教室",
            "jxbzc": "电院；机动", "xkrs": null, "jxbrs": 80
        }));
        assert_eq!(lesson.code, "MATH1205H");
        assert!(lesson.jxb_id.contains("(2026-2027-1)-MATH1205H-01"));
        assert_eq!(lesson.credit, 3.5);
        assert!(lesson.main_teacher.is_empty());
        assert_eq!(lesson.capacity, 80);
        assert_eq!(lesson.enrolled_count, 0);
        assert_eq!(lesson.time_slots[0].location, "教室");

        let raw = json!({"kch": "CS1501", "kcmc": "课程", "xf": 2.0, "zjs": "姓名"});
        let hashed = convert(raw.clone());
        assert_eq!(hashed.credit, 2.0);
        assert_eq!(
            hashed.jxb_id,
            r#"class:["2026-2027_1","CS1501","","姓名","","",null,null,null,""]"#
        );
        assert_eq!(hashed.jxb_id, convert(raw.clone()).jxb_id);
        for field in ["jxbmc", "sksj", "jszc"] {
            let mut other = raw.clone();
            other[field] = json!("另一班");
            assert_ne!(hashed.jxb_id, convert(other).jxb_id);
        }
        assert_ne!(
            hashed.jxb_id,
            convert(json!({"kch": "CS1501", "kcmc": "课程", "zjs": "另一个姓名"})).jxb_id
        );
        assert_eq!(
            convert(json!({"kch": "CS1501", "kcmc": "课程", "jxb_id": "显式 ID", "xf": "NaN"}))
                .credit,
            0.0
        );
    }
}
