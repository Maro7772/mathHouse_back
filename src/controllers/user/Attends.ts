import { Request, Response } from "express";
import { notCancelledByStudent } from "../../utils/sessionVisibility";
import { studentCancelRequests } from "../../models/schema/admin/studentPortal";
import { randomUUID } from "crypto";
import { db } from "../../models/connection";
import { sessionLessons, sessions, sessionUsers, sessionGroups, sessionStudentPdfs, sessionPackageDeductions } from "../../models/schema/admin/Session";
import { lessons, lessonIdeas, sessionAttendance, chapters } from "../../models/schema";
import { groupStudents } from "../../models/schema/admin/Groups";
import { teachers } from "../../models/schema/admin/teacher";
import { courses } from "../../models/schema/admin/courses";
import { Student } from "../../models/schema/admin/Student";
import { enrolledItems } from "../../models/schema/user/enrolledItems";
import { eq, and, or, inArray, sql, gt, asc } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound, UnauthorizedError } from "../../Errors";
import { generateSecureStreamUrl } from "../../drive/services/services";
import { resolveSessionMaterials, emptySessionMaterials, SessionMaterialsResult } from "../../utils/sessionMaterials";
import { processUpcomingSessionsDeductions } from "../../jobs/cronServices/sessionPackageCron";
import { getLessonIdsBySession, markStudentPresent } from "../../utils/sessionAttendance";
import { teacherFilesOf } from "../../utils/teacherFiles";
import { lockedSessionIds } from "../../utils/sessionLock";

/** The student's upcoming sessions (date order) that are locked: no live balance left for them (utils/sessionLock). */
async function upcomingLocked(studentId: string): Promise<Set<string>> {
    const { today, currentTime } = cairoNow();
    const rows = await db
        .selectDistinct({ id: sessions.id, status: sessions.status, d: sessions.sessionDate, t: sessions.timeFrom })
        .from(sessions)
        .where(and(
            sql`(DATE(${sessions.sessionDate}) > ${today} OR (DATE(${sessions.sessionDate}) = ${today} AND ${sessions.timeTo} >= ${currentTime}))`,
            enrolledSessionsFilter(studentId)
        ))
        .orderBy(sql`DATE(${sessions.sessionDate}) ASC, ${sessions.timeFrom} ASC`);
    return lockedSessionIds(studentId, rows);
}

/** What a locked session shows: no link, no files (the date, time, teacher and lessons stay). */
const LOCKED_PDFS = { session_pdf: null, teacher_explanation_pdf: null, session_answers_pdf: null, materials: [], materialsLocked: true };

// ── config ────────────────────────────────────────────────────────────────────

export const STUDENTS_SEE_ANSWERS_AFTER_ATTENDING = true;

/** Students may join this many minutes before the session starts (until timeTo). */
const JOIN_OPEN_BEFORE_MIN = 15;

// ── helpers ───────────────────────────────────────────────────────────────────

const getStudentId = (req: Request): string => {
    if (!req.user?.id) throw new UnauthorizedError("Not authenticated");
    return req.user.id;
};

/** Current date/time in Cairo (session dates/times are stored as Cairo local time). */
const cairoNow = () => {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Cairo",
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).formatToParts(new Date());
    const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
    const hour = p.hour === "24" ? "00" : p.hour;
    return {
        today: `${p.year}-${p.month}-${p.day}`,
        currentTime: `${hour}:${p.minute}:${p.second}`,
    };
};

const toMinutes = (t: string): number => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
};

const resolveIdea = (idea: {
    id: string;
    idea: string;
    ideaOrder: number;
    pdf: string | null;
    video: string | null;
    bunnyGuid: string | null;
}) => {
    const { bunnyGuid, video, ...rest } = idea;
    let videoPayload: { type: "bunny"; streamUrl: string } | { type: "external"; url: string } | null = null;
    if (bunnyGuid) {
        videoPayload = { type: "bunny", streamUrl: generateSecureStreamUrl(bunnyGuid) };
    } else if (video) {
        videoPayload = { type: "external", url: video };
    }
    return { ...rest, video: videoPayload };
};

/**
 * Lessons whose access has run out for this student: they have enrollments for the lesson (directly, or
 * via its chapter / course) and every one of them is expired. A student with no enrollment record at all
 * (older data) is not blocked here.
 */
