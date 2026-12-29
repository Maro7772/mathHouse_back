// Admin → Students → Content & attendance → Attendance sheet.
// Lists every lesson a student owns (bought or unlocked) and lets the admin mark each one
// Attended / Absent, like a score sheet. Session attendance for the same lessons is shown alongside,
// with the student's scores: each lesson's H.W quizzes, their exams and their extra homework.
import { Request, Response } from "express";
import { attendedLessonMap } from "../../utils/attendedLessons";
import { randomUUID } from "crypto";
import { and, asc, eq, inArray, or } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    Student, lessons, chapters, courses, enrolledItems,
    sessions, sessionLessons, sessionAttendance, studentLessonAttendance,
    quizzes, quizAttempts, Exams, examAttempts, extraHomework, extraHomeworkStudents,
} from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { cairoNow } from "../../utils/cairoTime";
import { ymd } from "../../utils/teacherSchedule";

type Access = "active" | "expired";

// A quiz / exam can be retaken. Like the other admin reports, the official result is the FIRST
// finished attempt; how many tries there were and the latest result come with it.
type Attempt = { startedAt: any; endedAt: any; score: number | null; isPassed: boolean | null; status: string };
const isFinished = (a: Attempt) => a.status === "completed" || a.status === "timed_out";
const pctOf = (n: number | null | undefined, total: number) => (n == null || !total ? null : Math.round((n / total) * 1000) / 10);
function resultOf(all: Attempt[], total: number) {
    const mine = [...all].sort((x, y) => new Date(x.startedAt).getTime() - new Date(y.startedAt).getTime());
    const done = mine.filter(isFinished);
    const first = done[0];
    const last = done.length > 1 ? done[done.length - 1] : null;
    if (first) {
        return {
            status: "done" as const, score: first.score ?? 0, percent: pctOf(first.score ?? 0, total), isPassed: !!first.isPassed,
            timedOut: first.status === "timed_out", date: first.endedAt ?? first.startedAt, attempts: done.length,
            latestScore: last ? last.score ?? 0 : null, latestPercent: last ? pctOf(last.score ?? 0, total) : null,
        };
    }
    return {
        status: mine.length ? ("in_progress" as const) : ("not_started" as const), score: null, percent: null, isPassed: null,
        timedOut: false, date: mine.length ? mine[mine.length - 1].startedAt : null, attempts: 0, latestScore: null, latestPercent: null,
    };
}
const avg = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x != null);
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
};

