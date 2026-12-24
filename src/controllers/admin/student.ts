import { Request, Response } from "express";
import { db } from "../../models/connection";
import { category, Student, wallet, walletTransaction, grade as gradeTable, courses, chapters, lessons, enrolledItems, prices, packages, paymentMethod, payment, parents, examAttempts, Exams, notes, admins } from "../../models/schema";
import { studentAvailabilityPlans, studentAvailabilitySlots } from "../../models/schema/admin/StudentAvailabilityPlan";
import { groupStudents } from "../../models/schema/admin/Groups";
import { eq, ne, or, like, isNull, and, inArray, isNotNull, sql, gt, desc } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { egpPerUsd, saleMoney } from "./sellToStudent";
import { NotFound } from "../../Errors/NotFound";
import { BadRequest } from "../../Errors/BadRequest";
import bcrypt from "bcrypt";
import { v4 as uuidv4 } from "uuid";
import jwt from "jsonwebtoken";
import { handleImageUpdate, validateAndSaveLogo, deleteImage } from "../../utils/handleImages";

import { samePhone } from "../../utils/phone";
import { assistantScope, isAssistant } from "../../utils/assistants";
import { notifyStudentsAssigned } from "./myNotifications";
const JWT_SECRET = process.env.JWT_SECRET as string;

/** The assistant a student is given: an active assistant's id, or null for none. An assistant can't move a
 *  student to another assistant. */
async function readAssistant(req: Request, value: unknown): Promise<string | null> {
    const id = typeof value === "string" ? value.trim() : "";
    const mine = await assistantScope(req);
    if (!id) {
        if (mine) throw new BadRequest("Only an admin can take a student away from their assistant");
        return null;
    }
    if (mine && id !== mine) throw new BadRequest("Only an admin can give a student to another assistant");
    if (!(await isAssistant(id))) throw new BadRequest("Choose an assistant from the list");
    return id;
}

export const createStudent = async (req: Request, res: Response) => {
    const {
        firstname,
        lastname,
        nickname,
        email,
        password,
        phone,
        category: categoryId,
        grade,
        parentphone,
        avatar,
        assistantId,
    } = req.body;

    if (!firstname || !lastname || !nickname || !email || !password || !phone || !categoryId || !grade) {
        throw new BadRequest("all fields are required");
    }

    const existingStudent = await db
        .select()
        .from(Student)
        .where(eq(Student.email, email));

    if (existingStudent.length > 0) {
        throw new BadRequest("email already exists");
    }

    const existingCategory = await db
        .select()
        .from(category)
        .where(eq(category.id, categoryId));

    if (existingCategory.length === 0) {
        throw new BadRequest("category not found");
    }

    if (existingCategory[0].parentCategoryId) {
        throw new BadRequest("student must be assigned to a main category only");
    }

    const [existingGrade] = await db
        .select()
        .from(gradeTable)
        .where(and(eq(gradeTable.id, grade), eq(gradeTable.parentCategoryId, categoryId)));

    if (!existingGrade) {
        throw new BadRequest("grade not found or does not belong to the selected category");
    }

    const assistant = await readAssistant(req, assistantId);

    const hashedPassword = await bcrypt.hash(password, 10);
    const id = uuidv4();
    const imgUrl = avatar ? await validateAndSaveLogo(req, avatar, "students") : null;
    await db.transaction(async (tx) => {
        await tx.insert(Student).values({
            id,
            firstname,
            lastname,
            nickname,
            email,
            password: hashedPassword,
            phone,
            category: categoryId,
            grade,
            parentphone,
            isVerified: true,
            avatar: imgUrl,
            assistantId: assistant ?? null,
        });

        await tx.insert(wallet).values({
            studentId: id,
            balance: 0
        });
    });

    // the assistant sees "a new student was added to you" (bell + toast) next time they open the admin site
    await notifyStudentsAssigned(assistant, [id], (req as any).user?.id);

    SuccessResponse(res, { message: "create student success", data: { id } });
};

export const getAllStudents = async (req: Request, res: Response) => {
    const { page = 1, limit = 10, search } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    let query = db
        .select({
            id: Student.id,
            avatar: Student.avatar,
            firstname: Student.firstname,
            lastname: Student.lastname,
            nickname: Student.nickname,
            email: Student.email,
            phone: Student.phone,
            category: Student.category,
            categoryName: category.name,
            grade: {
                id: gradeTable.id,
                name: gradeTable.name,
                nameAr: gradeTable.nameAr,
            },
            parentphone: Student.parentphone
        })
        .from(Student)
        .leftJoin(category, eq(Student.category, category.id))
        .leftJoin(gradeTable, eq(Student.grade, gradeTable.id));

    // an assistant sees only their own students
    const mine = await assistantScope(req);
    const conds: any[] = [];
    if (mine) conds.push(eq(Student.assistantId, mine));
    if (search) {
        const searchTerm = `%${search}%`;
        conds.push(
            or(
                like(Student.firstname, searchTerm),
                like(Student.lastname, searchTerm),
                like(Student.nickname, searchTerm),
                like(Student.email, searchTerm),
                like(Student.phone, searchTerm)
            )
        );
    }
    if (conds.length) query = query.where(and(...conds)) as any;

    const students = await query.limit(Number(limit)).offset(offset);

    // Format response like the image
    const formattedStudents = students.map(s => ({
        id: s.id,
        name: `${s.firstname} ${s.lastname} (${s.nickname})`,
        firstname: s.firstname,
        lastname: s.lastname,
        nickname: s.nickname,
        email: s.email,
        phone: s.phone,
        parentPhone: s.parentphone,
        category: s.category,
        categoryName: s.categoryName,
        grade: s.grade,
        avatar: s.avatar,
        paymentStatus: "Free" // هتحتاج تعدلها حسب الـ Logic بتاعك
    }));

    SuccessResponse(res, { message: "get all students success", data: formattedStudents });
};

