import { Request, Response } from "express";
import { assertTeacherFree, teacherStatesFor, Slot, ymd } from "../../utils/teacherSchedule";
import { sessionsToMove, notifyReassign } from "../../utils/sessionReassign";
import { randomUUID } from "crypto";
import { db } from "../../models/connection";
import { sessionRatings, sessionGroups, sessions, sessionUsers, sessionStudentPdfs, sessionPackageDeductions } from "../../models/schema/admin/Session";
import { groups, groupStudents } from "../../models/schema/admin/Groups";
import {
    Student,
    teachers,
    category,
    courses,
    chapters,
    lessons,
    sessionLessons,
    sessionAttendance,
    Exams,
    enrolledItems } from "../../models/schema";
import { eq, like, or, and, inArray, sql, asc } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors";
import { validateAndSavePdf, deleteImage } from "../../utils/handleImages";
import { resolveSessionMaterials, emptySessionMaterials } from "../../utils/sessionMaterials";
import { generateMistakesPdfs } from "../../utils/mistakesGenerator";
import { getLessonIdsBySession, markStudentPresent, refundSessionCharges } from "../../utils/sessionAttendance";
import { sessionStudentRatings, sessionStudentQuestionRatings } from "../../models/schema/admin/SessionRatingQuestions";
import { teacherStudentRatings } from "../../models/schema/admin/TeacherStudentRating";
import { studentCancelRequests } from "../../models/schema/admin/studentPortal";
import { studentPlanSessions } from "../../models/schema/admin/StudentAvailabilityPlan";
import { teacherRequests } from "../../models/schema/admin/teacherPortal";

// Selections
export const selectCategory = async (req: Request, res: Response) => {
    const parentCategories = await db
        .select({ id: category.id, name: category.name })
        .from(category)
        .where(sql`${category.parentCategoryId} IS NULL`);

    return SuccessResponse(res, { categories: parentCategories });
};

export const selectSubCategory = async (req: Request, res: Response) => {
    const { categoryId } = req.query;

    if (categoryId) {
        const parentCat = await db
            .select({ id: category.id })
            .from(category)
            .where(eq(category.id, categoryId as string))
            .limit(1);

        if (parentCat.length === 0) throw new BadRequest("Category not found");
    }

    const parentCategory = category.$inferSelect;
    const parentAlias = db.$with("parent").as(
        db.select({ id: category.id, name: category.name }).from(category)
    );

    const subCategories = await db
        .select({
            id: category.id,
            name: category.name,
            parentCategory: {
                id: sql<string>`parent.id`.as("parentId"),
                name: sql<string>`parent.name`.as("parentName"),
            },
        })
        .from(category)
        .leftJoin(
            sql`${category} as parent`,
            sql`${category.parentCategoryId} = parent.id`
        )
        .where(
            categoryId
                ? eq(category.parentCategoryId, categoryId as string)
                : sql`${category.parentCategoryId} IS NOT NULL`
        );

    return SuccessResponse(res, { subCategories });
};

export const selectCourse = async (req: Request, res: Response) => {
    const coursesList = await db.select({
        id: courses.id,
        name: courses.name,
        categoryId: courses.categoryId,
    }).from(courses).where(eq(courses.categoryId, req.params.categoryId));
    return SuccessResponse(res, { courses: coursesList });
};

export const selectChapter = async (req: Request, res: Response) => {
    const { courseId } = req.params;
    const chaptersList = await db.select({
        id: chapters.id,
        name: chapters.name,
    }).from(chapters).where(eq(chapters.courseId, courseId));
    return SuccessResponse(res, { chapters: chaptersList });
};

export const selectLesson = async (req: Request, res: Response) => {
    const lessonsList = await db.select({
        id: lessons.id,
        name: lessons.name,
    }).from(lessons).where(eq(lessons.chapterId, req.params.chapterId));
    return SuccessResponse(res, { lessons: lessonsList });
};

type GradeType = "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10" | "11" | "12" | "13";

export const selectStudents = async (req: Request, res: Response) => {
    const { grade, categoryId, search } = req.query;

    const conditions = [];

    if (grade) {
        conditions.push(eq(Student.grade, grade as GradeType));
    }

    if (categoryId) {
        conditions.push(eq(Student.category, categoryId as string));
    }

    if (search) {
        const d_search = search as string;
        conditions.push(
            or(
                like(Student.firstname, `%${d_search}%`),
                like(Student.lastname, `%${d_search}%`),
                like(Student.email, `%${d_search}%`),
                like(Student.phone, `%${d_search}%`),
                // full name ("Nada Medhat") and nickname, not only first or last name on their own
                like(sql`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`, `%${d_search.trim()}%`),
                like(Student.nickname, `%${d_search}%`),
            )
        );
    }

    const studentsList = await db.select({
        id: Student.id,
        name: sql`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`.as("name"),
    })
        .from(Student)
        .where(conditions.length > 0 ? and(...conditions) : undefined);

    return SuccessResponse(res, { students: studentsList });
};

export const selectTeachers = async (req: Request, res: Response) => {
    const teachersList = await db.select({
        id: teachers.id,
        name: teachers.name,
    }).from(teachers).orderBy(asc(teachers.name));
    return SuccessResponse(res, { teachers: teachersList });
};

export const selectGroups = async (req: Request, res: Response) => {
    const groupsList = await db.select({
        id: groups.id,
        name: groups.name,
    }).from(groups).orderBy(asc(groups.name));
    return SuccessResponse(res, { groups: groupsList });
};

// كائن تحويل الأسماء النصية للأيام إلى الأرقام المقابلة لها في JavaScript
const daysMap: Record<string, number> = {
    sunday: 0,
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6
};

// دالة مساعدة لتوليد التواريخ الموافقة للأيام المطلوبة في حالة التكرار
function getRecurringDates(startDate: string, endDate: string, allowedDays: number[]): string[] {
    const dates: string[] = [];
    let current = new Date(startDate);
    const end = new Date(endDate);

    while (current <= end) {
        if (allowedDays.includes(current.getDay())) {
            dates.push(current.toISOString().split("T")[0]);
        }
        current.setDate(current.getDate() + 1);
    }
    return dates;
}

