import { Request, Response } from "express";
import { db } from "../../models/connection";
import { eq, asc, and, inArray, desc, or, isNull, isNotNull, gt } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { lessons, lessonIdeas, chapters, courses, teachers, semesters, prices, enrolledItems } from "../../models/schema";
import { checkAccess } from "../../utils/accessControl";
import { generateSecureStreamUrl } from "../../drive/services/services";

// ─── helper: resolve video for a single idea ────────────────────────────────
// Never expose bunnyGuid to the client; generate a short-lived signed URL instead.
const resolveVideo = (idea: {
    video: string | null;
    bunnyGuid: string | null;
    [key: string]: unknown;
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


const lessonDetailedQuery = () =>
    db.select({
        lesson: {
            id: lessons.id,
            name: lessons.name,
            description: lessons.description,
            image: lessons.image,
            preRequisition: lessons.preRequisition,
            whatYouGain: lessons.whatYouGain,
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
        semester: {
            id: semesters.id,
            name: semesters.name,
        },
        teacher: {
            id: teachers.id,
            name: teachers.name,
            avatar: teachers.avatar,
        }
    })
        .from(lessons)
        .leftJoin(chapters, eq(lessons.chapterId, chapters.id))
        .leftJoin(courses, eq(lessons.courseId, courses.id))
        .leftJoin(teachers, eq(lessons.teacherId, teachers.id))
        .leftJoin(semesters, eq(chapters.semesterId, semesters.id));

export const getLessonById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const studentId = req.user.id;

    const [result] = await lessonDetailedQuery().where(eq(lessons.id, id));
    if (!result) {
        throw new NotFound("Lesson not found");
    }

    // Check access
    const hasAccess = await checkAccess(studentId, {
        lessonId: id,
        chapterId: result.chapter?.id,
        courseId: result.course?.id
    });

    const lessonPrices = await db.select()
        .from(prices)
        .where(and(eq(prices.targetId, id), eq(prices.targetType, "lesson")));

    if (!hasAccess) {
        return SuccessResponse(res, {
            message: "Lesson details fetched (Locked)",
            ...result,
            ideas: [], // Hide ideas if locked
            prices: lessonPrices,
            isLocked: true
        }, 200);
    }

    // the lesson's files (session + answers, PDF or PowerPoint): for students who have the lesson
    const [files] = await db.select({ session: lessons.session_pdf, answers: lessons.session_answers_pdf })
        .from(lessons).where(eq(lessons.id, id));

    // Fetch ideas for this lesson
    const ideas = await db.select().from(lessonIdeas)
        .where(eq(lessonIdeas.lessonId, id))
        .orderBy(asc(lessonIdeas.ideaOrder));

    const resolvedIdeas = ideas.map(resolveVideo);

    return SuccessResponse(res, {
        message: "Lesson fetched successfully",
        ...result,
        ideas: resolvedIdeas,
        files: { session: files?.session ?? null, answers: files?.answers ?? null },
        prices: lessonPrices,
        isLocked: false
    }, 200);
};

/** The session and answers files of every lesson the student has (course / semester / chapter / lesson enrolment),
 *  for Class materials: by course and chapter, in their order. */
export const getMyLessonFiles = async (req: Request, res: Response) => {
    const studentId = req.user.id;
    const now = new Date();
    const enrolled = await db.select({
        courseId: enrolledItems.courseId, semesterId: enrolledItems.semesterId,
        chapterId: enrolledItems.chapterId, lessonId: enrolledItems.lessonId,
    }).from(enrolledItems).where(and(
        eq(enrolledItems.studentId, studentId),
        eq(enrolledItems.status, "active"),
        or(isNull(enrolledItems.expiresAt), gt(enrolledItems.expiresAt, now)),
    ));
    const ids = (k: "courseId" | "semesterId" | "chapterId" | "lessonId") => [...new Set(enrolled.map(e => e[k]).filter((x): x is string => !!x))];
    const [courseIds, semesterIds, chapterIds, lessonIds] = [ids("courseId"), ids("semesterId"), ids("chapterId"), ids("lessonId")];
    const reach = [
        courseIds.length ? inArray(lessons.courseId, courseIds) : null,
        semesterIds.length ? inArray(chapters.semesterId, semesterIds) : null,
        chapterIds.length ? inArray(lessons.chapterId, chapterIds) : null,
        lessonIds.length ? inArray(lessons.id, lessonIds) : null,
    ].filter(Boolean) as any[];
    if (!reach.length) return SuccessResponse(res, { message: "Lesson files", lessons: [] }, 200);

    const rows = await db.select({
        id: lessons.id, name: lessons.name, order: lessons.order,
        session: lessons.session_pdf, answers: lessons.session_answers_pdf,
        chapter: { id: chapters.id, name: chapters.name, order: chapters.order },
        course: { id: courses.id, name: courses.name },
    }).from(lessons)
        .innerJoin(chapters, eq(lessons.chapterId, chapters.id))
        .innerJoin(courses, eq(lessons.courseId, courses.id))
        .where(and(or(...reach), or(isNotNull(lessons.session_pdf), isNotNull(lessons.session_answers_pdf))))
        .orderBy(asc(courses.name), asc(chapters.order), asc(lessons.order));

    return SuccessResponse(res, { message: "Lesson files", lessons: rows }, 200);
};

export const getLessonsByChapterId = async (req: Request, res: Response) => {
    const { chapterId } = req.params;
    const studentId = req.user.id;

    // 1. Get chapter info to find courseId
    const [chapterData] = await db
        .select({ courseId: chapters.courseId })
        .from(chapters)
        .where(eq(chapters.id, chapterId));

    if (!chapterData) {
        throw new NotFound("Chapter not found");
    }

    // 2. Fetch all lessons in this chapter
    const allLessons = await lessonDetailedQuery()
        .where(eq(lessons.chapterId, chapterId))
        .orderBy(asc(lessons.order));

    if (allLessons.length === 0) {
        return SuccessResponse(res, { message: "Lessons fetched successfully", lessons: [] }, 200);
    }

    // 3. Check access for the entire chapter/course
    const hasParentAccess = await checkAccess(studentId, {
        chapterId: chapterId,
        courseId: chapterData.courseId
    });

    // 4. Check individual lesson enrollments
    const lessonIds = allLessons.map(l => l.lesson.id);
    const lessonEnrollments = await db
        .select({ lessonId: enrolledItems.lessonId })
        .from(enrolledItems)
        .where(
            and(
                eq(enrolledItems.studentId, studentId),
                eq(enrolledItems.status, "active"),
                inArray(enrolledItems.lessonId, lessonIds)
            )
        );
    
    const enrolledLessonIds = new Set(lessonEnrollments.map(e => e.lessonId).filter((id): id is string => !!id));

    // Fetch prices for all lessons
    const lessonsPrices = await db
        .select()
        .from(prices)
        .where(
            and(
                eq(prices.targetType, "lesson"),
                inArray(prices.targetId, lessonIds)
            )
        );

    // 5. Format results with isLocked status and prices
    const lessonsWithLockStatus = allLessons.map(row => ({
        ...row,
        isLocked: !hasParentAccess && !enrolledLessonIds.has(row.lesson.id),
        prices: lessonsPrices.filter(p => p.targetId === row.lesson.id)
    }));

    return SuccessResponse(res, {
        message: "Lessons fetched successfully",
        lessons: lessonsWithLockStatus
    }, 200);
};

// 3. Get purchased lessons
export const getPurchasedLessons = async (req: Request, res: Response) => {
    const studentId = req.user.id;

    const purchasedLessons = await db
        .select({
            lesson: lessons,
            chapter: chapters,
            course: courses,
            enrollmentId: enrolledItems.id,
            expiresAt: enrolledItems.expiresAt,
            status: enrolledItems.status,
            createdAt: enrolledItems.createdAt,
        })
        .from(lessons)
        // نربط الشابتر والكورس لجلب أسمائهم وفحص شروط الوراثة
        .leftJoin(chapters, eq(lessons.chapterId, chapters.id))
        .leftJoin(courses, eq(lessons.courseId, courses.id))
        // 2. الـ innerJoin الذكي مع جدول الاشتراكات بـ 3 شروط (OR)
        .innerJoin(
            enrolledItems,
            and(
                eq(enrolledItems.studentId, studentId),
                inArray(enrolledItems.status, ["active", "expired"]),
                or(
                    // الحالة الأولى: شراء الدرس عينه بذاته
                    eq(enrolledItems.lessonId, lessons.id),
                    
                    // الحالة الثانية: شراء الشابتر كامل (الدرس ينتمي لهذا الشابتر، وحقل الدرس في الفاتورة فارغ)
                    and(
                        eq(enrolledItems.chapterId, lessons.chapterId),
                        isNull(enrolledItems.lessonId)
                    ),
                    
                    // الحالة الثالثة: شراء الكورس كامل (الدرس ينتمي لهذا الكورس، وحقول الشابتر والدرس في الفاتورة فارغة)
                    and(
                        eq(enrolledItems.courseId, lessons.courseId),
                        isNull(enrolledItems.chapterId),
                        isNull(enrolledItems.lessonId)
                    )
                )
            )
        )
        .orderBy(desc(enrolledItems.createdAt));

    const now = new Date();
    
    // 3. حماية لمنع تكرار الدروس في حال وجود اشتراك كورس واشتراك درس منفصل في نفس الوقت
    const seenLessonIds = new Set<string>();
    const formattedLessons: any[] = [];

    for (const p of purchasedLessons) {
        if (seenLessonIds.has(p.lesson.id)) continue;
        seenLessonIds.add(p.lesson.id);

        const isExpired = p.expiresAt && p.expiresAt < now;

        formattedLessons.push({
            ...p.lesson,
            chapterName: p.chapter?.name ?? null,
            courseName: p.course?.name ?? null,
            enrollmentId: p.enrollmentId,
            expiresAt: p.expiresAt,
            status: isExpired ? "expired" : p.status,
            purchasedAt: p.createdAt
        });
    }

    return SuccessResponse(res, { 
        message: "Purchased lessons retrieved successfully", 
        count: formattedLessons.length,
        lessons: formattedLessons
    }, 200);
};