export const getStudentById = async (req: Request, res: Response) => {
    const { id } = req.params;

    if (!id) {
        throw new BadRequest("id is required");
    }

    const [student] = await db
        .select({
            id: Student.id,
            avatar: Student.avatar,
            firstname: Student.firstname,
            lastname: Student.lastname,
            nickname: Student.nickname,
            email: Student.email,
            phone: Student.phone,
            category: Student.category,
            categoryName: category.name,
            grade: {
                id: gradeTable.id,
                name: gradeTable.name,
                nameAr: gradeTable.nameAr,
            },
            parentphone: Student.parentphone,
            assistantId: Student.assistantId,
            assistantName: admins.name,
            wallet: {
                walletId: wallet.id,
                balance: wallet.balance,
            },
        })
        .from(Student)
        .leftJoin(category, eq(Student.category, category.id))
        .leftJoin(gradeTable, eq(Student.grade, gradeTable.id))
        .leftJoin(wallet, eq(Student.id, wallet.studentId))
        .leftJoin(admins, eq(admins.id, Student.assistantId))
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("student not found");
    }

    const studentCourses = await db
        .select({
            id: courses.id,
            name: courses.name,
            image: courses.image,
        })
        .from(enrolledItems)
        .innerJoin(courses, eq(enrolledItems.courseId, courses.id))
        .where(eq(enrolledItems.studentId, id))
        .groupBy(courses.id);

    const studentPackages = await db
        .select({
            id: packages.id,
            name: packages.name,
            type: packages.type,
            price: packages.price,
        })
        .from(payment)
        .innerJoin(packages, eq(payment.packageId, packages.id))
        .where(
            and(
                eq(payment.studentId, id),
                eq(payment.status, "completed")
            )
        )
        .groupBy(packages.id);

    // Fetch all exam attempts for the student
    const studentExamAttempts = await db
        .select()
        .from(examAttempts)
        .where(eq(examAttempts.studentId, id));

    const attemptExamIds = studentExamAttempts.map(a => a.examId);

    // Fetch all exams in student's category OR exams that the student has attempted
    const examWhereConditions: any[] = [
        eq(courses.categoryId, student.category)
    ];
    if (attemptExamIds.length > 0) {
        examWhereConditions.push(inArray(Exams.id, attemptExamIds));
    }

    const allExams = await db
        .select({
            id: Exams.id,
            title: Exams.title,
            description: Exams.description,
            totalScore: Exams.totalScore,
            passScore: Exams.passScore,
            isActive: Exams.isActive,
        })
        .from(Exams)
        .innerJoin(courses, eq(Exams.courseId, courses.id))
        .where(or(...examWhereConditions));

    const studentExams = allExams.map(exam => {
        // first finished attempt = the official result (retakes are counted, not shown instead of it)
        const mine = studentExamAttempts
            .filter(a => a.examId === exam.id)
            .sort((x, y) => new Date(x.startedAt as any).getTime() - new Date(y.startedAt as any).getTime());
        const finished = mine.filter(a => a.status === "completed" || a.status === "timed_out");
        const attempt = finished[0] ?? mine[mine.length - 1];
        let status = "absent";
        let score = null;
        let attemptId = null;
        let date = null;

        if (attempt) {
            if (attempt.status === "completed" || attempt.status === "timed_out") {
                status = "attend";
                score = attempt.score;
                attemptId = attempt.id;
                date = attempt.endedAt;
            } else if (attempt.status === "in_progress") {
                status = "waiting";
                attemptId = attempt.id;
            }
        }

        return {
            examId: exam.id,
            examName: exam.title,
            description: exam.description,
            totalScore: exam.totalScore,
            passScore: exam.passScore,
            isActive: exam.isActive,
            status,
            attemptId,
            score,
            date,
        };
    });

    // Fetch availability plans with slots
    const availabilityPlansRaw = await db
        .select({
            id: studentAvailabilityPlans.id,
            title: studentAvailabilityPlans.title,
            notes: studentAvailabilityPlans.notes,
            status: studentAvailabilityPlans.status,
            adminNotes: studentAvailabilityPlans.adminNotes,
            studentFeedback: studentAvailabilityPlans.studentFeedback,
            proposedAt: studentAvailabilityPlans.proposedAt,
            respondedAt: studentAvailabilityPlans.respondedAt,
            createdAt: studentAvailabilityPlans.createdAt,
        })
        .from(studentAvailabilityPlans)
        .where(eq(studentAvailabilityPlans.studentId, id))
        .orderBy(desc(studentAvailabilityPlans.createdAt)); // newest first: [0] is the current one

    const planIds = availabilityPlansRaw.map(p => p.id);

    const allSlots = planIds.length > 0
        ? await db
            .select({
                id: studentAvailabilitySlots.id,
                planId: studentAvailabilitySlots.planId,
                adminSlotId: studentAvailabilitySlots.adminSlotId,
                dayOfWeek: studentAvailabilitySlots.dayOfWeek,
                specificDate: studentAvailabilitySlots.specificDate,
                timeFrom: studentAvailabilitySlots.timeFrom,
                timeTo: studentAvailabilitySlots.timeTo,
                createdAt: studentAvailabilitySlots.createdAt,
            })
            .from(studentAvailabilitySlots)
            .where(inArray(studentAvailabilitySlots.planId, planIds))
        : [];

    const slotsByPlan = new Map<string, typeof allSlots>();
    for (const slot of allSlots) {
        if (!slotsByPlan.has(slot.planId)) slotsByPlan.set(slot.planId, []);
        slotsByPlan.get(slot.planId)!.push(slot);
    }

    const safeParseNotes = (val: string | null) => {
        if (!val) return null;
        try {
            return JSON.parse(val);
        } catch {
            return val;
        }
    };

    const availabilityPlans = availabilityPlansRaw.map(plan => ({
        ...plan,
        adminNotes: safeParseNotes(plan.adminNotes),
        slots: slotsByPlan.get(plan.id) || [],
    }));

    // Fetch notes for the student
    const studentNotes = await db
        .select({
            id: notes.id,
            title: notes.title,
            content: notes.content,
            createdAt: notes.createdAt,
            updatedAt: notes.updatedAt,
        })
        .from(notes)
        .where(eq(notes.studentId, id))
        .orderBy(desc(notes.createdAt));

    const fullStudentData = {
        ...student,
        availabilityPlans,
        // the free times now: the newest plan that isn't cancelled (older plans keep theirs in availabilityPlans)
        availabilitySlots: allSlots.filter(s => s.planId === availabilityPlans.find(p => p.status !== "cancelled")?.id),
        notes: studentNotes,
        courses: studentCourses,
        packages: studentPackages,
        exams: studentExams,
    };

    SuccessResponse(res, { message: "get student success", data: fullStudentData });
};