/** The student's lesson quizzes (H.W), exams and extra homework, with scores. */
async function studentScores(studentId: string, lessonIds: string[]) {
    // lesson quizzes: every active one, plus inactive ones the student already tried
    const quizList = lessonIds.length
        ? await db.select({
            id: quizzes.id, title: quizzes.title, lessonId: quizzes.lessonId, isActive: quizzes.isActive,
            totalScore: quizzes.totalScore, passScore: quizzes.passScore,
        }).from(quizzes).where(inArray(quizzes.lessonId, lessonIds)).orderBy(asc(quizzes.quizOrder), asc(quizzes.title))
        : [];
    const quizAtt = quizList.length
        ? await db.select({
            quizId: quizAttempts.quizId, startedAt: quizAttempts.startedAt, endedAt: quizAttempts.endedAt,
            score: quizAttempts.score, isPassed: quizAttempts.isPassed, status: quizAttempts.status,
        }).from(quizAttempts)
            .where(and(eq(quizAttempts.studentId, studentId), inArray(quizAttempts.quizId, quizList.map(q => q.id))))
        : [];
    const quizzesOf = new Map<string, any[]>();
    for (const q of quizList) {
        const tries = quizAtt.filter(a => a.quizId === q.id);
        if (!q.isActive && tries.length === 0) continue;
        const total = q.totalScore ?? 100;
        if (!quizzesOf.has(q.lessonId!)) quizzesOf.set(q.lessonId!, []);
        quizzesOf.get(q.lessonId!)!.push({ id: q.id, title: q.title, total, pass: q.passScore ?? 50, ...resultOf(tries, total) });
    }

    // exams the student started or finished (exams open per course / assignment, so only tried ones are listed)
    const examAtt = await db.select({
        examId: examAttempts.examId, startedAt: examAttempts.startedAt, endedAt: examAttempts.endedAt,
        score: examAttempts.score, isPassed: examAttempts.isPassed, status: examAttempts.status,
        title: Exams.title, totalScore: Exams.totalScore, passScore: Exams.passScore, courseId: Exams.courseId, courseName: courses.name,
    }).from(examAttempts)
        .innerJoin(Exams, eq(Exams.id, examAttempts.examId))
        .leftJoin(courses, eq(courses.id, Exams.courseId))
        .where(eq(examAttempts.studentId, studentId));
    const exams = [...new Set(examAtt.map(a => a.examId))].map(id => {
        const tries = examAtt.filter(a => a.examId === id);
        const e = tries[0];
        return {
            id, title: e.title, courseId: e.courseId, courseName: e.courseName ?? "", total: e.totalScore, pass: e.passScore,
            ...resultOf(tries, e.totalScore),
        };
    }).sort((a, b) => new Date(b.date ?? 0).getTime() - new Date(a.date ?? 0).getTime());

    // extra homework (a PDF the student submits and admin grades)
    const hwRows = await db.select({
        id: extraHomeworkStudents.id, homeworkId: extraHomework.id, title: extraHomework.title, dueDate: extraHomework.dueDate,
        lessonId: extraHomework.lessonId, lessonName: lessons.name, pdfUrl: extraHomework.pdfUrl, link: extraHomework.link, submittedPdf: extraHomeworkStudents.submittedPdf,
        status: extraHomeworkStudents.status, submittedAt: extraHomeworkStudents.submittedAt,
        score: extraHomeworkStudents.score, feedback: extraHomeworkStudents.feedback, reviewedAt: extraHomeworkStudents.reviewedAt,
    }).from(extraHomeworkStudents)
        .innerJoin(extraHomework, eq(extraHomework.id, extraHomeworkStudents.homeworkId))
        .leftJoin(lessons, eq(lessons.id, extraHomework.lessonId))
        .where(eq(extraHomeworkStudents.studentId, studentId));
    const now = Date.now();
    const homework = hwRows.map(h => {
        const submitted = h.status !== "assigned";
        const due = h.dueDate ? new Date(h.dueDate).getTime() : null;
        return {
            ...h, score: h.score == null ? null : Number(h.score),
            late: submitted && due != null && h.submittedAt != null && new Date(h.submittedAt).getTime() > due,
            missed: !submitted && due != null && due < now,
        };
    }).sort((a, b) => new Date(b.dueDate ?? b.submittedAt ?? 0).getTime() - new Date(a.dueDate ?? a.submittedAt ?? 0).getTime());

    const allQuizzes = [...quizzesOf.values()].flat();
    const doneQuizzes = allQuizzes.filter(q => q.status === "done");
    const doneExams = exams.filter(e => e.status === "done");
    const scoreSummary = {
        quizzes: {
            total: allQuizzes.length, done: doneQuizzes.length, passed: doneQuizzes.filter(q => q.isPassed).length,
            avgPercent: avg(doneQuizzes.map(q => q.percent)),
        },
        exams: {
            taken: doneExams.length, inProgress: exams.length - doneExams.length,
            passed: doneExams.filter(e => e.isPassed).length, avgPercent: avg(doneExams.map(e => e.percent)),
        },
        homework: {
            assigned: homework.length, submitted: homework.filter(h => h.status !== "assigned").length,
            graded: homework.filter(h => h.score != null).length, missed: homework.filter(h => h.missed).length,
            avgScore: avg(homework.map(h => h.score)),
        },
    };
    return { quizzesOf, exams, homework, scoreSummary };
}

