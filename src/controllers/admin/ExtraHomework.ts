import { Request, Response } from "express";
import { db } from "../../models/connection";
import {
    extraHomework,
    extraHomeworkStudents,
    Student,
    category,
    grade,
    groups,
    admins,
    groupStudents,
} from "../../models/schema";
import { eq, desc, and, like, inArray, count, sql, not } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { NotFound } from "../../Errors/NotFound";
import { BadRequest } from "../../Errors/BadRequest";
import { v4 as uuidv4 } from "uuid";
import { validateAndSavePdf, deleteImage } from "../../utils/handleImages";

// Helper to resolve student IDs based on targetType
const resolveTargetStudents = async (body: {
    targetType: "all" | "category" | "grade" | "group" | "individual";
    targetCategoryId?: string;
    targetGradeId?: string;
    targetGroupId?: string;
    studentIds?: string[];
}): Promise<string[]> => {
    const { targetType, targetCategoryId, targetGradeId, targetGroupId, studentIds = [] } = body;

    if (targetType === "individual") {
        return studentIds;
    }

    if (targetType === "category" && targetCategoryId) {
        const students = await db
            .select({ id: Student.id })
            .from(Student)
            .where(eq(Student.category, targetCategoryId));
        return students.map(s => s.id);
    }

    if (targetType === "grade" && targetGradeId) {
        const students = await db
            .select({ id: Student.id })
            .from(Student)
            .where(eq(Student.grade, targetGradeId));
        return students.map(s => s.id);
    }

    if (targetType === "group" && targetGroupId) {
        const groupMembers = await db
            .select({ studentId: groupStudents.studentId })
            .from(groupStudents)
            .where(eq(groupStudents.groupId, targetGroupId));
        return groupMembers.map(g => g.studentId);
    }

    if (targetType === "all") {
        const allStudents = await db.select({ id: Student.id }).from(Student);
        return allStudents.map(s => s.id);
    }

    return studentIds;
};

// ── CREATE EXTRA HOMEWORK ─────────────────────────────────────────
/** GET /api/admin/extra-homework/lesson-options → every lesson with its course and chapter, for the "Lesson" picker. */
export const getHomeworkLessonOptions = async (_req: Request, res: Response) => {
    const rows = await db.execute(sql`
        SELECT l.id, l.name, c.name AS courseName, ch.name AS chapterName
        FROM lessons l JOIN courses c ON c.id = l.course_id LEFT JOIN chapters ch ON ch.id = l.chapter_id
        ORDER BY c.name, ch.\`order\`, l.\`order\`, l.name`);
    const lessons = ((rows as any)[0] || []).map((r: any) => ({ id: r.id, name: r.name, courseName: r.courseName, chapterName: r.chapterName }));
    return SuccessResponse(res, { lessons });
};

export const createExtraHomework = async (req: Request, res: Response) => {
    const adminId = (req as any).user?.id;
    const {
        title,
        description,
        pdf,
        link,
        dueDate,
        targetType = "individual",
        targetCategoryId,
        targetGradeId,
        targetGroupId,
        studentIds = [],
        lessonId,
    } = req.body;

    if (!title || !title.trim()) {
        throw new BadRequest("Homework title is required");
    }

    let pdfUrl: string | null = null;
    if (pdf) {
        if (pdf.startsWith("data:application/pdf;base64,")) {
            pdfUrl = await validateAndSavePdf(req, pdf, "extra_homework");
        } else if (pdf.startsWith("http")) {
            pdfUrl = pdf;
        } else {
            throw new BadRequest("PDF must be a base64 encoded string or valid URL");
        }
    }

    const resolvedStudentIds = await resolveTargetStudents({
        targetType,
        targetCategoryId,
        targetGradeId,
        targetGroupId,
        studentIds,
    });

    const homeworkId = uuidv4();

    await db.transaction(async (tx) => {
        await tx.insert(extraHomework).values({
            id: homeworkId,
            title: title.trim(),
            description: description?.trim() || null,
            pdfUrl,
            link: link?.trim() || null,
            dueDate: dueDate ? new Date(dueDate) : null,
            targetType,
            targetCategoryId: targetCategoryId || null,
            targetGradeId: targetGradeId || null,
            targetGroupId: targetGroupId || null,
            lessonId: lessonId || null,
            createdBy: adminId || null,
        });

        if (resolvedStudentIds.length > 0) {
            const uniqueStudentIds = Array.from(new Set(resolvedStudentIds));
            const assignments = uniqueStudentIds.map(studentId => ({
                id: uuidv4(),
                homeworkId,
                studentId,
                status: "assigned" as const,
            }));

            await tx.insert(extraHomeworkStudents).values(assignments);
        }
    });

    const [createdHw] = await db
        .select()
        .from(extraHomework)
        .where(eq(extraHomework.id, homeworkId));

    SuccessResponse(res, {
        message: "Extra homework created and assigned successfully",
        data: {
            ...createdHw,
            totalStudentsAssigned: resolvedStudentIds.length,
        }
    });
};