export const createSession = async (req: Request, res: Response) => {
    const {
        name,
        scheduleType,           // "once" | "repeat"
        sessionDate,            // required when scheduleType === "once"
        timeFrom,               // required when scheduleType === "once"
        timeTo,                 // required when scheduleType === "once"
        startDate,              // required when scheduleType === "repeat"
        endDate,                // required when scheduleType === "repeat"
        recurringDays,          // required when scheduleType === "repeat" -> Array of { dayOfWeek: string, timeFrom: string, timeTo: string }
        groupIds,               // string[] – optional
        studentIds,             // string[] – optional
        sessionRelationalType,
        categoryId,             // parent category ID
        subCategoryId,          // sub-category ID (must be child of categoryId)
        courseId,               // course ID (must belong to subCategoryId)
        chapterIds,             // string[] – chapters
        lessonIds,              // string[] – lessons
        examId,                 // optional exam for Exam-type sessions
        teacherId,
        session_link,
        material_link,
        teacher_material_link,
        contentAccessDays,      // number | null – days students can access content after attending (null = permanent)
        // ── PDF fields ──────────────────────────────────────────────────────────
        // For all session types (base64-encoded PDF strings or existing URLs):
        session_pdf,            // blank PDF for students & teacher
        session_answers_pdf,    // answers PDF visible to teacher only
    } = req.body;

    // ── 1. Required field presence (General fields) ────────────────────────
    if (
        !name ||
        !scheduleType ||
        !teacherId ||
        !sessionRelationalType ||
        !categoryId ||
        !subCategoryId ||
        !courseId
    ) {
        throw new BadRequest(
            "Missing or invalid required fields: name, scheduleType, teacherId, sessionRelationalType, categoryId, subCategoryId, courseId"
        );
    }

    if (chapterIds !== undefined && !Array.isArray(chapterIds)) {
        throw new BadRequest("chapterIds must be an array");
    }
    if (sessionRelationalType !== "Exam" && (!Array.isArray(chapterIds) || chapterIds.length === 0)) {
        throw new BadRequest("chapterIds[] is required and cannot be empty for non-Exam sessions");
    }
    const effectiveChapterIds: string[] = Array.isArray(chapterIds) ? chapterIds : [];

    if (lessonIds !== undefined && !Array.isArray(lessonIds)) {
        throw new BadRequest("lessonIds must be an array");
    }
    if (sessionRelationalType !== "Exam" && (!Array.isArray(lessonIds) || lessonIds.length === 0)) {
        throw new BadRequest("lessonIds[] is required and cannot be empty for non-Exam sessions");
    }
    const effectiveLessonIds: string[] = Array.isArray(lessonIds) ? lessonIds : [];

    // ── 2. At least groups or students must be provided ───────────────────
    const hasGroups = Array.isArray(groupIds) && groupIds.length > 0;
    const hasStudents = Array.isArray(studentIds) && studentIds.length > 0;

    if (!hasGroups && !hasStudents) {
        throw new BadRequest("You must provide at least one group (groupIds[]) or one student (studentIds[])");
    }

    // ── 3. Schedule type and Time validation ───────────────────────────────────────
    if (!["once", "repeat"].includes(scheduleType)) {
        throw new BadRequest("scheduleType must be 'once' or 'repeat'");
    }

    // إنشاء مصفوفة لتجهيز التواريخ والأوقات الجاهزة للإنشاء الحقيقي
    let targetSchedules: { date: string; from: string; to: string }[] = [];

    if (scheduleType === "once") {
        if (!sessionDate || !timeFrom || !timeTo) {
            throw new BadRequest("sessionDate, timeFrom, and timeTo are required for one-time sessions");
        }
        if (new Date(`${sessionDate}T${timeFrom}`) >= new Date(`${sessionDate}T${timeTo}`)) {
            throw new BadRequest("timeFrom must be before timeTo");
        }
        targetSchedules.push({ date: sessionDate, from: timeFrom, to: timeTo });
    } else {
        if (!startDate || !endDate) {
            throw new BadRequest("startDate and endDate are required for recurring sessions");
        }
        if (new Date(startDate) >= new Date(endDate)) {
            throw new BadRequest("startDate must be before endDate");
        }
        if (!Array.isArray(recurringDays) || recurringDays.length === 0) {
            throw new BadRequest("recurringDays array is required and cannot be empty for recurring sessions");
        }

        // تحويل أسماء الأيام النصية القادمة من الـ Front-end إلى أرقام المقابلة لها
        const allowedDays = recurringDays.map((d: any) => {
            if (!d.dayOfWeek || typeof d.dayOfWeek !== "string") {
                throw new BadRequest("dayOfWeek must be a valid string name (e.g., 'Monday')");
            }
            const dayNum = daysMap[d.dayOfWeek.toLowerCase()];
            if (dayNum === undefined) {
                throw new BadRequest(`Invalid day name provided: ${d.dayOfWeek}`);
            }
            return dayNum;
        });

        const generatedDates = getRecurringDates(startDate, endDate, allowedDays);

        // ربط كل تاريخ ناتج بالوقت الخاص باليوم بتاعه المبعوث في الـ body
        generatedDates.forEach((dateStr) => {
            const currentDayNum = new Date(dateStr).getDay();
            const config = recurringDays.find(
                (d: any) => daysMap[d.dayOfWeek.toLowerCase()] === currentDayNum
            );
            if (config) {
                targetSchedules.push({ date: dateStr, from: config.timeFrom, to: config.timeTo });
            }
        });

        if (targetSchedules.length === 0) {
            throw new BadRequest("No valid session dates could be generated with the provided range and days");
        }
    }

    // ── 4. Teacher validation ─────────────────────────────────────────────
    const teacher = await db.select().from(teachers).where(eq(teachers.id, teacherId)).limit(1);
    if (teacher.length === 0) throw new BadRequest("Teacher not found");
    // not double-booked and inside the teacher's working hours — for every date (one-off or repeating)
    await assertTeacherFree(teacherId, targetSchedules);

    // ── 5. Category hierarchy validation ─────────────────────────────────
    const parentCat = await db.select().from(category).where(eq(category.id, categoryId)).limit(1);
    if (parentCat.length === 0) throw new BadRequest("Category not found");

    const subCat = await db.select().from(category).where(eq(category.id, subCategoryId)).limit(1);
    if (subCat.length === 0) throw new BadRequest("Sub-category not found");
    if (subCat[0].parentCategoryId !== categoryId) {
        throw new BadRequest("Sub-category does not belong to the selected category");
    }

    // ── 6. Course validation (must belong to subCategoryId) ──────────────
    const course = await db
        .select()
        .from(courses)
        .where(and(eq(courses.id, courseId), eq(courses.categoryId, subCategoryId)))
        .limit(1);
    if (course.length === 0) {
        throw new BadRequest("Course does not belong to the selected sub-category");
    }

    // ── 7. Chapters validation ────────────────────────────────────────────
    if (effectiveChapterIds.length > 0) {
        const chaptersList = await db.select().from(chapters).where(inArray(chapters.id, effectiveChapterIds));
        if (chaptersList.length !== effectiveChapterIds.length) {
            throw new BadRequest("One or more chapters not found");
        }

        const invalidChapters = chaptersList.filter(
            ch => ch.courseId !== courseId || ch.categoryId !== subCategoryId
        );
        if (invalidChapters.length > 0) {
            throw new BadRequest(
                `Chapters [${invalidChapters.map(c => c.id).join(", ")}] do not belong to the selected course / sub-category`
            );
        }
    }

    // ── 8. Lessons validation ─────────────────────────────────────────────
    if (effectiveLessonIds.length > 0) {
        const lessonsList = await db.select().from(lessons).where(inArray(lessons.id, effectiveLessonIds));
        if (lessonsList.length !== effectiveLessonIds.length) {
            throw new BadRequest("One or more lessons not found");
        }

        const chapterIdSet = new Set<string>(effectiveChapterIds);
        const invalidLessons = lessonsList.filter(
            l => l.courseId !== courseId || l.categoryId !== subCategoryId ||
                (chapterIdSet.size > 0 && !chapterIdSet.has(l.chapterId))
        );
        if (invalidLessons.length > 0) {
            throw new BadRequest(
                `Lessons [${invalidLessons.map(l => l.id).join(", ")}] do not belong to the selected course / chapters / sub-category`
            );
        }
    }

    let linkedExam: typeof Exams.$inferSelect | undefined;
    if (examId) {
        if (sessionRelationalType !== "Exam") {
            throw new BadRequest("examId can only be set for Exam-type sessions");
        }
        [linkedExam] = await db.select().from(Exams).where(eq(Exams.id, examId)).limit(1);
        if (!linkedExam) throw new BadRequest("Exam not found");
        if (linkedExam.courseId !== courseId) throw new BadRequest("Exam does not belong to the selected course");
    }

    // ── 9. Groups validation ─────────────────────────────────────────────
    if (hasGroups) {
        const groupList = await db.select().from(groups).where(inArray(groups.id, groupIds));
        if (groupList.length !== groupIds.length) {
            throw new BadRequest("One or more groups not found");
        }
    }

    // ── 10. Students validation ───────────────────────────────────────────
    if (hasStudents) {
        const studentList = await db.select().from(Student).where(inArray(Student.id, studentIds));
        if (studentList.length !== studentIds.length) {
            throw new BadRequest("One or more students not found");
        }
    }

    // ── 11. Resolve all student IDs (group students + direct students) ────
    const uniqueStudentIds = new Set<string>(hasStudents ? studentIds : []);

    if (hasGroups) {
        const groupStudentsList = await db
            .select({ studentId: groupStudents.studentId })
            .from(groupStudents)
            .innerJoin(Student, eq(Student.id, groupStudents.studentId)) // skip links to deleted students
            .where(inArray(groupStudents.groupId, groupIds));
        groupStudentsList.forEach(gs => uniqueStudentIds.add(gs.studentId));
    }

    // ── 13. Process and save session-level PDFs (base64 → disk) ──────────
    let savedSessionPdf: string | null = null;
    let savedSessionAnswersPdf: string | null = null;

    const selectedSessionPdf = session_pdf || null;
    const selectedAnswersPdf = session_answers_pdf || null;

    if (selectedSessionPdf) {
        if (typeof selectedSessionPdf !== "string") throw new BadRequest("session_pdf must be a URL or base64-encoded PDF");
        if (selectedSessionPdf.startsWith("http")) {
            savedSessionPdf = selectedSessionPdf;
        } else {
            savedSessionPdf = await validateAndSavePdf(req, selectedSessionPdf, "session-pdfs");
        }
    }

    if (selectedAnswersPdf) {
        if (typeof selectedAnswersPdf !== "string") throw new BadRequest("session_answers_pdf must be a URL or base64-encoded PDF");
        if (selectedAnswersPdf.startsWith("http")) {
            savedSessionAnswersPdf = selectedAnswersPdf;
        } else {
            savedSessionAnswersPdf = await validateAndSavePdf(req, selectedAnswersPdf, "session-pdfs");
        }
    }

    // ── 14. Build arrays for Bulk Insertion ───────────────────────────────────
    const sessionsToInsert: any[] = [];
    const lessonInserts: any[] = [];
    const sessionUsersInserts: any[] = [];
    const sessionGroupsInserts: any[] = [];

    for (const schedule of targetSchedules) {
        const sessionId = randomUUID();

        sessionsToInsert.push({
            id: sessionId,
            name: scheduleType === "repeat" ? `${name} (${schedule.date})` : name,
            scheduleType,
            sessionDate: schedule.date,
            startDate: scheduleType === "repeat" ? startDate : null,
            endDate: scheduleType === "repeat" ? endDate : null,
            timeFrom: schedule.from,
            timeTo: schedule.to,
            teacherId,
            examId: linkedExam?.id ?? null,
            session_link: session_link ?? null,
            material_link: material_link ?? null,
            teacher_material_link: teacher_material_link ?? null,
            sessionRelationalType,
            contentAccessDays: contentAccessDays != null ? Number(contentAccessDays) : null,
            session_pdf: savedSessionPdf,
            session_answers_pdf: savedSessionAnswersPdf,
            teacher_explanation_pdf: null,
        });

        // ربط الدروس بالحصة الحالية
        effectiveLessonIds.forEach((lessonId: string) => {
            lessonInserts.push({
                id: randomUUID(),
                sessionId,
                lessonId,
            });
        });

        // ربط الطلاب المستهدفين بالحصة الحالية
        Array.from(uniqueStudentIds).forEach((studentId) => {
            sessionUsersInserts.push({
                id: randomUUID(),
                sessionId,
                studentId,
            });
        });

        // ربط المجموعات المستهدفة بالحصة الحالية
        if (hasGroups) {
            groupIds.forEach((gId: string) => {
                sessionGroupsInserts.push({
                    id: randomUUID(),
                    sessionId,
                    groupId: gId,
                });
            });
        }

    }

    // ── 16. Persist everything in one clean transaction ─────────────────────────
    await db.transaction(async (tx) => {
        await tx.insert(sessions).values(sessionsToInsert);

        if (sessionGroupsInserts.length > 0) {
            await tx.insert(sessionGroups).values(sessionGroupsInserts);
        }

        if (sessionUsersInserts.length > 0) {
            await tx.insert(sessionUsers).values(sessionUsersInserts);
        }

        if (lessonInserts.length > 0) {
            await tx.insert(sessionLessons).values(lessonInserts);
        }

    });

    if (sessionRelationalType === "Mistakes") {
        const targetStudentIds = hasStudents ? [...new Set<string>(studentIds)] : Array.from(uniqueStudentIds);
        const mistakeSessionsResults: Array<{
            sessionId: string;
            sessionName: string;
            generated: Array<{ studentId: string; mistakesCount: number }>;
            skipped: Array<{ studentId: string; reason: string }>;
            mistakesCount: number;
            session_pdf: string | null;
            session_answers_pdf: string | null;
        }> = [];
        let mistakesError: string | undefined;

        try {
            for (const s of sessionsToInsert) {
                const target = {
                    id: s.id,
                    name: s.name,
                    lessonIds: effectiveLessonIds,
                };
                const result = await generateMistakesPdfs(req, target, targetStudentIds);

                mistakeSessionsResults.push({
                    sessionId: s.id,
                    sessionName: s.name,
                    ...result,
                });
            }
        } catch (err: any) {
            console.error("Failed to generate mistakes PDFs:", err);
            mistakesError = err?.message || "Failed to generate mistakes PDFs";
        }

        return SuccessResponse(res, {
            message: `${sessionsToInsert.length} session(s) created successfully`,
            mistakes: {
                sessions: mistakeSessionsResults,
                ...(mistakesError ? { error: mistakesError } : {}),
            },
        }, 201);
    }

    return SuccessResponse(res, { message: `${sessionsToInsert.length} session(s) created successfully` }, 201);
};

