// controllers/admin/planner.ts
// Admin → Live → Planner (MathPortal design):
//   Timetable  – every session in a date range, with its approval state; "dispatch" confirms
//                approved sessions and notifies their students and teacher.
//   Find time  – who is free at a date + time (teachers from their shared availability and bookings,
//                students of a course from the free times they sent and their bookings);
//                "add session" creates a one-off session with a free teacher.
//   Build plan – turn a student's study-plan request (free times) into new sessions and propose them;
//                the student accepts/rejects them through the existing study-plan flow.
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, eq, inArray, sql, SQL } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    sessions, sessionUsers, sessionGroups, sessionLessons, teachers, lessons, courses, groups,
    studentAvailabilityPlans, studentPlanSessions, Student } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { sendStudentNotification } from "../../utils/studentNotification";
import { notifyTeacher } from "../teacher/portal";
import { sessionHasNobody } from "../../utils/sessionVisibility";
import { assertTeacherFree, ymd } from "../../utils/teacherSchedule";
import { studentSessionBudget, studentLessonStatus } from "../../utils/studentPlanning";
import { matchGroupSessions } from "../../utils/groupMatching";
import { cairoNow } from "../../utils/cairoTime";

type Row = Record<string, any>;
const rows = async (q: SQL): Promise<Row[]> => {
    const res: any = await db.execute(q);
    return (Array.isArray(res) ? res[0] : res?.rows) ?? [];
};

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const hhmmss = (t: string) => (t.length === 5 ? `${t}:00` : t);
const toMin = (t: string) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + (m || 0); };
const dayIndex = (date: string) => new Date(`${date}T00:00:00`).getDay();
const pretty = (date: string, time: string) => {
    const d = new Date(`${date}T${hhmmss(time)}`);
    return `${d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}, ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
};

function assertTimes(date: string, timeFrom: string, timeTo: string) {
    if (Number.isNaN(new Date(`${date}T00:00:00`).getTime())) throw new BadRequest("That date does not exist");
    if (toMin(timeFrom) >= toMin(timeTo)) throw new BadRequest("The start time must be before the end time");
}

// ─────────────────────────────────────────────────────────────────────────────
// Bookings: who is already in a scheduled session that overlaps date + time
// ─────────────────────────────────────────────────────────────────────────────
async function bookingsAt(date: string, timeFrom: string, timeTo: string, skipIds: string[] = []) {
    const skip = skipIds.length ? sql`AND s.id NOT IN (${sql.join(skipIds.map((id) => sql`${id}`), sql`, `)})` : sql``;
    const overlap = sql`s.status = 'scheduled' AND s.session_date = ${date}
        AND s.time_from < ${hhmmss(timeTo)} AND s.time_to > ${hhmmss(timeFrom)} ${skip}`;
    const teacherRows = await rows(sql`SELECT DISTINCT s.teacher_id AS id, s.name FROM sessions s WHERE ${overlap}
        AND NOT (${sessionHasNobody(sql`s.id`)}
                 AND EXISTS (SELECT 1 FROM student_plan_sessions px WHERE px.session_id = s.id)
                 AND NOT EXISTS (SELECT 1 FROM student_plan_sessions px WHERE px.session_id = s.id AND px.student_response = 'pending'))`);
    const studentRows = await rows(sql`
        SELECT su.student_id AS id FROM session_users su JOIN sessions s ON s.id = su.session_id WHERE ${overlap}
        UNION
        SELECT gs.student_id FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id
            JOIN sessions s ON s.id = sg.session_id WHERE ${overlap}
        UNION
        SELECT p.student_id FROM student_plan_sessions ps JOIN student_availability_plans p ON p.id = ps.plan_id
            JOIN sessions s ON s.id = ps.session_id
            WHERE ${overlap} AND ps.student_response = 'pending' AND p.status = 'plan_proposed'`);
    return {
        teachers: new Map(teacherRows.map((r) => [r.id, r.name as string])),
        students: new Set(studentRows.map((r) => r.id as string)),
    };
}

/** Teacher state at a date + time: busy / free / off (outside shared hours) / not_shared. */
async function teacherStates(date: string, timeFrom: string, timeTo: string, courseId?: string, skipIds: string[] = []) {
    const booked = await bookingsAt(date, timeFrom, timeTo, skipIds);
    const all = await rows(sql`
        SELECT t.id, t.name,
          ${courseId ? sql`EXISTS (SELECT 1 FROM course_teachers ct WHERE ct.teacher_id = t.id AND ct.course_id = ${courseId})` : sql`1`} AS teachesCourse
        FROM teachers t ORDER BY t.name`);
    const avail = await rows(sql`SELECT teacher_id AS teacherId, day_of_week AS d, time_from AS f, time_to AS t FROM teacher_availability`);
    const byTeacher = new Map<string, Row[]>();
    avail.forEach((a) => byTeacher.set(a.teacherId, [...(byTeacher.get(a.teacherId) || []), a]));
    const day = dayIndex(date), from = toMin(timeFrom), to = toMin(timeTo);
    return all.map((t) => {
        const windows = byTeacher.get(t.id) || [];
        const state = booked.teachers.has(t.id) ? "busy"
            : !windows.length ? "not_shared"
            : windows.some((w) => Number(w.d) === day && toMin(w.f) <= from && toMin(w.t) >= to) ? "free" : "off";
        return { id: t.id, name: t.name, teachesCourse: Boolean(Number(t.teachesCourse)), state, busyWith: booked.teachers.get(t.id) || null };
    });
}

/** Latest study-plan free times per student (day name or specific date + window). */
async function studentFreeTimes(studentIds: string[]) {
    if (!studentIds.length) return new Map<string, Row[]>();
    const list = await rows(sql`
        SELECT p.student_id AS studentId, sl.day_of_week AS dayName, sl.specific_date AS specificDate,
               sl.time_from AS f, sl.time_to AS t
        FROM student_availability_plans p
        JOIN student_availability_slots sl ON sl.plan_id = p.id
        WHERE p.status <> 'cancelled' AND p.student_id IN (${sql.join(studentIds.map((id) => sql`${id}`), sql`, `)})
          AND p.created_at = (SELECT MAX(p2.created_at) FROM student_availability_plans p2
                              WHERE p2.student_id = p.student_id AND p2.status <> 'cancelled')`);
    const map = new Map<string, Row[]>();
    list.forEach((r) => map.set(r.studentId, [...(map.get(r.studentId) || []), r]));
    return map;
}
const slotCovers = (slot: Row, date: string, from: number, to: number) =>
    (slot.specificDate ? String(slot.specificDate).slice(0, 10) === date : slot.dayName === DAY_NAMES[dayIndex(date)])
    && toMin(slot.f) <= from && toMin(slot.t) >= to;

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/planner/timetable?from&to
// ─────────────────────────────────────────────────────────────────────────────
export const getTimetable = async (req: Request, res: Response) => {
    const from = String(req.query.from || ""), to = String(req.query.to || "");
    if (!ISO.test(from) || !ISO.test(to)) throw new BadRequest("from and to are required (YYYY-MM-DD)");
    if (from > to) throw new BadRequest("from must be on or before to");
    const days = (new Date(`${to}T00:00:00`).getTime() - new Date(`${from}T00:00:00`).getTime()) / 86400000;
    if (days > 62) throw new BadRequest("Pick a range of two months or less");

    const list = await rows(sql`
        SELECT s.id, s.name, s.session_date AS date, s.time_from AS timeFrom, s.time_to AS timeTo,
               s.session_relational_type AS type, s.status, s.cancel_reason AS cancelReason,
               s.confirmed_at AS confirmedAt, s.teacher_id AS teacherId, t.name AS teacherName
        FROM sessions s LEFT JOIN teachers t ON t.id = s.teacher_id
        WHERE s.session_date BETWEEN ${from} AND ${to}
        ORDER BY s.session_date, s.time_from`);
    const ids = list.map((s) => s.id);
    const inIds = ids.length ? sql.join(ids.map((id) => sql`${id}`), sql`, `) : sql`NULL`;

    const direct = ids.length ? await rows(sql`
        SELECT su.session_id AS sessionId, st.id, CONCAT(st.first_name, ' ', st.last_name) AS name
        FROM session_users su JOIN student st ON st.id = su.student_id WHERE su.session_id IN (${inIds})`) : [];
    const grp = ids.length ? await rows(sql`
        SELECT sg.session_id AS sessionId, g.id, g.name,
               (SELECT COUNT(*) FROM group_students gs WHERE gs.group_id = g.id) AS size
        FROM session_groups sg JOIN \`groups\` g ON g.id = sg.group_id WHERE sg.session_id IN (${inIds})`) : [];
    const les = ids.length ? await rows(sql`
        SELECT sa.session_id AS sessionId, l.name AS lesson, co.name AS course
        FROM session_academic_info sa JOIN lessons l ON l.id = sa.lesson_id LEFT JOIN courses co ON co.id = l.course_id
        WHERE sa.session_id IN (${inIds})`) : [];
    const plan = ids.length ? await rows(sql`
        SELECT ps.session_id AS sessionId, ps.student_response AS response, p.id AS planId, p.title, p.status AS planStatus,
               st.id AS studentId, CONCAT(st.first_name, ' ', st.last_name) AS studentName
        FROM student_plan_sessions ps JOIN student_availability_plans p ON p.id = ps.plan_id
        JOIN student st ON st.id = p.student_id
        WHERE ps.session_id IN (${inIds}) AND p.status <> 'cancelled'`) : [];

    const group = <T extends Row>(arr: T[]) => {
        const m = new Map<string, T[]>(); arr.forEach((r) => m.set(r.sessionId, [...(m.get(r.sessionId) || []), r])); return m;
    };
    const D = group(direct), G = group(grp), L = group(les), P = group(plan);

    const out = list.map((s) => {
        const plans = (P.get(s.id) || []).map((p) => ({ planId: p.planId, title: p.title, studentId: p.studentId, studentName: p.studentName, response: p.response }));
        // Waiting on a student's answer → pending; a student turned it down → changes; otherwise approved.
        const approval = plans.some((p) => p.response === "pending") ? "pending" : plans.some((p) => p.response === "rejected") ? "changes" : "approved";
        const students = (D.get(s.id) || []).map((x) => ({ id: x.id, name: x.name }));
        const groupsList = (G.get(s.id) || []).map((g) => ({ id: g.id, name: g.name, size: Number(g.size) }));
        const lessonsList = L.get(s.id) || [];
        return {
            id: s.id, name: s.name, date: String(s.date).slice(0, 10),
            timeFrom: String(s.timeFrom).slice(0, 5), timeTo: String(s.timeTo).slice(0, 5),
            type: s.type, status: s.status, cancelReason: s.cancelReason, confirmedAt: s.confirmedAt,
            teacher: { id: s.teacherId, name: s.teacherName },
            students, groups: groupsList, plans,
            studentCount: new Set(students.map((x) => x.id)).size + groupsList.reduce((a, g) => a + g.size, 0),
            course: lessonsList[0]?.course || null,
            lessons: [...new Set(lessonsList.map((l) => l.lesson))],
            approval,
        };
    });
    return SuccessResponse(res, { from, to, sessions: out });
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/planner/free?date&timeFrom&timeTo[&courseId][&skipSessionId]
// ─────────────────────────────────────────────────────────────────────────────
export const getFreeAt = async (req: Request, res: Response) => {
    const date = String(req.query.date || ""), timeFrom = String(req.query.timeFrom || ""), timeTo = String(req.query.timeTo || "");
    const courseId = req.query.courseId ? String(req.query.courseId) : undefined;
    // skipSessionId: a session being moved; skipPlanId: a plan being rebuilt (its current proposal is replaced)
    const skip = req.query.skipSessionId ? [String(req.query.skipSessionId)] : [];
    if (req.query.skipPlanId) skip.push(...await replaceableSessions(String(req.query.skipPlanId)));
    if (!ISO.test(date) || !/^\d{2}:\d{2}/.test(timeFrom) || !/^\d{2}:\d{2}/.test(timeTo)) {
        throw new BadRequest("date, timeFrom and timeTo are required");
    }
    assertTimes(date, timeFrom, timeTo);

    const teachersOut = await teacherStates(date, timeFrom, timeTo, courseId, skip);
    let studentsOut: Row[] = [];
    if (courseId) {
        const enrolled = await rows(sql`
            SELECT DISTINCT st.id, CONCAT(st.first_name, ' ', st.last_name) AS name, st.nickname, st.live_balance AS liveBalance
            FROM enrolledItems e JOIN student st ON st.id = e.studentId
            WHERE e.courseId = ${courseId} AND e.status = 'active' ORDER BY name`);
        const booked = await bookingsAt(date, timeFrom, timeTo, skip);
        const free = await studentFreeTimes(enrolled.map((s) => s.id));
        const from = toMin(timeFrom), to = toMin(timeTo);
        studentsOut = enrolled.map((s) => {
            const slots = free.get(s.id);
            const state = booked.students.has(s.id) ? "busy" : !slots ? "unknown" : slots.some((x) => slotCovers(x, date, from, to)) ? "free" : "off";
            return { id: s.id, name: s.name, nickname: s.nickname, liveBalance: Number(s.liveBalance), state };
        });
    }
    return SuccessResponse(res, { date, timeFrom, timeTo, teachers: teachersOut, students: studentsOut });
};