/** Lesson id → how the student owns it (the best access wins: active beats expired). */
async function ownedLessons(studentId: string) {
    const rows = await db
        .select({
            courseId: enrolledItems.courseId,
            semesterId: enrolledItems.semesterId,
            chapterId: enrolledItems.chapterId,
            lessonId: enrolledItems.lessonId,
            status: enrolledItems.status,
            expiresAt: enrolledItems.expiresAt,
        })
        .from(enrolledItems)
        .where(and(eq(enrolledItems.studentId, studentId), inArray(enrolledItems.status, ["active", "expired"])));

    const now = Date.now();
    const accessOf = (r: (typeof rows)[number]): Access =>
        r.status === "active" && (!r.expiresAt || new Date(r.expiresAt).getTime() > now) ? "active" : "expired";

    const byLesson = rows.filter(r => r.lessonId);
    const byChapter = rows.filter(r => r.chapterId && !r.lessonId);
    const bySemester = rows.filter(r => r.semesterId && !r.chapterId && !r.lessonId);
    const byCourse = rows.filter(r => r.courseId && !r.semesterId && !r.chapterId && !r.lessonId);
    // lessons the student attended are on the sheet even without an enrollment row
    const attendedIds = [...(await attendedLessonMap(studentId)).keys()];
    const semesterChapters = bySemester.length
        ? await db.select({ id: chapters.id, semesterId: chapters.semesterId }).from(chapters)
            .where(inArray(chapters.semesterId, [...new Set(bySemester.map(r => r.semesterId!))]))
        : [];

    const conds = [] as any[];
    if (attendedIds.length) conds.push(inArray(lessons.id, attendedIds));
    if (semesterChapters.length) conds.push(inArray(lessons.chapterId, semesterChapters.map(c => c.id)));
    if (byLesson.length) conds.push(inArray(lessons.id, byLesson.map(r => r.lessonId!)));
    if (byChapter.length) conds.push(inArray(lessons.chapterId, byChapter.map(r => r.chapterId!)));
    if (byCourse.length) conds.push(inArray(lessons.courseId, byCourse.map(r => r.courseId!)));
    if (conds.length === 0) return { list: [] as any[], access: new Map<string, { access: Access; expiresAt: Date | null }>(), emptyEnrollments: [] as any[] };

    const list = await db
        .select({
            id: lessons.id, name: lessons.name, order: lessons.order,
            chapterId: lessons.chapterId, chapterName: chapters.name, chapterOrder: chapters.order,
            courseId: lessons.courseId, courseName: courses.name,
        })
        .from(lessons)
        .innerJoin(chapters, eq(chapters.id, lessons.chapterId))
        .innerJoin(courses, eq(courses.id, lessons.courseId))
        .where(or(...conds));

    const access = new Map<string, { access: Access; expiresAt: Date | null }>();
    const offer = (lessonId: string, r: (typeof rows)[number]) => {
        const a = accessOf(r);
        const cur = access.get(lessonId);
        if (!cur || (cur.access === "expired" && a === "active")) access.set(lessonId, { access: a, expiresAt: r.expiresAt ?? null });
    };
    for (const l of list) {
        byLesson.filter(r => r.lessonId === l.id).forEach(r => offer(l.id, r));
        byChapter.filter(r => r.chapterId === l.chapterId).forEach(r => offer(l.id, r));
        byCourse.filter(r => r.courseId === l.courseId).forEach(r => offer(l.id, r));
        const sem = semesterChapters.find(c => c.id === l.chapterId)?.semesterId;
        if (sem) bySemester.filter(r => r.semesterId === sem).forEach(r => offer(l.id, r));
        // attended but not bought: the lesson is theirs (its homework is open to them)
        if (!access.has(l.id)) access.set(l.id, { access: "active", expiresAt: null });
    }
    // enrolled courses / chapters that have no lessons yet: still shown on the sheet, with a note
    const emptyEnrollments: { type: "course" | "chapter"; id: string; name: string; courseName?: string }[] = [];
    const emptyCourseIds = [...new Set(byCourse.map(r => r.courseId!))].filter(id => !list.some(l => l.courseId === id));
    const emptyChapterIds = [...new Set(byChapter.map(r => r.chapterId!))].filter(id => !list.some(l => l.chapterId === id));
    if (emptyCourseIds.length) {
        (await db.select({ id: courses.id, name: courses.name }).from(courses).where(inArray(courses.id, emptyCourseIds)))
            .forEach(c => emptyEnrollments.push({ type: "course", id: c.id, name: c.name }));
    }
    if (emptyChapterIds.length) {
        (await db.select({ id: chapters.id, name: chapters.name, courseName: courses.name }).from(chapters)
            .innerJoin(courses, eq(courses.id, chapters.courseId)).where(inArray(chapters.id, emptyChapterIds)))
            .forEach(c => emptyEnrollments.push({ type: "chapter", id: c.id, name: c.name, courseName: c.courseName }));
    }
    return { list, access, emptyEnrollments };
}

