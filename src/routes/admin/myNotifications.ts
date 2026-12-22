// /api/admin/my-notifications — the signed-in admin's own notes (no permission module: everyone sees their own)
import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { listMyNotifications, markMyNotificationsRead } from "../../controllers/admin/myNotifications";

const router = Router();
router.get("/", catchAsync(listMyNotifications));
router.patch("/read", catchAsync(markMyNotificationsRead));
export default router;