// ─────────────────────────────────────────────────────────────────────────────
// Creating sessions (shared by "add session" and "build plan")
// ─────────────────────────────────────────────────────────────────────────────
type Item = { date: string; timeFrom: string; timeTo: string; teacherId: string; type: "Explanation" | "Re-Explanation" | "Mistakes" | "Exam"; lessonIds: string[]; name?: string };

/** Checks an item and returns the row to insert. Teachers must not be double-booked. */
async function prepareItem(item: Item, courseId: string, taken: Item[], skipIds: string[] = []) {
    assertTimes(item.date, item.timeFrom, item.timeTo);
    if (item.type !== "Exam" && !item.lessonIds.length) throw new BadRequest(`Pick at least one lesson for the ${pretty(item.date, item.timeFrom)} session`);

    let lessonNames: string[] = [];
    if (item.lessonIds.length) {
        const found = await db.select({ id: lessons.id, name: lessons.name, courseId: lessons.courseId }).from(lessons).where(inArray(lessons.id, item.lessonIds));
        if (found.length !== new Set(item.lessonIds).size) throw new BadRequest("One or more lessons were not found");
        if (found.some((l) => l.courseId !== courseId)) throw new BadRequest("Every lesson must belong to the chosen course");
        lessonNames = item.lessonIds.map((id) => found.find((l) => l.id === id)!.name);
    }
    const [teacher] = await db.select({ id: teachers.id, name: teachers.name }).from(teachers).where(eq(teachers.id, item.teacherId));
    if (!teacher) throw new BadRequest("Teacher not found");

    const booked = await bookingsAt(item.date, item.timeFrom, item.timeTo, skipIds);
    if (booked.teachers.has(teacher.id)) {
        throw new BadRequest(`${teacher.name} already teaches "${booked.teachers.get(teacher.id)}" at ${pretty(item.date, item.timeFrom)}`);
    }
    const clash = taken.find((x) => x.teacherId === item.teacherId && x.date === item.date && toMin(x.timeFrom) < toMin(item.timeTo) && toMin(x.timeTo) > toMin(item.timeFrom));
    if (clash) throw new BadRequest(`Two sessions with ${teacher.name} overlap on ${pretty(item.date, item.timeFrom)}`);
    // inside the teacher's working hours (it used to be only a warning)
    await assertTeacherFree(teacher.id, [{ date: item.date, from: item.timeFrom, to: item.timeTo }], skipIds);

    return {
        teacher,
        row: {
            id: randomUUID(),
            name: item.name?.trim() || (item.type === "Exam" && !lessonNames.length ? "Exam" : lessonNames.join(" · ")).slice(0, 255),
            scheduleType: "once" as const,
            sessionDate: item.date as any,
            timeFrom: hhmmss(item.timeFrom),
            timeTo: hhmmss(item.timeTo),
            teacherId: teacher.id,
            sessionRelationalType: item.type,
        },
    };
}