/**
 * GET /api/admin/student/:id/lesson-attendance
 * → { student, summary, courses: [{ id, name, chapters: [{ id, name, lessons: [lesson] }] }] }
 *   lesson = { id, name, order, access, expiresAt, status: "present"|"absent"|null, markedAt, sessions: [{ id, name, date, status }] }
 */
export const getLessonAttendance = async (req: Request, res: Response) => {
    const studentId = req.params.id;
    const [student] = await db
        .select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname })
        .from(Student).where(eq(Student.id, studentId));
    if (!student) throw new NotFound("Student not found");

    const { list, access, emptyEnrollments } = await ownedLessons(studentId);
    const lessonIds = list.map(l => l.id);

    const [marks, sessionRows] = lessonIds.length
        ? await Promise.all([
            db.select({ lessonId: studentLessonAttendance.lessonId, status: studentLessonAttendance.status, markedAt: studentLessonAttendance.markedAt })
                .from(studentLessonAttendance)
                .where(and(eq(studentLessonAttendance.studentId, studentId), inArray(studentLessonAttendance.lessonId, lessonIds))),
            db.select({
                lessonId: sessionLessons.lessonId, sessionId: sessions.id, name: sessions.name,
                date: sessions.sessionDate, startDate: sessions.startDate, endDate: sessions.endDate,
                timeTo: sessions.timeTo, sessionStatus: sessions.status, status: sessionAttendance.status,
            })
                .from(sessionAttendance)
                .innerJoin(sessions, eq(sessions.id, sessionAttendance.sessionId))
                .innerJoin(sessionLessons, eq(sessionLessons.sessionId, sessionAttendance.sessionId))
                .where(and(eq(sessionAttendance.studentId, studentId), inArray(sessionLessons.lessonId, lessonIds))),
        ])
        : [[], []];

    const { quizzesOf, exams, homework, scoreSummary } = await studentScores(studentId, lessonIds);
    const markOf = new Map(marks.map(m => [m.lessonId, m]));
    const { stamp } = cairoNow();
    const sessionsOf = new Map<string, { id: string; name: string; date: any; status: string; ended: boolean }[]>();
    for (const s of sessionRows as any[]) {
        if (s.sessionStatus === "cancelled") continue;
        const day = ymd(s.date ?? s.endDate ?? s.startDate);
        const ended = !!day && `${day} ${String(s.timeTo ?? "23:59:59").slice(0, 8)}` < stamp;
        if (!sessionsOf.has(s.lessonId)) sessionsOf.set(s.lessonId, []);
        sessionsOf.get(s.lessonId)!.push({ id: s.sessionId, name: s.name, date: s.date ?? s.startDate, status: s.status, ended });
    }
    // What the live sessions say: attended one → "present"; only absences in sessions that already ended → "absent".
    // (attendance rows start as "absent", so a session that hasn't happened yet says nothing)
    const fromSessions = (list: { status: string; ended: boolean }[]) =>
        list.some(s => s.status === "present") ? "present" : list.some(s => s.ended) ? "absent" : null;

    // group: course → chapter → lessons, in the course's own order
    const coursesOut: any[] = [];
    const sorted = [...list].sort((a, b) =>
        a.courseName.localeCompare(b.courseName) || a.chapterOrder - b.chapterOrder || a.order - b.order);
    for (const l of sorted) {
        let c = coursesOut.find(x => x.id === l.courseId);
        if (!c) coursesOut.push(c = { id: l.courseId, name: l.courseName, chapters: [] });
        let ch = c.chapters.find((x: any) => x.id === l.chapterId);
        if (!ch) c.chapters.push(ch = { id: l.chapterId, name: l.chapterName, order: l.chapterOrder, lessons: [] });
        const m = markOf.get(l.id);
        const lessonSessions = sessionsOf.get(l.id) ?? [];
        const auto = fromSessions(lessonSessions);
        ch.lessons.push({
            id: l.id, name: l.name, order: l.order,
            access: access.get(l.id)?.access ?? "active",
            expiresAt: access.get(l.id)?.expiresAt ?? null,
            // admin's own mark wins; otherwise the live session attendance marks the lesson
            status: m?.status ?? auto,
            source: m ? "manual" : auto ? "session" : null,
            sessionStatus: auto,
            markedAt: m?.markedAt ?? null,
            sessions: lessonSessions,
            quizzes: quizzesOf.get(l.id) ?? [], // the lesson's H.W quizzes with the student's result
        });
    }

    const all = coursesOut.flatMap(c => c.chapters.flatMap((ch: any) => ch.lessons));
    return SuccessResponse(res, {
        student: { id: student.id, name: `${student.firstname} ${student.lastname}`.trim() },
        summary: {
            lessons: all.length,
            present: all.filter(l => l.status === "present").length,
            absent: all.filter(l => l.status === "absent").length,
            notMarked: all.filter(l => !l.status).length,
            ...scoreSummary, // quizzes, exams, homework
        },
        courses: coursesOut,
        exams,    // [{ id, title, courseId, courseName, total, pass, status, score, percent, isPassed, date, attempts, latestScore }]
        homework, // extra homework: [{ id, title, dueDate, status, submittedAt, score, feedback, late, missed }]
        emptyEnrollments, // [{ type: "course" | "chapter", id, name }] enrolled, but no lessons added yet
    });
};

