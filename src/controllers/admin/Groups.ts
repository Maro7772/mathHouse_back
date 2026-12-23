// controllers/groups.controller.ts
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { db } from "../../models/connection";
import { groups, groupStudents } from "../../models/schema/admin/Groups";
import { Student } from "../../models/schema/admin/Student";
import { teachers } from "../../models/schema/admin/teacher";
import { eq, like, or, sql, inArray } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors";
import { phoneForms } from "../../utils/phone";

// ===================== SELECT APIs للـ Dropdowns =====================

// جلب Students و Teachers للـ Select dropdowns
export const selectOptions = async (req: Request, res: Response) => {
    const [students, teachersList] = await Promise.all([
        db.select({
            id: Student.id,
            name: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`,
            nickname: Student.nickname,
        }).from(Student),
        db.select({
            id: teachers.id,
            name: teachers.name,
        }).from(teachers),
    ]);

    SuccessResponse(res, {
        students: students.map(s => ({
            value: s.id,
            label: s.name,
            nickname: s.nickname
        })),
        teachers: teachersList.map(t => ({
            value: t.id,
            label: t.name
        })),
    });
};

// ===================== SEARCH API =====================

// البحث في الـ Students
export const searchStudents = async (req: Request, res: Response) => {
    const { q = "", page = 1, limit = 20 } = req.query;

    // ?ids=a,b,c → just those students (pickers use it to show the names of students already selected)
    if (typeof req.query.ids === "string" && req.query.ids.trim()) {
        const ids = [...new Set(req.query.ids.split(",").map((x) => x.trim()).filter(Boolean))].slice(0, 200);
        const picked = ids.length ? await db
            .select({ id: Student.id, firstname: Student.firstname, lastname: Student.lastname, nickname: Student.nickname, email: Student.email, liveBalance: Student.livebalance })
            .from(Student)
            .where(inArray(Student.id, ids)) : [];
        return SuccessResponse(res, {
            data: picked.map((s) => ({ value: s.id, label: `${s.firstname} ${s.lastname}`, nickname: s.nickname, email: s.email, liveBalance: Number(s.liveBalance ?? 0) })),
            pagination: { total: picked.length, page: 1, limit: picked.length, totalPages: 1 },
        });
    }
    const searchTerm = `%${q}%`;
    const offset = (Number(page) - 1) * Number(limit);
    // a phone in any format: "01012345678", "+20 101 234 5678", "0512345678" all find "+201012345678" / "+966512345678"
    // (digits only, without the leading 0, compared with the saved phone's digits)
    // every way the typed number can be saved (utils/phone): "+20…" also finds "010…", and "010…" finds "+20…"
    const bare = (v: string) => v.replace(/\D/g, "").replace(/^0+/, "");
    const digits = [...new Set([bare(String(q)), ...phoneForms(String(q)).map(bare)])].filter((d) => d.length >= 4);
    const match = or(
        like(Student.firstname, searchTerm),
        like(Student.lastname, searchTerm),
        like(Student.nickname, searchTerm),
        like(Student.email, searchTerm),
        like(Student.phone, searchTerm),
        ...digits.map((d) => sql`REGEXP_REPLACE(${Student.phone}, '[^0-9]', '') LIKE ${`%${d}%`}`),
    );

    const students = await db
        .select({
            id: Student.id,
            firstname: Student.firstname,
            lastname: Student.lastname,
            nickname: Student.nickname,
            email: Student.email,
            phone: Student.phone,
            liveBalance: Student.livebalance, // live sessions left — shown when picking students for a session
        })
        .from(Student)
        .where(
match
        )
        .limit(Number(limit))
        .offset(offset);

    // Get total count for pagination metadata
    const [{ total }] = await db
        .select({ total: sql<number>`count(*)` })
        .from(Student)
        .where(
match
        );

    SuccessResponse(res, {
        data: students.map(s => ({
            value: s.id,
            label: `${s.firstname} ${s.lastname}`,
            nickname: s.nickname,
            email: s.email,
            phone: s.phone,
            liveBalance: Number(s.liveBalance ?? 0),
        })),
        pagination: {
            total: Number(total),
            page: Number(page),
            limit: Number(limit),
            totalPages: Math.ceil(Number(total) / Number(limit))
        }
    });

};

// ===================== GROUPS CRUD =====================

// إنشاء Group جديد
export const createGroup = async (req: Request, res: Response) => {
    const { name, studentIds, isActive = true } = req.body;

    // Validation
    if (!name) {
        throw new BadRequest("name is required");
    }

    const groupId = randomUUID();

    // إنشاء الـ Group
    await db.insert(groups).values({
        id: groupId,
        name,
        isActive
    });

    // إضافة الـ Students للـ Group
    if (studentIds && studentIds.length > 0) {
        const groupStudentRecords = studentIds.map((studentId: string) => ({
            groupId: groupId,
            studentId
        }));

        await db.insert(groupStudents).values(groupStudentRecords);
    }

    SuccessResponse(res, { id: groupId }, 201);

};

// جلب كل الـ Groups
export const getAllGroups = async (req: Request, res: Response) => {
    const { page = 1, limit = 10 } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    const groupsList = await db
        .select({
            id: groups.id,
            name: groups.name,
            isActive: groups.isActive,
            createdAt: groups.createdAt,
        })
        .from(groups)
        .limit(Number(limit))
        .offset(offset);

    // جلب الـ Students لكل Group ومراعاة نوع الـ days
    const groupsWithStudents = await Promise.all(
        groupsList.map(async (group) => {
            const students = await db
                .select({
                    id: Student.id,
                    name: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`,
                })
                .from(groupStudents)
                .innerJoin(Student, eq(groupStudents.studentId, Student.id))
                .where(eq(groupStudents.groupId, group.id));

            return {
                ...group,
                students
            };
        })
    );

    SuccessResponse(res, groupsWithStudents);

};

