import { TERMS } from "./db.js";
import { listSubjects } from "./loadCourses.js";
import { BannerClient } from "./bannerClient.js";

function facultyNames(faculty) {
  if (!Array.isArray(faculty)) return "";
  return faculty
    .map((f) => f.displayName)
    .filter(Boolean)
    .join("; ");
}

function insertSection(stmt, section, term) {
  stmt.run({
    crn: section.courseReferenceNumber ?? "",
    term: term.code,
    term_label: term.label,
    course_code: section.subjectCourse ?? "",
    subject: section.subject ?? "",
    course_number: section.courseNumber ?? "",
    sequence: section.sequenceNumber ?? "",
    title: section.courseTitle ?? "",
    schedule_type: section.scheduleTypeDescription ?? "",
    instructional_method: section.instructionalMethodDescription ?? "",
    campus: section.campusDescription ?? "",
    credit_hours: section.creditHours != null ? String(section.creditHours) : "",
    max_enrollment: section.maximumEnrollment ?? null,
    enrollment: section.enrollment ?? null,
    seats_available: section.seatsAvailable ?? null,
    wait_capacity: section.waitCapacity ?? null,
    wait_count: section.waitCount ?? null,
    wait_available: section.waitAvailable ?? null,
    open_section: section.openSection ? 1 : 0,
    instructors: facultyNames(section.faculty),
  });
}

function insertMeetings(stmt, section, term) {
  for (const mf of section.meetingsFaculty || []) {
    const mt = mf.meetingTime;
    if (!mt) continue;
    stmt.run({
      crn: section.courseReferenceNumber ?? "",
      term: term.code,
      schedule_type: mt.meetingScheduleType ?? "",
      meeting_type: mt.meetingTypeDescription ?? "",
      begin_time: mt.beginTime ?? "",
      end_time: mt.endTime ?? "",
      monday: mt.monday ? 1 : 0,
      tuesday: mt.tuesday ? 1 : 0,
      wednesday: mt.wednesday ? 1 : 0,
      thursday: mt.thursday ? 1 : 0,
      friday: mt.friday ? 1 : 0,
      saturday: mt.saturday ? 1 : 0,
      sunday: mt.sunday ? 1 : 0,
      building: mt.building ?? "",
      building_desc: mt.buildingDescription ?? "",
      room: mt.room ?? "",
      start_date: mt.startDate ?? "",
      end_date: mt.endDate ?? "",
      hours_week: mt.hoursWeek ?? null,
    });
  }
}

// Scrapes every subject for every term and fills the sections + meetings tables.
export async function scrapeSchedule(db) {
  const subjects = listSubjects(db);
  const client = new BannerClient();
  await client.init();

  const sectionStmt = db.prepare(`
    INSERT OR REPLACE INTO sections (
      crn, term, term_label, course_code, subject, course_number, sequence,
      title, schedule_type, instructional_method, campus, credit_hours,
      max_enrollment, enrollment, seats_available, wait_capacity, wait_count,
      wait_available, open_section, instructors
    ) VALUES (
      @crn, @term, @term_label, @course_code, @subject, @course_number, @sequence,
      @title, @schedule_type, @instructional_method, @campus, @credit_hours,
      @max_enrollment, @enrollment, @seats_available, @wait_capacity, @wait_count,
      @wait_available, @open_section, @instructors
    )
  `);

  const meetingStmt = db.prepare(`
    INSERT INTO meetings (
      crn, term, schedule_type, meeting_type, begin_time, end_time,
      monday, tuesday, wednesday, thursday, friday, saturday, sunday,
      building, building_desc, room, start_date, end_date, hours_week
    ) VALUES (
      @crn, @term, @schedule_type, @meeting_type, @begin_time, @end_time,
      @monday, @tuesday, @wednesday, @thursday, @friday, @saturday, @sunday,
      @building, @building_desc, @room, @start_date, @end_date, @hours_week
    )
  `);

  let totalSections = 0;
  for (const term of TERMS) {
    await client.setTerm(term.code);
    let termSections = 0;
    for (const subject of subjects) {
      let rows;
      try {
        rows = await client.searchSubject(subject, term.code);
      } catch (err) {
        console.warn(`  [${term.label}] ${subject}: ${err.message}`);
        continue;
      }
      const persist = db.transaction((sections) => {
        for (const s of sections) {
          insertSection(sectionStmt, s, term);
          insertMeetings(meetingStmt, s, term);
        }
      });
      persist(rows);
      termSections += rows.length;
    }
    totalSections += termSections;
    console.log(`  ${term.label}: ${termSections} sections across ${subjects.length} subjects`);
  }

  return totalSections;
}

// Sets has_fall_2026 / has_spring_2027 based on whether any section exists.
export function updateCourseFlags(db) {
  for (const term of TERMS) {
    db.prepare(
      `UPDATE courses
         SET ${term.key === "fall_2026" ? "has_fall_2026" : "has_spring_2027"} =
           CASE WHEN EXISTS (
             SELECT 1 FROM sections s
             WHERE s.course_code = courses.course_code AND s.term = @code
           ) THEN 1 ELSE 0 END`
    ).run({ code: term.code });
  }
}
