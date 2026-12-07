// Sync from a folder on the admin's PC: the site uploads the folder into the Drive (same folder layout), then the
// usual Sync preview reads it from there. Anything already in the Drive under the same name in the same folder is
// skipped, so running it again only sends what's new.
//   POST /api/admin/courses/drive-sync/upload/folder  { path: ["ACT II", "Subjects", "Ch 1"] } → { folderId }
//   POST /api/admin/courses/drive-sync/upload/file    multipart file + folderId + title → { id, exists }
//        (PDF, PowerPoint .pptx or image, up to 100 MB)
//   POST /api/admin/courses/drive-sync/upload/video   { folderId, title } → { exists } or { bunnyGuid, uploadCredentials }
//        then the browser sends the video straight to the video library (resumable), and calls
//   POST /api/admin/courses/drive-sync/upload/video/done { bunnyGuid } → marks it "uploaded" (Sync can use it at once)
import { Request, Response } from "express";
import path from "path";
import fs from "fs/promises";
import { randomUUID } from "crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../models/connection";
import { driveAssets, driveFolders } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { documentExt } from "../../utils/documents";
import { createBunnyVideoEntry, generateTusUploadCredentials } from "../../drive/services/services";

const cleanName = (s: unknown, what: string) => {
    const v = String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 255);
    if (!v) throw new BadRequest(`A ${what} needs a name`);
    return v;
};
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function folderExists(id: string) {
    const [f] = await db.select({ id: driveFolders.id }).from(driveFolders).where(eq(driveFolders.id, id));
    if (!f) throw new NotFound("Drive folder not found");
}

/** POST …/upload/folder { path: [...] } — the Drive folder for this path, made where it's missing */
export const ensureUploadFolder = async (req: Request, res: Response) => {
    const parts: string[] = Array.isArray(req.body?.path) ? req.body.path.map((p: unknown) => cleanName(p, "folder")) : [];
    if (!parts.length) throw new BadRequest("Choose a folder");
    if (parts.length > 12) throw new BadRequest("The folder is nested too deep (12 levels at most)");
    let parentId: string | null = null;
    for (const name of parts) {
        const siblings: { id: string; name: string }[] = await db.select({ id: driveFolders.id, name: driveFolders.name }).from(driveFolders)
            .where(parentId ? eq(driveFolders.parentFolderId, parentId) : isNull(driveFolders.parentFolderId));
        const found = siblings.find((s) => sameName(s.name, name));
        if (found) { parentId = found.id; continue; }
        const id = randomUUID();
        await db.insert(driveFolders).values({ id, name, parentFolderId: parentId });
        parentId = id;
    }
    return SuccessResponse(res, { folderId: parentId });
};

/** a file of this name already in the folder? */
async function existing(folderId: string, title: string, video: boolean) {
    const rows = await db.select({ id: driveAssets.id, title: driveAssets.title, type: driveAssets.type, status: driveAssets.status })
        .from(driveAssets).where(eq(driveAssets.folderId, folderId));
    // a video whose upload never finished doesn't count — it gets sent again
    return rows.find((r) => sameName(r.title, title) && (video ? r.type === "video" && r.status !== "uploading" && r.status !== "failed" : r.type !== "video"));
}

/** POST …/upload/file — a PDF, .pptx or image into a Drive folder (skipped if it's already there) */
export const uploadSyncFile = async (req: Request, res: Response) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) throw new BadRequest("Choose a file");
    const folderId = String(req.body?.folderId ?? "");
    await folderExists(folderId);
    const title = cleanName(req.body?.title || file.originalname, "file");
    const there = await existing(folderId, title, false);
    if (there) return SuccessResponse(res, { id: there.id, exists: true });

    const original = path.extname(file.originalname || "").toLowerCase();
    let ext: string;
    let type: "pdf" | "image" | "document";
    if (/^\.(jpe?g|png|gif|webp)$/.test(original)) {
        ext = original;
        type = "image";
    } else {
        const doc = documentExt(file.buffer, file.mimetype, file.originalname || ""); // PDF or .pptx, else refused
        ext = `.${doc}`;
        type = doc === "pdf" ? "pdf" : "document";
    }
    const fileName = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
    const dir = path.join(path.resolve(__dirname, "../../../"), "uploads", "drive");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, fileName), file.buffer);
    const protocol = req.get("x-forwarded-proto") || req.protocol || "https";
    const sourceUrl = `${protocol}://${req.get("host")}/uploads/drive/${fileName}`;
    const id = randomUUID();
    await db.insert(driveAssets).values({ id, title, type, status: "ready", folderId, sourceUrl });
    return SuccessResponse(res, { id, exists: false }, 201);
};

/** POST …/upload/video { folderId, title } — skipped if it's already there; otherwise a place in the video library */
export const startSyncVideo = async (req: Request, res: Response) => {
    const folderId = String(req.body?.folderId ?? "");
    await folderExists(folderId);
    const title = cleanName(req.body?.title, "video");
    const there = await existing(folderId, title, true);
    if (there) return SuccessResponse(res, { exists: true });
    const bunnyGuid = await createBunnyVideoEntry(title);
    await db.insert(driveAssets).values({ id: randomUUID(), title, type: "video", status: "uploading", folderId, bunnyGuid });
    return SuccessResponse(res, { exists: false, bunnyGuid, uploadCredentials: generateTusUploadCredentials(bunnyGuid) });
};

/** POST …/upload/video/done { bunnyGuid } — the browser finished sending it */
export const finishSyncVideo = async (req: Request, res: Response) => {
    const bunnyGuid = String(req.body?.bunnyGuid ?? "");
    const [a] = await db.select({ id: driveAssets.id, status: driveAssets.status }).from(driveAssets).where(eq(driveAssets.bunnyGuid, bunnyGuid));
    if (!a) throw new NotFound("Video not found");
    // the video library's webhook may already have said "processing" / "ready": keep that
    if (a.status === "uploading") await db.update(driveAssets).set({ status: "uploaded" }).where(and(eq(driveAssets.id, a.id), eq(driveAssets.status, "uploading")));
    return SuccessResponse(res, { ok: true });
};