// جلب Group واحد بالـ ID
export const getGroupById = async (req: Request, res: Response) => {
    const { id } = req.params;

    const [group] = await db
        .select({
            id: groups.id,
            name: groups.name,
            isActive: groups.isActive,
        })
        .from(groups)
        .where(eq(groups.id, id));

    if (!group) {
        throw new NotFound("Group not found");
    }

    // جلب الـ Students
    const students = await db
        .select({
            id: Student.id,
            name: sql<string>`CONCAT(${Student.firstname}, ' ', ${Student.lastname})`,
            nickname: Student.nickname,
        })
        .from(groupStudents)
        .innerJoin(Student, eq(groupStudents.studentId, Student.id))
        .where(eq(groupStudents.groupId, id));

    SuccessResponse(res, {
        ...group,
        students
    });

};

// تحديث Group
export const updateGroup = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, studentIds, isActive } = req.body;

    // تحديث الـ Group
    await db.update(groups)
        .set({
            name,
            isActive,
            updatedAt: new Date()
        })
        .where(eq(groups.id, id));

    // تحديث الـ Students إذا تم إرسالهم
    if (studentIds !== undefined) {
        // حذف الـ Students القديمين
        await db.delete(groupStudents).where(eq(groupStudents.groupId, id));

        // إضافة الـ Students الجدد
        if (studentIds.length > 0) {
            const groupStudentRecords = studentIds.map((studentId: string) => ({
                groupId: id,
                studentId
            }));

            await db.insert(groupStudents).values(groupStudentRecords);
        }
    }

    SuccessResponse(res, { message: "Group updated successfully" });

};

// حذف Group
export const deleteGroup = async (req: Request, res: Response) => {
    const { id } = req.params;

    // حذف الـ Students من الـ Group أولاً
    await db.delete(groupStudents).where(eq(groupStudents.groupId, id));

    // حذف الـ Group
    await db.delete(groups).where(eq(groups.id, id));

    SuccessResponse(res, { message: "Group deleted successfully" });

};