async function expiredLessonIds(studentId: string, lessonIds: string[]): Promise<Set<string>> {
    if (!lessonIds.length) return new Set();
    const inIds = sql.join([...new Set(lessonIds)].map((id) => sql`${id}`), sql`, `);
    const match = sql`e.studentId = ${studentId} AND (e.lessonId = l.id OR (e.lessonId IS NULL AND e.chapterId = l.chapter_id)
        OR (e.lessonId IS NULL AND e.chapterId IS NULL AND e.courseId = l.course_id))`;
    const res: any = await db.execute(sql`
        SELECT l.id FROM lessons l WHERE l.id IN (${inIds})
          AND EXISTS (SELECT 1 FROM enrolledItems e WHERE ${match})
          AND NOT EXISTS (SELECT 1 FROM enrolledItems e WHERE ${match} AND e.status = 'active' AND (e.expiresAt IS NULL OR e.expiresAt > NOW()))`);
    const list = (Array.isArray(res) ? res[0] : res?.rows) ?? [];
    return new Set(list.map((r: any) => r.id as string));
}

/** Student is enrolled directly (session_users) or through a group. */
async function isEnrolled(studentId: string, sessionId: string): Promise<boolean> {
    // cancelled by the student and accepted by the admin → no longer theirs
    const [cancelled] = await db.select({ id: studentCancelRequests.id }).from(studentCancelRequests)
        .where(and(eq(studentCancelRequests.sessionId, sessionId), eq(studentCancelRequests.studentId, studentId), eq(studentCancelRequests.status, "accepted")))
        .limit(1);
    if (cancelled) return false;

    const [direct] = await db
        .select({ id: sessionUsers.id })
        .from(sessionUsers)
        .where(and(eq(sessionUsers.sessionId, sessionId), eq(sessionUsers.studentId, studentId)));
    if (direct) return true;

    const [viaGroup] = await db
        .select({ id: sessionGroups.id })
        .from(sessionGroups)
        .innerJoin(groupStudents, eq(sessionGroups.groupId, groupStudents.groupId))
        .where(and(eq(sessionGroups.sessionId, sessionId), eq(groupStudents.studentId, studentId)));
    return !!viaGroup;
}

/** Sub-query: every session the student is enrolled in (direct OR via group). */
const enrolledSessionsFilter = (studentId: string) =>
    and(
    // a session the student cancelled (admin accepted) is gone for them, even through a group
    notCancelledByStudent(studentId),
    or(
        inArray(
            sessions.id,
            db.select({ sessionId: sessionUsers.sessionId }).from(sessionUsers).where(eq(sessionUsers.studentId, studentId))
        ),
        inArray(
            sessions.id,
            db
                .select({ sessionId: sessionGroups.sessionId })
                .from(sessionGroups)
                .where(
                    inArray(
                        sessionGroups.groupId,
                        db.select({ groupId: groupStudents.groupId }).from(groupStudents).where(eq(groupStudents.studentId, studentId))
                    )
                )
        )
    ));

type StudentPdfRow = {
    sessionId: string;
    session_pdf: string | null;
    session_answers_pdf: string | null;
    teacher_explanation_pdf: string | null;
};

async function fetchStudentPdfRows(studentId: string, sessionIds: string[]): Promise<Map<string, StudentPdfRow>> {
    const studentPdfMap = new Map<string, StudentPdfRow>();
    if (sessionIds.length === 0) return studentPdfMap;

    const rows = await db
        .select({
            sessionId: sessionStudentPdfs.sessionId,
            session_pdf: sessionStudentPdfs.session_pdf,
            session_answers_pdf: sessionStudentPdfs.session_answers_pdf,
            teacher_explanation_pdf: sessionStudentPdfs.teacher_explanation_pdf,
        })
        .from(sessionStudentPdfs)
        .where(and(
            eq(sessionStudentPdfs.studentId, studentId),
            inArray(sessionStudentPdfs.sessionId, sessionIds)
        ));

    rows.forEach(r => {
        studentPdfMap.set(r.sessionId, r);
    });

    return studentPdfMap;
}