export const getAllSessions = async (req: Request, res: Response) => {

    // Fetch base session list with teacher info
    const sessionsList = await db.select({
        id: sessions.id,
        name: sessions.name,
        scheduleType: sessions.scheduleType,
        sessionDate: sessions.sessionDate,
        startDate: sessions.startDate,
        endDate: sessions.endDate,
        timeFrom: sessions.timeFrom,
        timeTo: sessions.timeTo,
        sessionRelationalType: sessions.sessionRelationalType,
        examId: sessions.examId,
        session_link: sessions.session_link,
        material_link: sessions.material_link,
        teacher_material_link: sessions.teacher_material_link,
        contentAccessDays: sessions.contentAccessDays,
        session_pdf: sessions.session_pdf,
        session_answers_pdf: sessions.session_answers_pdf,
        teacher_explanation_pdf: sessions.teacher_explanation_pdf,
        status: sessions.status,
        cancelReason: sessions.cancelReason,
        cancelledBy: sessions.cancelledBy,
        cancelledAt: sessions.cancelledAt,
        confirmedAt: sessions.confirmedAt,
        createdAt: sessions.createdAt,
        updatedAt: sessions.updatedAt,
        teacher: {
            id: teachers.id,
            name: teachers.name,
        },
    })
        .from(sessions)
        .leftJoin(teachers, eq(sessions.teacherId, teachers.id))
        .orderBy(sessions.createdAt);


    // For each session, attach a lightweight groups + students summary
    const sessionIds = sessionsList.map(s => s.id);

    const [materialsMap, groupsSummary, studentsSummary, studentPdfsSummary] = await Promise.all([
        resolveSessionMaterials(sessionIds),
        sessionIds.length > 0
            ? db.select({
                sessionId: sessionGroups.sessionId,
                groupId:   groups.id,
                groupName: groups.name,
            })
                .from(sessionGroups)
                .innerJoin(groups, eq(sessionGroups.groupId, groups.id))
                .where(inArray(sessionGroups.sessionId, sessionIds))
            : Promise.resolve([]),
        sessionIds.length > 0
            ? db.select({
                sessionId: sessionUsers.sessionId,
                studentId: Student.id,
                studentName: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`.as("studentName"),
            })
                .from(sessionUsers)
                .innerJoin(Student, eq(sessionUsers.studentId, Student.id))
                .where(inArray(sessionUsers.sessionId, sessionIds))
            : Promise.resolve([]),
        sessionIds.length > 0
            ? db.select({
                sessionId: sessionStudentPdfs.sessionId,
                studentId: Student.id,
                studentName: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`.as("studentName"),
                session_pdf: sessionStudentPdfs.session_pdf,
                session_answers_pdf: sessionStudentPdfs.session_answers_pdf,
                teacher_explanation_pdf: sessionStudentPdfs.teacher_explanation_pdf,
                createdAt: sessionStudentPdfs.createdAt,
                updatedAt: sessionStudentPdfs.updatedAt,
            })
                .from(sessionStudentPdfs)
                .innerJoin(Student, eq(sessionStudentPdfs.studentId, Student.id))
                .where(inArray(sessionStudentPdfs.sessionId, sessionIds))
            : Promise.resolve([]),
    ]);

    // Map summaries by sessionId
    const groupsBySession = new Map<string, { id: string; name: string }[]>();
    groupsSummary.forEach(g => {
        if (!groupsBySession.has(g.sessionId)) groupsBySession.set(g.sessionId, []);
        groupsBySession.get(g.sessionId)!.push({ id: g.groupId, name: g.groupName });
    });

    const studentsBySession = new Map<string, { id: string; name: string }[]>();
    studentsSummary.forEach(s => {
        if (!studentsBySession.has(s.sessionId)) studentsBySession.set(s.sessionId, []);
        studentsBySession.get(s.sessionId)!.push({ id: s.studentId, name: s.studentName });
    });

    const studentPdfsBySession = new Map<string, Array<(typeof studentPdfsSummary)[number]>>();
    studentPdfsSummary.forEach(pdf => {
        if (!studentPdfsBySession.has(pdf.sessionId)) studentPdfsBySession.set(pdf.sessionId, []);
        studentPdfsBySession.get(pdf.sessionId)!.push(pdf);
    });

    const result = sessionsList.map(session => {
        const mat = materialsMap.get(session.id) || emptySessionMaterials();
        const sessionStudentPdfs = studentPdfsBySession.get(session.id) ?? [];
        const effectiveSessionPdfs: Array<{
            source: string;
            sourceId: string;
            name: string;
            pdf: string | null;
            studentId?: string;
        }> = mat.materials
            .filter(material => material.session_pdf)
            .map(({ source, sourceId, name, session_pdf }) => ({ source, sourceId, name, pdf: session_pdf }));
        const effectiveSessionAnswersPdfs: Array<{
            source: string;
            sourceId: string;
            name: string;
            pdf: string | null;
            studentId?: string;
        }> = mat.materials
            .filter(material => material.session_answers_pdf)
            .map(({ source, sourceId, name, session_answers_pdf }) => ({ source, sourceId, name, pdf: session_answers_pdf }));
        return {
            ...session,
            effective_session_pdf: mat.session_pdf,
            effective_session_answers_pdf: mat.session_answers_pdf,
            effective_session_pdfs: effectiveSessionPdfs,
            effective_session_answers_pdfs: effectiveSessionAnswersPdfs,
            materials: mat.materials,
            groups:        groupsBySession.get(session.id)   ?? [],
            groupCount:    groupsBySession.get(session.id)?.length  ?? 0,
            students:      studentsBySession.get(session.id) ?? [],
            studentCount:  studentsBySession.get(session.id)?.length ?? 0,
            studentPdfs: session.sessionRelationalType === "Mistakes"
                ? sessionStudentPdfs
                : undefined,
        };
    });

    return SuccessResponse(res, { sessions: result }, 200);
};

