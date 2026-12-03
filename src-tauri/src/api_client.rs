use crate::{
    error::{AppError, Result},
    models::{
        AuthUser, CourseApiItem, Items, Page, ReviewApiItem, TeacherApiItem, TrendApiPoint,
        TrendPoint,
    },
    rate_limiter::{retry_delay, RateLimiter, MAX_RETRIES},
};
use reqwest::{header, redirect, Client, Response, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{future::Future, time::Duration};
use tokio::time::Instant;

const BASE_URL: &str = "https://course.sjtu.plus/api";
const PUBLIC_BASE: &str = "https://yuanke-api.leolinjenny.workers.dev";
pub const USER_AGENT: &str = concat!("sjtu-course-studio/", env!("CARGO_PKG_VERSION"));
pub const PAGE_SIZE: i64 = 100;
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const FOLLOWED_MAX_PAGES: i64 = 5;

pub struct ApiClient {
    client: Client,
    public_base: String,
}

#[derive(Clone, Copy)]
pub struct ApiSession<'a> {
    pub key: Option<&'a str>,
    pub limiter: &'a RateLimiter,
    pub batch: bool,
}

#[derive(Clone, Copy)]
enum Endpoint {
    Courses,
    Course(i64),
    Teachers,
    Teacher(i64),
    TeacherCourses(i64),
    Auth,
    Reviews(i64),
    Trend(i64),
    Enrolled,
    Followed,
}

impl Endpoint {
    fn path(self, public: bool) -> Result<String> {
        Ok(match self {
            Self::Courses if public => "/courses".into(),
            Self::Courses => "/course/".into(),
            Self::Course(id) => format!("/course/{id}"),
            Self::Teachers if public => "/teachers".into(),
            Self::Teachers => "/teacher/".into(),
            Self::Teacher(id) => format!("/teacher/{id}"),
            Self::TeacherCourses(id) if public => format!("/teacher/{id}/courses"),
            Self::TeacherCourses(id) => format!("/teacher/{id}/course"),
            _ if public => return Err(AppError::MissingKey),
            Self::Auth => "/auth/me".into(),
            Self::Reviews(id) => format!("/course/{id}/review"),
            Self::Trend(id) => format!("/course/{id}/review/trend"),
            Self::Enrolled => "/course/enrolled".into(),
            Self::Followed => "/course/followed".into(),
        })
    }
}

#[derive(Deserialize)]
struct SnapshotTeacher {
    #[serde(flatten)]
    teacher: TeacherApiItem,
    courses: Option<Vec<CourseApiItem>>,
}

pub struct CourseQuery<'a> {
    pub q: &'a str,
    pub department: Option<&'a str>,
    pub categories: Option<&'a [String]>,
    pub order_by: Option<&'a str>,
    pub page: i64,
    pub page_size: i64,
}

impl CourseQuery<'_> {
    fn pairs(&self) -> Vec<(&'static str, String)> {
        let mut pairs = vec![
            ("page", self.page.to_string()),
            ("page_size", self.page_size.to_string()),
        ];
        let q = self.q.trim();
        pairs.extend(
            [
                ("q", Some(q).filter(|q| !q.is_empty())),
                ("department", self.department),
                ("order_by", self.order_by),
            ]
            .into_iter()
            .filter_map(|(name, value)| value.map(|value| (name, value.to_owned()))),
        );
        pairs.extend(
            self.categories
                .unwrap_or_default()
                .iter()
                .map(|category| ("categories", category.clone())),
        );
        pairs
    }
}

impl ApiClient {
    pub fn new() -> Result<Self> {
        Ok(Self {
            client: http_client(Duration::from_secs(20))?,
            public_base: std::env::var("YUANKE_PUBLIC_API_BASE").unwrap_or_else(|_| PUBLIC_BASE.into()),
        })
    }

    fn request(
        &self,
        key: Option<&str>,
        endpoint: Endpoint,
        query: &impl Serialize,
    ) -> Result<reqwest::Request> {
        let path = endpoint.path(key.is_none())?;
        let builder = match key {
            Some(key) => self.client.get(format!("{BASE_URL}{path}")).bearer_auth(key),
            None => self.client.get(format!("{}/api/jcourse{path}", self.public_base.trim_end_matches('/'))),
        };
        let request = builder.query(query).build().map_err(|_| AppError::Input("课评请求参数无效"))?;
        if key.is_none() && request.headers().contains_key(header::AUTHORIZATION) {
            return Err(AppError::Input("公共课评服务地址不能包含账号或密码"));
        }
        if key.is_some_and(|key| request.url().query_pairs().any(|(_, value)| value.contains(key))) {
            return Err(AppError::Input("请求参数不能包含 API Key"));
        }
        Ok(request)
    }