const resolvePdfs = (
    session: { teacher_explanation_pdf?: string | null },
    isAttended: boolean,
    effective: SessionMaterialsResult,
    studentPdf?: StudentPdfRow | null
) => {
    const hasPersonalWorksheet = Boolean(studentPdf?.session_pdf);

    // session_pdf is always visible to enrolled students
    const resolvedSessionPdf = hasPersonalWorksheet ? studentPdf!.session_pdf : effective.session_pdf;

    // explanation and answers only unlocked after attendance (the answers: the student's own, else the session's)
    let resolvedExplanationPdf: string | null = null;
    let resolvedAnswersPdf: string | null = null;
    let resolvedMaterials: any[] = [];
    let materialsLocked = true;

    if (isAttended) {
        resolvedExplanationPdf = studentPdf?.teacher_explanation_pdf ?? session.teacher_explanation_pdf ?? null;
        resolvedAnswersPdf = studentPdf?.session_answers_pdf ?? effective.session_answers_pdf ?? null;

        if (!hasPersonalWorksheet) {
            resolvedMaterials = effective.materials;
        }
        materialsLocked = false;
    }

    return {
        session_pdf: resolvedSessionPdf,
        session_answers_pdf: resolvedAnswersPdf,
        teacher_explanation_pdf: resolvedExplanationPdf,
        materials: resolvedMaterials,
        materialsLocked,
    };
};

async function fetchIdeasByLesson(lessonIds: string[]) {
    const ideasByLesson = new Map<string, any[]>();
    if (lessonIds.length === 0) return ideasByLesson;

    const ideas = await db
        .select({
            id: lessonIdeas.id,
            lessonId: lessonIdeas.lessonId,
            idea: lessonIdeas.idea,
            ideaOrder: lessonIdeas.ideaOrder,
            pdf: lessonIdeas.pdf,
            video: lessonIdeas.video,
            bunnyGuid: lessonIdeas.bunnyGuid,
        })
        .from(lessonIdeas)
        .where(inArray(lessonIdeas.lessonId, lessonIds))
        .orderBy(asc(lessonIdeas.ideaOrder));

    ideas.forEach(idea => {
        if (!ideasByLesson.has(idea.lessonId)) ideasByLesson.set(idea.lessonId, []);
        ideasByLesson.get(idea.lessonId)!.push(resolveIdea(idea));
    });
    return ideasByLesson;
}

/** A student who already joined can rejoin (the teacher's latest link) until this long after the planned end:
 *  a class restarted on a new meeting link often runs over. (The student site uses the same 90 minutes.) */
const REJOIN_AFTER_END = "01:30:00";

// ── Controllers ───────────────────────────────────────────────────────────────