export const getSessionById = async (req: Request, res: Response) => {
    const { id } = req.params;

    const session = await db.select({
        id: sessions.id,
        name: sessions.name,
        scheduleType: sessions.scheduleType,
        sessionDate: sessions.sessionDate,
        startDate: sessions.startDate,
        endDate: sessions.endDate,
        timeFrom: sessions.timeFrom,
        timeTo: sessions.timeTo,
        teacherId: sessions.teacherId,
        session_link: sessions.session_link,
        material_link: sessions.material_link,
        teacher_material_link: sessions.teacher_material_link,
        sessionRelationalType: sessions.sessionRelationalType,
        contentAccessDays: sessions.contentAccessDays,
        session_pdf: sessions.session_pdf,
        session_answers_pdf: sessions.session_answers_pdf,
        teacher_explanation_pdf: sessions.teacher_explanation_pdf,
        createdAt: sessions.createdAt,
        updatedAt: sessions.updatedAt,
        teacher: {
            id: teachers.id,
            name: teachers.name,
        },
    })
        .from(sessions)
        .leftJoin(teachers, eq(sessions.teacherId, teachers.id))
        .where(eq(sessions.id, id))
        .limit(1);

    if (!session[0]) {
        throw new NotFound("Session not found");
    }

    // Fetch linked groups via junction table
    const sessionGroupsData = await db.select({
        id: groups.id,
        name: groups.name,
    })
        .from(sessionGroups)
        .innerJoin(groups, eq(sessionGroups.groupId, groups.id))
        .where(eq(sessionGroups.sessionId, id));

    // Fetch linked lessons with full academic hierarchy
    const parentCategory = alias(category, 'parentCategory');
    const sessionLessonsData = await db.select({
        id: lessons.id,
        name: lessons.name,
        chapter: {
            id: chapters.id,
            name: chapters.name,
        },
        course: {
            id: courses.id,
            name: courses.name,
        },
        subcategory: {
            id: category.id,
            name: category.name,
        },
        category: {
            id: parentCategory.id,
            name: parentCategory.name,
        },
    })
        .from(sessionLessons)
        .innerJoin(lessons, eq(sessionLessons.lessonId, lessons.id))
        .innerJoin(chapters, eq(lessons.chapterId, chapters.id))
        .innerJoin(courses, eq(chapters.courseId, courses.id))
        .innerJoin(category, eq(courses.categoryId, category.id))
        .leftJoin(parentCategory, eq(category.parentCategoryId, parentCategory.id))
        .where(eq(sessionLessons.sessionId, id));

    // Fetch all students enrolled in this session
    const sessionStudentsData = await db.select({
        id: Student.id,
        name: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`.as("name"),
    })
        .from(sessionUsers)
        .innerJoin(Student, eq(sessionUsers.studentId, Student.id))
        .where(eq(sessionUsers.sessionId, id));

    // If it's a repeated session, we should try to fetch the other sessions in the same batch
    // to reconstruct the recurringDays array for the frontend.
    let recurringDays: any[] = [];
    if (session[0].scheduleType === "repeat" && session[0].startDate && session[0].endDate) {
        // Find all sessions with the same name, start/end dates, and teacher
        const relatedSessions = await db.select({
            sessionDate: sessions.sessionDate,
            timeFrom: sessions.timeFrom,
            timeTo: sessions.timeTo,
        })
        .from(sessions)
        .where(and(
            eq(sessions.scheduleType, "repeat"),
            eq(sessions.startDate, session[0].startDate),
            eq(sessions.endDate, session[0].endDate),
            eq(sessions.teacherId, session[0].teacherId)
        ));

        // Group by day of week
        const daysMapReverse: Record<number, string> = {
            0: "Sunday", 1: "Monday", 2: "Tuesday", 3: "Wednesday", 4: "Thursday", 5: "Friday", 6: "Saturday"
        };
        
        const uniqueDays = new Map<number, any>();
        
        relatedSessions.forEach(rs => {
            if (rs.sessionDate) {
                const dayNum = new Date(rs.sessionDate).getDay();
                if (!uniqueDays.has(dayNum)) {
                    uniqueDays.set(dayNum, {
                        dayOfWeek: daysMapReverse[dayNum],
                        timeFrom: rs.timeFrom,
                        timeTo: rs.timeTo
                    });
                }
            }
        });

        recurringDays = Array.from(uniqueDays.values());
    }

    // For Mistakes sessions, fetch per-student PDFs (admin-assigned + teacher explanation)
    let studentPdfs: any[] = [];
    if (session[0].sessionRelationalType === "Mistakes") {
        studentPdfs = await db.select({
            id: sessionStudentPdfs.id,
            studentId: sessionStudentPdfs.studentId,
            studentName: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`.as("studentName"),
            session_pdf: sessionStudentPdfs.session_pdf,
            session_answers_pdf: sessionStudentPdfs.session_answers_pdf,
            teacher_explanation_pdf: sessionStudentPdfs.teacher_explanation_pdf,
            createdAt: sessionStudentPdfs.createdAt,
            updatedAt: sessionStudentPdfs.updatedAt,
        })
            .from(sessionStudentPdfs)
            .innerJoin(Student, eq(sessionStudentPdfs.studentId, Student.id))
            .where(eq(sessionStudentPdfs.sessionId, id));
    }

    const materialsMap = await resolveSessionMaterials([id]);
    const mat = materialsMap.get(id) || emptySessionMaterials();
    const effectiveSessionPdfs: Array<{
        source: string;
        sourceId: string;
        name: string;
        pdf: string | null;
        studentId?: string;
    }> = mat.materials
        .filter(material => material.session_pdf)
        .map(({ source, sourceId, name, session_pdf }) => ({ source, sourceId, name, pdf: session_pdf }));
    const effectiveSessionAnswersPdfs: Array<{
        source: string;
        sourceId: string;
        name: string;
        pdf: string | null;
        studentId?: string;
    }> = mat.materials
        .filter(material => material.session_answers_pdf)
        .map(({ source, sourceId, name, session_answers_pdf }) => ({ source, sourceId, name, pdf: session_answers_pdf }));
    return SuccessResponse(res, {
        session: {
            ...session[0],
            effective_session_pdf: mat.session_pdf,
            effective_session_answers_pdf: mat.session_answers_pdf,
            effective_session_pdfs: effectiveSessionPdfs,
            effective_session_answers_pdfs: effectiveSessionAnswersPdfs,
            materials: mat.materials,
            recurringDays: recurringDays.length > 0 ? recurringDays : undefined,
            groups: sessionGroupsData,
            lessons: sessionLessonsData,
            students: sessionStudentsData,
            // PDF data
            studentPdfs: session[0].sessionRelationalType === "Mistakes" ? studentPdfs : undefined,
        },
    }, 200);
};

export const regenerateMistakesSessionPdfs = async (req: Request, res: Response) => {
    const { id } = req.params;
    const [session] = await db
        .select({
            id: sessions.id,
            name: sessions.name,
            sessionDate: sessions.sessionDate,
            timeFrom: sessions.timeFrom,
            sessionRelationalType: sessions.sessionRelationalType,
        })
        .from(sessions)
        .where(eq(sessions.id, id))
        .limit(1);

    if (!session) throw new NotFound("Session not found");
    if (session.sessionRelationalType !== "Mistakes") {
        throw new BadRequest("Mistakes PDFs can only be generated for Mistakes-type sessions");
    }

    const [lessonRows, directStudentRows, groupRows] = await Promise.all([
        db.select({ lessonId: sessionLessons.lessonId })
            .from(sessionLessons)
            .where(eq(sessionLessons.sessionId, id)),
        db.select({ studentId: sessionUsers.studentId })
            .from(sessionUsers)
            .where(eq(sessionUsers.sessionId, id)),
        db.select({ groupId: sessionGroups.groupId })
            .from(sessionGroups)
            .where(eq(sessionGroups.sessionId, id)),
    ]);

    const studentIds = new Set(directStudentRows.map(row => row.studentId));
    const groupIds = [...new Set(groupRows.map(row => row.groupId))];
    if (groupIds.length > 0) {
        const groupStudentRows = await db
            .select({ studentId: groupStudents.studentId })
            .from(groupStudents)
            .innerJoin(Student, eq(Student.id, groupStudents.studentId)) // skip links to deleted students
            .where(inArray(groupStudents.groupId, groupIds));
        groupStudentRows.forEach(row => studentIds.add(row.studentId));
    }

    const result = await generateMistakesPdfs(req, {
        id: session.id,
        name: session.name,
        lessonIds: [...new Set(lessonRows.map(row => row.lessonId))],
    }, [...studentIds]);

    return SuccessResponse(res, {
        sessionId: session.id,
        ...result,
    });
};


