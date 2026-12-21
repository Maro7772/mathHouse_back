import { Router } from "express";
import {
    createChapter,
    getAllChapters,
    getAllChaptersByCourseId,
    getAllChaptersBySemesterId,
    swapChapterOrder,
    getChapterById,
    updateChapter,
    deleteChapter
} from "../../controllers/admin/chapters";
import { getSemestersByCourseId } from "../../controllers/admin/semester";
import { copyChapter } from "../../controllers/admin/chapterCopy";
import { catchAsync } from "../../utils/catchAsync";
import { requirePermission } from "../../middlewares/requirePermission";

const router = Router();

// ── Selection helpers ──────────────────
router.get("/selectionSemester/:courseId", requirePermission("chapters", "View"), catchAsync(getSemestersByCourseId));

// ── List & detail ─────────────────────────────────────────────────────────
router.get("/",                      requirePermission("chapters", "View"),   catchAsync(getAllChapters));
router.get("/course/:courseId",      requirePermission("chapters", "View"),   catchAsync(getAllChaptersByCourseId));
router.get("/semester/:semesterId",  requirePermission("chapters", "View"),   catchAsync(getAllChaptersBySemesterId));
router.get("/:id",                   requirePermission("chapters", "View"),   catchAsync(getChapterById));

// ── Create ────────────────────────────────────────────────────────────────
router.post("/",                  requirePermission("chapters", "Add"),    catchAsync(createChapter));
// copy a chapter (lessons, files, ideas, questions, quizzes, prices) into any course / semester
router.post("/:id/copy",          requirePermission("chapters", "Add"),    catchAsync(copyChapter));

// ── Update ────────────────────────────────────────────────────────────────
router.put("/:id",                requirePermission("chapters", "Edit"),   catchAsync(updateChapter));
router.patch("/swap-order",       requirePermission("chapters", "Edit"),   catchAsync(swapChapterOrder));

// ── Delete ────────────────────────────────────────────────────────────────
router.delete("/:id",             requirePermission("chapters", "Delete"), catchAsync(deleteChapter));

export default router;