export const getUpcomingSessions = async (req: Request, res: Response) => {
    const studentId = getStudentId(req);

    // Ensure session packages are deducted 24h prior to any upcoming sessions in real-time
    await processUpcomingSessionsDeductions(studentId);

    const { today, currentTime } = cairoNow();

    const ExistingStudent = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, studentId));
    if (ExistingStudent.length === 0) {
        throw new NotFound("Student not found");
    }

    const rawSessions = await db
        .select({
            id: sessions.id,
            name: sessions.name,
            sessionDate: sessions.sessionDate,
            timeFrom: sessions.timeFrom,
            timeTo: sessions.timeTo,
            sessionLink: sessions.session_link,
            sessionRelationalType: sessions.sessionRelationalType,
            teacher_explanation_pdf: sessions.teacher_explanation_pdf,
            status: sessions.status,
            cancelReason: sessions.cancelReason,
            teacherName: teachers.name,
            attendanceStatus: sessionAttendance.status,
            attendedAt: sessionAttendance.attendedAt,
            lesson: {
                id: lessons.id,
                name: lessons.name,
            },
            chapter: {
                id: chapters.id,
                name: chapters.name,
            },
            course: {
                id: courses.id,
                name: courses.name,
            },
        })
        .from(sessions)
        .leftJoin(teachers, eq(sessions.teacherId, teachers.id))
        .leftJoin(sessionAttendance, and(
            eq(sessionAttendance.sessionId, sessions.id),
            eq(sessionAttendance.studentId, studentId)
        ))
        .leftJoin(sessionLessons, eq(sessions.id, sessionLessons.sessionId))
        .leftJoin(lessons, eq(sessionLessons.lessonId, lessons.id))
        .leftJoin(chapters, eq(lessons.chapterId, chapters.id))
        .leftJoin(courses, eq(chapters.courseId, courses.id))
        .where(and(
            sql`(
                DATE(${sessions.sessionDate}) > ${today}
                OR (DATE(${sessions.sessionDate}) = ${today} AND ${sessions.timeTo} >= ${currentTime})
                OR (DATE(${sessions.sessionDate}) = ${today} AND ${sessionAttendance.status} = 'present'
                    AND ADDTIME(${sessions.timeTo}, ${REJOIN_AFTER_END}) >= ${currentTime})
            )`,
            // an attended session stays here while it runs today — and up to REJOIN_AFTER_END after its planned end,
            // since a class restarted on a new link (e.g. Zoom's time limit) often runs over — so the student can rejoin
            or(
                sql`${sessionAttendance.status} IS NULL`,
                sql`${sessionAttendance.status} != 'present'`,
                sql`DATE(${sessions.sessionDate}) = ${today}`
            ),
            enrolledSessionsFilter(studentId)
        ))
        .orderBy(sql`DATE(${sessions.sessionDate}) ASC, ${sessions.timeFrom} ASC`);

    const sessionsMap = new Map<string, any>();
    const sessionIds: string[] = [];

    rawSessions.forEach((row) => {
        if (!sessionsMap.has(row.id)) {
            sessionIds.push(row.id);
            sessionsMap.set(row.id, {
                id: row.id,
                name: row.name,
                sessionDate: row.sessionDate,
                timeFrom: row.timeFrom,
                timeTo: row.timeTo,
                sessionLink: row.sessionLink,
                sessionRelationalType: row.sessionRelationalType,
                teacher_explanation_pdf: row.teacher_explanation_pdf,
                status: row.status,
                cancelReason: row.cancelReason,
                teacherName: row.teacherName,
                attendanceStatus: row.attendanceStatus || "not_marked",
                attendedAt: row.attendedAt,
                lessons: [],
            });
        }
        if (row.lesson && row.lesson.id) {
            const session = sessionsMap.get(row.id);
            if (!session.lessons.some((l: any) => l.id === row.lesson!.id)) {
                session.lessons.push({
                    ...row.lesson,
                    chapter: row.chapter,
                    course: row.course,
                });
            }
        }
    });

    const [materialsMap, studentPdfsMap, locked] = await Promise.all([
        resolveSessionMaterials(sessionIds),
        fetchStudentPdfRows(studentId, sessionIds),
        lockedSessionIds(studentId, sessionIds.map((id) => sessionsMap.get(id))),
    ]);

    const formattedSessions: any[] = [];
    sessionIds.forEach((sessionId) => {
        const s = sessionsMap.get(sessionId);
        if (!s) return;
        const isAttended = s.attendanceStatus === "present";
        const effective = materialsMap.get(sessionId) || emptySessionMaterials();
        const studentPdf = studentPdfsMap.get(sessionId);
        const isLocked = locked.has(sessionId); // no live balance for it: shown with a lock, link and files hidden
        const pdfData = isLocked ? LOCKED_PDFS : resolvePdfs(s, isAttended, effective, studentPdf);

        formattedSessions.push({
            id: s.id,
            name: s.name,
            sessionDate: s.sessionDate,
            timeFrom: s.timeFrom,
            timeTo: s.timeTo,
            sessionLink: isLocked ? null : s.sessionLink,
            locked: isLocked,
            sessionRelationalType: s.sessionRelationalType,
            status: s.status,
            cancelReason: s.cancelReason,
            teacherName: s.teacherName,
            attendanceStatus: s.attendanceStatus,
            attendedAt: s.attendedAt,
            ...pdfData,
            lessons: s.lessons,
        });
    });

    return SuccessResponse(res, formattedSessions);
};