/**
 * PUT /api/admin/student/:id/lesson-attendance
 * body: { entries: [{ lessonId, status: "present" | "absent" | null }] }   (null clears the mark)
 * Only lessons the student owns can be marked.
 */
export const saveLessonAttendance = async (req: Request, res: Response) => {
    const studentId = req.params.id;
    const entries: { lessonId: string; status: "present" | "absent" | null }[] = Array.isArray(req.body?.entries) ? req.body.entries : [];
    if (entries.length === 0) throw new BadRequest("entries is required");
    if (entries.some(e => !e?.lessonId || ![null, "present", "absent"].includes(e.status as any))) {
        throw new BadRequest('Each entry needs a lessonId and a status of "present", "absent" or null');
    }

    const [student] = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, studentId));
    if (!student) throw new NotFound("Student not found");

    const { access } = await ownedLessons(studentId);
    const notOwned = entries.filter(e => !access.has(e.lessonId));
    if (notOwned.length) throw new BadRequest("Some lessons are not owned by this student");

    const adminId = (req as any).user?.id ?? null;
    let saved = 0, cleared = 0;
    await db.transaction(async (tx) => {
        for (const e of entries) {
            const where = and(eq(studentLessonAttendance.studentId, studentId), eq(studentLessonAttendance.lessonId, e.lessonId));
            if (e.status === null) {
                await tx.delete(studentLessonAttendance).where(where);
                cleared++;
                continue;
            }
            const [existing] = await tx.select({ id: studentLessonAttendance.id }).from(studentLessonAttendance).where(where).limit(1);
            if (existing) {
                await tx.update(studentLessonAttendance)
                    .set({ status: e.status, markedBy: adminId, markedAt: new Date() })
                    .where(eq(studentLessonAttendance.id, existing.id));
            } else {
                await tx.insert(studentLessonAttendance).values({
                    id: randomUUID(), studentId, lessonId: e.lessonId, status: e.status, markedBy: adminId, markedAt: new Date(),
                });
            }
            saved++;
        }
    });

    return SuccessResponse(res, { message: "Attendance saved", saved, cleared });
};