// POST /admin/planner/sessions — one-off session, approved right away (dispatch it from the timetable)
export const createPlannerSession = async (req: Request, res: Response) => {
    const { courseId, studentIds, groupIds, ...item } = req.body as Item & { courseId: string; studentIds: string[]; groupIds: string[] };
    const [course] = await db.select({ id: courses.id }).from(courses).where(eq(courses.id, courseId));
    if (!course) throw new BadRequest("Course not found");
    const uniqStudents = [...new Set(studentIds)], uniqGroups = [...new Set(groupIds)];
    if (!uniqStudents.length && !uniqGroups.length) throw new BadRequest("Pick at least one student or group");
    if (uniqStudents.length) {
        const found = await db.select({ id: Student.id }).from(Student).where(inArray(Student.id, uniqStudents));
        if (found.length !== uniqStudents.length) throw new BadRequest("One or more students were not found");
    }
    if (uniqGroups.length) {
        const found = await db.select({ id: groups.id }).from(groups).where(inArray(groups.id, uniqGroups));
        if (found.length !== uniqGroups.length) throw new BadRequest("One or more groups were not found");
    }

    const { row } = await prepareItem(item, courseId, []);
    await db.transaction(async (tx) => {
        await tx.insert(sessions).values(row);
        if (item.lessonIds.length) await tx.insert(sessionLessons).values(item.lessonIds.map((lessonId) => ({ id: randomUUID(), sessionId: row.id, lessonId })));
        if (uniqStudents.length) await tx.insert(sessionUsers).values(uniqStudents.map((studentId) => ({ id: randomUUID(), sessionId: row.id, studentId })));
        if (uniqGroups.length) await tx.insert(sessionGroups).values(uniqGroups.map((groupId) => ({ id: randomUUID(), sessionId: row.id, groupId })));
    });
    return SuccessResponse(res, { message: "Session added. Dispatch it from the timetable to notify everyone.", sessionId: row.id }, 201);
};