export const getSessionHistory = async (req: Request, res: Response) => {
    const studentId = getStudentId(req);
    const { today, currentTime } = cairoNow();

    const ExistingStudent = await db.select({ id: Student.id }).from(Student).where(eq(Student.id, studentId));
    if (ExistingStudent.length === 0) {
        throw new NotFound("Student not found");
    }

    const rawPastSessions = await db
        .select({
            id: sessions.id,
            name: sessions.name,
            sessionDate: sessions.sessionDate,
            timeFrom: sessions.timeFrom,
            timeTo: sessions.timeTo,
            sessionLink: sessions.session_link,
            materialLink: sessions.material_link,
            recordingLink: sessions.recordingLink,
            sessionRelationalType: sessions.sessionRelationalType,
            teacher_explanation_pdf: sessions.teacher_explanation_pdf,
            status: sessions.status,
            cancelReason: sessions.cancelReason,
            teacherName: teachers.name,
            attendanceStatus: sessionAttendance.status,
            attendedAt: sessionAttendance.attendedAt,
            lesson: {
                id: lessons.id,
                name: lessons.name,
                description: lessons.description,
                image: lessons.image,
                order: lessons.order,
            },
            chapter: {
                id: chapters.id,
                name: chapters.name,
            },
            course: {
                id: courses.id,
                name: courses.name,
            },
        })
        .from(sessions)
        .leftJoin(teachers, eq(sessions.teacherId, teachers.id))
        .leftJoin(sessionAttendance, and(
            eq(sessionAttendance.sessionId, sessions.id),
            eq(sessionAttendance.studentId, studentId)
        ))
        .leftJoin(sessionLessons, eq(sessions.id, sessionLessons.sessionId))
        .leftJoin(lessons, eq(sessionLessons.lessonId, lessons.id))
        .leftJoin(chapters, eq(lessons.chapterId, chapters.id))
        .leftJoin(courses, eq(chapters.courseId, courses.id))
        .where(and(
            sql`(
                DATE(${sessions.sessionDate}) < ${today}
                OR (DATE(${sessions.sessionDate}) = ${today} AND ${sessions.timeTo} < ${currentTime})
                OR (${sessionAttendance.status} = 'present'
                    AND NOT (DATE(${sessions.sessionDate}) = ${today} AND ${sessions.timeTo} >= ${currentTime}))
            )`,
            enrolledSessionsFilter(studentId)
        ))
        .orderBy(sql`DATE(${sessions.sessionDate}) DESC, ${sessions.timeFrom} DESC`);

    const pastSessionsMap = new Map<string, any>();
    const pastSessionIds: string[] = [];

    rawPastSessions.forEach((row) => {
        if (!pastSessionsMap.has(row.id)) {
            pastSessionIds.push(row.id);
            pastSessionsMap.set(row.id, {
                id: row.id,
                name: row.name,
                sessionDate: row.sessionDate,
                timeFrom: row.timeFrom,
                timeTo: row.timeTo,
                sessionLink: row.sessionLink,
                materialLink: row.materialLink,
                recordingLink: row.recordingLink,
                sessionRelationalType: row.sessionRelationalType,
                teacher_explanation_pdf: row.teacher_explanation_pdf,
                status: row.status,
                cancelReason: row.cancelReason,
                teacherName: row.teacherName,
                attendanceStatus: row.attendanceStatus || "not_marked",
                attendedAt: row.attendedAt,
                lessons: [],
            });
        }
        if (row.lesson && row.lesson.id) {
            const session = pastSessionsMap.get(row.id);
            if (!session.lessons.some((l: any) => l.id === row.lesson!.id)) {
                session.lessons.push({
                    ...row.lesson,
                    chapter: row.chapter,
                    course: row.course,
                });
            }
        }
    });

    const [materialsMap, studentPdfsMap] = await Promise.all([
        resolveSessionMaterials(pastSessionIds),
        fetchStudentPdfRows(studentId, pastSessionIds),
    ]);

    const attendedLessonIds: string[] = [];
    pastSessionIds.forEach((sId) => {
        const s = pastSessionsMap.get(sId);
        if (s && s.attendanceStatus === "present") {
            s.lessons.forEach((l: any) => {
                if (l.id && !attendedLessonIds.includes(l.id)) {
                    attendedLessonIds.push(l.id);
                }
            });
        }
    });
    const ideasByLesson = await fetchIdeasByLesson(attendedLessonIds);
    // lessons whose access ran out (contentAccessDays) stay locked here too, like on the lesson page
    const expired = await expiredLessonIds(studentId, attendedLessonIds);

    const formattedSessions: any[] = [];
    pastSessionIds.forEach((sId) => {
        const s = pastSessionsMap.get(sId);
        if (!s) return;
        const isAttended = s.attendanceStatus === "present";
        const effective = materialsMap.get(sId) || emptySessionMaterials();
        const studentPdf = studentPdfsMap.get(sId);
        const pdfData = resolvePdfs(s, isAttended, effective, studentPdf);

        formattedSessions.push({
            id: s.id,
            name: s.name,
            sessionDate: s.sessionDate,
            timeFrom: s.timeFrom,
            timeTo: s.timeTo,
            sessionLink: s.sessionLink,
            materialLink: s.materialLink,
            // the class recording the teacher added — only for students who attended
            recordingLink: isAttended ? s.recordingLink || null : null,
            sessionRelationalType: s.sessionRelationalType,
            status: s.status,
            cancelReason: s.cancelReason,
            teacherName: s.teacherName,
            attendanceStatus: s.attendanceStatus,
            attendedAt: s.attendedAt,
            ...pdfData,
            lessons: s.lessons.map((l: any) => ({
                ...l,
                ideas: isAttended && !expired.has(l.id) ? (ideasByLesson.get(l.id) || []) : [],
                ideasLocked: !isAttended || expired.has(l.id),
                accessExpired: isAttended && expired.has(l.id),
            })),
        });
    });

    return SuccessResponse(res, formattedSessions);
};