export const updateStudent = async (req: Request, res: Response) => {
    const { id } = req.params;
    const {
        firstname,
        lastname,
        nickname,
        email,
        phone,
        category: categoryId,
        grade,
        parentphone,
        password,
        avatar,
        assistantId,
    } = req.body;

    if (!id) {
        throw new BadRequest("id is required");
    }

    const existingStudent = await db
        .select()
        .from(Student)
        .where(eq(Student.id, id));

    if (existingStudent.length === 0) {
        throw new NotFound("student not found");
    }

    // another student with this email (any capitals) — the student being edited doesn't count
    if (email && email.toLowerCase() !== String(existingStudent[0].email ?? "").trim().toLowerCase()) {
        const emailExists = await db
            .select({ id: Student.id })
            .from(Student)
            .where(and(eq(Student.email, email), ne(Student.id, id)));

        if (emailExists.length > 0) {
            throw new BadRequest("email already exists");
        }
    }

    if (categoryId) {
        const existingCategory = await db
            .select({ id: category.id, parentCategoryId: category.parentCategoryId })
            .from(category)
            .where(eq(category.id, categoryId));

        if (existingCategory.length === 0) {
            throw new BadRequest("category not found");
        }

        if (existingCategory[0].parentCategoryId) {
            throw new BadRequest("student must be assigned to a main category only");
        }
    }

    if (grade) {
        const catId = categoryId || existingStudent[0].category;
        const [existingGrade] = await db
            .select()
            .from(gradeTable)
            .where(and(eq(gradeTable.id, grade), eq(gradeTable.parentCategoryId, catId)));

        if (!existingGrade) {
            throw new BadRequest("grade not found or does not belong to the selected category");
        }
    }
    let ImgUrl;
    if (avatar) {
        ImgUrl = await handleImageUpdate(req, existingStudent[0].avatar, avatar, "students");
    }
    const updateData: any = {};

    if (firstname) updateData.firstname = firstname;
    if (lastname) updateData.lastname = lastname;
    if (nickname) updateData.nickname = nickname;
    if (email) updateData.email = email;
    if (phone) updateData.phone = phone;
    if (categoryId) updateData.category = categoryId;
    if (avatar) updateData.avatar = ImgUrl;
    if (grade) updateData.grade = grade;
    if (parentphone) updateData.parentphone = parentphone;

    // the student's assistant: a new one, none ("" / null), or unchanged (not sent)
    if (assistantId !== undefined) updateData.assistantId = (await readAssistant(req, assistantId)) ?? null;

    if (password) {
        updateData.password = await bcrypt.hash(password, 10);
        // admin gave this password: the student can log in with it (no email verification needed)
        updateData.isVerified = true;
    }

    if (Object.keys(updateData).length === 0) {
        throw new BadRequest("no data to update");
    }

    await db
        .update(Student)
        .set(updateData)
        .where(eq(Student.id, id));

    // given to a different assistant → tell that assistant
    if (updateData.assistantId && updateData.assistantId !== existingStudent[0].assistantId) {
        await notifyStudentsAssigned(updateData.assistantId, [id], (req as any).user?.id);
    }

    SuccessResponse(res, { message: "update student success", data: updateData });
};

export const deleteStudent = async (req: Request, res: Response) => {
    const { id } = req.params;

    if (!id) {
        throw new BadRequest("id is required");
    }
    const student = await db
        .select()
        .from(Student)
        .where(eq(Student.id, id));

    if (student.length === 0) {
        throw new NotFound("student not found");
    }

    if (student[0].avatar) {
        await deleteImage(student[0].avatar);
    }
    await db.delete(wallet).where(eq(wallet.studentId, id));
    // group_students has no FK on student_id — remove the links so the group never points at a missing student.
    await db.delete(groupStudents).where(eq(groupStudents.studentId, id));
    await db.delete(Student).where(eq(Student.id, id));

    SuccessResponse(res, { message: "delete student success" });
};

export const getStudentsByCategory = async (req: Request, res: Response) => {
    const { categoryId } = req.params;

    if (!categoryId) {
        throw new BadRequest("category id is required");
    }

    const students = await db
        .select({
            id: Student.id,
            avatar: Student.avatar,
            firstname: Student.firstname,
            lastname: Student.lastname,
            nickname: Student.nickname,
            email: Student.email,
            phone: Student.phone,
            category: Student.category,
            grade: {
                id: gradeTable.id,
                name: gradeTable.name,
                nameAr: gradeTable.nameAr,
            },
            parentphone: Student.parentphone
        })
        .from(Student)
        .leftJoin(gradeTable, eq(Student.grade, gradeTable.id))
        .where(eq(Student.category, categoryId));

    SuccessResponse(res, { message: "get students by category success", data: students });
};

export const getStudentsByGrade = async (req: Request, res: Response) => {
    const { grade } = req.params;

    if (!grade) {
        throw new BadRequest("grade is required");
    }

    const students = await db
        .select({
            id: Student.id,
            avatar: Student.avatar,
            firstname: Student.firstname,
            lastname: Student.lastname,
            nickname: Student.nickname,
            email: Student.email,
            phone: Student.phone,
            category: Student.category,
            grade: {
                id: gradeTable.id,
                name: gradeTable.name,
                nameAr: gradeTable.nameAr,
            },
            parentphone: Student.parentphone
        })
        .from(Student)
        .leftJoin(gradeTable, eq(Student.grade, gradeTable.id))
        .where(eq(Student.grade, grade));

    SuccessResponse(res, { message: "get students by grade success", data: students });
};

export const selection = async (req: Request, res: Response) => {
    const { categoryId } = req.query;

    const categories = await db
        .select({
            id: category.id,
            name: category.name,
            description: category.description,
            image: category.image,
        })
        .from(category)
        .where(isNull(category.parentCategoryId));

    let grades: any[] = [];
    if (categoryId) {
        grades = await db
            .select({
                id: gradeTable.id,
                name: gradeTable.name,
                nameAr: gradeTable.nameAr,
            })
            .from(gradeTable)
            .where(eq(gradeTable.parentCategoryId, String(categoryId)));
    }

    SuccessResponse(res, { message: "get all categories and grades success", data: { categories, grades } });
};


// ===================== NEW APIs =====================

// 🔥 Open Account (Impersonation) - الدخول كـ Student
export const openStudentAccount = async (req: Request, res: Response) => {
    const { id } = req.params;
    const adminId = (req as any).user?.id;

    const [student] = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
            email: Student.email,
            nickname: Student.nickname,
        })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("student not found");
    }

    // إنشاء Token للـ Student
    const impersonationToken = jwt.sign(
        {
            id: student.id,
            email: student.email,
            name: `${student.firstname} ${student.lastname}`,
            nickname: student.nickname,
            role: "student",
            isImpersonation: true,
            impersonatedBy: adminId,
        },
        JWT_SECRET,
        { expiresIn: "2h" }
    );

    SuccessResponse(res, {
        message: "Account opened successfully",
        data: {
            token: impersonationToken,
            redirectUrl: `/student/dashboard`,
            student: {
                id: student.id,
                name: `${student.firstname} ${student.lastname}`,
                email: student.email
            }
        }
    });
};