export const updateSession = async (req: Request, res: Response) => {
    const { id } = req.params;

    const {
        name,
        scheduleType,           // "once" | "repeat"
        sessionDate,            // required when scheduleType === "once"
        timeFrom,               // required when scheduleType === "once"
        timeTo,                 // required when scheduleType === "once"
        startDate,              // required when scheduleType === "repeat"
        endDate,                // required when scheduleType === "repeat"
        recurringDays,          // required when scheduleType === "repeat" → [{ dayOfWeek, timeFrom, timeTo }]
        groupIds,               // string[] – full replace of linked groups
        studentIds,             // string[] – full replace of direct students
        sessionRelationalType,
        examId,
        categoryId,
        subCategoryId,
        courseId,
        chapterIds,             // string[] – full replace of linked chapters
        lessonIds,              // string[] – full replace of linked lessons
        teacherId,
        session_link,
        material_link,
        teacher_material_link,
        contentAccessDays,      // number | null | undefined – omit to leave unchanged
        // ── PDF fields (optional – omit to leave unchanged) ──────────────
        session_pdf,            // base64 PDF or URL string, or null to clear
        session_answers_pdf,    // base64 PDF or URL string, or null to clear
        teacher_explanation_pdf,// base64 PDF or URL string, or null to clear
        // For Mistakes sessions – upsert per-student PDFs:
        // studentPdfs: Array<{ studentId: string, session_pdf?: string, session_answers_pdf?: string, teacher_explanation_pdf?: string }>
        studentPdfs,
    } = req.body;


    // ── 1. Session must exist ─────────────────────────────────────────────
    if (!id) throw new BadRequest("Session ID is required");

    const sessionExists = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    if (sessionExists.length === 0) throw new NotFound("Session not found");

    const currentSession = sessionExists[0];
    if (examId !== undefined) {
        if (examId !== null && (sessionRelationalType ?? currentSession.sessionRelationalType) !== "Exam") {
            throw new BadRequest("examId can only be set for Exam-type sessions");
        }
        if (examId !== null) {
            const [linkedExam] = await db.select({ id: Exams.id }).from(Exams).where(eq(Exams.id, examId)).limit(1);
            if (!linkedExam) throw new BadRequest("Exam not found");
        }
    }

    // ── 2. Required fields (only validate what is being changed) ─────────
    // Core identity fields: if any academic field is provided, all must be present
    const isChangingAcademics = categoryId || subCategoryId || courseId || chapterIds || lessonIds;
    if (isChangingAcademics) {
        if (
            !categoryId ||
            !subCategoryId ||
            !courseId ||
            !Array.isArray(chapterIds) || chapterIds.length === 0 ||
            !Array.isArray(lessonIds)  || lessonIds.length === 0
        ) {
            throw new BadRequest(
                "When updating academic content, all of categoryId, subCategoryId, courseId, chapterIds[], lessonIds[] must be provided together"
            );
        }
    }

    // ── 3. At least one audience if being changed ─────────────────────────
    const isChangingAudience = groupIds !== undefined || studentIds !== undefined;
    if (isChangingAudience) {
        const hasGroups   = Array.isArray(groupIds)   && groupIds.length   > 0;
        const hasStudents = Array.isArray(studentIds)  && studentIds.length > 0;
        if (!hasGroups && !hasStudents) {
            throw new BadRequest("You must provide at least one group (groupIds[]) or one student (studentIds[])");
        }
    }

    // ── 4. Schedule type and time validation ─────────────────────────────
    // Determine the effective schedule type (new or existing)
    const effectiveScheduleType = scheduleType ?? currentSession.scheduleType;

    let targetSchedules: { date: string; from: string; to: string }[] = [];
    const isChangingSchedule = !!(scheduleType || sessionDate || timeFrom || timeTo || startDate || endDate || recurringDays);

    if (isChangingSchedule) {
        if (!["once", "repeat"].includes(effectiveScheduleType)) {
            throw new BadRequest("scheduleType must be 'once' or 'repeat'");
        }

        // A weekly series is saved as one row per class, so editing one row without weekly days
        // means "change this class only" (its date and time); it stays part of its series.
        const editOneClass = effectiveScheduleType === "once"
            || (!(Array.isArray(recurringDays) && recurringDays.length > 0) && !startDate && !endDate);
        if (editOneClass) {
            const current = currentSession.sessionDate ?? currentSession.startDate;
            const date = sessionDate ?? (current ? ymd(current) : null);
            const from = timeFrom    ?? currentSession.timeFrom;
            const to   = timeTo      ?? currentSession.timeTo;

            if (!date || !from || !to) {
                throw new BadRequest("The class date and its from / to times are required");
            }
            if (new Date(`${date}T${from}`) >= new Date(`${date}T${to}`)) {
                throw new BadRequest("timeFrom must be before timeTo");
            }
            targetSchedules.push({ date, from, to });
        } else {
            // repeat
            const sd = startDate ?? currentSession.startDate;
            const ed = endDate   ?? currentSession.endDate;

            if (!sd || !ed) throw new BadRequest("startDate and endDate are required for recurring sessions");
            if (new Date(sd) >= new Date(ed)) throw new BadRequest("startDate must be before endDate");

            if (!Array.isArray(recurringDays) || recurringDays.length === 0) {
                throw new BadRequest("recurringDays array is required and cannot be empty for recurring sessions");
            }

            const allowedDays = recurringDays.map((d: any) => {
                if (!d.dayOfWeek || typeof d.dayOfWeek !== "string") {
                    throw new BadRequest("dayOfWeek must be a valid string name (e.g., 'Monday')");
                }
                const dayNum = daysMap[d.dayOfWeek.toLowerCase()];
                if (dayNum === undefined) throw new BadRequest(`Invalid day name provided: ${d.dayOfWeek}`);
                return dayNum;
            });

            const generatedDates = getRecurringDates(sd, ed, allowedDays);

            generatedDates.forEach((dateStr) => {
                const currentDayNum = new Date(dateStr).getDay();
                const config = recurringDays.find(
                    (d: any) => daysMap[d.dayOfWeek.toLowerCase()] === currentDayNum
                );
                if (config) {
                    targetSchedules.push({ date: dateStr, from: config.timeFrom, to: config.timeTo });
                }
            });

            if (targetSchedules.length === 0) {
                throw new BadRequest("No valid session dates could be generated with the provided range and days");
            }
        }
    }

    // ── 5. Teacher validation ─────────────────────────────────────────────
    if (teacherId) {
        const teacher = await db.select().from(teachers).where(eq(teachers.id, teacherId)).limit(1);
        if (teacher.length === 0) throw new BadRequest("Teacher not found");
    }

    // ── 6. Category hierarchy validation ─────────────────────────────────
    if (isChangingAcademics) {
        const parentCat = await db.select().from(category).where(eq(category.id, categoryId)).limit(1);
        if (parentCat.length === 0) throw new BadRequest("Category not found");

        const subCat = await db.select().from(category).where(eq(category.id, subCategoryId)).limit(1);
        if (subCat.length === 0) throw new BadRequest("Sub-category not found");
        if (subCat[0].parentCategoryId !== categoryId) {
            throw new BadRequest("Sub-category does not belong to the selected category");
        }

        // ── 7. Course validation ──────────────────────────────────────────
        const course = await db
            .select()
            .from(courses)
            .where(and(eq(courses.id, courseId), eq(courses.categoryId, subCategoryId)))
            .limit(1);
        if (course.length === 0) throw new BadRequest("Course does not belong to the selected sub-category");

        // ── 8. Chapters validation ────────────────────────────────────────
        const chaptersList = await db.select().from(chapters).where(inArray(chapters.id, chapterIds));
        if (chaptersList.length !== chapterIds.length) throw new BadRequest("One or more chapters not found");

        const invalidChapters = chaptersList.filter(
            ch => ch.courseId !== courseId || ch.categoryId !== subCategoryId
        );
        if (invalidChapters.length > 0) {
            throw new BadRequest(
                `Chapters [${invalidChapters.map(c => c.id).join(", ")}] do not belong to the selected course / sub-category`
            );
        }

        // ── 9. Lessons validation ─────────────────────────────────────────
        const lessonsList = await db.select().from(lessons).where(inArray(lessons.id, lessonIds));
        if (lessonsList.length !== lessonIds.length) throw new BadRequest("One or more lessons not found");

        const chapterIdSet = new Set<string>(chapterIds);
        const invalidLessons = lessonsList.filter(
            l => l.courseId !== courseId || l.categoryId !== subCategoryId || !chapterIdSet.has(l.chapterId)
        );
        if (invalidLessons.length > 0) {
            throw new BadRequest(
                `Lessons [${invalidLessons.map(l => l.id).join(", ")}] do not belong to the selected course / chapters / sub-category`
            );
        }
    }

    // ── 10. Groups validation ─────────────────────────────────────────────
    const hasGroups   = Array.isArray(groupIds)   && groupIds.length   > 0;
    const hasStudents = Array.isArray(studentIds)  && studentIds.length > 0;

    if (hasGroups) {
        const groupList = await db.select().from(groups).where(inArray(groups.id, groupIds));
        if (groupList.length !== groupIds.length) throw new BadRequest("One or more groups not found");
    }

    // ── 11. Students validation ───────────────────────────────────────────
    if (hasStudents) {
        const studentList = await db.select().from(Student).where(inArray(Student.id, studentIds));
        if (studentList.length !== studentIds.length) throw new BadRequest("One or more students not found");
    }

    // ── 12. Resolve merged student set ────────────────────────────────────
    // Only compute when audience is being changed
    let uniqueStudentIds: Set<string> | null = null;

    if (isChangingAudience) {
        uniqueStudentIds = new Set<string>(hasStudents ? studentIds : []);

        if (hasGroups) {
            const groupStudentsList = await db
                .select({ studentId: groupStudents.studentId })
                .from(groupStudents)
                .innerJoin(Student, eq(Student.id, groupStudents.studentId)) // skip links to deleted students
                .where(inArray(groupStudents.groupId, groupIds));
            groupStudentsList.forEach(gs => uniqueStudentIds!.add(gs.studentId));
        }
    }

    // ── 13. Process session-level PDF updates ────────────────────────────────
    let newSessionPdf: string | null | undefined = undefined;   // undefined = not changing
    let newSessionAnswersPdf: string | null | undefined = undefined;
    let newTeacherExplanationPdf: string | null | undefined = undefined;

    if (session_pdf !== undefined) {
        if (session_pdf === null) {
            // Explicitly clear the PDF
            if (currentSession.session_pdf) await deleteImage(currentSession.session_pdf);
            newSessionPdf = null;
        } else if (session_pdf.startsWith("http")) {
            newSessionPdf = session_pdf; // existing URL – no re-upload needed
        } else {
            if (currentSession.session_pdf) await deleteImage(currentSession.session_pdf);
            newSessionPdf = await validateAndSavePdf(req, session_pdf, "session-pdfs");
        }
    }

    if (session_answers_pdf !== undefined) {
        if (session_answers_pdf === null) {
            if (currentSession.session_answers_pdf) await deleteImage(currentSession.session_answers_pdf);
            newSessionAnswersPdf = null;
        } else if (session_answers_pdf.startsWith("http")) {
            newSessionAnswersPdf = session_answers_pdf;
        } else {
            if (currentSession.session_answers_pdf) await deleteImage(currentSession.session_answers_pdf);
            newSessionAnswersPdf = await validateAndSavePdf(req, session_answers_pdf, "session-pdfs");
        }
    }

    if (teacher_explanation_pdf !== undefined) {
        if (teacher_explanation_pdf === null) {
            if (currentSession.teacher_explanation_pdf) await deleteImage(currentSession.teacher_explanation_pdf);
            newTeacherExplanationPdf = null;
        } else if (teacher_explanation_pdf.startsWith("http")) {
            newTeacherExplanationPdf = teacher_explanation_pdf;
        } else {
            if (currentSession.teacher_explanation_pdf) await deleteImage(currentSession.teacher_explanation_pdf);
            newTeacherExplanationPdf = await validateAndSavePdf(req, teacher_explanation_pdf, "session-pdfs");
        }
    }

    // ── 14. Validate & process per-student PDFs (Mistakes sessions only) ─────
    // Determine the effective session type after update
    const effectiveRelationalType = sessionRelationalType ?? currentSession.sessionRelationalType;
    const isMistakesSession = effectiveRelationalType === "Mistakes";
    const hasStudentPdfs = isMistakesSession && Array.isArray(studentPdfs) && studentPdfs.length > 0;

    // Resolve the current enrolled student set for validation
    let enrolledStudentIds: Set<string>;
    if (uniqueStudentIds) {
        enrolledStudentIds = uniqueStudentIds;
    } else {
        // Use existing enrolled students
        const existingUsers = await db
            .select({ studentId: sessionUsers.studentId })
            .from(sessionUsers)
            .where(eq(sessionUsers.sessionId, id));
        enrolledStudentIds = new Set(existingUsers.map(u => u.studentId));
    }

    if (hasStudentPdfs) {
        const pdfStudentIds: string[] = studentPdfs.map((p: any) => p.studentId);
        const invalidPdfStudents = pdfStudentIds.filter(sid => !enrolledStudentIds.has(sid));
        if (invalidPdfStudents.length > 0) {
            throw new BadRequest(
                `studentPdfs contains students not enrolled in this session: [${invalidPdfStudents.join(", ")}]`
            );
        }
    }

    type ResolvedStudentPdfUpdate = {
        studentId: string;
        session_pdf?: string | null;
        session_answers_pdf?: string | null;
        teacher_explanation_pdf?: string | null;
    };

    const resolvedStudentPdfUpdates: ResolvedStudentPdfUpdate[] = [];

    if (hasStudentPdfs) {
        for (const entry of studentPdfs as any[]) {
            const spdf = entry.session_pdf;
            const sapdf = entry.session_answers_pdf;
            const tepdf = entry.teacher_explanation_pdf;

            const savedSpdf = spdf !== undefined
                ? (spdf === null ? null : spdf.startsWith("http") ? spdf : await validateAndSavePdf(req, spdf, "session-pdfs"))
                : undefined;

            const savedSapdf = sapdf !== undefined
                ? (sapdf === null ? null : sapdf.startsWith("http") ? sapdf : await validateAndSavePdf(req, sapdf, "session-pdfs"))
                : undefined;

            const savedTepdf = tepdf !== undefined
                ? (tepdf === null ? null : tepdf.startsWith("http") ? tepdf : await validateAndSavePdf(req, tepdf, "session-pdfs"))
                : undefined;

            resolvedStudentPdfUpdates.push({
                studentId: entry.studentId,
                session_pdf: savedSpdf as string | null | undefined,
                session_answers_pdf: savedSapdf as string | null | undefined,
                teacher_explanation_pdf: savedTepdf as string | null | undefined,
            });
        }
    }

    // ── 14b. Teacher free at the (new) time, inside working hours ─────────────
    // a teacher change is a reassignment: everyone is told after saving (Phase C)
    const reassigned = teacherId && teacherId !== currentSession.teacherId ? await sessionsToMove([id], teacherId) : [];
    {
        const effTeacher = teacherId || currentSession.teacherId;
        const slot = isChangingSchedule && targetSchedules.length === 1
            ? targetSchedules[0]
            : currentSession.sessionDate ? { date: ymd(currentSession.sessionDate), from: String(currentSession.timeFrom), to: String(currentSession.timeTo) } : null;
        const teacherChanged = !!teacherId && teacherId !== currentSession.teacherId;
        if (slot && currentSession.status === "scheduled" && (teacherChanged || isChangingSchedule)) {
            await assertTeacherFree(effTeacher, [{ date: ymd(slot.date), from: String(slot.from), to: String(slot.to) }], [id]);
        }
    }

    // ── 15. Persist in one transaction ───────────────────────────────────
    await db.transaction(async (tx) => {
        // 15a. Update core session fields
        const scheduleFields = isChangingSchedule && targetSchedules.length === 1
            ? {
                scheduleType: effectiveScheduleType as "once" | "repeat",
                sessionDate: targetSchedules[0].date,
                startDate: effectiveScheduleType === "repeat" ? (startDate ?? currentSession.startDate) : null,
                endDate:   effectiveScheduleType === "repeat" ? (endDate   ?? currentSession.endDate)   : null,
                timeFrom: targetSchedules[0].from,
                timeTo:   targetSchedules[0].to,
            }
            : {};  // for repeat with many dates we only update metadata, not date/time (multiple rows)

        await tx.update(sessions)
            .set({
                ...(name                  && { name }),
                ...(scheduleType          && { scheduleType }),
                ...(session_link          && { session_link }),
                ...(material_link         && { material_link }),
                ...(teacher_material_link && { teacher_material_link }),
                ...(sessionRelationalType && { sessionRelationalType }),
                ...(teacherId             && { teacherId }),
                ...(examId !== undefined && { examId }),
                // Allow explicit null to clear the expiry (permanent access)
                ...(contentAccessDays !== undefined && {
                    contentAccessDays: contentAccessDays != null ? Number(contentAccessDays) : null,
                }),
                // PDF fields – only include if the caller sent them
                ...(newSessionPdf !== undefined            && { session_pdf:            newSessionPdf }),
                ...(newSessionAnswersPdf !== undefined     && { session_answers_pdf:    newSessionAnswersPdf }),
                ...(newTeacherExplanationPdf !== undefined && { teacher_explanation_pdf: newTeacherExplanationPdf }),
                ...scheduleFields,
            })
            .where(eq(sessions.id, id));

        // 15b. Full replace of lessons
        if (isChangingAcademics) {
            await tx.delete(sessionLessons).where(eq(sessionLessons.sessionId, id));
            await tx.insert(sessionLessons).values(
                lessonIds.map((lessonId: string) => ({ id: randomUUID(), sessionId: id, lessonId }))
            );
        }

        // 15c. Full replace of groups
        if (groupIds !== undefined && Array.isArray(groupIds)) {
            await tx.delete(sessionGroups).where(eq(sessionGroups.sessionId, id));
            if (hasGroups) {
                await tx.insert(sessionGroups).values(
                    groupIds.map((gId: string) => ({ id: randomUUID(), sessionId: id, groupId: gId }))
                );
            }
        }

        // 15d. Full replace of students (direct + from groups)
        if (isChangingAudience && uniqueStudentIds) {
            await tx.delete(sessionUsers).where(eq(sessionUsers.sessionId, id));
            if (uniqueStudentIds.size > 0) {
                await tx.insert(sessionUsers).values(
                    Array.from(uniqueStudentIds).map(studentId => ({ id: randomUUID(), sessionId: id, studentId }))
                );
            }
        }

        // 15e. Upsert per-student PDFs (Mistakes sessions)
        if (hasStudentPdfs) {
            for (const entry of resolvedStudentPdfUpdates) {
                const [existing] = await tx
                    .select({ id: sessionStudentPdfs.id })
                    .from(sessionStudentPdfs)
                    .where(and(
                        eq(sessionStudentPdfs.sessionId, id),
                        eq(sessionStudentPdfs.studentId, entry.studentId)
                    ));

                if (existing) {
                    await tx.update(sessionStudentPdfs)
                        .set({
                            ...(entry.session_pdf !== undefined            && { session_pdf:            entry.session_pdf }),
                            ...(entry.session_answers_pdf !== undefined    && { session_answers_pdf:    entry.session_answers_pdf }),
                            ...(entry.teacher_explanation_pdf !== undefined && { teacher_explanation_pdf: entry.teacher_explanation_pdf }),
                        })
                        .where(eq(sessionStudentPdfs.id, existing.id));
                } else {
                    await tx.insert(sessionStudentPdfs).values({
                        id: randomUUID(),
                        sessionId: id,
                        studentId: entry.studentId,
                        session_pdf: entry.session_pdf ?? null,
                        session_answers_pdf: entry.session_answers_pdf ?? null,
                        teacher_explanation_pdf: entry.teacher_explanation_pdf ?? null,
                    });
                }
            }
        }
    });

    if (reassigned.length && teacherId) {
        const [fresh] = await db.select({ date: sessions.sessionDate, from: sessions.timeFrom, to: sessions.timeTo, name: sessions.name }).from(sessions).where(eq(sessions.id, id));
        await notifyReassign(reassigned.map((m) => ({ ...m, ...(fresh || {}) })), teacherId);
    }

    return SuccessResponse(res, { message: "Session updated successfully" }, 200);
};



