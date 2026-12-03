// SPDX-License-Identifier: MIT
// Only scalar leaves are public. An unexpected object in a scalar field must
// never carry arbitrary nested account data through the projection.
const scalar = value => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const list = project => value => Array.isArray(value) ? value.map(project) : undefined;
const leaf = value => scalar(value) ? value : undefined;

function record(fields, nested = {}) {
  const names = fields.split(' ');
  return value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out = {};
    for (const name of names) if (scalar(value[name])) out[name] = value[name];
    for (const [name, project] of Object.entries(nested)) {
      if (Object.hasOwn(value, name)) out[name] = value[name] === null ? null : project(value[name]);
    }
    return out;
  };
}

const teacher = record('id name tid code department title');
const courseFields = 'id code name credit department language last_semester moderator_remark count';
const courseParts = {
  main_teacher: teacher,
  rating: record('count avg score', { distribution: list(leaf) }),
  categories: list(leaf), target_years: list(leaf),
};
const course = record(courseFields, courseParts);
const semester = record('id name');
const offered = record('id semester_name', { semester: v => leaf(v) ?? semester(v) });
const detail = record(courseFields, {
  ...courseParts, same_code_courses: list(course), same_teacher_courses: list(course),
  offered_courses: list(v => leaf(v) ?? offered(v)),
});
const review = record('id course_id semester score rating comment content moderator_remark like_count dislike_count created_at updated_at modified_at', {
  vote: record('like_count dislike_count'), reactions: record('approves disapproves'),
});

function page(project) {
  const rows = list(project);
  const envelope = record('count total page page_size pages', { items: rows, results: rows });
  return value => Array.isArray(value) ? rows(value) : envelope(value);
}

const routes = {
  course: detail, courses: page(course), reviews: page(review),
  teacher: record('id name tid code department title', { courses: list(course) }),
  teachers: page(teacher), teacherCourses: page(course),
  index: list(record('year semester updated_at first_day')),
  term: list(record('kch kcmc jxb_id jxbmc xf kkxy zjs jszc sksj jxdd cdmc xqmc jxbzc kcxzmc xkbz xkrs jxbrs xqj jc zcd main_teacher_id zjsgh')),
};

export function publicFields(resource, value) {
  return routes[resource](value);
}

export function echoesKey(body, parsed, key) {
  return Boolean(key && (body.includes(key) || JSON.stringify(parsed).includes(key)));
}