// ── GET ALL EXTRA HOMEWORK ─────────────────────────────────────────
export const getAllExtraHomework = async (req: Request, res: Response) => {
    const { page, limit, search, targetType } = req.query;

    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.max(1, parseInt(limit as string) || 10);
    const offset = (pageNum - 1) * limitNum;

    const conditions = [];

    if (search) {
        conditions.push(like(extraHomework.title, `%${search}%`));
    }
    if (targetType) {
        conditions.push(eq(extraHomework.targetType, targetType as any));
    }

    const homeworkList = await db
        .select({
            id: extraHomework.id,
            title: extraHomework.title,
            description: extraHomework.description,
            pdfUrl: extraHomework.pdfUrl,
            link: extraHomework.link,
            dueDate: extraHomework.dueDate,
            targetType: extraHomework.targetType,
            targetGroupId: extraHomework.targetGroupId,
            createdAt: extraHomework.createdAt,
            categoryName: category.name,
            gradeName: grade.name,
            groupName: groups.name,
        })
        .from(extraHomework)
        .leftJoin(category, eq(extraHomework.targetCategoryId, category.id))
        .leftJoin(grade, eq(extraHomework.targetGradeId, grade.id))
        .leftJoin(groups, eq(extraHomework.targetGroupId, groups.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(extraHomework.createdAt))
        .limit(limitNum)
        .offset(offset);

    const homeworkWithStats = await Promise.all(
        homeworkList.map(async (hw) => {
            const studentAssignments = await db
                .select({
                    status: extraHomeworkStudents.status,
                })
                .from(extraHomeworkStudents)
                .where(eq(extraHomeworkStudents.homeworkId, hw.id));

            const totalAssigned = studentAssignments.length;
            const submittedCount = studentAssignments.filter(s => s.status === "submitted" || s.status === "reviewed" || s.status === "graded").length;
            const gradedCount = studentAssignments.filter(s => s.status === "graded").length;

            return {
                ...hw,
                stats: {
                    totalAssigned,
                    submittedCount,
                    pendingCount: totalAssigned - submittedCount,
                    gradedCount,
                    submissionRate: totalAssigned > 0 ? Number(((submittedCount / totalAssigned) * 100).toFixed(1)) : 0,
                }
            };
        })
    );

    const [totalCount] = await db
        .select({ count: count() })
        .from(extraHomework)
        .where(conditions.length > 0 ? and(...conditions) : undefined);

    SuccessResponse(res, {
        message: "Extra homework list retrieved successfully",
        data: {
            homework: homeworkWithStats,
            pagination: {
                total: totalCount.count,
                page: pageNum,
                limit: limitNum,
                totalPages: Math.ceil(totalCount.count / limitNum),
            }
        }
    });
};

// ── GET EXTRA HOMEWORK DETAILS ────────────────────────────────────
export const getExtraHomeworkById = async (req: Request, res: Response) => {
    const { id } = req.params;

    const [hw] = await db
        .select({
            id: extraHomework.id,
            title: extraHomework.title,
            description: extraHomework.description,
            pdfUrl: extraHomework.pdfUrl,
            link: extraHomework.link,
            dueDate: extraHomework.dueDate,
            targetType: extraHomework.targetType,
            targetGroupId: extraHomework.targetGroupId,
            lessonId: extraHomework.lessonId,
            createdAt: extraHomework.createdAt,
            updatedAt: extraHomework.updatedAt,
            categoryName: category.name,
            gradeName: grade.name,
            groupName: groups.name,
        })
        .from(extraHomework)
        .leftJoin(category, eq(extraHomework.targetCategoryId, category.id))
        .leftJoin(grade, eq(extraHomework.targetGradeId, grade.id))
        .leftJoin(groups, eq(extraHomework.targetGroupId, groups.id))
        .where(eq(extraHomework.id, id));

    if (!hw) {
        throw new NotFound("Extra homework not found");
    }

    const assignedStudents = await db
        .select({
            assignmentId: extraHomeworkStudents.id,
            studentId: extraHomeworkStudents.studentId,
            status: extraHomeworkStudents.status,
            submittedPdf: extraHomeworkStudents.submittedPdf,
            submittedAt: extraHomeworkStudents.submittedAt,
            studentNotes: extraHomeworkStudents.studentNotes,
            score: extraHomeworkStudents.score,
            feedback: extraHomeworkStudents.feedback,
            reviewedAt: extraHomeworkStudents.reviewedAt,
            firstname: Student.firstname,
            lastname: Student.lastname,
            nickname: Student.nickname,
            email: Student.email,
            avatar: Student.avatar,
            phone: Student.phone,
        })
        .from(extraHomeworkStudents)
        .innerJoin(Student, eq(extraHomeworkStudents.studentId, Student.id))
        .where(eq(extraHomeworkStudents.homeworkId, id))
        .orderBy(desc(extraHomeworkStudents.submittedAt));

    const totalAssigned = assignedStudents.length;
    const totalSubmitted = assignedStudents.filter(s => s.status !== "assigned").length;
    const totalGraded = assignedStudents.filter(s => s.status === "graded").length;

    SuccessResponse(res, {
        message: "Extra homework details retrieved successfully",
        data: {
            ...hw,
            stats: {
                totalAssigned,
                totalSubmitted,
                totalGraded,
                pendingSubmissions: totalAssigned - totalSubmitted,
            },
            students: assignedStudents.map(s => ({
                assignmentId: s.assignmentId,
                status: s.status,
                submittedPdf: s.submittedPdf,
                submittedAt: s.submittedAt,
                studentNotes: s.studentNotes,
                score: s.score,
                feedback: s.feedback,
                reviewedAt: s.reviewedAt,
                student: {
                    id: s.studentId,
                    name: `${s.firstname} ${s.lastname}`,
                    nickname: s.nickname,
                    email: s.email,
                    avatar: s.avatar,
                    phone: s.phone,
                }
            })),
        }
    });
};

// ── UPDATE EXTRA HOMEWORK (WITH INTEGRATED STUDENT ASSIGNMENT) ──
export const updateExtraHomework = async (req: Request, res: Response) => {
    const { id } = req.params;
    const {
        title,
        description,
        pdf,
        link,
        dueDate,
        targetType,
        targetCategoryId,
        targetGradeId,
        targetGroupId,
        studentIds,
        lessonId,
    } = req.body;

    const [existing] = await db
        .select()
        .from(extraHomework)
        .where(eq(extraHomework.id, id));

    if (!existing) {
        throw new NotFound("Extra homework not found");
    }

    const updateData: any = {};
    if (title !== undefined) updateData.title = title.trim();
    if (description !== undefined) updateData.description = description ? description.trim() : null;
    if (link !== undefined) updateData.link = link ? link.trim() : null;
    if (dueDate !== undefined) updateData.dueDate = dueDate ? new Date(dueDate) : null;
    if (targetType !== undefined) updateData.targetType = targetType;
    if (targetCategoryId !== undefined) updateData.targetCategoryId = targetCategoryId || null;
    if (targetGradeId !== undefined) updateData.targetGradeId = targetGradeId || null;
    if (targetGroupId !== undefined) updateData.targetGroupId = targetGroupId || null;
    if (lessonId !== undefined) updateData.lessonId = lessonId || null;

    if (pdf !== undefined) {
        if (pdf === null || pdf === "") {
            if (existing.pdfUrl) await deleteImage(existing.pdfUrl);
            updateData.pdfUrl = null;
        } else if (pdf.startsWith("data:application/pdf;base64,")) {
            if (existing.pdfUrl) await deleteImage(existing.pdfUrl);
            updateData.pdfUrl = await validateAndSavePdf(req, pdf, "extra_homework");
        } else if (pdf.startsWith("http")) {
            updateData.pdfUrl = pdf;
        }
    }

    let newlyAssignedCount = 0;

    // Detect whether the target audience is changing
    const targetChanged =
        (targetType !== undefined && targetType !== existing.targetType) ||
        (targetGroupId !== undefined && targetGroupId !== existing.targetGroupId) ||
        (targetCategoryId !== undefined && targetCategoryId !== existing.targetCategoryId) ||
        (targetGradeId !== undefined && targetGradeId !== existing.targetGradeId);

    await db.transaction(async (tx) => {
        if (Object.keys(updateData).length > 0) {
            await tx
                .update(extraHomework)
                .set(updateData)
                .where(eq(extraHomework.id, id));
        }

        // Handle student assignment when target criteria or studentIds are supplied
        const effectiveTargetType = targetType !== undefined ? targetType : existing.targetType;
        const effectiveTargetGroupId = targetGroupId !== undefined ? targetGroupId : existing.targetGroupId ?? undefined;
        const effectiveTargetCategoryId = targetCategoryId !== undefined ? targetCategoryId : existing.targetCategoryId ?? undefined;
        const effectiveTargetGradeId = targetGradeId !== undefined ? targetGradeId : existing.targetGradeId ?? undefined;

        if (targetType || Array.isArray(studentIds) || targetCategoryId || targetGradeId || targetGroupId) {
            // If the target audience changed, remove old unsubmitted assignments
            // so students are reassigned from scratch for the new target
            if (targetChanged) {
                await tx
                    .delete(extraHomeworkStudents)
                    .where(
                        and(
                            eq(extraHomeworkStudents.homeworkId, id),
                            eq(extraHomeworkStudents.status, "assigned")
                        )
                    );
            }

            const resolvedStudentIds = await resolveTargetStudents({
                targetType: effectiveTargetType,
                targetCategoryId: effectiveTargetCategoryId,
                targetGradeId: effectiveTargetGradeId,
                targetGroupId: effectiveTargetGroupId,
                studentIds: studentIds || [],
            });

            if (resolvedStudentIds.length > 0) {
                // Re-fetch remaining assignments (after possible delete above)
                const existingAssignments = await tx
                    .select({ studentId: extraHomeworkStudents.studentId })
                    .from(extraHomeworkStudents)
                    .where(eq(extraHomeworkStudents.homeworkId, id));

                const existingIds = new Set(existingAssignments.map(a => a.studentId));
                const newStudentIds = Array.from(new Set(resolvedStudentIds)).filter(sid => !existingIds.has(sid));

                if (newStudentIds.length > 0) {
                    const newRows = newStudentIds.map((sid: string) => ({
                        id: uuidv4(),
                        homeworkId: id,
                        studentId: sid,
                        status: "assigned" as const,
                    }));

                    await tx.insert(extraHomeworkStudents).values(newRows);
                    newlyAssignedCount = newStudentIds.length;
                }
            }
        }
    });

    const [updated] = await db
        .select()
        .from(extraHomework)
        .where(eq(extraHomework.id, id));

    SuccessResponse(res, {
        message: "Extra homework updated successfully",
        data: {
            ...updated,
            newlyAssignedStudents: newlyAssignedCount,
        },
    });
};

// ── DELETE EXTRA HOMEWORK ─────────────────────────────────────────
export const deleteExtraHomework = async (req: Request, res: Response) => {
    const { id } = req.params;

    const [existing] = await db
        .select()
        .from(extraHomework)
        .where(eq(extraHomework.id, id));

    if (!existing) {
        throw new NotFound("Extra homework not found");
    }

    if (existing.pdfUrl) {
        await deleteImage(existing.pdfUrl);
    }

    await db.delete(extraHomework).where(eq(extraHomework.id, id));

    SuccessResponse(res, {
        message: "Extra homework deleted successfully",
    });
};

// ── REVIEW / GRADE STUDENT SUBMISSION ─────────────────────────────
export const reviewStudentSubmission = async (req: Request, res: Response) => {
    const adminId = (req as any).user?.id;
    const { id: homeworkId, submissionId } = req.params;
    const { score, feedback, status = "graded" } = req.body;

    const [submission] = await db
        .select()
        .from(extraHomeworkStudents)
        .where(
            and(
                eq(extraHomeworkStudents.id, submissionId),
                eq(extraHomeworkStudents.homeworkId, homeworkId)
            )
        );

    if (!submission) {
        throw new NotFound("Student submission record not found");
    }

    const updateData: any = {
        reviewedAt: new Date(),
        reviewedBy: adminId || null,
        status: status || "graded",
    };

    if (score !== undefined) updateData.score = Number(score);
    if (feedback !== undefined) updateData.feedback = feedback ? feedback.trim() : null;

    await db
        .update(extraHomeworkStudents)
        .set(updateData)
        .where(eq(extraHomeworkStudents.id, submissionId));

    const [updated] = await db
        .select()
        .from(extraHomeworkStudents)
        .where(eq(extraHomeworkStudents.id, submissionId));

    SuccessResponse(res, {
        message: "Student homework reviewed and graded successfully",
        data: updated,
    });
};

// ── GET A STUDENT'S EXTRA HOMEWORK HISTORY ─────────────────────────
export const getStudentExtraHomework = async (req: Request, res: Response) => {
    const { id } = req.params;

    const [student] = await db
        .select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    const homeworkList = await db
        .select({
            assignmentId: extraHomeworkStudents.id,
            homeworkId: extraHomework.id,
            title: extraHomework.title,
            description: extraHomework.description,
            pdfUrl: extraHomework.pdfUrl,
            link: extraHomework.link,
            dueDate: extraHomework.dueDate,
            status: extraHomeworkStudents.status,
            submittedPdf: extraHomeworkStudents.submittedPdf,
            submittedAt: extraHomeworkStudents.submittedAt,
            studentNotes: extraHomeworkStudents.studentNotes,
            score: extraHomeworkStudents.score,
            feedback: extraHomeworkStudents.feedback,
            reviewedAt: extraHomeworkStudents.reviewedAt,
            createdAt: extraHomeworkStudents.createdAt,
        })
        .from(extraHomeworkStudents)
        .innerJoin(extraHomework, eq(extraHomeworkStudents.homeworkId, extraHomework.id))
        .where(eq(extraHomeworkStudents.studentId, id))
        .orderBy(desc(extraHomeworkStudents.createdAt));

    SuccessResponse(res, {
        message: "Student extra homework history retrieved successfully",
        data: {
            student: { id: student.id, name: `${student.firstname} ${student.lastname}` },
            totalAssignments: homeworkList.length,
            homework: homeworkList,
        }
    });
};