export const deleteSession = async (req: Request, res: Response) => {
    const { id } = req.params;

    if (!id) {
        throw new BadRequest("Session ID is required");
    }

    const sessionExists = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    if (sessionExists.length === 0) {
        throw new NotFound("Session not found");
    }

    const targetSession = sessionExists[0];
    let sessionIdsToDelete = [id];
    // ?scope=one deletes only this class of a weekly series; otherwise the whole series goes
    const onlyThisClass = String(req.query.scope || "") === "one";

    // If it's a repeated session, find all related sessions in the same series
    if (!onlyThisClass && targetSession.scheduleType === "repeat" && targetSession.startDate && targetSession.endDate) {
        const relatedSessions = await db.select({ id: sessions.id })
            .from(sessions)
            .where(and(
                eq(sessions.scheduleType, "repeat"),
                eq(sessions.startDate, targetSession.startDate),
                eq(sessions.endDate, targetSession.endDate),
                eq(sessions.teacherId, targetSession.teacherId)
            ));
        
        sessionIdsToDelete = relatedSessions.map(s => s.id);
    }

    let refunded = 0;
    await db.transaction(async (tx) => {
        // Give back live sessions already taken for these sessions (students who did not attend)
        refunded = await refundSessionCharges(tx, sessionIdsToDelete);
        // Remove everything that points at these sessions, so they disappear for students and teachers too.
        // Done by hand (not left to ON DELETE CASCADE) because the live database's foreign keys may differ.
        const ids = sessionIdsToDelete;
        const studentRatingIds = (await tx.select({ id: sessionStudentRatings.id }).from(sessionStudentRatings)
            .where(inArray(sessionStudentRatings.sessionId, ids))).map((r) => r.id);
        if (studentRatingIds.length) {
            await tx.delete(sessionStudentQuestionRatings).where(inArray(sessionStudentQuestionRatings.sessionStudentRatingId, studentRatingIds));
        }
        await tx.delete(sessionStudentRatings).where(inArray(sessionStudentRatings.sessionId, ids));   // students' ratings of the class
        await tx.delete(teacherStudentRatings).where(inArray(teacherStudentRatings.sessionId, ids));   // the teacher's ratings of students
        await tx.delete(sessionRatings).where(inArray(sessionRatings.sessionId, ids));
        await tx.delete(sessionAttendance).where(inArray(sessionAttendance.sessionId, ids));
        await tx.delete(sessionPackageDeductions).where(inArray(sessionPackageDeductions.sessionId, ids));
        await tx.delete(studentCancelRequests).where(inArray(studentCancelRequests.sessionId, ids));
        await tx.delete(studentPlanSessions).where(inArray(studentPlanSessions.sessionId, ids));
        await tx.update(teacherRequests).set({ sessionId: null }).where(inArray(teacherRequests.sessionId, ids));
        await tx.delete(sessionStudentPdfs).where(inArray(sessionStudentPdfs.sessionId, ids));
        await tx.delete(sessionUsers).where(inArray(sessionUsers.sessionId, ids));
        await tx.delete(sessionGroups).where(inArray(sessionGroups.sessionId, ids));
        await tx.delete(sessionLessons).where(inArray(sessionLessons.sessionId, ids));
        // Final delete of the target sessions
        await tx.delete(sessions).where(inArray(sessions.id, sessionIdsToDelete));
    });


    return SuccessResponse(res, { message: `Successfully deleted ${sessionIdsToDelete.length} session(s)`, sessionsGivenBack: refunded }, 200);
};