    async fn get<T: DeserializeOwned>(
        &self,
        session: ApiSession<'_>,
        endpoint: Endpoint,
        query: &impl Serialize,
    ) -> Result<T> {
        for attempt in 0..=MAX_RETRIES {
            let request = self.request(session.key, endpoint, query)?;
            let mut slot = session.limiter.acquire(session.batch).await?;
            let response = self
                .client
                .execute(request)
                .await
                .map_err(|_| AppError::Network)?;
            let status = response.status();
            if status == StatusCode::TOO_MANY_REQUESTS {
                let retry_after = response
                    .headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|value| value.to_str().ok());
                let now = Instant::now();
                let delay = retry_delay(retry_after, attempt);
                let deadline = now
                    .checked_add(delay)
                    .unwrap_or_else(|| now + Duration::from_secs(86400));
                *slot = (*slot).max(deadline);
                session.limiter.register_429(session.batch)?;
                if attempt == MAX_RETRIES {
                    return Err(AppError::RateLimited);
                }
                continue;
            }
            drop(slot);
            return match status {
                StatusCode::UNAUTHORIZED => Err(AppError::Unauthorized),
                StatusCode::FORBIDDEN => Err(AppError::Forbidden),
                status if status.is_success() => {
                    if session.key.is_none() && !is_json_response(&response) {
                        return Err(AppError::Response);
                    }
                    response_json(response).await
                }
                status => Err(AppError::Http(status.as_u16())),
            };
        }
        Err(AppError::RateLimited)
    }

    pub async fn auth_me(&self, session: ApiSession<'_>) -> Result<AuthUser> {
        self.get(session, Endpoint::Auth, &()).await
    }

    pub async fn search_courses(
        &self,
        session: ApiSession<'_>,
        query: CourseQuery<'_>,
    ) -> Result<Page<CourseApiItem>> {
        self.get(session, Endpoint::Courses, &query.pairs()).await
    }

    pub async fn get_course_detail(
        &self,
        session: ApiSession<'_>,
        id: i64,
    ) -> Result<CourseApiItem> {
        self.get(session, Endpoint::Course(id), &()).await
    }

    pub async fn get_course_reviews(
        &self,
        session: ApiSession<'_>,
        id: i64,
        order: &str,
        size: i64,
    ) -> Result<Page<ReviewApiItem>> {
        self.get(
            session,
            Endpoint::Reviews(id),
            &[
                ("order_by", order.to_owned()),
                ("page", "1".to_owned()),
                ("page_size", size.to_string()),
            ],
        )
        .await
    }

    pub async fn get_course_trend(
        &self,
        session: ApiSession<'_>,
        id: i64,
    ) -> Result<Vec<TrendPoint>> {
        let result: Items<TrendApiPoint> = self
            .get(session, Endpoint::Trend(id), &())
            .await?;
        Ok(result
            .into_page()
            .items
            .into_iter()
            .map(|point| TrendPoint {
                semester: point.semester,
                avg: point.avg,
                count: point.count,
            })
            .collect())
    }

    pub async fn search_teachers(
        &self,
        session: ApiSession<'_>,
        q: &str,
        page: i64,
    ) -> Result<Page<TeacherApiItem>> {
        let result: Items<TeacherApiItem> = self
            .get(
                session,
                Endpoint::Teachers,
                &[
                    ("q", q.to_owned()),
                    ("page", page.to_string()),
                    ("page_size", PAGE_SIZE.to_string()),
                ],
            )
            .await?;
        Ok(result.into_page())
    }

    pub async fn get_teacher_courses(
        &self,
        session: ApiSession<'_>,
        id: i64,
    ) -> Result<(TeacherApiItem, Vec<CourseApiItem>)> {
        let (teacher, courses) = if session.key.is_none() {
            let detail: SnapshotTeacher = self.get(session, Endpoint::Teacher(id), &()).await?;
            (detail.teacher, detail.courses)
        } else {
            (self.get(session, Endpoint::Teacher(id), &()).await?, None)
        };
        if teacher.id != id {
            return Err(AppError::Response);
        }
        if let Some(courses) = courses {
            return Ok((teacher, courses));
        }
        let result: Items<CourseApiItem> = self
            .get(
                session,
                Endpoint::TeacherCourses(id),
                &[
                    ("order_by", "rating_score"),
                    ("page", "1"),
                    ("page_size", "100"),
                ],
            )
            .await?;
        Ok((teacher, result.into_page().items))
    }

    pub async fn get_enrolled_courses(
        &self,
        session: ApiSession<'_>,
    ) -> Result<Vec<CourseApiItem>> {
        let result: Items<CourseApiItem> = self.get(session, Endpoint::Enrolled, &()).await?;
        Ok(result.into_page().items)
    }

    pub async fn get_followed_courses(
        &self,
        session: ApiSession<'_>,
    ) -> Result<Vec<CourseApiItem>> {
        followed_pages(|page| async move {
            self.get(
                session,
                Endpoint::Followed,
                &[("page", page), ("page_size", PAGE_SIZE)],
            )
            .await
        })
        .await
    }
}

async fn followed_pages<T, F>(mut fetch: impl FnMut(i64) -> F) -> Result<Vec<T>>
where
    F: Future<Output = Result<Items<T>>>,
{
    let max = (FOLLOWED_MAX_PAGES * PAGE_SIZE) as usize;
    let mut items = Vec::new();
    for page in 1..=FOLLOWED_MAX_PAGES {
        let result = fetch(page).await?.into_page();
        items.extend(result.items.into_iter().take(max - items.len()));
        if items.len() == max || result.total.is_none_or(|total| total <= items.len() as i64) {
            break;
        }
    }
    Ok(items)
}