/** Sessions that exist only as this plan's current proposal: nobody joined, nothing marked, no other plan. */
async function replaceableSessions(planId: string): Promise<string[]> {
    const list = await rows(sql`
        SELECT ps.session_id AS id FROM student_plan_sessions ps
        WHERE ps.plan_id = ${planId} AND ps.student_response <> 'accepted'
          AND NOT EXISTS (SELECT 1 FROM session_users su WHERE su.session_id = ps.session_id)
          AND NOT EXISTS (SELECT 1 FROM session_groups sg WHERE sg.session_id = ps.session_id)
          AND NOT EXISTS (SELECT 1 FROM session_attendance a WHERE a.session_id = ps.session_id)
          AND NOT EXISTS (SELECT 1 FROM student_plan_sessions o WHERE o.session_id = ps.session_id AND o.plan_id <> ps.plan_id)`);
    return list.map((r) => r.id as string);
}

// GET /admin/planner/plans/:planId/budget — how many sessions this student can still be planned
export const getPlanBudget = async (req: Request, res: Response) => {
    const [plan] = await db.select({ studentId: studentAvailabilityPlans.studentId }).from(studentAvailabilityPlans).where(eq(studentAvailabilityPlans.id, String(req.params.planId)));
    if (!plan) throw new NotFound("Study plan not found");
    return SuccessResponse(res, await studentSessionBudget(plan.studentId, String(req.params.planId)));
};

// GET /admin/planner/plans/:planId/group-sessions[?from&to] — existing group sessions this student can join:
// inside their free times, in a course they bought, teaching lessons they still need, no clash with their sessions.
export const getPlanGroupSessions = async (req: Request, res: Response) => {
    const planId = String(req.params.planId);
    const [plan] = await db.select({ id: studentAvailabilityPlans.id }).from(studentAvailabilityPlans).where(eq(studentAvailabilityPlans.id, planId));
    if (!plan) throw new NotFound("Study plan not found");
    const from = ISO.test(String(req.query.from || "")) ? String(req.query.from) : undefined;
    const to = ISO.test(String(req.query.to || "")) ? String(req.query.to) : undefined;
    const { matches } = await matchGroupSessions(planId, { from, to });
    return SuccessResponse(res, { sessions: matches });
};