export const getStudentsCourseAttendance = async (req: Request, res: Response) => {
    const { studentIds, courseId } = req.body;

    if (!Array.isArray(studentIds) || studentIds.length === 0) {
        throw new BadRequest("studentIds array is required");
    }

    if (!courseId) {
        throw new BadRequest("courseId is required");
    }

    // Query: get all present attendance records with lesson/chapter info
    const attendanceRecords = await db
        .select({
            studentId: Student.id,
            studentFirstName: Student.firstname,
            studentLastName: Student.lastname,
            chapterId: chapters.id,
            chapterName: chapters.name,
            lessonId: lessons.id,
            lessonName: lessons.name,
        })
        .from(sessionAttendance)
        .innerJoin(Student, eq(sessionAttendance.studentId, Student.id))
        .innerJoin(sessions, eq(sessionAttendance.sessionId, sessions.id))
        .innerJoin(sessionLessons, eq(sessionLessons.sessionId, sessions.id))
        .innerJoin(lessons, eq(sessionLessons.lessonId, lessons.id))
        .innerJoin(chapters, eq(lessons.chapterId, chapters.id))
        .innerJoin(courses, eq(chapters.courseId, courses.id))
        .where(
            and(
                inArray(sessionAttendance.studentId, studentIds),
                eq(sessionAttendance.status, "present"),
                eq(courses.id, courseId)
            )
        );

    // Fetch student names so they are returned even when a student
    // has no present attendance records yet
    const studentInfoRows = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
        })
        .from(Student)
        .where(inArray(Student.id, studentIds));

    const studentNameById = new Map<string, string>(
        studentInfoRows.map((student) => [
            student.id,
            `${student.firstname} ${student.lastname}`,
        ])
    );

    // Build nested structure: student → chapters → lessons
    const studentAttendanceById = new Map<string, any>();

    for (const record of attendanceRecords) {
        // Initialize student entry if not exists
        if (!studentAttendanceById.has(record.studentId)) {
            studentAttendanceById.set(record.studentId, {
                studentId: record.studentId,
                studentName: `${record.studentFirstName} ${record.studentLastName}`,
                chaptersById: new Map<string, any>(),
            });
        }

        const studentAttendance = studentAttendanceById.get(record.studentId);

        // Initialize chapter entry if not exists
        if (!studentAttendance.chaptersById.has(record.chapterId)) {
            studentAttendance.chaptersById.set(record.chapterId, {
                id: record.chapterId,
                name: record.chapterName,
                lessons: [],
            });
        }

        const chapterAttendance = studentAttendance.chaptersById.get(record.chapterId);

        // Add lesson only if not already present (deduplicate)
        const isLessonAlreadyAdded = chapterAttendance.lessons.some(
            (lesson: any) => lesson.id === record.lessonId
        );

        if (!isLessonAlreadyAdded) {
            chapterAttendance.lessons.push({
                id: record.lessonId,
                name: record.lessonName,
            });
        }
    }

    // Build final response preserving input student order
    const studentsWithAttendance = studentIds.map((studentId) => {
        const attendanceData = studentAttendanceById.get(studentId);

        if (!attendanceData) {
            return {
                studentId,
                studentName: studentNameById.get(studentId) ?? null,
                chapters: [],
            };
        }

        return {
            studentId: attendanceData.studentId,
            studentName: attendanceData.studentName,
            chapters: Array.from(attendanceData.chaptersById.values()),
        };
    });

    // Query: get all lessons in the course so we can find the lessons that
    // none of the given students have attended yet
    const courseLessons = await db
        .select({
            chapterId: chapters.id,
            chapterName: chapters.name,
            lessonId: lessons.id,
            lessonName: lessons.name,
        })
        .from(lessons)
        .innerJoin(chapters, eq(lessons.chapterId, chapters.id))
        .where(eq(lessons.courseId, courseId))
        .orderBy(asc(chapters.order), asc(lessons.order));

    const attendedLessonIds = new Set(attendanceRecords.map((record) => record.lessonId));

    // Build nested structure of course lessons that none of the students attended
    const commonChaptersById = new Map<string, any>();

    for (const lesson of courseLessons) {
        if (attendedLessonIds.has(lesson.lessonId)) continue;

        if (!commonChaptersById.has(lesson.chapterId)) {
            commonChaptersById.set(lesson.chapterId, {
                id: lesson.chapterId,
                name: lesson.chapterName,
                lessons: [],
            });
        }

        commonChaptersById.get(lesson.chapterId).lessons.push({
            id: lesson.lessonId,
            name: lesson.lessonName,
        });
    }

    return SuccessResponse(
        res,
        {
            students: studentsWithAttendance,
            commonLessons: Array.from(commonChaptersById.values()),
        },
        200
    );
};

/**
 * Generate combined worksheet and answer PDFs from selected students' wrong
 * answers in completed exams for lessons linked to the session.
 */