// 🔥 Top Up Wallet - شحن المحفظة
export const topUpWallet = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { amount, operation } = req.body;
    const adminId = (req as any).user?.id;

    // Validate amount
    if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
        throw new BadRequest("Amount must be a positive number");
    }

    // Validate operation
    if (!operation || !['deposit', 'withdrawal'].includes(operation)) {
        throw new BadRequest("Operation must be 'deposit' or 'withdrawal'");
    }

    const numericAmount = Number(amount);

    // Check student exists
    const [student] = await db
        .select()
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    // Find or create wallet for this student
    let [studentWallet] = await db
        .select()
        .from(wallet)
        .where(eq(wallet.studentId, id));

    if (!studentWallet) {
        const newWalletId = uuidv4();
        await db.insert(wallet).values({
            id: newWalletId,
            studentId: id,
            balance: 0,
        });
        [studentWallet] = await db
            .select()
            .from(wallet)
            .where(eq(wallet.studentId, id));
    }

    // For withdrawal, ensure sufficient balance
    if (operation === 'withdrawal' && studentWallet.balance < numericAmount) {
        throw new BadRequest(
            `Insufficient balance. Current balance: ${studentWallet.balance}, requested withdrawal: ${numericAmount}`
        );
    }

    // Update wallet balance
    const newBalance = operation === 'deposit'
        ? studentWallet.balance + numericAmount
        : studentWallet.balance - numericAmount;

    await db
        .update(wallet)
        .set({ balance: newBalance })
        .where(eq(wallet.id, studentWallet.id));

    // Record the transaction
    await db.insert(walletTransaction).values({
        id: uuidv4(),
        walletId: studentWallet.id,
        amount: numericAmount,
        type: operation,
        source: 'Admin',
    });

    SuccessResponse(res, {
        message: operation === 'deposit'
            ? `Wallet topped up successfully`
            : `Wallet deducted successfully`,
        data: {
            studentId: id,
            operation,
            amount: numericAmount,
            previousBalance: studentWallet.balance,
            newBalance,
        }
    });
};

// 🔥 Payment History - سجل المدفوعات
export const getPaymentHistory = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { page = 1, limit = 20 } = req.query;

    const [student] = await db
        .select()
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("student not found");
    }

    // لو عندك جدول transactions
    /*
    const transactions = await db
        .select()
        .from(walletTransactions)
        .where(eq(walletTransactions.studentId, id))
        .orderBy(desc(walletTransactions.createdAt))
        .limit(Number(limit))
        .offset((Number(page) - 1) * Number(limit));
    */

    // مؤقتاً نرجع array فاضي
    const transactions: any[] = [];

    SuccessResponse(res, {
        message: "Payment history retrieved successfully",
        data: {
            studentId: id,
            studentName: `${student.firstname} ${student.lastname}`,
            transactions: transactions
        }
    });
};

// ===================== CONTENT & ENROLLMENT APIs =====================

export const getStudentContent = async (req: Request, res: Response) => {
    const { id } = req.params; // studentId

    // 1. جلب بيانات الطالب والـ CategoryId الخاص به لفلترة المحتوى
    const [student] = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
            categoryId: Student.category,
            gradeId: Student.grade
        })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    if (!student.categoryId || !student.gradeId) {
        return SuccessResponse(res, {
            message: "Student has no category assigned",
            data: { student, content: [] }
        });
    }

    // 2. إيجاد الفئات الفرعية التابعة للفئة الرئيسية للطالب
    const childCategories = await db
        .select({ id: category.id })
        .from(category)
        .where(
            or(
                eq(category.id, student.categoryId),
                eq(category.parentCategoryId, student.categoryId)
            )
        );

    if (childCategories.length === 0) {
        return SuccessResponse(res, {
            message: "Student has no category assigned",
            data: { student, content: [] }
        });
    }

    const childCategoryIds = childCategories.map((c) => c.id);

    // 3. جلب الكورسات التابعة لهذه الفئات وتتطابق مع السنة الدراسية (grade) للطالب
    const filteredCourses = await db
        .select({
            id: courses.id,
            name: courses.name,
            description: courses.description,
            image: courses.image,
            isHaveSemester: courses.isHaveSemester,
            categoryId: courses.categoryId,
            categoryName: category.name,
        })
        .from(courses)
        .leftJoin(category, eq(courses.categoryId, category.id))
        .leftJoin(gradeTable, eq(gradeTable.categoryId, category.id))
        .where(
            and(
                inArray(courses.categoryId, childCategoryIds),
                eq(gradeTable.id, student.gradeId)
            )
        );

    if (filteredCourses.length === 0) {
        return SuccessResponse(res, {
            message: "No courses found for this student's category",
            data: { student, content: [] }
        });
    }

    const courseIds = filteredCourses.map(c => c.id);

    // 4. جلب الشباتر التابعة لهذه الكورسات
    const filteredChapters = await db
        .select({
            id: chapters.id,
            name: chapters.name,
            description: chapters.description,
            image: chapters.image,
            courseId: chapters.courseId,
            order: chapters.order,
        })
        .from(chapters)
        .where(inArray(chapters.courseId, courseIds));

    // 5. جلب الدروس التابعة لهذه الكورسات
    const filteredLessons = await db
        .select({
            id: lessons.id,
            name: lessons.name,
            description: lessons.description,
            image: lessons.image,
            courseId: lessons.courseId,
            chapterId: lessons.chapterId,
            order: lessons.order,
        })
        .from(lessons)
        .where(inArray(lessons.courseId, courseIds));

    // 6. جلب اشتراكات الطالب الحالية (فقط الـ active أو pending لضمان الصلاحية)
    const existingEnrollments = await db
        .select({
            courseId: enrolledItems.courseId,
            chapterId: enrolledItems.chapterId,
            lessonId: enrolledItems.lessonId,
        })
        .from(enrolledItems)
        .where(
            and(
                eq(enrolledItems.studentId, id),
                eq(enrolledItems.status, "active")
            )
        );

    const enrolledCourseIds = new Set(existingEnrollments.filter(e => e.courseId && !e.chapterId && !e.lessonId).map(e => e.courseId));
    const enrolledChapterIds = new Set(existingEnrollments.filter(e => e.chapterId && !e.lessonId).map(e => e.chapterId));
    const enrolledLessonIds = new Set(existingEnrollments.map(e => e.lessonId).filter(Boolean));

    // each item's normal price (the default plan, else the cheapest) in EGP and USD — shown in Enrollment
    const allIds = [...courseIds, ...filteredChapters.map(c => c.id), ...filteredLessons.map(l => l.id)];
    const planRows = allIds.length ? await db
        .select({ targetId: prices.targetId, egp: prices.totalPriceEgp, usd: prices.totalPriceUsd, days: prices.durationDays, isDefault: prices.isDefault })
        .from(prices).where(inArray(prices.targetId, allIds)) : [];
    const priceOf = new Map<string, { egp: number; usd: number; days: number }>();
    for (const p of planRows) {
        const cur = { egp: Number(p.egp ?? 0), usd: Number(p.usd ?? 0), days: Number(p.days) || 0, isDefault: !!p.isDefault };
        const had = priceOf.get(p.targetId) as any;
        if (!had || (cur.isDefault && !had.isDefault) || (cur.isDefault === had.isDefault && cur.egp < had.egp)) priceOf.set(p.targetId, cur);
    }
    const price = (itemId: string) => {
        const p = priceOf.get(itemId) as any;
        return p ? { egp: p.egp, usd: p.usd, days: p.days } : null;
    };

    // 7. 🚀 بناء هيكل الشجرة الذكي (الوراثي للتأكد من الشراء)
    const contentTree = filteredCourses.map(course => {
        const isCourseEnrolled = enrolledCourseIds.has(course.id);

        return {
            ...course,
            isEnrolled: isCourseEnrolled,
            price: price(course.id),
            chapters: filteredChapters
                .filter(ch => ch.courseId === course.id)
                .sort((a, b) => a.order - b.order)
                .map(chapter => {
                    // الشابتر متاح لو الكورس نفسه مشترى OR الشابتر مشترى يدوياً
                    const isChapterEnrolled = isCourseEnrolled || enrolledChapterIds.has(chapter.id);

                    return {
                        ...chapter,
                        isEnrolled: isChapterEnrolled,
                        price: price(chapter.id),
                        lessons: filteredLessons
                            .filter(ls => ls.chapterId === chapter.id)
                            .sort((a, b) => a.order - b.order)
                            .map(lesson => {
                                // الدرس متاح لو الكورس مشترى OR الشابتر مشترى OR الدرس مشترى يدوياً
                                const isLessonEnrolled = isChapterEnrolled || enrolledLessonIds.has(lesson.id);

                                return {
                                    ...lesson,
                                    isEnrolled: isLessonEnrolled,
                                    price: price(lesson.id),
                                };
                            })
                    };
                })
        };
    });

    return SuccessResponse(res, {
        message: "Student content filtered successfully",
        data: {
            student: {
                id: student.id,
                name: `${student.firstname} ${student.lastname}`,
            },
            content: contentTree,
            egpPerUsd: await egpPerUsd(),
        }
    });
};

