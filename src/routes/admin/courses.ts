import { Router } from "express";
import { getCatalogOverview } from "../../controllers/admin/store";
import {
    createCourse,
    getAllCourses,
    getCourseById,
    updateCourse,
    deleteCourse,
    addTeacherToCourse,
    removeTeacherFromCourse,
    getCourseTeachers,
    getCategoriesSelection,
    getCoursesbyCategoryId,
    selectionCourses
} from "../../controllers/admin/courses";
import { applyDriveSync, getDriveSyncOptions, previewDriveSync } from "../../controllers/admin/driveSync";
import { catchAsync } from "../../utils/catchAsync";
import { requirePermission } from "../../middlewares/requirePermission";

const router = Router();

// ── Selection helpers (used in dropdowns) ──
router.get("/categories", requirePermission("courses", "View"), catchAsync(getCategoriesSelection));
router.get("/selection",  requirePermission("courses", "View"), catchAsync(selectionCourses));

// ── List & detail ─────────────────────────────────────────────────────────
// Sync from Drive: what's uploaded to the Drive shows up in the course (preview first, then add only what's new)
router.get("/drive-sync",          requirePermission("courses", "View"), catchAsync(getDriveSyncOptions));
router.post("/drive-sync/preview", requirePermission("courses", "View"), catchAsync(previewDriveSync));
router.post("/drive-sync/apply",   requirePermission("courses", "Add"),  catchAsync(applyDriveSync));
router.get("/catalog", requirePermission("courses", "View"), catchAsync(getCatalogOverview));
router.get("/",                         requirePermission("courses", "View"),   catchAsync(getAllCourses));
router.get("/category/:categoryId",     requirePermission("courses", "View"),   catchAsync(getCoursesbyCategoryId));
router.get("/:id",                      requirePermission("courses", "View"),   catchAsync(getCourseById));
router.get("/:id/teachers",             requirePermission("courses", "View"),   catchAsync(getCourseTeachers));

// ── Create ────────────────────────────────────────────────────────────────
router.post("/",                        requirePermission("courses", "Add"),    catchAsync(createCourse));
router.post("/:id/teachers",            requirePermission("courses", "Edit"),   catchAsync(addTeacherToCourse));

// ── Update ────────────────────────────────────────────────────────────────
router.put("/:id",                      requirePermission("courses", "Edit"),   catchAsync(updateCourse));

// ── Delete ────────────────────────────────────────────────────────────────
router.delete("/:id",                   requirePermission("courses", "Delete"), catchAsync(deleteCourse));
router.delete("/:id/teachers/:teacherId", requirePermission("courses", "Edit"),catchAsync(removeTeacherFromCourse));

export default router;
