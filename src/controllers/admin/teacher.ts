import { Request, Response } from "express";
import { db } from "../../models/connection";
import { category, courses, teachers, courseTeachers, lessons, chapters, sessions, questions, questionOptions, sessionPackageDeductions } from "../../models/schema";
import { studentDiagnosticAnswers } from "../../models/schema/user/studentDiagnosticAnswers";
import { eq, and, inArray, or, sql } from "drizzle-orm";
import { NotFound } from "../../Errors";
import { refundSessionCharges } from "../../utils/sessionAttendance";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { handleImageUpdate, validateAndSaveLogo, deleteImage } from "../../utils/handleImages";
import { randomUUID } from "crypto";
import { ancestorsOf } from "../../utils/categoryTree";

export const createTeacher = async (req: Request, res: Response) => {
    const { name, email, phoneNumber, password, avatar, categoryId, courseIds } = req.body;
    if (!name || !email || !phoneNumber || !password) {
        throw new BadRequest("Name, Email, Phone Number, Password are required");
    }
    const existingTeacher = await db.select().from(teachers).where(eq(teachers.email, email));
    if (existingTeacher.length > 0) {
        throw new BadRequest("Teacher already exists");
    }
    let avatarURL = null;
    if (avatar) {
        avatarURL = await validateAndSaveLogo(req, avatar, "teachers");
    }

    if (categoryId) {
        const existingCategory = await db.select().from(category).where(eq(category.id, categoryId));
        if (existingCategory.length === 0) {
            throw new BadRequest("Category not found");
        }
    }
    // Add Teacher to Courses if courseIds is provided
    if (courseIds && Array.isArray(courseIds) && courseIds.length > 0) {
        for (const cId of courseIds) {
            const existingCourse = await db.select().from(courses).where(eq(courses.id, cId));
            if (existingCourse.length === 0) {
                throw new BadRequest(`Course not found for ID: ${cId}`);
            }
        }
    }
    // ---------------------------------------------------

    // Generate teacher ID
    const teacherId = randomUUID();

    await db.insert(teachers).values({
        id: teacherId,
        name,
        email,
        phoneNumber,
        password,
        avatar: avatarURL,
        categoryId,
    });

    // Add teacher to courses via junction table if courseIds provided
    if (courseIds && Array.isArray(courseIds) && courseIds.length > 0) {
        const courseTeacherValues = courseIds.map(cId => ({
            courseId: cId,
            teacherId,
        }));
        await db.insert(courseTeachers).values(courseTeacherValues);
    }

    return SuccessResponse(res, { message: "Teacher created successfully" }, 200);
}

export const getTeacherById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const teacherData = await db.select({
        id: teachers.id,
        name: teachers.name,
        email: teachers.email,
        phoneNumber: teachers.phoneNumber,
        avatar: teachers.avatar,
        categoryId: teachers.categoryId,
        courses: {
            id: courses.id,
            name: courses.name,
        }
    }).from(teachers)
        .leftJoin(courseTeachers, eq(teachers.id, courseTeachers.teacherId))
        .leftJoin(courses, eq(courses.id, courseTeachers.courseId))
        .where(eq(teachers.id, id));

    if (teacherData.length === 0) {
        throw new BadRequest("Teacher not found");
    }

    const teacher = {
        id: teacherData[0].id,
        name: teacherData[0].name,
        email: teacherData[0].email,
        phoneNumber: teacherData[0].phoneNumber,
        avatar: teacherData[0].avatar,
        categoryId: teacherData[0].categoryId,
        courses: [] as any[]
    };

    teacherData.forEach((row) => {
        if (row.courses && row.courses.id) {
            teacher.courses.push(row.courses);
        }
    });

    return SuccessResponse(res, { message: "Teacher fetched successfully", teacher }, 200);
}

export const getAllTeachers = async (req: Request, res: Response) => {
    const teacherData = await db.select({
        id: teachers.id,
        name: teachers.name,
        email: teachers.email,
        phoneNumber: teachers.phoneNumber,
        avatar: teachers.avatar,
        categoryId: teachers.categoryId,
        courses: {
            id: courses.id,
            name: courses.name,
        }
    }).from(teachers)
        .leftJoin(courseTeachers, eq(teachers.id, courseTeachers.teacherId))
        .leftJoin(courses, eq(courses.id, courseTeachers.courseId));

    const teacherMap = new Map();

    teacherData.forEach((row) => {
        if (!teacherMap.has(row.id)) {
            teacherMap.set(row.id, {
                id: row.id,
                name: row.name,
                email: row.email,
                phoneNumber: row.phoneNumber,
                avatar: row.avatar,
                categoryId: row.categoryId,
                courses: [] as any[]
            });
        }
        if (row.courses && row.courses.id) {
            teacherMap.get(row.id).courses.push(row.courses);
        }
    });

    const teacher = Array.from(teacherMap.values());
    return SuccessResponse(res, { message: "Teachers fetched successfully", teacher }, 200);
}