export const attendItems = async (req: Request, res: Response) => {
    const { id } = req.params; // studentId
    const { courses: courseItems = [], chapters: chapterItems = [], lessons: lessonItems = [] } = req.body;

    // 1. التحقق من أن هناك على الأقل عنصر واحد للإشتراك
    if (courseItems.length === 0 && chapterItems.length === 0 && lessonItems.length === 0) {
        throw new BadRequest("At least one item (course, chapter, or lesson) must be provided");
    }

    // 2. التحقق من وجود الطالب في قاعدة البيانات
    const [student] = await db
        .select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    // 3. جلب كل الاشتراكات الحالية للطالب (منع التكرار والـ Over-Enrollment)
    const existingEnrollments = await db
        .select()
        .from(enrolledItems)
        .where(eq(enrolledItems.studentId, id));

    // Rows for exactly this course / chapter / lesson (not the inherited ones).
    const isCourseRow = (e: any, cId: string) => e.courseId === cId && !e.chapterId && !e.lessonId;
    const isChapterRow = (e: any, chId: string) => e.chapterId === chId && !e.lessonId;
    const isLessonRow = (e: any, lId: string) => e.lessonId === lId;

    // ── Switch OFF (action "unenroll"): remove the student's access to exactly these items.
    //    Admin-granted rows (no payment) are deleted; paid rows are ended (expired now) so the purchase trail stays.
    if (req.body.action === "unenroll") {
        const targets = existingEnrollments.filter((e) =>
            e.status === "active" && (
                courseItems.some((i: any) => isCourseRow(e, i.id))
                || chapterItems.some((i: any) => isChapterRow(e, i.id))
                || lessonItems.some((i: any) => isLessonRow(e, i.id))));
        if (targets.length === 0) {
            return SuccessResponse(res, { message: "Nothing to remove — the student isn't enrolled in this item directly", data: { removed: 0 } });
        }
        const toDelete = targets.filter((e) => !e.paymentId).map((e) => e.id);
        const toEnd = targets.filter((e) => e.paymentId).map((e) => e.id);
        await db.transaction(async (tx) => {
            if (toDelete.length) await tx.delete(enrolledItems).where(inArray(enrolledItems.id, toDelete));
            if (toEnd.length) await tx.update(enrolledItems).set({ status: "expired", expiresAt: new Date() }).where(inArray(enrolledItems.id, toEnd));
        });
        return SuccessResponse(res, {
            message: "Enrollment removed",
            data: { student: { id: student.id, name: `${student.firstname} ${student.lastname}` }, removed: targets.length },
        });
    }

    // Only active rows count as "already enrolled"; an expired/pending row for the same item is re-activated below.
    const activeEnrollments = existingEnrollments.filter((e) => e.status === "active");
    const hasCourse = (cId: string) => activeEnrollments.some(e => isCourseRow(e, cId));
    const hasChapter = (chId: string) => activeEnrollments.some(e => isChapterRow(e, chId));
    const hasLesson = (lId: string) => activeEnrollments.some(e => isLessonRow(e, lId));
    const inactiveRowFor = (type: "course" | "chapter" | "lesson", itemId: string) => existingEnrollments.find((e) =>
        e.status !== "active" && (type === "course" ? isCourseRow(e, itemId) : type === "chapter" ? isChapterRow(e, itemId) : isLessonRow(e, itemId)));

    // 🚀 جلب خطط الأسعار لحساب تاريخ الصلاحية (expiresAt)
    const explicitPriceIds = [
        ...courseItems.map((i: any) => i.priceId),
        ...chapterItems.map((i: any) => i.priceId),
        ...lessonItems.map((i: any) => i.priceId),
    ].filter(Boolean);

    const courseIdsWithNullPrice = courseItems.filter((i: any) => !i.priceId).map((i: any) => i.id);
    const chapterIdsWithNullPrice = chapterItems.filter((i: any) => !i.priceId).map((i: any) => i.id);
    const lessonIdsWithNullPrice = lessonItems.filter((i: any) => !i.priceId).map((i: any) => i.id);

    const pricePlans: any[] = [];

    if (explicitPriceIds.length > 0) {
        const found = await db.select().from(prices).where(inArray(prices.id, explicitPriceIds));
        pricePlans.push(...found);
    }
    if (courseIdsWithNullPrice.length > 0) {
        const found = await db.select().from(prices).where(
            and(
                eq(prices.targetType, "course"),
                eq(prices.isDefault, true),
                inArray(prices.targetId, courseIdsWithNullPrice)
            )
        );
        pricePlans.push(...found);
    }
    if (chapterIdsWithNullPrice.length > 0) {
        const found = await db.select().from(prices).where(
            and(
                eq(prices.targetType, "chapter"),
                eq(prices.isDefault, true),
                inArray(prices.targetId, chapterIdsWithNullPrice)
            )
        );
        pricePlans.push(...found);
    }
    if (lessonIdsWithNullPrice.length > 0) {
        const found = await db.select().from(prices).where(
            and(
                eq(prices.targetType, "lesson"),
                eq(prices.isDefault, true),
                inArray(prices.targetId, lessonIdsWithNullPrice)
            )
        );
        pricePlans.push(...found);
    }

    const globalExtraDays = Number(req.body.extraDays) || 0;

    // دالة مساعدة لحساب الصلاحية والـ priceId
    const getEnrollmentMeta = (itemId: string, itemType: "course" | "chapter" | "lesson", explicitPriceId?: string, itemExtraDays?: number) => {
        let plan: any = null;
        if (explicitPriceId) {
            plan = pricePlans.find(p => p.id === explicitPriceId);
        } else {
            plan = pricePlans.find(p => p.targetId === itemId && p.targetType === itemType && p.isDefault === true);
        }

        const totalExtra = (Number(itemExtraDays) || 0) + globalExtraDays;

        if (plan) {
            const planDays = Math.floor(Number(plan.durationDays) || 0);
            const totalDays = planDays + totalExtra;
            const d = new Date();
            d.setDate(d.getDate() + totalDays);
            return {
                priceId: plan.id,
                expiresAt: d,
            };
        } else if (totalExtra > 0) {
            const d = new Date();
            d.setDate(d.getDate() + totalExtra);
            return {
                priceId: null,
                expiresAt: d,
            };
        }

        return {
            priceId: null,
            expiresAt: null,
        };
    };

    const enrollmentValues: any[] = [];

    // 4. معالجة الكورسات (Courses)
    if (courseItems.length > 0) {
        const foundCourses = await db.select({ id: courses.id }).from(courses)
            .where(inArray(courses.id, courseItems.map((i: any) => i.id)));

        if (foundCourses.length !== courseItems.length) {
            throw new BadRequest("One or more course IDs are invalid");
        }

        for (const item of courseItems) {
            if (hasCourse(item.id)) continue; // تخطي لو مشترك بالفعل في الكورس
            
            const meta = getEnrollmentMeta(item.id, "course", item.priceId, item.extraDays);
            
            enrollmentValues.push({
                id: uuidv4(),
                studentId: id,
                courseId: item.id,
                chapterId: null,
                lessonId: null,
                priceId: meta.priceId,
                expiresAt: meta.expiresAt,
                status: "active"
            });
        }
    }

    // 5. معالجة الشباتر (Chapters)
    if (chapterItems.length > 0) {
        const foundChapters = await db.select({ id: chapters.id, courseId: chapters.courseId }).from(chapters)
            .where(inArray(chapters.id, chapterItems.map((i: any) => i.id)));

        if (foundChapters.length !== chapterItems.length) {
            throw new BadRequest("One or more chapter IDs are invalid");
        }

        for (const item of chapterItems) {
            const chData = foundChapters.find(c => c.id === item.id);
            if (!chData) continue;

            // الحماية: لو الطالب مشترك في الكورس الأب بالكامل أو في الشابتر نفسه ⬅️ تخطي
            if (hasCourse(chData.courseId) || hasChapter(item.id)) continue;

            const meta = getEnrollmentMeta(item.id, "chapter", item.priceId, item.extraDays);

            enrollmentValues.push({
                id: uuidv4(),
                studentId: id,
                courseId: null, // يترك null لتمييز أنه اشتراك شابتر مستقل
                chapterId: item.id,
                lessonId: null,
                priceId: meta.priceId,
                expiresAt: meta.expiresAt,
                status: "active"
            });
        }
    }

    // 6. معالجة الدروس (Lessons)
    if (lessonItems.length > 0) {
        const foundLessons = await db.select({ id: lessons.id, chapterId: lessons.chapterId, courseId: lessons.courseId }).from(lessons)
            .where(inArray(lessons.id, lessonItems.map((i: any) => i.id)));

        if (foundLessons.length !== lessonItems.length) {
            throw new BadRequest("One or more lesson IDs are invalid");
        }

        for (const item of lessonItems) {
            const lsData = foundLessons.find(l => l.id === item.id);
            if (!lsData) continue;

            // الحماية: لو مشترك في الكورس الأب أو الشابتر الأب أو الدرس نفسه ⬅️ تخطي
            if (hasCourse(lsData.courseId) || hasChapter(lsData.chapterId) || hasLesson(item.id)) continue;

            const meta = getEnrollmentMeta(item.id, "lesson", item.priceId, item.extraDays);

            enrollmentValues.push({
                id: uuidv4(),
                studentId: id,
                courseId: null,
                chapterId: null,
                lessonId: item.id,
                priceId: meta.priceId,
                expiresAt: meta.expiresAt,
                status: "active"
            });
        }
    }

    // An expired/pending row for the same item is re-activated instead of adding a second row.
    const reactivate: { id: string; priceId: any; expiresAt: any }[] = [];
    for (let i = enrollmentValues.length - 1; i >= 0; i--) {
        const v = enrollmentValues[i];
        const type = v.lessonId ? "lesson" : v.chapterId ? "chapter" : "course";
        const old = inactiveRowFor(type, v.lessonId || v.chapterId || v.courseId);
        if (old) {
            reactivate.push({ id: old.id, priceId: v.priceId, expiresAt: v.expiresAt });
            enrollmentValues.splice(i, 1);
        }
    }
    if (reactivate.length) {
        await db.transaction(async (tx) => {
            for (const r of reactivate) {
                await tx.update(enrolledItems).set({ status: "active", priceId: r.priceId, expiresAt: r.expiresAt }).where(eq(enrolledItems.id, r.id));
            }
        });
    }

    // 7. تنفيذ عملية الحفظ في الداتابيز
    if (enrollmentValues.length === 0) {
        if (reactivate.length) {
            return SuccessResponse(res, {
                message: "Student enrolled successfully",
                data: { student: { id: student.id, name: `${student.firstname} ${student.lastname}` }, enrolledCount: reactivate.length },
            });
        }
        return SuccessResponse(res, {
            message: "No new items to enroll (All selected items are already inherited or enrolled)",
            data: { enrolled: 0 }
        });
    }

    await db.transaction(async (tx) => {
        await tx.insert(enrolledItems).values(enrollmentValues);
    });

    SuccessResponse(res, {
        message: "Student enrolled successfully",
        data: {
            student: { id: student.id, name: `${student.firstname} ${student.lastname}` },
            enrolledCount: enrollmentValues.length,
        }
    });
};

