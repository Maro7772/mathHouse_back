// Admin → Students → profile → Live sessions.
// Every live session the student is in (directly or through a group): when it was, the teacher, whether the
// student entered it (pressed "Join" on the student site), when, how late, how many times, the time they attended,
// how it was charged and the teacher's rating.
//
// Sessions run on whatever link the teacher gives (Zoom, Meet, …), outside this site, so the site can't see when
// a student leaves. "Time attended" is therefore an estimate: from the moment they joined (or the start, if they
// joined early) to the end of the session.
import { Request, Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    Student, sessions, sessionUsers, sessionGroups, sessionAttendance, sessionPackageDeductions, teachers,
    groupStudents, sessionStudentRatings, teacherStudentRatings,
} from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { NotFound } from "../../Errors";
import { cairoNow } from "../../utils/cairoTime";
import { ymd } from "../../utils/teacherSchedule";
import { studentLiveBalance, sessionLabels } from "../../utils/studentLiveBalance";

const CAIRO = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});
/** A moment → Cairo wall clock "YYYY-MM-DD HH:MM:SS". */
const cairoStamp = (d: any): string | null => {
    if (!d) return null;
    const x = d instanceof Date ? d : new Date(d);
    if (Number.isNaN(x.getTime())) return null;
    const p = Object.fromEntries(CAIRO.formatToParts(x).map(v => [v.type, v.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour === "24" ? "00" : p.hour}:${p.minute}:${p.second}`;
};
/** Minutes from stamp a to stamp b (both Cairo wall clock). */
const minutesBetween = (a: string, b: string) =>
    Math.round((Date.parse(b.replace(" ", "T") + "Z") - Date.parse(a.replace(" ", "T") + "Z")) / 60000);
const hms = (t: any) => String(t ?? "00:00:00").slice(0, 8).padEnd(8, ":00");

const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

/**
 * GET /api/admin/student/:id/live-sessions
 * → { student, summary, sessions: [{ id, name, type, teacherName, date, timeFrom, timeTo, lengthMinutes, state,
 *      attendance, entered, joinedAt, lastJoinedAt, joinCount, minutesLate, attendedMinutes, attendedPercent,
 *      markedAt, how, chargeStatus, studentRating, studentComment, teacherStars, teacherComment, cancelledBy }] }
 *  studentRating / studentComment = the student's rating of the session (1–10); teacherStars / teacherComment = the
 *  teacher's rating of the student after the session (1–5 stars).
 *   state: "upcoming" | "live" | "ended" | "cancelled"
 *   attendance: "attended" | "absent" | "not_yet" | "cancelled"
 *   how: "joined" (pressed Join on the site) | "marked" (teacher / admin marked present) | null
 */
export const getStudentLiveSessions = async (req: Request, res: Response) => {
    const studentId = req.params.id;
    const [student] = await db.select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname })
        .from(Student).where(eq(Student.id, studentId));
    if (!student) throw new NotFound("Student not found");

    // the student's sessions: added directly, through a group, or with an attendance / charge row
    const [direct, viaGroup, attRows, charges] = await Promise.all([
        db.select({ id: sessionUsers.sessionId }).from(sessionUsers).where(eq(sessionUsers.studentId, studentId)),
        db.select({ id: sessionGroups.sessionId }).from(sessionGroups)
            .innerJoin(groupStudents, eq(groupStudents.groupId, sessionGroups.groupId))
            .where(eq(groupStudents.studentId, studentId)),
        db.select({
            sessionId: sessionAttendance.sessionId, status: sessionAttendance.status, attendedAt: sessionAttendance.attendedAt,
            joinedAt: sessionAttendance.joinedAt, lastJoinedAt: sessionAttendance.lastJoinedAt, joinCount: sessionAttendance.joinCount,
        }).from(sessionAttendance).where(eq(sessionAttendance.studentId, studentId)),
        db.select({ sessionId: sessionPackageDeductions.sessionId, chargeStatus: sessionPackageDeductions.chargeStatus })
            .from(sessionPackageDeductions).where(eq(sessionPackageDeductions.studentId, studentId)),
    ]);
    const ids = [...new Set([...direct, ...viaGroup].map(r => r.id).concat(attRows.map(r => r.sessionId), charges.map(r => r.sessionId)))];
    const name = `${student.firstname} ${student.lastname}`.trim();
    if (ids.length === 0) {
        return SuccessResponse(res, { student: { id: student.id, name }, summary: summarize([]), sessions: [] });
    }

    const [rows, ratings, teacherRatings] = await Promise.all([
        db.select({
            id: sessions.id, name: sessions.name, type: sessions.sessionRelationalType, status: sessions.status,
            cancelledBy: sessions.cancelledBy, sessionDate: sessions.sessionDate, startDate: sessions.startDate,
            timeFrom: sessions.timeFrom, timeTo: sessions.timeTo, teacherName: teachers.name,
        }).from(sessions).leftJoin(teachers, eq(teachers.id, sessions.teacherId)).where(inArray(sessions.id, ids)),
        db.select({ sessionId: sessionStudentRatings.sessionId, rating: sessionStudentRatings.overallRating, comment: sessionStudentRatings.generalComment })
            .from(sessionStudentRatings)
            .where(and(eq(sessionStudentRatings.studentId, studentId), inArray(sessionStudentRatings.sessionId, ids))),
        db.select({ sessionId: teacherStudentRatings.sessionId, stars: teacherStudentRatings.stars, comment: teacherStudentRatings.comment })
            .from(teacherStudentRatings)
            .where(and(eq(teacherStudentRatings.studentId, studentId), inArray(teacherStudentRatings.sessionId, ids))),
    ]);
    const teacherRatingOf = new Map(teacherRatings.map(r => [r.sessionId, r]));
    const attOf = new Map(attRows.map(r => [r.sessionId, r]));
    const chargeOf = new Map(charges.map(r => [r.sessionId, r.chargeStatus]));
    const ratingOf = new Map(ratings.map(r => [r.sessionId, r]));
    const { perSession } = await studentLiveBalance(studentId); // which balance each session used, and why
    const { stamp: now } = cairoNow();

    const out = rows.map(s => {
        const day = ymd(s.sessionDate ?? s.startDate);
        const start = `${day} ${hms(s.timeFrom)}`, end = `${day} ${hms(s.timeTo)}`;
        const length = Math.max(0, minutesBetween(start, end));
        const state = s.status === "cancelled" ? "cancelled" : now < start ? "upcoming" : now <= end ? "live" : "ended";
        const a = attOf.get(s.id);
        const present = a?.status === "present";
        // join times are stored as Cairo wall clock already; attended_at is a real moment → convert
        const wall = (v: any) => (v ? String(v).replace("T", " ").slice(0, 19) : null);
        const joined = wall(a?.joinedAt), lastJoined = wall(a?.lastJoinedAt);
        const joinCount = Number(a?.joinCount ?? 0);

        const minutesLate = joined ? Math.max(0, minutesBetween(start, joined)) : null;
        // estimate: from joining (or the start, if earlier) to the end, never more than the session
        let attendedMinutes: number | null = null;
        if (present && joined && state !== "upcoming") {
            const from = joined > start ? joined : start;
            const to = state === "live" && now < end ? now : end;
            attendedMinutes = Math.min(length, Math.max(0, minutesBetween(from, to)));
        }
        const r = ratingOf.get(s.id);
        return {
            id: s.id, name: s.name, type: s.type, teacherName: s.teacherName ?? "",
            date: day, timeFrom: hms(s.timeFrom).slice(0, 5), timeTo: hms(s.timeTo).slice(0, 5), lengthMinutes: length,
            state, cancelledBy: s.cancelledBy ?? null,
            attendance: state === "cancelled" ? "cancelled" : present ? "attended" : state === "ended" ? "absent" : "not_yet",
            entered: joinCount > 0,
            joinedAt: joined, lastJoinedAt: lastJoined, joinCount,
            minutesLate, attendedMinutes,
            attendedPercent: attendedMinutes != null && length ? Math.round((attendedMinutes / length) * 100) : null,
            markedAt: present ? cairoStamp(a?.attendedAt) : null,
            how: present ? (joinCount > 0 ? "joined" : "marked") : null,
            chargeStatus: chargeOf.get(s.id) ?? null,
            chargeKind: perSession.get(s.id)?.kind ?? null, // bought | gift | free | unpaid | uncharged
            chargeWhy: perSession.get(s.id)?.why ?? null,
            studentRating: r ? Number(r.rating) : null, studentComment: r?.comment ?? null,
            teacherStars: teacherRatingOf.get(s.id)?.stars ?? null, teacherComment: teacherRatingOf.get(s.id)?.comment ?? null,
        };
    }).sort((x, y) => (y.date + y.timeFrom).localeCompare(x.date + x.timeFrom));

    return SuccessResponse(res, { student: { id: student.id, name }, summary: summarize(out), sessions: out });
};

function summarize(list: any[]) {
    const live = list.filter(s => s.state !== "cancelled");
    const ended = live.filter(s => s.state === "ended");
    const attended = live.filter(s => s.attendance === "attended");
    const joined = live.filter(s => s.entered);
    const timed = attended.filter(s => s.attendedMinutes != null);
    return {
        sessions: live.length,
        ended: ended.length,
        attended: attended.length,
        absent: live.filter(s => s.attendance === "absent").length,
        upcoming: live.filter(s => s.state === "upcoming" || s.state === "live").length,
        cancelled: list.length - live.length,
        entered: joined.length,                                  // pressed Join on the site
        attendanceRate: ended.length ? Math.round((ended.filter(s => s.attendance === "attended").length / ended.length) * 100) : null,
        onTime: joined.filter(s => s.minutesLate === 0).length,
        late: joined.filter(s => (s.minutesLate ?? 0) > 0).length,
        avgMinutesLate: avg(joined.map(s => s.minutesLate ?? 0)),
        attendedMinutes: timed.reduce((t, s) => t + s.attendedMinutes, 0),
        avgAttendedPercent: avg(timed.map(s => s.attendedPercent ?? 0)),
    };
}

/**
 * GET /api/admin/student/:id/live-balance
 * → { totals, sources: [{ id, type: purchase|gift_package|admin_gift, date, sessions, used, name, amount, reason, givenBy,
 *      usedBy: [{ sessionId, name, date }] }], free: [{ sessionId, name, date, kind, why }] }
 * Where the live balance came from (paid packages, 0 EGP packages, free sessions admin gave) and what used it.
 */
export const getStudentLiveBalance = async (req: Request, res: Response) => {
    const studentId = req.params.id;
    const [student] = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, studentId));
    if (!student) throw new NotFound("Student not found");
    const { totals, sources, perSession } = await studentLiveBalance(studentId);
    const labels = await sessionLabels([...perSession.keys()]);
    const label = (id: string) => ({ sessionId: id, name: labels.get(id)?.name ?? "(deleted session)", date: labels.get(id)?.date ?? "" });
    const entries = [...perSession.entries()];
    return SuccessResponse(res, {
        totals,
        sources: sources.map(src => ({
            ...src,
            usedBy: entries.filter(([, c]) => c.sourceId === src.id).map(([id]) => label(id)).sort((a, b) => a.date.localeCompare(b.date)),
        })),
        // every session that cost the student nothing, and why
        free: entries.filter(([, c]) => c.kind !== "bought").map(([id, c]) => ({ ...label(id), kind: c.kind, why: c.why }))
            .sort((a, b) => b.date.localeCompare(a.date)),
    });
};