export const upsertSessionStudentPdfs = async (req: Request, res: Response) => {
    const { id: sessionId } = req.params;
    const { studentIds } = req.body;

    if (!sessionId) throw new BadRequest("Session ID is required");

    const [session] = await db
        .select({
            id: sessions.id,
            name: sessions.name,
            sessionDate: sessions.sessionDate,
            timeFrom: sessions.timeFrom,
            sessionRelationalType: sessions.sessionRelationalType,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId));

    if (!session) throw new NotFound("Session not found");
    if (session.sessionRelationalType !== "Mistakes") {
        throw new BadRequest("Mistakes PDFs can only be generated for Mistakes-type sessions");
    }

    const enrolledUsers = await db
        .select({ studentId: sessionUsers.studentId })
        .from(sessionUsers)
        .where(eq(sessionUsers.sessionId, sessionId));
    const enrolledIds = enrolledUsers.map(u => u.studentId);
    if (enrolledIds.length === 0) {
        throw new BadRequest("No students enrolled in this session");
    }

    let targetStudentIds: string[];
    if (studentIds !== undefined) {
        if (!Array.isArray(studentIds) || studentIds.length === 0 || studentIds.some((s: unknown) => typeof s !== "string")) {
            throw new BadRequest("studentIds must be a non-empty array of student IDs");
        }
        const selectedStudentIds = [...new Set<string>(studentIds)];
        const enrolledSet = new Set(enrolledIds);
        const invalidStudents = selectedStudentIds.filter(sId => !enrolledSet.has(sId));
        if (invalidStudents.length > 0) {
            throw new BadRequest(`Students not enrolled in this session: [${invalidStudents.join(", ")}]`);
        }
        targetStudentIds = selectedStudentIds;
    } else {
        targetStudentIds = enrolledIds;
    }

    const lessonRows = await db
        .select({ lessonId: sessionLessons.lessonId })
        .from(sessionLessons)
        .where(eq(sessionLessons.sessionId, sessionId));
    const lessonIds = [...new Set(lessonRows.map(row => row.lessonId))];
    if (lessonIds.length === 0) throw new BadRequest("The Mistakes session has no linked lessons");

    const target = {
        id: session.id,
        name: session.name,
        lessonIds,
    };

    const result = await generateMistakesPdfs(req, target, targetStudentIds);

    return SuccessResponse(res, {
        message: "Combined mistakes PDFs generated successfully",
        ...result,
    }, 200);
};

/**
 * DELETE /admin/sessions/:id/student-pdfs/:studentId
 * Remove a per-student PDF row for a Mistakes-type session.
 */
export const deleteSessionStudentPdf = async (req: Request, res: Response) => {
    const { id: sessionId, studentId } = req.params;

    if (!sessionId || !studentId) {
        throw new BadRequest("Session ID and student ID are required");
    }

    const [existing] = await db
        .select({ id: sessionStudentPdfs.id })
        .from(sessionStudentPdfs)
        .where(and(
            eq(sessionStudentPdfs.sessionId, sessionId),
            eq(sessionStudentPdfs.studentId, studentId)
        ));

    if (!existing) throw new NotFound("Student PDF record not found");

    await db.delete(sessionStudentPdfs).where(eq(sessionStudentPdfs.id, existing.id));

    return SuccessResponse(res, { message: "Student PDF record deleted successfully" }, 200);
};

/**
 * POST /admin/session/manual-attend
 * Allows Admin to manually mark attendance for one or more students across one or more sessions.
 * Decreases the live sessions balance ("wallet"), enrolls them in sessionUsers so it shows in student history,
 * records attendance as "present", and unlocks the session's lessons in enrolledItems.
 */
export const manualAttendSessions = async (req: Request, res: Response) => {
    const rawStudentIds = req.body.studentIds ?? req.body.student_ids ?? req.body.studentId ?? req.body.student_id;
    const rawSessionIds = req.body.sessionIds ?? req.body.session_ids ?? req.body.sessionId ?? req.body.session_id;

    if (!rawStudentIds || (Array.isArray(rawStudentIds) && rawStudentIds.length === 0)) {
        throw new BadRequest("studentIds is required");
    }
    if (!rawSessionIds || (Array.isArray(rawSessionIds) && rawSessionIds.length === 0)) {
        throw new BadRequest("sessionIds is required");
    }

    const studentIds: string[] = Array.from(
        new Set((Array.isArray(rawStudentIds) ? rawStudentIds : [rawStudentIds]).filter(Boolean).map(String))
    );
    const sessionIds: string[] = Array.from(
        new Set((Array.isArray(rawSessionIds) ? rawSessionIds : [rawSessionIds]).filter(Boolean).map(String))
    );

    if (studentIds.length === 0) throw new BadRequest("At least one valid studentId must be provided");
    if (sessionIds.length === 0) throw new BadRequest("At least one valid sessionId must be provided");

    // Fetch existing students
    const existingStudents = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
            livebalance: Student.livebalance,
        })
        .from(Student)
        .where(inArray(Student.id, studentIds));

    if (existingStudents.length === 0) {
        throw new NotFound("None of the specified students were found");
    }

    // Fetch existing sessions
    const existingSessions = await db
        .select({
            id: sessions.id,
            name: sessions.name,
            sessionRelationalType: sessions.sessionRelationalType,
            contentAccessDays: sessions.contentAccessDays,
        })
        .from(sessions)
        .where(inArray(sessions.id, sessionIds));

    if (existingSessions.length === 0) {
        throw new NotFound("None of the specified sessions were found");
    }

    // Lessons for all target sessions
    const lessonsBySession = await getLessonIdsBySession(existingSessions.map(s => s.id));

    const attendanceResults: any[] = [];

    await db.transaction(async (tx) => {
        for (const student of existingStudents) {
            let currentLiveBalance = student.livebalance;
            let totalDeductionsForStudent = 0;
            const attendedSessionsList: any[] = [];

            for (const session of existingSessions) {
                const sessionLessonIds = lessonsBySession.get(session.id) || [];

                // Enrollment, attendance, balance deduction and lesson unlock (shared with the teacher portal)
                // a student with 0 balance is still marked present, recorded as "unpaid"
                const { balanceDeducted, chargeStatus, lessonsUnlocked: unlockedLessonsCount } =
                    await markStudentPresent(tx, student.id, session, sessionLessonIds);

                if (balanceDeducted) {
                    totalDeductionsForStudent += 1;
                    currentLiveBalance = Math.max(0, currentLiveBalance - 1);
                }

                attendedSessionsList.push({
                    sessionId: session.id,
                    sessionName: session.name,
                    balanceDeducted,
                    chargeStatus,
                    unpaid: chargeStatus === "unpaid",
                    lessonsUnlocked: unlockedLessonsCount,
                });
            }

            attendanceResults.push({
                studentId: student.id,
                studentName: `${student.firstname} ${student.lastname}`,
                initialLiveBalance: student.livebalance,
                finalLiveBalance: currentLiveBalance,
                totalDeductions: totalDeductionsForStudent,
                unpaidSessions: attendedSessionsList.filter(s => s.unpaid).length,
                sessions: attendedSessionsList,
            });
        }
    });

    return SuccessResponse(res, {
        message: "Students manual attendance recorded and wallet/sessions updated successfully",
        totalStudentsProcessed: existingStudents.length,
        totalSessionsProcessed: existingSessions.length,
        totalUnpaid: attendanceResults.reduce((n, r) => n + r.unpaidSessions, 0),
        results: attendanceResults,
    }, 200);
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/session/teacher-states — for the Add / Edit Session teacher picker
// body: the same schedule fields as create (scheduleType, sessionDate, timeFrom, timeTo,
//       startDate, endDate, recurringDays) + optional skipSessionId (the session being edited).
// → { slots: n, teachers: [{ id, name, state: free | busy | off | not_shared, reason }] }
// ─────────────────────────────────────────────────────────────────────────────
export const getTeacherStatesForSchedule = async (req: Request, res: Response) => {
    const b = req.body || {};
    const slots: Slot[] = [];
    if (b.scheduleType === "repeat") {
        if (b.startDate && b.endDate && Array.isArray(b.recurringDays) && b.recurringDays.length) {
            const days = b.recurringDays
                .map((d: any) => ({ num: daysMap[String(d?.dayOfWeek || "").toLowerCase()], from: d?.timeFrom, to: d?.timeTo }))
                .filter((d: any) => d.num !== undefined && d.from && d.to);
            for (const date of getRecurringDates(b.startDate, b.endDate, days.map((d: any) => d.num))) {
                const cfg = days.find((d: any) => d.num === new Date(date).getDay());
                if (cfg) slots.push({ date, from: cfg.from, to: cfg.to });
            }
        }
    } else if (b.sessionDate && b.timeFrom && b.timeTo) {
        slots.push({ date: String(b.sessionDate).slice(0, 10), from: b.timeFrom, to: b.timeTo });
    }
    if (!slots.length) return SuccessResponse(res, { slots: 0, teachers: [] });
    const teachersOut = await teacherStatesFor(slots, b.skipSessionId ? [String(b.skipSessionId)] : []);
    return SuccessResponse(res, { slots: slots.length, teachers: teachersOut });
};