// ===================== ADMIN STUDENT PACKAGES APIs =====================
export const getStudentPackages = async (req: Request, res: Response) => {
    const { id } = req.params; // studentId

    // 1. جلب بيانات الطالب، والـ CategoryId، والـ Balances الحالية
    const [student] = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
            categoryId: Student.category, // الفلترة على أساس السنة الدراسية للطالب
            livebalance: Student.livebalance,
            exambalance: Student.exambalance,
            questionbalance: Student.questionbalance,
        })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    // 2. 🚀 جلب طرق الدفع اليدوية/المفعلة للأدمن (مثل الكاش، فودافون كاش، يدوي... إلخ)
    // ملحوظة: إذا كان الحقل في الداتابيز عندك اسمه type قومي بالفلترة عليه، هنا بحثت بالاسم والـ isActive كأمان
    const activeManualMethods = await db
        .select({
            id: paymentMethod.id,
            name: paymentMethod.name,
            // type: paymentMethod.type // يمكنك تفعيله لو الحقل متوفر في الموديل عندك
        })
        .from(paymentMethod)
        .where(
            and(
                eq(paymentMethod.isActive, true),
                or(
                    like(paymentMethod.name, "%Cash%"),
                    like(paymentMethod.name, "%Manual%"),
                    like(paymentMethod.name, "%Admin%"),
                    // eq(paymentMethod.type, "manual") // 👈 لو عندك حقل النوع صريح فك التشفير عن السطر ده
                )
            )
        );

    // حماية: إذا لم يكن الطالب مسجلاً في أي كاتيغوري، نرجع باقات فارغة مع طرق الدفع فوراً
    if (!student.categoryId) {
        return SuccessResponse(res, {
            message: "Student has no category assigned",
            data: {
                student: {
                    id: student.id,
                    name: `${student.firstname} ${student.lastname}`,
                    balances: { live: student.livebalance, exam: student.exambalance, question: student.questionbalance }
                },
                manualPaymentMethods: activeManualMethods, // إرسال الطرق حتى لو مفيش باقات
                packages: []
            }
        });
    }

    // 3. The packages of the student's category — and of every sub-category under it: a student is given a MAIN
    //    category (e.g. "International Learning"), while packages are saved with their course's sub-category
    //    (e.g. "IGCSE"), so an exact match showed no package at all.
    const allCats = await db.select({ id: category.id, parent: category.parentCategoryId }).from(category);
    const catIds = new Set<string>([student.categoryId]);
    for (let grew = true; grew;) {
        grew = false;
        for (const c of allCats) if (c.parent && catIds.has(c.parent) && !catIds.has(c.id)) { catIds.add(c.id); grew = true; }
    }
    const filteredPackages = await db
        .select({
            id: packages.id,
            name: packages.name,
            type: packages.type,
            categoryId: packages.categoryId,
            courseId: packages.courseId,
            courseName: courses.name, // the course the package belongs to (shown under the package name)
            categoryName: category.name,
            number: packages.number,
            price: packages.price,
            priceUsd: packages.priceUsd,
            duration: packages.duration,
        })
        .from(packages)
        .leftJoin(courses, eq(courses.id, packages.courseId))
        .leftJoin(category, eq(category.id, packages.categoryId))
        .where(inArray(packages.categoryId, [...catIds]));

    // 4. جلب المشتريات التاريخية للباقات لهذا الطالب تحديداً
    const purchases = await db
        .select({
            id: payment.id,
            packageId: payment.packageId,
            amount: payment.amount,
            status: payment.status,
            createdAt: payment.createdAt,
        })
        .from(payment)
        .where(
            and(
                eq(payment.studentId, id),
                eq(payment.purpose, "purchase"),
                isNotNull(payment.packageId)
            )
        );

    // 5. دمج المشتريات والـ Counters داخل الباقات المفلترة
    const packagesWithPurchases = filteredPackages.map(pkg => {
        const pkgPurchases = purchases.filter(p => p.packageId === pkg.id);
        return {
            ...pkg,
            purchaseCount: pkgPurchases.length,
            purchases: pkgPurchases,
            isPurchasedBefore: pkgPurchases.some(p => p.status === "completed"),
        };
    });

    SuccessResponse(res, {
        message: "Student packages, balances, and manual payment methods retrieved successfully",
        data: {
            student: {
                id: student.id,
                name: `${student.firstname} ${student.lastname}`,
                balances: {
                    live: student.livebalance,
                    exam: student.exambalance,
                    question: student.questionbalance,
                }
            },
            manualPaymentMethods: activeManualMethods, // 🚀 مصفوفة طرق الدفع اليدوية الجاهزة للـ Dropdown
            packages: packagesWithPurchases,
            egpPerUsd: await egpPerUsd(), // to show "≈ N EGP" under a USD price
        }
    });
};

