import { Router } from "express";
import {
    listMyRequests, createRequest, withdrawRequest,
    getMyAvailability, saveMyAvailability,
    listMyNotifications, markNotificationsRead,
} from "../../controllers/teacher/portal";
import { validate } from "../../middlewares/validation";
import { createTeacherRequestSchema, saveAvailabilitySchema } from "../../validation/teacher/portal";
import { catchAsync } from "../../utils/catchAsync";
import { teacherAddNote, teacherListNotes, teacherTimeline } from "../../controllers/studentNotes";
import { getStudentScoreSheet, getStudentQuizSheet, getStudentExamSheet, getStudentDiagnosticSheet, getStudentExtraHomeworkSheet } from "../../controllers/teacher/scoreSheet";

const router = Router();

// Cover / cancellation requests to admin
router.get("/requests", catchAsync(listMyRequests));
router.post("/requests", validate(createTeacherRequestSchema), catchAsync(createRequest));
router.delete("/requests/:id", catchAsync(withdrawRequest));

// Weekly availability (saving shares it with admin)
router.get("/availability", catchAsync(getMyAvailability));
router.put("/availability", validate(saveAvailabilitySchema), catchAsync(saveMyAvailability));

// A student's score sheet (attendance per lesson, H.W quizzes, exams, extra homework) — students the teacher teaches
router.get("/students/:studentId/score-sheet", catchAsync(getStudentScoreSheet));
// notes on a student of the teacher's sessions (append-only: add, never edit) and the student's timeline
router.get("/students/:studentId/notes", catchAsync(teacherListNotes));
router.post("/students/:studentId/notes", catchAsync(teacherAddNote));
router.get("/students/:studentId/timeline", catchAsync(teacherTimeline));
// the same reports the student sees (Subjects / EXAM / Diagnose + extra homework), read-only
router.get("/students/:studentId/report/quizzes", catchAsync(getStudentQuizSheet));
router.get("/students/:studentId/report/exams", catchAsync(getStudentExamSheet));
router.get("/students/:studentId/report/diagnostic-exam", catchAsync(getStudentDiagnosticSheet));
router.get("/students/:studentId/extra-homework", catchAsync(getStudentExtraHomeworkSheet));

// Notifications
router.get("/notifications", catchAsync(listMyNotifications));
router.patch("/notifications/read", catchAsync(markNotificationsRead));

export default router;
