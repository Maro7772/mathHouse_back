// controllers/parent/portal.ts
// The MathsHouse parent portal: a parent signs in (email or phone + the password the admin gave them) and follows
// every child linked to them. A child is linked by the parent's phone number (student.parent_phone, any format).
// Most child data comes from the student endpoints themselves (routes/parent/index.ts runs them as the child),
// so a parent sees exactly what the child sees. This file has what is parent-only.
import { Request, Response } from "express";
import { compare, hash } from "bcrypt";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    parents, Student, category, grade as gradeTable, admins, teachers, sessions,
    teacherStudentRatings, notifications, notificationParents, wallet,
} from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound, UnauthorizedError } from "../../Errors";
import { generateToken } from "../../utils/auth";
import { samePhone, phoneForms } from "../../utils/phone";
import { forgetPasswordStamp } from "../../utils/passwordStamp";
import { cairoNow } from "../../utils/cairoTime";

const parentIdOf = (req: Request): string => {
    if (!req.user?.id || req.user.role !== "parent") throw new UnauthorizedError("Not authenticated");
    return req.user.id;
};

const loadParent = async (id: string) => {
    const [p] = await db.select().from(parents).where(eq(parents.id, id)).limit(1);
    if (!p || p.status !== "active") throw new UnauthorizedError("This account is no longer active — please contact MathsHouse");
    return p;
};

/** The parent's children (students whose parent phone is the parent's number, in any format). */
export const childrenOf = async (parentPhone: string) => {
    if (!parentPhone || !phoneForms(parentPhone).length) return [];
    return db.select({
        id: Student.id,
        firstname: Student.firstname,
        lastname: Student.lastname,
        nickname: Student.nickname,
        email: Student.email,
        phone: Student.phone,
        avatar: Student.avatar,
        liveBalance: Student.livebalance,
        examBalance: Student.exambalance,
        categoryName: category.name,
        gradeName: gradeTable.name,
        walletBalance: wallet.balance,
        assistantName: admins.name,
        assistantPhone: admins.phoneNumber,
        assistantEmail: admins.email,
    })
        .from(Student)
        .leftJoin(category, eq(Student.category, category.id))
        .leftJoin(gradeTable, eq(Student.grade, gradeTable.id))
        .leftJoin(wallet, eq(wallet.studentId, Student.id))
        .leftJoin(admins, eq(admins.id, Student.assistantId))
        .where(samePhone(Student.parentphone, parentPhone))
        .orderBy(Student.firstname);
};

const publicParent = (p: typeof parents.$inferSelect) => ({ id: p.id, name: p.name, email: p.email, phoneNumber: p.phoneNumber });

// ── Sign in ───────────────────────────────────────────────────────────────────

/** POST /api/parent/auth/login  { identifier: email or phone, password } */
export const parentLogin = async (req: Request, res: Response) => {
    const identifier = String(req.body?.identifier ?? req.body?.email ?? "").trim();
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!identifier || !password) throw new BadRequest("Enter your email or phone and your password");

    const byEmail = identifier.includes("@");
    const rows = byEmail
        ? await db.select().from(parents).where(sql`LOWER(${parents.email}) = ${identifier.toLowerCase()}`).limit(2)
        : await db.select().from(parents).where(samePhone(parents.phoneNumber, identifier)).limit(2);
    // the same phone on two accounts: ask for the email instead of guessing
    if (rows.length > 1 && !byEmail) throw new BadRequest("More than one account uses this phone — sign in with your email");
    const parent = rows[0];
    if (!parent || !(await compare(password, parent.password))) throw new BadRequest("Wrong email/phone or password");
    if (parent.status !== "active") throw new BadRequest("This account is not active — please contact MathsHouse");

    const token = generateToken({ id: parent.id, name: parent.name, email: parent.email, role: "parent", passwordHash: parent.password });
    const children = await childrenOf(parent.phoneNumber);
    return SuccessResponse(res, { message: "Welcome back", token, parent: publicParent(parent), childrenCount: children.length });
};

// ── Me & children ─────────────────────────────────────────────────────────────