fn is_json_response(response: &Response) -> bool {
    response.headers().get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
}

pub async fn response_json<T: DeserializeOwned>(mut response: Response) -> Result<T> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err(AppError::Response);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| AppError::Network)? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err(AppError::Response);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| AppError::Response)
}

pub fn http_client(timeout: Duration) -> Result<Client> {
    Client::builder()
        .redirect(redirect::Policy::none())
        .retry(reqwest::retry::never())
        .user_agent(USER_AGENT)
        .timeout(timeout)
        .build()
        .map_err(|_| AppError::Network)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn course_query_encodes_repeated_categories_without_a_keyword() {
        let categories = ["人文学科".to_owned(), "社会科学".to_owned()];
        let query = CourseQuery {
            q: "",
            department: None,
            categories: Some(&categories),
            order_by: None,
            page: 1,
            page_size: 50,
        };
        let request = Client::new()
            .get(format!("{BASE_URL}/course/"))
            .query(&query.pairs())
            .build()
            .unwrap();

        assert_eq!(request.url().path(), "/api/course/");
        assert_eq!(
            request.url().query(),
            Some(concat!(
                "page=1&page_size=50",
                "&categories=%E4%BA%BA%E6%96%87%E5%AD%A6%E7%A7%91",
                "&categories=%E7%A4%BE%E4%BC%9A%E7%A7%91%E5%AD%A6",
            )),
        );
    }

    #[test]
    fn course_query_accepts_a_department_with_a_blank_keyword() {
        let mut query = CourseQuery {
            q: "  ",
            department: Some("数学科学学院"),
            categories: None,
            order_by: None,
            page: 1,
            page_size: PAGE_SIZE,
        };
        let pairs = query.pairs();
        assert!(pairs.contains(&("department", "数学科学学院".into())));
        assert!(!pairs.iter().any(|(name, _)| *name == "q"));

        query.q = "  CS1501  ";
        assert!(query.pairs().contains(&("q", "CS1501".into())));
    }

    #[tokio::test]
    async fn followed_pagination_uses_reported_total_and_stops_after_five_pages() {
        for (total, expected_pages, expected_count) in [(203, 3, 203), (601, 5, 500)] {
            let mut pages = Vec::new();
            let items = followed_pages(|page| {
                pages.push(page);
                let start = (page - 1) * PAGE_SIZE;
                let end = (start + PAGE_SIZE).min(total);
                std::future::ready(Ok(Items::Wrapped(Page {
                    items: (start..end).collect(),
                    total: Some(total),
                    page: Some(page),
                    page_size: Some(PAGE_SIZE),
                })))
            })
            .await
            .unwrap();
            assert_eq!(pages, (1..=expected_pages).collect::<Vec<_>>());
            assert_eq!(items, (0..expected_count).collect::<Vec<_>>());
        }
    }

    #[tokio::test]
    async fn followed_pagination_accepts_bare_and_unpaginated_wrapped_responses() {
        let first_page = |page| {
            assert_eq!(page, 1);
            std::future::ready(Ok(Items::Bare(vec![2, 1])))
        };
        assert_eq!(followed_pages(first_page).await.unwrap(), [2, 1]);
        let first_page = |page| {
            assert_eq!(page, 1);
            std::future::ready(Ok(Items::Wrapped(Page {
                items: vec![3, 2],
                total: None,
                page: None,
                page_size: None,
            })))
        };
        assert_eq!(followed_pages(first_page).await.unwrap(), [3, 2]);
    }

    #[test]
    fn public_snapshot_routes_omit_auth_and_block_private_endpoints() {
        let client = ApiClient {
            client: Client::new(),
            public_base: "https://snapshot.example.com/".into(),
        };
        let req = client
            .request(None, Endpoint::Courses, &[("q", "CS1501")])
            .unwrap();
        assert_eq!(
            req.url().as_str(),
            "https://snapshot.example.com/api/jcourse/courses?q=CS1501"
        );
        assert!(!req.headers().contains_key(header::AUTHORIZATION));

        let detail_req = client.request(None, Endpoint::Course(42), &()).unwrap();
        assert_eq!(
            detail_req.url().as_str(),
            "https://snapshot.example.com/api/jcourse/course/42"
        );

        let err = client.request(None, Endpoint::Reviews(42), &()).unwrap_err();
        assert!(matches!(err, AppError::MissingKey));
        let auth_err = client.request(None, Endpoint::Auth, &()).unwrap_err();
        assert!(matches!(auth_err, AppError::MissingKey));

        let authed = client
            .request(Some("secret-token"), Endpoint::Courses, &[("q", "MATH")])
            .unwrap();
        assert_eq!(
            authed.url().as_str(),
            "https://course.sjtu.plus/api/course/?q=MATH"
        );
        assert_eq!(
            authed.headers().get(header::AUTHORIZATION).unwrap(),
            "Bearer secret-token"
        );
    }
}