export const getSessionDetails = async (req: Request, res: Response) => {
    const studentId = getStudentId(req);
    const { sessionId } = req.params;

    const [session] = await db
        .select({
            id: sessions.id,
            name: sessions.name,
            scheduleType: sessions.scheduleType,
            sessionDate: sessions.sessionDate,
            startDate: sessions.startDate,
            endDate: sessions.endDate,
            timeFrom: sessions.timeFrom,
            timeTo: sessions.timeTo,
            sessionLink: sessions.session_link,
            materialLink: sessions.material_link,
            recordingLink: sessions.recordingLink,
            sessionRelationalType: sessions.sessionRelationalType,
            teacher_explanation_pdf: sessions.teacher_explanation_pdf,
            teacherId: sessions.teacherId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId));

    if (!session) throw new NotFound("Session not found");

    if (!(await isEnrolled(studentId, sessionId))) {
        throw new NotFound("You are not enrolled in this session");
    }

    const [teacher] = await db
        .select({
            id: teachers.id,
            name: teachers.name,
            avatar: teachers.avatar,
        })
        .from(teachers)
        .where(eq(teachers.id, session.teacherId));

    const [attendance] = await db
        .select({
            status: sessionAttendance.status,
            attendedAt: sessionAttendance.attendedAt,
        })
        .from(sessionAttendance)
        .where(and(
            eq(sessionAttendance.sessionId, sessionId),
            eq(sessionAttendance.studentId, studentId)
        ));

    const isAttended = attendance?.status === "present";

    const [materialsMap, studentPdfsMap, lockedNow] = await Promise.all([
        resolveSessionMaterials([sessionId]),
        fetchStudentPdfRows(studentId, [sessionId]),
        upcomingLocked(studentId),
    ]);
    const isLocked = lockedNow.has(sessionId); // an upcoming session with no live balance for it

    const effective = materialsMap.get(sessionId) || emptySessionMaterials();
    const studentPdf = studentPdfsMap.get(sessionId);
    const pdfData = isLocked ? LOCKED_PDFS : resolvePdfs(session, isAttended, effective, studentPdf);
    // every file the teacher shared (after attending, like the explanation PDF); a personal one comes first
    const teacherFiles = isAttended ? [
        ...(studentPdf?.teacher_explanation_pdf ? [{ id: "personal", name: "Your personal explanation", url: studentPdf.teacher_explanation_pdf }] : []),
        ...(await teacherFilesOf(sessionId)).map((f) => ({ id: f.id, name: f.name, url: f.url })),
    ] : [];

    // Lessons
    const sessionLessonRows = await db
        .select({
            lesson: {
                id: lessons.id,
                name: lessons.name,
                description: lessons.description,
                image: lessons.image,
                order: lessons.order,
            },
            chapter: {
                id: chapters.id,
                name: chapters.name,
            },
            course: {
                id: courses.id,
                name: courses.name,
            },
        })
        .from(sessionLessons)
        .innerJoin(lessons, eq(sessionLessons.lessonId, lessons.id))
        .leftJoin(chapters, eq(lessons.chapterId, chapters.id))
        .leftJoin(courses, eq(chapters.courseId, courses.id))
        .where(eq(sessionLessons.sessionId, sessionId));

    const ideasByLesson = isAttended
        ? await fetchIdeasByLesson(sessionLessonRows.map(r => r.lesson.id))
        : new Map<string, any[]>();
    const expired = isAttended ? await expiredLessonIds(studentId, sessionLessonRows.map(r => r.lesson.id)) : new Set<string>();

    const formattedLessons = sessionLessonRows.map(row => ({
        ...row.lesson,
        chapter: row.chapter,
        course: row.course,
        ideas: isAttended && !expired.has(row.lesson.id) ? (ideasByLesson.get(row.lesson.id) || []) : [],
        ideasLocked: !isAttended || expired.has(row.lesson.id),
        accessExpired: isAttended && expired.has(row.lesson.id),
    }));

    return SuccessResponse(res, {
        session: {
            id: session.id,
            name: session.name,
            scheduleType: session.scheduleType,
            sessionDate: session.sessionDate,
            startDate: session.startDate,
            endDate: session.endDate,
            timeFrom: session.timeFrom,
            timeTo: session.timeTo,
            sessionLink: isLocked ? null : session.sessionLink,
            materialLink: isLocked ? null : session.materialLink,
            locked: isLocked,
            recordingLink: isAttended ? session.recordingLink || null : null,
            sessionRelationalType: session.sessionRelationalType,
            ...pdfData,
            teacher_files: teacherFiles,
            teacher: teacher ?? null,
            attendance: attendance
                ? { status: attendance.status, attendedAt: attendance.attendedAt }
                : { status: "not_marked", attendedAt: null },
            lessons: formattedLessons,
        },
    }, 200);
};