export const updateTeacher = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, email, phoneNumber, password, avatar, categoryId, courseIds } = req.body;

    // Check if teacher exists
    const existingTeacher = await db.select().from(teachers).where(eq(teachers.id, id));
    if (existingTeacher.length === 0) {
        throw new BadRequest("Teacher not found");
    }

    // Check email uniqueness if email is being changed
    if (email && email !== existingTeacher[0].email) {
        const emailTaken = await db.select().from(teachers).where(eq(teachers.email, email));
        if (emailTaken.length > 0) {
            throw new BadRequest("Email is already in use by another teacher");
        }
    }

    // Validate categoryId if provided
    if (categoryId) {
        const existingCategory = await db.select().from(category).where(eq(category.id, categoryId));
        if (existingCategory.length === 0) {
            throw new BadRequest("Category not found");
        }
    }

    // Handle avatar update (saves new, deletes old, or keeps existing)
    const avatarURL = await handleImageUpdate(req, existingTeacher[0].avatar, avatar, "teachers");

    // Update teacher record
    const updateData: any = {};
    if (name) updateData.name = name;
    if (email) updateData.email = email;
    if (phoneNumber) updateData.phoneNumber = phoneNumber;
    if (password) updateData.password = password;
    if (avatarURL) updateData.avatar = avatarURL;
    if (categoryId !== undefined) updateData.categoryId = categoryId;

    if (Object.keys(updateData).length > 0) {
        await db.update(teachers).set(updateData).where(eq(teachers.id, id));
    }

    // Update course assignment if courseIds is provided
    if (courseIds && Array.isArray(courseIds)) {
        if (courseIds.length > 0) {
            for (const cId of courseIds) {
                const existingCourse = await db.select().from(courses).where(eq(courses.id, cId));
                if (existingCourse.length === 0) {
                    throw new BadRequest(`Course not found for ID: ${cId}`);
                }
            }
        }
        // Remove existing course assignments and add the new ones
        await db.delete(courseTeachers).where(eq(courseTeachers.teacherId, id));
        if (courseIds.length > 0) {
            const courseTeacherValues = courseIds.map((cId: string) => ({
                courseId: cId,
                teacherId: id,
            }));
            await db.insert(courseTeachers).values(courseTeacherValues);
        }
    }

    return SuccessResponse(res, { message: "Teacher updated successfully" }, 200);
}

// ── Delete teacher (and everything of theirs) ────────────────────────────────
// Deleting a teacher removes, through the database's cascades: their lessons (with questions, answers,
// options, lesson ideas, quizzes of their chapters, student attempts on them), chapters, live sessions (with
// attendance, groups, ratings, PDFs, cancel requests), course links, availability, requests, contracts and
// settlements. One link doesn't cascade — diagnostic exam answers point at questions and options with NO ACTION —
// so those answers are removed first (that's the "foreign key constraint fails" error admin used to get).
// Students charged for a session of this teacher that hasn't happened yet get the session back.

/** How much a teacher delete removes. */
async function teacherFootprint(id: string) {
    const [chapterRows, sessionRows] = await Promise.all([
        db.select({ id: chapters.id }).from(chapters).where(eq(chapters.teacherId, id)),
        db.select({ id: sessions.id }).from(sessions).where(eq(sessions.teacherId, id)),
    ]);
    const chapterIds = chapterRows.map(c => c.id);
    // their lessons, plus every lesson inside their chapters — a chapter's lessons can belong to another teacher,
    // and deleting the chapter deletes those too
    const lessonRows = await db.select({ id: lessons.id, teacherId: lessons.teacherId }).from(lessons)
        .where(chapterIds.length ? or(eq(lessons.teacherId, id), inArray(lessons.chapterId, chapterIds)) : eq(lessons.teacherId, id));
    const lessonIds = lessonRows.map(l => l.id);
    const otherTeachersLessons = lessonRows.filter(l => l.teacherId !== id).length;
    const sessionIds = sessionRows.map(s => s.id);
    const [questionRows, paidRows] = await Promise.all([
        lessonIds.length ? db.select({ id: questions.id }).from(questions).where(inArray(questions.lessonId, lessonIds)) : [],
        // paid uses of the live balance on these sessions: they disappear from the reports with the sessions
        sessionIds.length
            ? db.select({ n: sql<number>`COUNT(*)` }).from(sessionPackageDeductions)
                .where(and(inArray(sessionPackageDeductions.sessionId, sessionIds), eq(sessionPackageDeductions.chargeStatus, "paid")))
            : [{ n: 0 }],
    ]);
    return {
        lessonIds, otherTeachersLessons, chapters: chapterRows.length, sessionIds,
        questionIds: questionRows.map(q => q.id), paidCharges: Number(paidRows[0]?.n ?? 0),
    };
}