/** GET /api/parent/me — the parent and their children with a short summary each */
export const getMe = async (req: Request, res: Response) => {
    const parent = await loadParent(parentIdOf(req));
    const kids = await childrenOf(parent.phoneNumber);
    const ids = kids.map(k => k.id);

    // per child: next session, attendance (last 60 days), last teacher feedback
    const nextRows: any[] = ids.length ? ((await db.execute(sql`
        SELECT x.student_id AS studentId, s.id, s.name, DATE_FORMAT(COALESCE(s.session_date, s.start_date), '%Y-%m-%d') AS date,
               TIME_FORMAT(s.time_from, '%H:%i') AS timeFrom, TIME_FORMAT(s.time_to, '%H:%i') AS timeTo, t.name AS teacherName
        FROM (
            SELECT su.student_id, su.session_id FROM session_users su WHERE su.student_id IN (${sql.join(ids.map(i => sql`${i}`), sql`, `)})
            UNION
            SELECT gs.student_id, sg.session_id FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id
            WHERE gs.student_id IN (${sql.join(ids.map(i => sql`${i}`), sql`, `)})
        ) x
        JOIN sessions s ON s.id = x.session_id
        LEFT JOIN teachers t ON t.id = s.teacher_id
        WHERE s.status <> 'cancelled'
          AND CONCAT(DATE_FORMAT(COALESCE(s.session_date, s.start_date), '%Y-%m-%d'), ' ', TIME_FORMAT(s.time_to, '%H:%i:%s'))
              >= ${cairoNow().stamp}
          AND NOT EXISTS (SELECT 1 FROM student_cancel_requests c WHERE c.session_id = s.id AND c.student_id = x.student_id AND c.status = 'accepted')
        ORDER BY COALESCE(s.session_date, s.start_date), s.time_from`)) as any)[0] ?? [] : [];

    const attRows: any[] = ids.length ? ((await db.execute(sql`
        SELECT a.student_id AS studentId, SUM(a.status = 'present') AS present, SUM(a.status = 'absent') AS absent
        FROM session_attendance a JOIN sessions s ON s.id = a.session_id
        WHERE a.student_id IN (${sql.join(ids.map(i => sql`${i}`), sql`, `)}) AND s.status <> 'cancelled'
          AND COALESCE(s.session_date, s.start_date) >= DATE_SUB(${cairoNow().today}, INTERVAL 60 DAY)
        GROUP BY a.student_id`)) as any)[0] ?? [] : [];

    const starRows: any[] = ids.length ? await db.select({
        studentId: teacherStudentRatings.studentId,
        avg: sql<number>`ROUND(AVG(${teacherStudentRatings.stars}), 1)`,
        count: sql<number>`COUNT(*)`,
    }).from(teacherStudentRatings).where(inArray(teacherStudentRatings.studentId, ids)).groupBy(teacherStudentRatings.studentId) : [];

    const children = kids.map(k => {
        const next = nextRows.find(r => r.studentId === k.id) || null;
        const att = attRows.find(r => r.studentId === k.id);
        const stars = starRows.find(r => r.studentId === k.id);
        const present = Number(att?.present || 0), absent = Number(att?.absent || 0);
        return {
            id: k.id,
            name: `${k.firstname} ${k.lastname}`.trim(),
            firstname: k.firstname,
            nickname: k.nickname,
            email: k.email,
            phone: k.phone,
            avatar: k.avatar,
            grade: k.gradeName,
            category: k.categoryName,
            liveBalance: k.liveBalance,
            examBalance: k.examBalance,
            walletBalance: Number(k.walletBalance || 0),
            assistant: k.assistantName ? { name: k.assistantName, phone: k.assistantPhone, email: k.assistantEmail } : null,
            nextSession: next && { id: next.id, name: next.name, date: next.date, timeFrom: next.timeFrom, timeTo: next.timeTo, teacherName: next.teacherName },
            upcomingCount: nextRows.filter(r => r.studentId === k.id).length,
            attendance: { present, absent, rate: present + absent ? Math.round((present / (present + absent)) * 100) : null },
            teacherStars: stars ? { avg: Number(stars.avg), count: Number(stars.count) } : null,
        };
    });

    const [{ unread } = { unread: 0 }] = await db.select({ unread: sql<number>`COUNT(*)` })
        .from(notificationParents)
        .where(and(eq(notificationParents.parentId, parent.id), sql`COALESCE(${notificationParents.isRead}, 0) = 0`));

    return SuccessResponse(res, { parent: publicParent(parent), children, unreadNotifications: Number(unread) });
};