export const joinSession = async (req: Request, res: Response) => {
    const studentId = getStudentId(req);
    const { sessionId } = req.params;

    const [session] = await db
        .select({
            id: sessions.id,
            sessionDate: sessions.sessionDate,
            timeFrom: sessions.timeFrom,
            timeTo: sessions.timeTo,
            sessionLink: sessions.session_link,
            sessionRelationalType: sessions.sessionRelationalType,
            contentAccessDays: sessions.contentAccessDays,
            status: sessions.status,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId));

    if (!session) throw new NotFound("Session not found");
    if (session.status === "cancelled") throw new BadRequest("This session was cancelled");

    if (!(await isEnrolled(studentId, sessionId))) {
        throw new NotFound("You are not enrolled in this session");
    }
    if ((await upcomingLocked(studentId)).has(sessionId)) {
        throw new BadRequest("This session is locked — you have no live sessions left. Buy a live package to unlock it.");
    }

    await db.transaction(async (tx) => {
        const [existing] = await tx
            .select({ id: sessionAttendance.id, status: sessionAttendance.status })
            .from(sessionAttendance)
            .where(and(
                eq(sessionAttendance.sessionId, sessionId),
                eq(sessionAttendance.studentId, studentId),
            ));

        // Every press of "Join" is recorded: first join time, latest join time, how many times (Cairo wall clock,
        // like the session's own date and times).
        const cairo = cairoNow();
        const joinStamp = `${cairo.today} ${cairo.currentTime}`;
        const recordJoin = () => tx.update(sessionAttendance)
            .set({
                joinedAt: sql`COALESCE(${sessionAttendance.joinedAt}, ${joinStamp})`,
                lastJoinedAt: joinStamp,
                joinCount: sql`${sessionAttendance.joinCount} + 1`,
            })
            .where(and(eq(sessionAttendance.sessionId, sessionId), eq(sessionAttendance.studentId, studentId)));

        // Already present → just return the link again (no window check, no deduction)
        if (existing && existing.status === "present") {
            await recordJoin();
            return;
        }

        // ── Join window (Cairo time) ──────────────────────────────────────────
        const { today, currentTime } = cairoNow();
        // Normalize sessionDate: MySQL may return a Date object or ISO string like
        // "2026-10-25T00:00:00.000Z". Extract the Cairo local date (YYYY-MM-DD).
        const sessionDateStr = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Africa/Cairo",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        }).format(new Date(session.sessionDate as any));
        if (sessionDateStr !== today) {
            throw new BadRequest("This session is not scheduled for today");
        }
        const nowMin = toMinutes(currentTime);
        if (nowMin < toMinutes(session.timeFrom) - JOIN_OPEN_BEFORE_MIN) {
            throw new BadRequest("The session is not open for joining yet");
        }
        if (nowMin > toMinutes(session.timeTo)) {
            throw new BadRequest("The session has already ended");
        }

        // ── Charge once + record present + unlock lessons ──────────────────────
        // Same rule as teacher/admin attendance: never charged twice for a session
        // (e.g. already charged by the 24h job), lessons follow contentAccessDays.
        // A student with 0 balance can't join (allowUnpaid: false).
        const lessonIdsInSession = (await getLessonIdsBySession([sessionId], tx)).get(sessionId) || [];
        await markStudentPresent(tx, studentId, session, lessonIdsInSession, { allowUnpaid: false });
        await recordJoin(); // the attendance row exists now
    });

    return SuccessResponse(res, { sessionLink: session.sessionLink });
};