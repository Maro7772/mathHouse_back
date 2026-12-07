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
import { applyDriveSync, getDriveSyncJob, getDriveSyncOptions, previewDriveSync, startDriveSyncJob } from "../../controllers/admin/driveSync";
import { ensureUploadFolder, finishSyncVideo, startSyncVideo, uploadSyncFile } from "../../controllers/admin/driveSyncUpload";
import multer from "multer";
import { BadRequest } from "../../Errors";

// a file of a folder on the admin's PC (PDF, .pptx or image): kept in memory, up to 100 MB
const syncFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } }).single("file");
const readSyncFile = (req: any, res: any, next: any) => syncFile(req, res, (err: any) => {
    if (!err) return next();
    next(new BadRequest(err?.code === "LIMIT_FILE_SIZE" ? "The file is too big (100 MB at most)" : err?.message || "Could not read the file"));
});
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
// the same, as a background job the page follows (no time-out on big folders)
router.post("/drive-sync/apply-job",  requirePermission("courses", "Add"),  catchAsync(startDriveSyncJob));
router.get("/drive-sync/jobs/:id",    requirePermission("courses", "View"), catchAsync(getDriveSyncJob));
// Sync from a folder on the PC: the folder is uploaded into the Drive first (same layout, nothing sent twice)
router.post("/drive-sync/upload/folder",     requirePermission("courses", "Add"), catchAsync(ensureUploadFolder));
router.post("/drive-sync/upload/file",       requirePermission("courses", "Add"), readSyncFile, catchAsync(uploadSyncFile));
router.post("/drive-sync/upload/video",      requirePermission("courses", "Add"), catchAsync(startSyncVideo));
router.post("/drive-sync/upload/video/done", requirePermission("courses", "Add"), catchAsync(finishSyncVideo));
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
