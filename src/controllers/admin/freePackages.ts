// Admin → Students → Packages → "Give a free package": a package of a course the student is enrolled in, given for free
// with a reason. It's recorded as a completed 0 EGP payment for that package (so the reports count it as free,
// like any 0 EGP package) and adds the package's sessions / exams / questions to the student's balance.
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { and, asc, desc, eq, gte, inArray, like, sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { Student, packages, payment, paymentMethod, parents, category, courses, admins, enrolledItems, chapters, lessons } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { samePhone } from "../../utils/phone";

const FREE_PREFIX = "Free package from admin";

/** Courses the student is enrolled in — by course, semester/chapter or lesson (active or expired). */
async function enrolledCourseIds(studentId: string): Promise<string[]> {
    const rows = await db.select({ courseId: enrolledItems.courseId, chapterId: enrolledItems.chapterId, lessonId: enrolledItems.lessonId })
        .from(enrolledItems).where(and(eq(enrolledItems.studentId, studentId), inArray(enrolledItems.status, ["active", "expired"])));
    const ids = new Set(rows.map(r => r.courseId).filter((v): v is string => !!v));
    const chapterIds = [...new Set(rows.map(r => r.chapterId).filter((v): v is string => !!v))];
    const lessonIds = [...new Set(rows.map(r => r.lessonId).filter((v): v is string => !!v))];
    if (chapterIds.length) (await db.select({ c: chapters.courseId }).from(chapters).where(inArray(chapters.id, chapterIds))).forEach(r => ids.add(r.c));
    if (lessonIds.length) (await db.select({ c: lessons.courseId }).from(lessons).where(inArray(lessons.id, lessonIds))).forEach(r => ids.add(r.c));
    return [...ids];
}

/** GET /api/admin/student/:id/free-packages → { packages: the packages of the courses the student is enrolled in,
 *  courses: those courses, given: packages admin gave this student for free } */
export const listFreePackages = async (req: Request, res: Response) => {
    const studentId = String(req.params.id);
    const courseIds = await enrolledCourseIds(studentId);
    const [all, given] = await Promise.all([
        db.select({
            id: packages.id, name: packages.name, type: packages.type, number: packages.number, price: packages.price,
            duration: packages.duration, courseName: courses.name, categoryName: category.name,
        }).from(packages)
            .leftJoin(courses, eq(courses.id, packages.courseId))
            .leftJoin(category, eq(category.id, packages.categoryId))
            .where(courseIds.length ? inArray(packages.courseId, courseIds) : sql`1 = 0`)
            .orderBy(asc(courses.name), asc(packages.type), asc(packages.name)),
        db.select({ id: payment.id, createdAt: payment.createdAt, reason: payment.reason, name: packages.name, type: packages.type, number: packages.number })
            .from(payment).innerJoin(packages, eq(packages.id, payment.packageId))
            // only the ones given here (a 0 EGP package bought the normal way isn't "given by admin")
            .where(and(eq(payment.studentId, studentId), eq(payment.amount, 0), eq(payment.status, "completed"), eq(payment.isDeleted, false),
                like(payment.reason, `${FREE_PREFIX}%`)))
            .orderBy(desc(payment.createdAt)),
    ]);
    return SuccessResponse(res, {
        packages: all.map(p => ({ ...p, price: Number(p.price) })),
        enrolledCourses: courseIds.length,
        given: given.map(g => {
            const reason = String(g.reason ?? "").trim();
            const by = reason.match(/^Free package from admin \(([^)]*)\):/)?.[1] ?? null;
            return { ...g, reason, givenBy: by };
        }),
    });
};

const UNIT: Record<string, string> = { live: "live sessions", exam: "exams", question: "questions" };
const COL = { live: "livebalance", exam: "exambalance", question: "questionbalance" } as const;