// POST /admin/planner/plans/:planId/build — create sessions in the student's free times and/or add existing
// group sessions (Phase F), and propose them all together; the student accepts/declines each one.
export const buildPlan = async (req: Request, res: Response) => {
    const planId = String(req.params.planId);
    const { courseId, adminNotes } = req.body as { courseId?: string; adminNotes?: string };
    const items: Item[] = Array.isArray(req.body.items) ? req.body.items : [];
    const groupSessionIds: string[] = [...new Set<string>(Array.isArray(req.body.groupSessionIds) ? req.body.groupSessionIds : [])];
    const [plan] = await db.select().from(studentAvailabilityPlans).where(eq(studentAvailabilityPlans.id, planId));
    if (!plan) throw new NotFound("Study plan not found");
    if (plan.status === "cancelled" || plan.status === "accepted") throw new BadRequest(`This plan is ${plan.status} — it can't get a new proposal`);
    if (items.length + groupSessionIds.length === 0) throw new BadRequest("Add at least one session");
    // sessions the student already accepted in this plan are kept; new ones are added after them
    const [{ kept }] = await rows(sql`SELECT COUNT(*) AS kept FROM student_plan_sessions WHERE plan_id = ${planId} AND student_response = 'accepted'`);
    if (items.length) {
        const [course] = await db.select({ id: courses.id }).from(courses).where(eq(courses.id, String(courseId || "")));
        if (!course) throw new BadRequest(courseId ? "Course not found" : "Pick a course");
    }

    // Sessions only proposed by an earlier version of this plan are replaced, so they don't count as clashes.
    const earlier = await replaceableSessions(planId);
    // every answer of this plan that isn't "accepted" is being replaced (new sessions and group sessions alike)
    const replacing = (await rows(sql`SELECT session_id AS id FROM student_plan_sessions WHERE plan_id = ${planId} AND student_response <> 'accepted'`)).map((r) => r.id as string);

    // group sessions must still match: scheduled, in their free times, lessons they need, no clash
    const groupPicks: Row[] = [];
    if (groupSessionIds.length) {
        const { matches } = await matchGroupSessions(planId, { to: "2999-12-31" });
        for (const id of groupSessionIds) {
            const m = matches.find((x) => x.id === id);
            if (!m) {
                const [s] = await rows(sql`SELECT name FROM sessions WHERE id = ${id}`);
                throw new BadRequest(`"${s?.name || "A group session"}" no longer fits this student (time, course, lessons they need, or a clash) — refresh the list.`);
            }
            if (m.inThisPlan === "accepted") throw new BadRequest(`"${m.name}" is already accepted in this plan`);
            groupPicks.push(m);
        }
        for (let i = 0; i < groupPicks.length; i++) for (let j = i + 1; j < groupPicks.length; j++) {
            const a = groupPicks[i], b = groupPicks[j];
            if (a.date === b.date && toMin(a.timeFrom) < toMin(b.timeTo) && toMin(a.timeTo) > toMin(b.timeFrom)) throw new BadRequest(`"${a.name}" and "${b.name}" overlap — the student can join only one`);
        }
        for (const it of items) {
            const g = groupPicks.find((x) => x.date === it.date && toMin(x.timeFrom) < toMin(it.timeTo) && toMin(x.timeTo) > toMin(it.timeFrom));
            if (g) throw new BadRequest(`The new session on ${pretty(it.date, it.timeFrom)} overlaps the group session "${g.name}"`);
        }
    }
    const total = items.length + groupPicks.length;

    // the plan matches what the student bought: never more sessions than they have left
    const budget = await studentSessionBudget(plan.studentId, planId);
    if (total > budget.toPlan) {
        throw new BadRequest(budget.toPlan === 0
            ? `This student has no live sessions left to plan (balance ${budget.liveBalance}, ${budget.booked} already booked${budget.waiting ? `, ${budget.waiting} waiting in another plan` : ""}). Add a package first.`
            : `This student has only ${budget.toPlan} session${budget.toPlan === 1 ? "" : "s"} left to plan (balance ${budget.liveBalance}, ${budget.booked} already booked${budget.waiting ? `, ${budget.waiting} waiting in another plan` : ""}) — remove ${total - budget.toPlan}.`);
    }

    // returning students: an Explanation never re-teaches a lesson already attended or booked
    // (Re-Explanation / Mistakes sessions are meant to revisit lessons, so they are allowed)
    const lessonStatus = await studentLessonStatus(plan.studentId, replacing);
    const seen = new Set<string>();
    // lessons the chosen group sessions will teach count as planned
    groupPicks.forEach((g) => { if (g.type === "Explanation") g.lessons.forEach((l: Row) => seen.add(l.id)); });
    const nameOf = async (id: string) => (await db.select({ name: lessons.name }).from(lessons).where(eq(lessons.id, id)))[0]?.name || "A lesson";
    for (const it of items) {
        if (it.type !== "Explanation") continue;
        for (const lessonId of it.lessonIds || []) {
            const st = lessonStatus.get(lessonId);
            if (st) throw new BadRequest(`"${await nameOf(lessonId)}" is already ${st === "attended" ? "attended" : "booked"} by this student — pick another lesson, or use a Re-Explanation session.`);
            if (seen.has(lessonId)) throw new BadRequest(`"${await nameOf(lessonId)}" is in this plan twice${groupPicks.some((g) => g.lessons.some((l: Row) => l.id === lessonId)) ? " (a chosen group session teaches it)" : ""}.`);
            seen.add(lessonId);
        }
    }
    const prepared: { row: any; item: Item }[] = [];
    for (const item of items) {
        const p = await prepareItem(item, String(courseId), prepared.map((x) => x.item), earlier);
        prepared.push({ row: p.row, item });
    }

    await db.transaction(async (tx) => {
        // only the answers that are not "accepted" are replaced (declined + still waiting)
        await tx.delete(studentPlanSessions).where(and(eq(studentPlanSessions.planId, planId), sql`${studentPlanSessions.studentResponse} <> 'accepted'`));
        if (earlier.length) await tx.delete(sessions).where(inArray(sessions.id, earlier));
        if (prepared.length) await tx.insert(sessions).values(prepared.map((p) => p.row));
        const lessonRows = prepared.flatMap((p) => p.item.lessonIds.map((lessonId) => ({ id: randomUUID(), sessionId: p.row.id, lessonId })));
        if (lessonRows.length) await tx.insert(sessionLessons).values(lessonRows);
        // The student joins each session when they accept it (existing study-plan flow).
        // new sessions and group sessions, in date order
        const all = [
            ...prepared.map((p) => ({ sessionId: p.row.id as string, at: `${p.item.date} ${hhmmss(p.item.timeFrom)}`, notes: null as string | null })),
            ...groupPicks.map((g) => ({ sessionId: g.id as string, at: `${g.date} ${hhmmss(g.timeFrom)}`, notes: `Group session — ${g.groups.map((x: Row) => x.name).join(", ")}` })),
        ].sort((a, b) => a.at.localeCompare(b.at));
        await tx.insert(studentPlanSessions).values(all.map((x, i) => ({ id: randomUUID(), planId, sessionId: x.sessionId, notes: x.notes, orderIndex: Number(kept) + i + 1 })));
        await tx.update(studentAvailabilityPlans).set({
            status: "plan_proposed",
            adminNotes: adminNotes !== undefined ? adminNotes : plan.adminNotes,
            proposedBy: (req as any).user?.id || null,
            proposedAt: new Date(),
        }).where(eq(studentAvailabilityPlans.id, planId));
    });

    const groupNote = groupPicks.length ? ` (${groupPicks.length} with a group)` : "";
    await sendStudentNotification(plan.studentId, Number(kept)
        ? `New times for your study plan "${plan.title}": ${total} session${total === 1 ? "" : "s"}${groupNote} to review (the ${kept} you accepted stay booked).`
        : `Your study plan "${plan.title}" is ready: ${total} session${total === 1 ? "" : "s"}${groupNote} in your free times. Please review and accept them.`);
    return SuccessResponse(res, { message: "Plan sent to the student", planId, sessionIds: prepared.map((p) => p.row.id), groupSessionIds: groupPicks.map((g) => g.id), removedEarlier: earlier.length }, 201);
};

// POST /admin/planner/sessions/:id/approve — accept a proposed plan session on the student's behalf
export const approvePlanSession = async (req: Request, res: Response) => {
    const sessionId = String(req.params.id);
    const links = await rows(sql`
        SELECT ps.id, ps.plan_id AS planId, p.student_id AS studentId, p.title
        FROM student_plan_sessions ps JOIN student_availability_plans p ON p.id = ps.plan_id
        WHERE ps.session_id = ${sessionId} AND ps.student_response = 'pending' AND p.status <> 'cancelled'`);
    if (!links.length) throw new BadRequest("This session is not waiting for a student's answer (a declined session is rescheduled by rebuilding the plan)");
    const [session] = await db.select({ name: sessions.name, date: sessions.sessionDate, timeFrom: sessions.timeFrom }).from(sessions).where(eq(sessions.id, sessionId));

    await db.transaction(async (tx) => {
        for (const l of links) {
            await tx.update(studentPlanSessions).set({ studentResponse: "accepted" }).where(eq(studentPlanSessions.id, l.id));
            const [already] = await tx.select({ id: sessionUsers.id }).from(sessionUsers)
                .where(and(eq(sessionUsers.sessionId, sessionId), eq(sessionUsers.studentId, l.studentId)));
            if (!already) await tx.insert(sessionUsers).values({ id: randomUUID(), sessionId, studentId: l.studentId });
        }
    });
    // A plan whose sessions are all answered and at least one accepted counts as accepted.
    for (const planId of new Set(links.map((l) => l.planId as string))) {
        const [left] = await rows(sql`SELECT SUM(student_response = 'pending') AS pending, SUM(student_response = 'accepted') AS accepted,
            SUM(student_response = 'rejected') AS rejected FROM student_plan_sessions WHERE plan_id = ${planId}`);
        if (Number(left?.pending) === 0 && Number(left?.rejected) === 0 && Number(left?.accepted) > 0) {
            await db.update(studentAvailabilityPlans).set({ status: "accepted", respondedAt: new Date() }).where(eq(studentAvailabilityPlans.id, planId));
        }
    }
    for (const l of links) {
        await sendStudentNotification(l.studentId, `The admin confirmed "${session?.name}" on ${pretty(ymd(session?.date), String(session?.timeFrom))} for your plan "${l.title}".`);
    }
    return SuccessResponse(res, { message: "Session approved — the student was added and told" });
};