export const purchasePackageForStudent = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { packageId, paymentMethodId } = req.body;
    // optional: the admin's own price (any amount, 0 allowed) and a note — without it, the package's price
    const custom = req.body?.amount !== undefined && req.body?.amount !== null && req.body?.amount !== "";
    const customAmount = custom ? Number(req.body.amount) : NaN;
    if (custom && (!Number.isFinite(customAmount) || customAmount < 0 || customAmount > 10_000_000)) {
        throw new BadRequest("Write the price (0 or more)");
    }
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 120) : "";

    if (!packageId) {
        throw new BadRequest("packageId is required");
    }
    if (!paymentMethodId) {
        throw new BadRequest("paymentMethodId is required");
    }

    const [student] = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
            parentphone: Student.parentphone,
        })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    const [pkg] = await db
        .select({
            id: packages.id,
            name: packages.name,
            type: packages.type,
            price: packages.price,
            priceUsd: packages.priceUsd,
            number: packages.number,
        })
        .from(packages)
        .where(eq(packages.id, packageId));

    if (!pkg) {
        throw new NotFound("Package not found");
    }

    const [method] = await db
        .select({ id: paymentMethod.id })
        .from(paymentMethod)
        .where(and(eq(paymentMethod.id, paymentMethodId), eq(paymentMethod.isActive, true)));

    if (!method) {
        throw new NotFound("The selected payment method is invalid or inactive");
    }

    let parentId = null;
    if (student.parentphone) {
        const [parent] = await db
            .select({ id: parents.id })
            .from(parents)
            .where(samePhone(parents.phoneNumber, student.parentphone))
            .limit(1);
        if (parent) {
            parentId = parent.id;
        }
    }

    const paymentId = uuidv4();
    // currency "USD": the amount is in dollars (the package's USD price when none is typed); amount stays EGP
    const usd = String(req.body?.currency || "").toUpperCase() === "USD";
    const normal = Number((usd ? pkg.priceUsd : pkg.price) ?? 0);
    const amount = custom ? customAmount : normal;
    const money = await saleMoney(amount, usd ? "USD" : "EGP");
    const admin = String((req as any).user?.name || "admin");
    const reason = (custom || note || usd
        ? `Sold by admin ${admin}: package "${pkg.name}" for ${money.label}${amount !== normal ? ` (normal ${usd ? `$${normal}` : `${normal} EGP`})` : ""}${note ? ` — ${note}` : ""}`
        : "Purchased and activated by Admin directly").slice(0, 255);

    await db.transaction(async (tx) => {
        await tx.insert(payment).values({
            id: paymentId,
            studentId: id,
            parentId,
            purpose: "purchase",
            paymentMethodId: paymentMethodId,
            amount: money.egp,
            currency: money.currency,
            currencyAmount: String(money.currencyAmount),
            source: "student",
            packageId: pkg.id,
            status: "completed",
            reason,
        });

        const amountToAdd = pkg.number;
        switch (pkg.type) {
            case "live":
                await tx.update(Student)
                    .set({ livebalance: sql`${Student.livebalance} + ${amountToAdd}` })
                    .where(eq(Student.id, id));
                break;
            case "exam":
                await tx.update(Student)
                    .set({ exambalance: sql`${Student.exambalance} + ${amountToAdd}` })
                    .where(eq(Student.id, id));
                break;
            case "question":
                await tx.update(Student)
                    .set({ questionbalance: sql`${Student.questionbalance} + ${amountToAdd}` })
                    .where(eq(Student.id, id));
                break;
            default:
                throw new BadRequest("Invalid package type structure detected");
        }
    });

    const [updatedStudent] = await db
        .select({
            livebalance: Student.livebalance,
            exambalance: Student.exambalance,
            questionbalance: Student.questionbalance,
        })
        .from(Student)
        .where(eq(Student.id, id));

    SuccessResponse(res, {
        message: "Package purchased and balance added successfully by Admin",
        data: {
            student: {
                id: student.id,
                name: `${student.firstname} ${student.lastname}`,
            },
            package: {
                id: pkg.id,
                name: pkg.name,
                type: pkg.type,
                addedAmount: pkg.number,
            },
            balances: {
                live: updatedStudent?.livebalance,
                exam: updatedStudent?.exambalance,
                question: updatedStudent?.questionbalance,
            }
        }
    });
};

