import { Router } from "express";
import {
    createStudent, deleteStudent, getAllStudents,
    getStudentById, updateStudent, selection, openStudentAccount, topUpWallet, getPaymentHistory,
    getStudentContent, attendItems, getStudentPackages, purchasePackageForStudent,
    increaseLessonsDuration
} from "../../controllers/admin/student";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { studentSchema, updateStudentSchema, idParamsSchema, increaseLessonsDurationSchema } from "../../validation/admin/student";
import { requirePermission } from "../../middlewares/requirePermission";
import { getStudentNotes } from "../../controllers/admin/notes";
import { getStudentsReport } from "../../controllers/admin/reportPages";
import { getLessonAttendance, saveLessonAttendance } from "../../controllers/admin/lessonAttendance";
import { getStudentLiveSessions, getStudentLiveBalance } from "../../controllers/admin/studentLiveSessions";
import { getStudentQuizReportAsAdmin, getStudentExamReportAsAdmin, getStudentDiagnosticReportAsAdmin } from "../../controllers/admin/studentReports";
import { giveFreeSessions, listFreeSessions } from "../../controllers/admin/freeSessions";
import { giveFreePackage, listFreePackages } from "../../controllers/admin/freePackages";
import { getStudentAvailability, setStudentAvailability } from "../../controllers/admin/studentAvailability";
import { canSeeStudent } from "../../utils/assistants";
import { ForbiddenError } from "../../Errors";
import { getSellOptions, sellContent } from "../../controllers/admin/sellToStudent";

const router = Router();

// An assistant only reaches their own students (admins and super admins reach everyone) — every route with :id.
router.param("id", async (req, _res, next, id) => {
    try {
        if (await canSeeStudent(req, String(id))) return next();
        next(new ForbiddenError("This student isn't one of yours"));
    } catch (err) {
        next(err);
    }
});

// ── Selection helpers ──────────────────
router.get("/select", requirePermission("students", "View"), catchAsync(selection));
// Students list with courses, groups, free days, live sessions left and wallet (same data as Reports → Students)
router.get("/overview", requirePermission("students", "View"), catchAsync(getStudentsReport));

// ── List & detail ─────────────────────────────────────────────────────────
router.get("/",    requirePermission("students", "View"), catchAsync(getAllStudents));
router.get("/:id", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentById));
router.get("/:id/open-account",    validate(idParamsSchema, "params"), requirePermission("students", "View"),  catchAsync(openStudentAccount));
router.get("/:id/payment-history", validate(idParamsSchema, "params"), requirePermission("students", "View"),  catchAsync(getPaymentHistory));
router.get("/:id/content",         validate(idParamsSchema, "params"), requirePermission("students", "View"),  catchAsync(getStudentContent));
router.get("/:id/packages",        validate(idParamsSchema, "params"), requirePermission("students", "View"),  catchAsync(getStudentPackages));
// Free live sessions admin gives, with a reason (added to the live balance; reports show them as free)
router.get("/:id/free-sessions",  validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(listFreeSessions));
router.post("/:id/free-sessions", validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(giveFreeSessions));
router.get("/:id/free-packages",  validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(listFreePackages));
router.post("/:id/free-packages", validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(giveFreePackage));
router.get("/:id/lesson-attendance", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getLessonAttendance));
router.get("/:id/live-sessions", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentLiveSessions));
router.get("/:id/live-balance", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentLiveBalance));
// the student dashboard's Reports, for this student (admin view)
router.get("/:id/report/quizzes", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentQuizReportAsAdmin));
router.get("/:id/report/exams", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentExamReportAsAdmin));
router.get("/:id/report/diagnostic-exam", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentDiagnosticReportAsAdmin));
router.get("/:id/availability", validate(idParamsSchema, "params"), requirePermission("students", "View"), catchAsync(getStudentAvailability));
router.put("/:id/availability", validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(setStudentAvailability));
router.get("/:id/notes", validate(idParamsSchema, "params"), requirePermission("students", "View"),  catchAsync(getStudentNotes));

// ── Create ────────────────────────────────────────────────────────────────
router.post("/", validate(studentSchema), requirePermission("students", "Add"), catchAsync(createStudent));

// ── Update ────────────────────────────────────────────────────────────────
router.put("/:id",           validate(updateStudentSchema), requirePermission("students", "Edit"),  catchAsync(updateStudent));
router.post("/:id/top-up-wallet",               validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(topUpWallet));
router.put("/:id/lesson-attendance",  validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(saveLessonAttendance));
router.post("/:id/enroll",                      validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(attendItems));
// sell a course / chapter / lesson at the admin's price (controllers/admin/sellToStudent.ts)
router.get("/:id/sell-options",                validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(getSellOptions));
router.post("/:id/sell",                       validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(sellContent));
router.post("/:id/packages",                    validate(idParamsSchema, "params"), requirePermission("students", "Edit"), catchAsync(purchasePackageForStudent));
router.post("/:id/increase-lessons-duration",   validate(idParamsSchema, "params"), validate(increaseLessonsDurationSchema), requirePermission("students", "Edit"), catchAsync(increaseLessonsDuration));

// ── Delete ────────────────────────────────────────────────────────────────
router.delete("/:id", validate(idParamsSchema, "params"), requirePermission("students", "Delete"), catchAsync(deleteStudent));

export default router;