/** POST /api/admin/student/:id/free-packages { packageIds: [...] (or packageId), reason } — all given together. */
export const giveFreePackage = async (req: Request, res: Response) => {
    const studentId = String(req.params.id);
    const raw = Array.isArray(req.body?.packageIds) ? req.body.packageIds : req.body?.packageId ? [req.body.packageId] : [];
    const packageIds = [...new Set(raw.map((x: any) => String(x).trim()).filter(Boolean))] as string[];
    const why = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!packageIds.length) throw new BadRequest("Choose at least one package");
    if (packageIds.length > 100) throw new BadRequest("Choose up to 100 packages at once");
    if (why.length < 3) throw new BadRequest("Write the reason (e.g. compensation, trial, sibling discount)");

    const [student] = await db.select({ id: Student.id, parentphone: Student.parentphone }).from(Student).where(eq(Student.id, studentId));
    if (!student) throw new NotFound("Student not found");
    const pkgs = await db.select({ id: packages.id, name: packages.name, type: packages.type, number: packages.number, courseId: packages.courseId })
        .from(packages).where(inArray(packages.id, packageIds));
    if (pkgs.length !== packageIds.length) throw new NotFound("Some packages weren't found");
    const courseIds = await enrolledCourseIds(studentId);
    const outside = pkgs.filter(p => !courseIds.includes(p.courseId));
    if (outside.length) throw new BadRequest(`Not for the student's courses: ${outside.map(p => p.name).join(", ")}`);
    const empty = pkgs.filter(p => !p.number || p.number <= 0);
    if (empty.length) throw new BadRequest(`Nothing to add (count is 0): ${empty.map(p => p.name).join(", ")}`);
    if (pkgs.some(p => !(p.type in COL))) throw new BadRequest("Unknown package type");

    // a double click (or a second admin) giving the same package again within a minute
    const recent = await db.select({ name: packages.name }).from(payment).innerJoin(packages, eq(packages.id, payment.packageId))
        .where(and(eq(payment.studentId, studentId), inArray(payment.packageId, packageIds), eq(payment.amount, 0),
            like(payment.reason, `${FREE_PREFIX}%`), gte(payment.createdAt, sql`NOW() - INTERVAL 1 MINUTE`)));
    if (recent.length) throw new BadRequest(`Already given just now: ${[...new Set(recent.map(r => r.name))].join(", ")} — refresh the page`);

    // a payment needs a method: the first active manual one (it's 0 EGP, so it doesn't matter which)
    const [method] = await db.select({ id: paymentMethod.id }).from(paymentMethod)
        .where(and(eq(paymentMethod.isActive, true), eq(paymentMethod.type, "Manual"))).limit(1);
    const [anyMethod] = method ? [method] : await db.select({ id: paymentMethod.id }).from(paymentMethod).where(eq(paymentMethod.isActive, true)).limit(1);
    if (!anyMethod) throw new BadRequest("Add an active payment method first (Payment Methods) — a free package is recorded as a 0 EGP payment");

    const adminId = (req as any).user?.id;
    const [admin] = adminId ? await db.select({ name: admins.name }).from(admins).where(eq(admins.id, adminId)) : [];
    const parent = student.parentphone
        ? (await db.select({ id: parents.id }).from(parents).where(samePhone(parents.phoneNumber, student.parentphone)).limit(1))[0]
        : undefined;
    // payment.reason is CHAR(255)
    const reason = `${FREE_PREFIX}${admin?.name ? ` (${admin.name})` : ""}: ${why}`.slice(0, 255);

    // what each balance gains
    const add = { live: 0, exam: 0, question: 0 } as Record<"live" | "exam" | "question", number>;
    pkgs.forEach(p => { add[p.type as "live" | "exam" | "question"] += p.number; });

    // balances are INT columns
    const [cur] = await db.select({ live: Student.livebalance, exam: Student.exambalance, question: Student.questionbalance }).from(Student).where(eq(Student.id, studentId));
    const tooBig = (Object.keys(add) as (keyof typeof add)[]).filter(k => add[k] && Number(cur?.[k] ?? 0) + add[k] > 2147483647);
    if (tooBig.length) throw new BadRequest(`That would make the ${tooBig.map(k => UNIT[k]).join(" and ")} balance too large — check the packages' counts`);

    await db.transaction(async (tx) => {
        await tx.insert(payment).values(pkgs.map(p => ({
            id: randomUUID(), studentId, parentId: parent?.id ?? null, purpose: "purchase" as const, paymentMethodId: anyMethod.id,
            amount: 0, source: "student" as const, packageId: p.id, status: "completed" as const, reason,
        })));
        const set: any = {};
        if (add.live) set.livebalance = sql`${Student.livebalance} + ${add.live}`;
        if (add.exam) set.exambalance = sql`${Student.exambalance} + ${add.exam}`;
        if (add.question) set.questionbalance = sql`${Student.questionbalance} + ${add.question}`;
        await tx.update(Student).set(set).where(eq(Student.id, studentId));
    });

    const [after] = await db.select({ live: Student.livebalance, exam: Student.exambalance, question: Student.questionbalance }).from(Student).where(eq(Student.id, studentId));
    const gained = (Object.keys(add) as (keyof typeof add)[]).filter(k => add[k]).map(k => `+${add[k]} ${UNIT[k]}`).join(", ");
    return SuccessResponse(res, {
        message: `${pkgs.length === 1 ? pkgs[0].name : `${pkgs.length} packages`} given for free (${gained})`,
        given: pkgs.map(p => p.name),
        balances: after,
    });
};