// ===================== LESSON DURATION INCREASE API =====================

export const increaseLessonsDuration = async (req: Request, res: Response) => {
    const { id } = req.params; // studentId
    const { lessonIds, days } = req.body;

    if (!Array.isArray(lessonIds) || lessonIds.length === 0) {
        throw new BadRequest("lessonIds must be a non-empty array");
    }
    if (!days || Number(days) <= 0) {
        throw new BadRequest("days must be a positive number");
    }

    // 1. Verify student exists
    const [student] = await db
        .select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname })
        .from(Student)
        .where(eq(Student.id, id));

    if (!student) {
        throw new NotFound("Student not found");
    }

    // 2. Verify all lesson IDs exist
    const foundLessons = await db
        .select({ id: lessons.id, chapterId: lessons.chapterId, courseId: lessons.courseId })
        .from(lessons)
        .where(inArray(lessons.id, lessonIds));

    if (foundLessons.length !== lessonIds.length) {
        const foundIds = foundLessons.map(l => l.id);
        const invalidIds = lessonIds.filter((lid: string) => !foundIds.includes(lid));
        throw new BadRequest(`The following lesson IDs are invalid: ${invalidIds.join(", ")}`);
    }

    const daysToAdd = Number(days);
    const now = new Date();

    // 3. Fetch existing enrollments for these lessons
    const existingEnrollments = await db
        .select()
        .from(enrolledItems)
        .where(
            and(
                eq(enrolledItems.studentId, id),
                inArray(enrolledItems.lessonId, lessonIds)
            )
        );

    const enrollmentByLessonId = new Map<string, any>(
        existingEnrollments.map(e => [e.lessonId!, e])
    );

    const updatedLessons: string[] = [];
    const newlyEnrolledLessons: string[] = [];

    await db.transaction(async (tx) => {
        for (const lesson of foundLessons) {
            const existing = enrollmentByLessonId.get(lesson.id);

            if (existing) {
                // Extend existing enrollment:
                // If still active (future expiry or no expiry), extend from current expiresAt
                // If expired, extend from now
                let baseDate: Date;
                if (existing.expiresAt && existing.expiresAt > now) {
                    baseDate = new Date(existing.expiresAt);
                } else {
                    baseDate = new Date(now);
                }
                baseDate.setDate(baseDate.getDate() + daysToAdd);

                await tx
                    .update(enrolledItems)
                    .set({ expiresAt: baseDate, status: "active" })
                    .where(eq(enrolledItems.id, existing.id));

                updatedLessons.push(lesson.id);
            } else {
                // Create new enrollment for this lesson
                const expiresAt = new Date(now);
                expiresAt.setDate(expiresAt.getDate() + daysToAdd);

                await tx.insert(enrolledItems).values({
                    id: uuidv4(),
                    studentId: id,
                    courseId: null,
                    chapterId: null,
                    lessonId: lesson.id,
                    priceId: null,
                    expiresAt,
                    status: "active",
                });

                newlyEnrolledLessons.push(lesson.id);
            }
        }
    });

    return SuccessResponse(res, {
        message: "Lesson duration increased successfully",
        data: {
            student: { id: student.id, name: `${student.firstname} ${student.lastname}` },
            daysAdded: daysToAdd,
            updatedEnrollments: updatedLessons.length,
            newEnrollments: newlyEnrolledLessons.length,
            updatedLessonIds: updatedLessons,
            newlyEnrolledLessonIds: newlyEnrolledLessons,
        }
    });
};