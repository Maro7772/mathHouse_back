import { Router } from "express";
import {
    createLesson,
    getAllLessons,
    getLessonsByChapterId,
    swapLessonOrder,
    getLessonById,
    updateLesson,
    deleteLesson,
    createLessonIdea,
    getIdeasByLessonId,
    swapIdeaOrder,
    updateLessonIdea,
    deleteLessonIdea,
    selectChapters,
    getLessonsbyCourseId,
} from "../../controllers/admin/lessons";
import { catchAsync } from "../../utils/catchAsync";
import multer from "multer";
import { BadRequest } from "../../Errors";
import { startIdeaVideoUpload, uploadIdeaPdf } from "../../controllers/admin/ideaUploads";

// a PDF or PowerPoint from the admin's computer for a lesson idea: kept in memory, up to 100 MB
const pdfUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => (/\.(pdf|pptx)$/i.test(file.originalname) ? cb(null, true) : cb(new BadRequest("Only PDF or PowerPoint (PPTX) files can be uploaded here"))),
}).single("file");
const readPdf = (req: any, res: any, next: any) => pdfUpload(req, res, (err: any) => {
    if (!err) return next();
    if (err?.code === "LIMIT_FILE_SIZE") return next(new BadRequest("The PDF is too big (100 MB at most)"));
    next(err instanceof BadRequest ? err : new BadRequest(err?.message || "Could not read the file"));
});
import { requirePermission } from "../../middlewares/requirePermission";
import { copyLesson } from "../../controllers/admin/chapterCopy";

const router = Router();

// ── Selection helpers ──────────────────
router.get("/select-chapters", requirePermission("lessons", "View"), catchAsync(selectChapters));

// ── Lesson Routes ─────────────────────────────────────────────────────────
router.get("/",                    requirePermission("lessons", "View"),   catchAsync(getAllLessons));
router.get("/course/:courseId",    requirePermission("lessons", "View"),   catchAsync(getLessonsbyCourseId));
router.get("/chapter/:chapterId",  requirePermission("lessons", "View"),   catchAsync(getLessonsByChapterId));
router.get("/:id",                 requirePermission("lessons", "View"),   catchAsync(getLessonById));

router.post("/",                   requirePermission("lessons", "Add"),    catchAsync(createLesson));
// copy a lesson (prices, files, ideas, questions, its quizzes) into any chapter of any course
router.post("/:id/copy",           requirePermission("lessons", "Add"),    catchAsync(copyLesson));

router.put("/:id",                 requirePermission("lessons", "Edit"),   catchAsync(updateLesson));
router.patch("/swap-order",        requirePermission("lessons", "Edit"),   catchAsync(swapLessonOrder));

router.delete("/:id",              requirePermission("lessons", "Delete"), catchAsync(deleteLesson));

// ── Lesson Idea Routes ────────────────────────────────────────────────────
router.get("/ideas/lesson/:lessonId", requirePermission("lessons", "View"),   catchAsync(getIdeasByLessonId));
router.post("/ideas",                 requirePermission("lessons", "Edit"),   catchAsync(createLessonIdea));
// a PDF or a video from the admin's computer (it's also kept in the Drive, folder "Uploaded from lessons")
router.post("/ideas/upload/pdf",      requirePermission("lessons", "Edit"),   readPdf, catchAsync(uploadIdeaPdf));
router.post("/ideas/upload/video",    requirePermission("lessons", "Edit"),   catchAsync(startIdeaVideoUpload));
router.patch("/ideas/swap-order",     requirePermission("lessons", "Edit"),   catchAsync(swapIdeaOrder));
router.put("/ideas/:id",              requirePermission("lessons", "Edit"),   catchAsync(updateLessonIdea));
router.delete("/ideas/:id",           requirePermission("lessons", "Delete"), catchAsync(deleteLessonIdea));

export default router;

