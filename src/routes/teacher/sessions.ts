import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import { BadRequest } from "../../Errors/BadRequest";
import {
    getAllTeacherSessions,
    getUpcomingTeacherSessions,
    getPastTeacherSessions,
    getTeacherSessionById,
    getSessionStudents,
    uploadTeacherExplanationPdf,
    deleteTeacherExplanationPdf, saveRecordingLink,
    listTeacherFiles, addTeacherFile, removeTeacherFile } from "../../controllers/teacher/sessions";
import {
    getSessionRatings,
    getStudentSessionRatings,
    getTeacherSessionRatingForm,
    // submitTeacherSessionRatings,
} from "../../controllers/teacher/SessionRating";
import { updateMeetingLink, saveAttendance } from "../../controllers/teacher/portal";
import { getPendingStudentRatings, getSessionStudentRatings, saveSessionStudentRatings } from "../../controllers/teacher/studentRatings";
import { validate } from "../../middlewares/validation";
import { meetingLinkSchema, attendanceSchema } from "../../validation/teacher/portal";
import { catchAsync } from "../../utils/catchAsync";

const router = Router();

/** The teacher's PDF / PowerPoint, sent as a normal file upload (not base64): up to TEACHER_FILE_MB. */
export const TEACHER_FILE_MB = 200;
const fileUpload = (field: string) => {
    const one = multer({ storage: multer.memoryStorage(), limits: { fileSize: TEACHER_FILE_MB * 1024 * 1024, files: 1 } }).single(field);
    return (req: Request, res: Response, next: NextFunction) => one(req, res, (err: any) => {
        if (!err) return next();
        next(new BadRequest(err?.code === "LIMIT_FILE_SIZE" ? `The file is too big (${TEACHER_FILE_MB} MB at most)` : err?.message || "Could not read the file"));
    });
};

// GET /api/teacher/sessions                            — all sessions for logged-in teacher
router.get("/", catchAsync(getAllTeacherSessions));

// GET /api/teacher/sessions/upcoming                   — upcoming only
router.get("/upcoming", catchAsync(getUpcomingTeacherSessions));

// GET /api/teacher/sessions/past                       — past only
router.get("/past", catchAsync(getPastTeacherSessions));

// GET /api/teacher/sessions/students/:studentId/ratings — student ratings across teacher's sessions
router.get("/students/:studentId/ratings", catchAsync(getStudentSessionRatings));

// ── The teacher rates every student after every session (required) ──
// GET /api/teacher/sessions/student-ratings/pending      — sessions still waiting for ratings (before "/:id")
router.get("/student-ratings/pending", catchAsync(getPendingStudentRatings));

// GET /api/teacher/sessions/:id                        — single session detail with resources
router.get("/:id", catchAsync(getTeacherSessionById));

// GET /api/teacher/sessions/:id/students               — students + attendance for a session
router.get("/:id/students", catchAsync(getSessionStudents));

// POST /api/teacher/sessions/:id/explanation-pdf       — upload teacher explanation PDF (optionally per student)
router.post("/:id/explanation-pdf", fileUpload("teacher_explanation_pdf"), catchAsync(uploadTeacherExplanationPdf));

// DELETE /api/teacher/sessions/:id/explanation-pdf     — delete teacher explanation PDF
router.delete("/:id/explanation-pdf", catchAsync(deleteTeacherExplanationPdf));

// the teacher's files: several PDFs / PowerPoints per session (file 1 = the explanation PDF above)
router.get("/:id/files", catchAsync(listTeacherFiles));
router.post("/:id/files", fileUpload("file"), catchAsync(addTeacherFile));
router.delete("/:id/files/:fileId", catchAsync(removeTeacherFile));
// after class: the Google Drive link of the recording
router.put("/:id/recording", catchAsync(saveRecordingLink));

// PATCH /api/teacher/sessions/:id/meeting-link        — publish / clear the meeting link for students
router.patch("/:id/meeting-link", validate(meetingLinkSchema), catchAsync(updateMeetingLink));

// PUT /api/teacher/sessions/:id/attendance             — mark students present / absent
router.put("/:id/attendance", validate(attendanceSchema), catchAsync(saveAttendance));

// ── Session Ratings ───────────────────────────────────────────────
// GET /api/teacher/sessions/:id/ratings                — get all student ratings for a session
router.get("/:id/ratings", catchAsync(getSessionRatings));

// GET /api/teacher/sessions/:id/rating-form            — get active questions + students for session rating
router.get("/:id/rating-form", catchAsync(getTeacherSessionRatingForm));

// GET / PUT /api/teacher/sessions/:id/student-ratings — one ended session's students: rate them, or change it
router.get("/:id/student-ratings", catchAsync(getSessionStudentRatings));
router.put("/:id/student-ratings", catchAsync(saveSessionStudentRatings));

// POST /api/teacher/sessions/:id/ratings               — submit ratings (1-10) for session students
// router.post("/:id/ratings", catchAsync(submitTeacherSessionRatings));

export default router;