/** GET /api/admin/teacher/:id/delete-check → what deleting this teacher removes. */
export const getTeacherDeleteCheck = async (req: Request, res: Response) => {
    const { id } = req.params;
    const [t] = await db.select({ id: teachers.id, name: teachers.name }).from(teachers).where(eq(teachers.id, id));
    if (!t) throw new NotFound("Teacher not found");
    const f = await teacherFootprint(id);
    return SuccessResponse(res, {
        teacher: t,
        lessons: f.lessonIds.length,
        otherTeachersLessons: f.otherTeachersLessons,  // other teachers' lessons inside this teacher's chapters
        questions: f.questionIds.length,
        chapters: f.chapters,
        sessions: f.sessionIds.length,
        paidCharges: f.paidCharges,                    // live sessions students paid for (upcoming ones are given back)
    });
};

/** DELETE /api/admin/teacher/:id — delete the teacher and everything of theirs. */
export const deleteTeacher = async (req: Request, res: Response) => {
    const { id } = req.params;
    const [existing] = await db.select().from(teachers).where(eq(teachers.id, id));
    if (!existing) throw new BadRequest("Teacher not found");
    const f = await teacherFootprint(id);

    let refunded = 0;
    await db.transaction(async (tx) => {
        // students charged for a session that hasn't happened yet get it back (before the session rows go)
        if (f.sessionIds.length) {
            refunded = await refundSessionCharges(tx, f.sessionIds);
            // remaining charge rows of these sessions (no foreign key, they'd be left behind)
            await tx.delete(sessionPackageDeductions).where(inArray(sessionPackageDeductions.sessionId, f.sessionIds));
        }
        // the one link that blocks the cascade: diagnostic exam answers on this teacher's questions / their options
        if (f.questionIds.length) {
            const optionIds = (await tx.select({ id: questionOptions.id }).from(questionOptions)
                .where(inArray(questionOptions.questionId, f.questionIds))).map(o => o.id);
            await tx.delete(studentDiagnosticAnswers).where(optionIds.length
                ? or(inArray(studentDiagnosticAnswers.questionId, f.questionIds), inArray(studentDiagnosticAnswers.studentAnswerId, optionIds))
                : inArray(studentDiagnosticAnswers.questionId, f.questionIds));
        }
        await tx.delete(teachers).where(eq(teachers.id, id)); // the database cascades the rest
    });
    if (existing.avatar) await deleteImage(existing.avatar).catch(() => undefined);

    return SuccessResponse(res, {
        message: `${existing.name} deleted with ${f.lessonIds.length} lessons, ${f.chapters} chapters and ${f.sessionIds.length} sessions.`
            + (refunded ? ` ${refunded} upcoming session charge${refunded === 1 ? " was" : "s were"} given back to students.` : ""),
        deleted: { lessons: f.lessonIds.length, questions: f.questionIds.length, chapters: f.chapters, sessions: f.sessionIds.length },
        refunded,
    }, 200);
};

export const getCategorySelection = async (req: Request, res: Response) => {
    const allCategories = await db.select({
        id: category.id,
        name: category.name,
        parentCategoryId: category.parentCategoryId,
    }).from(category);

    const categoryMap = new Map<string, typeof allCategories[0]>();
    const parentIds = new Set<string>();

    allCategories.forEach(cat => {
        categoryMap.set(cat.id, cat);
        if (cat.parentCategoryId) {
            parentIds.add(cat.parentCategoryId);
        }
    });

    const leafCategories = allCategories.filter(cat => !parentIds.has(cat.id));

    const formattedCategories = leafCategories.map(leaf => ({
        id: leaf.id,
        name: [leaf, ...ancestorsOf(leaf, categoryMap)].reverse().map(c => c.name).join(" "),
    }));

    return SuccessResponse(res, { message: "Categories fetched successfully", data: formattedCategories }, 200);
}