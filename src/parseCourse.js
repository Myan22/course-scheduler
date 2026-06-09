// Parses "ANTH202 - Food, Religion and Culture" (or "ED-P251 - ...") into parts.
const COURSE_RE = /^([A-Z]+(?:-[A-Z]+)?)(\d+[A-Z]?) - (.+)$/;

export function parseCourse(course) {
  const match = course.match(COURSE_RE);
  if (!match) {
    return {
      course_code: "",
      course_faculty: "",
      course_number: "",
      course_name: course,
    };
  }

  const [, faculty, number, name] = match;
  return {
    course_code: faculty + number,
    course_faculty: faculty,
    course_number: number,
    course_level: courseLevel(number),
    course_name: name,
  };
}

// 100/102 -> 1, 260 -> 2, 472 -> 4, etc.
export function courseLevel(courseNumber) {
  const n = parseInt(String(courseNumber), 10);
  if (Number.isNaN(n)) return "";
  return Math.floor(n / 100);
}