// POST /admin/planner/dispatch { sessionIds } — confirm approved sessions and notify students + teachers
export const dispatchSessions = async (req: Request, res: Response) => {
    const ids: string[] = [...new Set(req.body.sessionIds as string[])];
    const list = await rows(sql`
        SELECT s.id, s.name, s.session_date AS date, s.time_from AS timeFrom, s.teacher_id AS teacherId
        FROM sessions s
        WHERE s.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
          AND s.status = 'scheduled' AND s.confirmed_at IS NULL AND s.session_date >= CURDATE()
          AND NOT EXISTS (SELECT 1 FROM student_plan_sessions ps JOIN student_availability_plans p ON p.id = ps.plan_id
                          WHERE ps.session_id = s.id AND ps.student_response <> 'accepted' AND p.status <> 'cancelled')`);
    if (!list.length) throw new BadRequest("None of these sessions can be dispatched (already sent, cancelled, past, or still waiting for a student)");
    const sentIds = list.map((s) => s.id);
    const inIds = sql.join(sentIds.map((id) => sql`${id}`), sql`, `);
    const people = await rows(sql`
        SELECT su.session_id AS sessionId, su.student_id AS studentId FROM session_users su WHERE su.session_id IN (${inIds})
        UNION
        SELECT sg.session_id, gs.student_id FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id WHERE sg.session_id IN (${inIds})`);

    await db.update(sessions).set({ confirmedAt: new Date(), confirmedBy: (req as any).user?.id || null }).where(inArray(sessions.id, sentIds));

    // One message per person, listing their sessions.
    const byId = new Map(list.map((s) => [s.id, s]));
    const line = (s: Row) => `${s.name} — ${pretty(String(s.date).slice(0, 10), String(s.timeFrom))}`;
    const perStudent = new Map<string, Row[]>();
    people.forEach((p) => perStudent.set(p.studentId, [...(perStudent.get(p.studentId) || []), byId.get(p.sessionId)!]));
    const perTeacher = new Map<string, Row[]>();
    list.forEach((s) => perTeacher.set(s.teacherId, [...(perTeacher.get(s.teacherId) || []), s]));
    const text = (arr: Row[]) => arr.length === 1 ? `Session confirmed: ${line(arr[0])}.` : `${arr.length} sessions confirmed: ${arr.map(line).join("; ")}.`;

    for (const [studentId, arr] of perStudent) await sendStudentNotification(studentId, text(arr));
    for (const [teacherId, arr] of perTeacher) {
        try { await notifyTeacher(teacherId, text(arr)); } catch (e) { console.error("Failed to notify teacher", e); }
    }
    return SuccessResponse(res, {
        message: `${sentIds.length} session${sentIds.length === 1 ? "" : "s"} dispatched`,
        dispatched: sentIds.length, skipped: ids.length - sentIds.length,
        studentsNotified: perStudent.size, teachersNotified: perTeacher.size,
    });
};

// ─────────────────────────────────────────────────────────────────────────────
// Pick lists for the planner forms
// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/planner/options[?studentId] — courses (+ which the student is enrolled in) and groups
export const getPlannerOptions = async (req: Request, res: Response) => {
    const courseList = await rows(sql`
        SELECT co.id, co.name, cat.name AS category FROM courses co LEFT JOIN category cat ON cat.id = co.category_id ORDER BY co.name`);
    const groupList = await rows(sql`
        SELECT g.id, g.name, (SELECT COUNT(*) FROM group_students gs WHERE gs.group_id = g.id) AS size
        FROM \`groups\` g ORDER BY g.name`);
    const studentId = req.query.studentId ? String(req.query.studentId) : null;
    const mine = studentId ? await rows(sql`
        SELECT DISTINCT courseId FROM enrolledItems WHERE studentId = ${studentId} AND status = 'active' AND courseId IS NOT NULL`) : [];
    return SuccessResponse(res, {
        courses: courseList,
        groups: groupList.map((g) => ({ id: g.id, name: g.name, size: Number(g.size) })),
        studentCourseIds: mine.map((m) => m.courseId),
    });
};