/** GET /api/parent/children/:childId/teacher-feedback — what teachers wrote about the child after each session */
export const getTeacherFeedback = async (req: Request, res: Response) => {
    const childId = req.params.childId;
    const rows = await db.select({
        id: teacherStudentRatings.id,
        stars: teacherStudentRatings.stars,
        comment: teacherStudentRatings.comment,
        createdAt: teacherStudentRatings.createdAt,
        sessionId: sessions.id,
        sessionName: sessions.name,
        sessionDate: sql<string>`DATE_FORMAT(COALESCE(${sessions.sessionDate}, ${sessions.startDate}), '%Y-%m-%d')`,
        timeFrom: sql<string>`TIME_FORMAT(${sessions.timeFrom}, '%H:%i')`,
        sessionType: sessions.sessionRelationalType,
        teacherName: teachers.name,
        teacherAvatar: teachers.avatar,
    })
        .from(teacherStudentRatings)
        .innerJoin(sessions, eq(sessions.id, teacherStudentRatings.sessionId))
        .leftJoin(teachers, eq(teachers.id, teacherStudentRatings.teacherId))
        .where(eq(teacherStudentRatings.studentId, childId))
        .orderBy(desc(sql`COALESCE(${sessions.sessionDate}, ${sessions.startDate})`), desc(sessions.timeFrom));
    const avg = rows.length ? Math.round((rows.reduce((s, r) => s + r.stars, 0) / rows.length) * 10) / 10 : null;
    return SuccessResponse(res, { feedback: rows, average: avg, count: rows.length });
};

// ── Notifications ─────────────────────────────────────────────────────────────

/** GET /api/parent/notifications */
export const listParentNotifications = async (req: Request, res: Response) => {
    const parentId = parentIdOf(req);
    const rows = await db.select({
        id: notifications.id,
        text: notifications.notification,
        link: notifications.materialLink,
        file: notifications.materialFile,
        dateTime: notifications.dateTime,
        isRead: notificationParents.isRead,
    })
        .from(notificationParents)
        .innerJoin(notifications, eq(notifications.id, notificationParents.notificationId))
        .where(and(eq(notificationParents.parentId, parentId), sql`${notifications.dateTime} <= NOW()`))
        .orderBy(desc(notifications.dateTime))
        .limit(200);
    return SuccessResponse(res, { notifications: rows.map(r => ({ ...r, isRead: !!r.isRead })) });
};

/** PATCH /api/parent/notifications/read — { ids?: string[] } (all when empty) */
export const markParentNotificationsRead = async (req: Request, res: Response) => {
    const parentId = parentIdOf(req);
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === "string") : [];
    await db.update(notificationParents).set({ isRead: true })
        .where(and(eq(notificationParents.parentId, parentId), ids.length ? inArray(notificationParents.notificationId, ids) : sql`1 = 1`));
    return SuccessResponse(res, { message: "Marked as read" });
};

// ── Account ───────────────────────────────────────────────────────────────────

/** PUT /api/parent/profile/password — { currentPassword, newPassword } (signs out the parent's other logins) */
export const changeParentPassword = async (req: Request, res: Response) => {
    const parent = await loadParent(parentIdOf(req));
    const current = String(req.body?.currentPassword || "");
    const next = String(req.body?.newPassword || "");
    if (!(await compare(current, parent.password))) throw new BadRequest("Your current password is not right");
    if (next.length < 8) throw new BadRequest("The new password needs at least 8 characters");
    const newHash = await hash(next, 10);
    await db.update(parents).set({ password: newHash, updatedAt: new Date() }).where(eq(parents.id, parent.id));
    forgetPasswordStamp("parent", parent.id);
    const token = generateToken({ id: parent.id, name: parent.name, email: parent.email, role: "parent", passwordHash: newHash });
    return SuccessResponse(res, { message: "Password changed", token });
};

/** PUT /api/parent/profile — { name } (email and phone are changed by MathsHouse: the phone links the children) */
export const updateParentProfile = async (req: Request, res: Response) => {
    const parent = await loadParent(parentIdOf(req));
    const name = String(req.body?.name || "").trim();
    if (name.length < 2) throw new BadRequest("Enter your name");
    await db.update(parents).set({ name, updatedAt: new Date() }).where(eq(parents.id, parent.id));
    return SuccessResponse(res, { message: "Saved", parent: { ...publicParent(parent), name } });
};

// ── Guard for /children/:childId/* ────────────────────────────────────────────

/**
 * Lets the request through only for the parent's own child, then runs it AS that child (req.user = the student),
 * so the student endpoints below answer exactly what the child sees. The parent stays in req.parent.
 */
export const asOwnChild = async (req: Request, _res: Response, next: (err?: unknown) => void) => {
    try {
        const parent = await loadParent(parentIdOf(req));
        const childId = String(req.params.childId || "");
        const kids = await childrenOf(parent.phoneNumber);
        const kid = kids.find(k => k.id === childId);
        if (!kid) throw new NotFound("This student is not linked to your account");
        (req as any).parent = { id: parent.id, name: parent.name };
        req.user = { id: kid.id, name: `${kid.firstname} ${kid.lastname}`, role: "student" } as any;
        next();
    } catch (e) {
        next(e);
    }
};