// GET /admin/planner/courses/:courseId/lessons — chapters with their lessons, in course order
export const getCourseLessons = async (req: Request, res: Response) => {
    const courseId = String(req.params.courseId);
    // ?studentId: mark lessons this student already attended or has booked (returning students)
    const studentId = req.query.studentId ? String(req.query.studentId) : "";
    const lessonStatus = studentId
        ? await studentLessonStatus(studentId, req.query.planId ? await replaceableSessions(String(req.query.planId)) : [])
        : new Map<string, string>();
    const list = await rows(sql`
        SELECT ch.id AS chapterId, ch.name AS chapterName, l.id, l.name
        FROM chapters ch JOIN lessons l ON l.chapter_id = ch.id
        WHERE ch.course_id = ${courseId}
        ORDER BY COALESCE(ch.\`order\`, 9999), ch.created_at, COALESCE(l.\`order\`, 9999), l.created_at`);
    const chapters: { id: string; name: string; lessons: { id: string; name: string; status?: string | null }[] }[] = [];
    list.forEach((r) => {
        let ch = chapters[chapters.length - 1];
        if (!ch || ch.id !== r.chapterId) { ch = { id: r.chapterId, name: r.chapterName, lessons: [] }; chapters.push(ch); }
        ch.lessons.push({ id: r.id, name: r.name, ...(studentId ? { status: lessonStatus.get(r.id) || null } : {}) });
    });
    return SuccessResponse(res, { chapters });
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/planner/waiting?date=YYYY-MM-DD (default today)
// Students whose free times are still waiting for admin (pending_admin_review) and who are free on that
// day (a weekly slot on that weekday, or a slot on that exact date). Inactive students are only counted.
// ─────────────────────────────────────────────────────────────────────────────
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const getWaitingStudents = async (req: Request, res: Response) => {
    const today = cairoNow().today; // business day in Cairo, whatever the server's time zone
    const date = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : today;
    const weekday = WEEKDAYS[new Date(`${date}T12:00:00`).getDay()];

    const list = await rows(sql`
        SELECT p.id AS planId, p.title, p.created_at AS sentAt, p.proposed_at AS proposedAt,
               st.id AS studentId, CONCAT(st.first_name, ' ', st.last_name) AS name, st.nickname, st.planner_active AS active,
               TIME_FORMAT(sl.time_from, '%H:%i') AS timeFrom, TIME_FORMAT(sl.time_to, '%H:%i') AS timeTo
        FROM student_availability_plans p
        JOIN student st ON st.id = p.student_id
        JOIN student_availability_slots sl ON sl.plan_id = p.id
        WHERE p.status = 'pending_admin_review'
          AND (sl.specific_date = ${date} OR (sl.specific_date IS NULL AND sl.day_of_week = ${weekday}))
        ORDER BY p.created_at, sl.time_from`);

    const byPlan = new Map<string, any>();
    list.forEach((r) => {
        const p = byPlan.get(r.planId) || {
            planId: r.planId, title: r.title, sentAt: r.sentAt, declinedBefore: Boolean(r.proposedAt),
            studentId: r.studentId, name: String(r.name || "").trim(), nickname: r.nickname, active: Boolean(Number(r.active)), times: [] as string[],
        };
        const t = `${r.timeFrom}–${r.timeTo}`;
        if (!p.times.includes(t)) p.times.push(t);
        byPlan.set(r.planId, p);
    });
    const all = [...byPlan.values()];
    return SuccessResponse(res, {
        date, weekday,
        waiting: all.filter((p) => p.active),
        inactive: all.filter((p) => !p.active).length,
    });
};

// PUT /admin/planner/students/:id/active { active: boolean } — Active / Inactive for planner alerts
export const setStudentPlannerActive = async (req: Request, res: Response) => {
    const id = String(req.params.id || "");
    const active = req.body?.active;
    if (typeof active !== "boolean") throw new BadRequest("active must be true or false");
    const [st] = await rows(sql`SELECT id FROM student WHERE id = ${id}`);
    if (!st) throw new NotFound("Student not found");
    await db.execute(sql`UPDATE student SET planner_active = ${active ? 1 : 0} WHERE id = ${id}`);
    return SuccessResponse(res, { message: active ? "Student is active — you'll get planner alerts" : "Student is inactive — no planner alerts", active });
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /admin/planner/student-day?date=YYYY-MM-DD  (default: today in Cairo)
// Admin → Live → Student Timetable: every student who is free that day (their latest study-plan free times
// for that weekday or date) or has a session that day — their free times, their sessions, the free time
// still open, and whether they still need a session. "Create session" opens Add session for them.
// ─────────────────────────────────────────────────────────────────────────────
export const getStudentDay = async (req: Request, res: Response) => {
    const today = cairoNow().today;
    const date = typeof req.query.date === "string" && ISO.test(req.query.date) ? req.query.date : today;
    const weekday = WEEKDAYS[new Date(`${date}T12:00:00`).getDay()];

    // free times that day, from each student's latest (not cancelled) study plan
    const freeRows = await rows(sql`
        SELECT p.student_id AS studentId, p.id AS planId, p.status AS planStatus,
               TIME_FORMAT(sl.time_from, '%H:%i') AS f, TIME_FORMAT(sl.time_to, '%H:%i') AS t
        FROM student_availability_plans p
        JOIN student_availability_slots sl ON sl.plan_id = p.id
        WHERE p.status <> 'cancelled'
          AND p.created_at = (SELECT MAX(p2.created_at) FROM student_availability_plans p2
                              WHERE p2.student_id = p.student_id AND p2.status <> 'cancelled')
          AND (sl.specific_date = ${date} OR (sl.specific_date IS NULL AND sl.day_of_week = ${weekday}))
        ORDER BY sl.time_from`);

    // that day's sessions of every student: booked directly, through a group, or proposed in a plan (waiting for them)
    const sessRows = await rows(sql`
        SELECT x.studentId, x.via, s.id, s.name, s.status, s.session_relational_type AS type,
               TIME_FORMAT(s.time_from, '%H:%i') AS timeFrom, TIME_FORMAT(s.time_to, '%H:%i') AS timeTo, t.name AS teacher
        FROM (
            SELECT su.student_id AS studentId, su.session_id AS sessionId, 'direct' AS via FROM session_users su
            UNION SELECT gs.student_id, sg.session_id, 'group' FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id
            UNION SELECT p.student_id, ps.session_id, 'proposed' FROM student_plan_sessions ps
                  JOIN student_availability_plans p ON p.id = ps.plan_id
                  WHERE ps.student_response = 'pending' AND p.status = 'plan_proposed'
        ) x
        JOIN sessions s ON s.id = x.sessionId
        LEFT JOIN teachers t ON t.id = s.teacher_id
        WHERE s.session_date = ${date}
          AND NOT EXISTS (SELECT 1 FROM student_cancel_requests cr WHERE cr.session_id = s.id AND cr.student_id = x.studentId AND cr.status = 'accepted')
        ORDER BY s.time_from`);

    const ids = [...new Set([...freeRows.map((r) => r.studentId), ...sessRows.map((r) => r.studentId)])];
    const people = ids.length ? await rows(sql`
        SELECT st.id, CONCAT(st.first_name, ' ', st.last_name) AS name, st.nickname, st.phone, st.live_balance AS liveBalance,
               st.planner_active AS active, g.name AS grade
        FROM student st LEFT JOIN grade g ON g.id = st.grade
        WHERE st.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`) : [];

    // the courses each student has open (bought the course, or a chapter / lesson of it) — to put students of one course together
    const courseRows = ids.length ? await rows(sql`
        SELECT DISTINCT e.studentId, co.id, co.name
        FROM enrolledItems e
        LEFT JOIN chapters ch ON ch.id = e.chapterId
        LEFT JOIN lessons l ON l.id = e.lessonId
        JOIN courses co ON co.id = COALESCE(e.courseId, ch.course_id, l.course_id)
        WHERE e.status = 'active' AND (e.expiresAt IS NULL OR e.expiresAt > NOW())
          AND e.studentId IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
        ORDER BY co.name`) : [];

    const by = <T extends Row>(arr: T[]) => { const m = new Map<string, T[]>(); arr.forEach((r) => m.set(r.studentId, [...(m.get(r.studentId) || []), r])); return m; };
    const F = by(freeRows), S = by(sessRows), C = by(courseRows);
    const fromMin = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

    const students = people.map((p) => {
        // merge overlapping free windows
        const free: { from: string; to: string }[] = [];
        (F.get(p.id) || []).map((r) => [toMin(r.f), toMin(r.t)]).sort((a, b) => a[0] - b[0]).forEach(([a, b]) => {
            const last = free[free.length - 1];
            if (last && a <= toMin(last.to)) { if (b > toMin(last.to)) last.to = fromMin(b); }
            else free.push({ from: fromMin(a), to: fromMin(b) });
        });
        const seen = new Set<string>();
        const sessionsList = (S.get(p.id) || []).filter((s) => !seen.has(s.id) && seen.add(s.id)).map((s) => ({
            id: s.id, name: s.name, status: s.status, type: s.type, via: s.via, timeFrom: s.timeFrom, timeTo: s.timeTo, teacher: s.teacher || null,
        }));
        // the free time left once their (not cancelled) sessions are taken out
        const busy = sessionsList.filter((s) => s.status !== "cancelled").map((s) => [toMin(s.timeFrom), toMin(s.timeTo)]);
        const open: { from: string; to: string }[] = [];
        free.forEach((w) => {
            let parts = [[toMin(w.from), toMin(w.to)]];
            busy.forEach(([a, b]) => { parts = parts.flatMap(([x, y]) => (b <= x || a >= y ? [[x, y]] : [[x, Math.min(a, y)], [Math.max(b, x), y]].filter(([m, n]) => n - m > 0))); });
            parts.filter(([x, y]) => y - x >= 30).forEach(([x, y]) => open.push({ from: fromMin(x), to: fromMin(y) }));
        });
        const booked = sessionsList.some((s) => s.status !== "cancelled");
        return {
            id: p.id, name: String(p.name || "").trim(), nickname: p.nickname || null, phone: p.phone || null, grade: p.grade || null,
            liveBalance: Number(p.liveBalance ?? 0), active: Boolean(Number(p.active ?? 1)),
            planStatus: (F.get(p.id) || [])[0]?.planStatus || null,
            courses: (C.get(p.id) || []).map((c) => ({ id: c.id, name: c.name })),
            free, open, sessions: sessionsList,
            // free that day and nothing booked yet → needs a session
            status: free.length && !booked ? "needs" : booked ? "booked" : "none",
        };
    }).sort((a, b) => ({ needs: 0, booked: 1, none: 2 } as any)[a.status] - ({ needs: 0, booked: 1, none: 2 } as any)[b.status]
        || (a.free[0]?.from || a.sessions[0]?.timeFrom || "99").localeCompare(b.free[0]?.from || b.sessions[0]?.timeFrom || "99")
        || a.name.localeCompare(b.name));

    // the courses on this day's list, with how many of the students have each (the page's course filter)
    const courseCount = new Map<string, { id: string; name: string; students: number }>();
    students.forEach((st) => st.courses.forEach((c) => {
        const x = courseCount.get(c.id) || { id: c.id, name: c.name, students: 0 };
        x.students++; courseCount.set(c.id, x);
    }));

    return SuccessResponse(res, {
        date, weekday, today,
        courses: [...courseCount.values()].sort((a, b) => b.students - a.students || a.name.localeCompare(b.name)),
        counts: {
            free: students.filter((s) => s.free.length).length,
            needs: students.filter((s) => s.status === "needs").length,
            booked: students.filter((s) => s.status === "booked").length,
            sessions: new Set(students.flatMap((s) => s.sessions.filter((x) => x.status !== "cancelled").map((x) => x.id))).size,
        },
        students,
    });
};

// GET /admin/planner/students-free?date&timeFrom&timeTo&studentIds=a,b — Add session: are the picked students free then?
export const getStudentsFreeAt = async (req: Request, res: Response) => {
    const date = String(req.query.date || ""), timeFrom = String(req.query.timeFrom || ""), timeTo = String(req.query.timeTo || "");
    const ids = String(req.query.studentIds || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 200);
    if (!ISO.test(date) || !/^\d{2}:\d{2}/.test(timeFrom) || !/^\d{2}:\d{2}/.test(timeTo)) throw new BadRequest("date, timeFrom and timeTo are required");
    assertTimes(date, timeFrom, timeTo);
    if (!ids.length) return SuccessResponse(res, { students: [] });
    const skip = req.query.skipSessionId ? [String(req.query.skipSessionId)] : [];
    const [booked, free, named] = await Promise.all([bookingsAt(date, timeFrom, timeTo, skip), studentFreeTimes(ids),
        rows(sql`SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM student WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`)]);
    const nameOf = new Map(named.map((r) => [r.id, String(r.name || "").trim()]));
    const from = toMin(timeFrom), to = toMin(timeTo);
    const dayName = DAY_NAMES[dayIndex(date)];
    const students = ids.map((id) => {
        const slots = free.get(id);
        const today = (slots || []).filter((x) => (x.specificDate ? String(x.specificDate).slice(0, 10) === date : x.dayName === dayName))
            .map((x) => `${String(x.f).slice(0, 5)}–${String(x.t).slice(0, 5)}`);
        const state = booked.students.has(id) ? "busy" : !slots ? "unknown" : slots.some((x) => slotCovers(x, date, from, to)) ? "free" : "off";
        return { id, name: nameOf.get(id) || "Student", state, freeThatDay: [...new Set(today)] };
    });
    return SuccessResponse(res, { students });
};
