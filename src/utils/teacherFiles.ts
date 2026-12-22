// The teacher's own files for a session (PDF / PowerPoint uploaded after class) — several per session.
// Every upload is a row in session_teacher_files (with its name and its place in the list).
// sessions.teacher_explanation_pdf always holds file 1's link, so the pages that show a single file keep working.
// A session from before this change may have only that column set (no row): it is listed as file 1 ("main").
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { db } from "../models/connection";
import { sessions, sessionTeacherFiles } from "../models/schema/admin/Session";

export type TeacherFile = { id: string; url: string; name: string; createdAt: Date | string | null };

/** "…/uploads/session-pdfs/1792840490538-5d2f.pdf" → "1792840490538-5d2f.pdf" (a readable fallback name) */
export const fileNameOf = (url: string) => {
    try { return decodeURIComponent(String(url).split("?")[0].split("/").pop() || "File"); } catch { return "File"; }
};

/** The files of these sessions, by session id, in the teacher's order (file 1 first). */
export async function teacherFilesFor(sessionIds: string[]): Promise<Map<string, TeacherFile[]>> {
    const out = new Map<string, TeacherFile[]>();
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (!ids.length) return out;
    const [mains, rows] = await Promise.all([
        db.select({ id: sessions.id, url: sessions.teacher_explanation_pdf }).from(sessions).where(inArray(sessions.id, ids)),
        db.select().from(sessionTeacherFiles).where(inArray(sessionTeacherFiles.sessionId, ids))
            .orderBy(asc(sessionTeacherFiles.position), asc(sessionTeacherFiles.createdAt)),
    ]);
    for (const r of rows) {
        const list = out.get(r.sessionId) || [];
        list.push({ id: r.id, url: r.url, name: r.name || fileNameOf(r.url), createdAt: r.createdAt });
        out.set(r.sessionId, list);
    }
    // an older single file (set before this change, or by the admin) that has no row yet: it is file 1
    for (const m of mains) {
        if (!m.url) continue;
        const list = out.get(m.id) || [];
        if (!list.some((f) => f.url === m.url)) out.set(m.id, [{ id: "main", url: m.url, name: fileNameOf(m.url), createdAt: null }, ...list]);
    }
    return out;
}

export const teacherFilesOf = async (sessionId: string) => (await teacherFilesFor([sessionId])).get(sessionId) || [];

/** Adds a file at the end of the session's list. */
export async function addTeacherFileRow(sessionId: string, teacherId: string | null, url: string, name: string | null) {
    const current = await teacherFilesOf(sessionId);
    // an older single file without a row gets its row first, so the order stays file 1, 2, 3…
    const legacy = current.find((f) => f.id === "main");
    const [{ maxPos } = { maxPos: 0 }] = await db.select({ maxPos: sql<number>`COALESCE(MAX(${sessionTeacherFiles.position}), 0)` })
        .from(sessionTeacherFiles).where(eq(sessionTeacherFiles.sessionId, sessionId));
    let pos = Number(maxPos) || 0;
    if (legacy) {
        await db.insert(sessionTeacherFiles).values({ id: randomUUID(), sessionId, teacherId, url: legacy.url, name: legacy.name, position: 0 });
    }
    await db.insert(sessionTeacherFiles).values({ id: randomUUID(), sessionId, teacherId, url, name, position: pos + 1 });
    await syncMainColumn(sessionId);
}

/** Keeps sessions.teacher_explanation_pdf = file 1's link (or empty when there are no files). */
export async function syncMainColumn(sessionId: string) {
    const [first] = await db.select({ url: sessionTeacherFiles.url }).from(sessionTeacherFiles)
        .where(eq(sessionTeacherFiles.sessionId, sessionId))
        .orderBy(asc(sessionTeacherFiles.position), asc(sessionTeacherFiles.createdAt)).limit(1);
    await db.update(sessions).set({ teacher_explanation_pdf: first?.url ?? null }).where(eq(sessions.id, sessionId));
}

/** Removes one file ("main" = an older single file with no row). Returns the removed link. */
export async function removeTeacherFileRow(sessionId: string, fileId: string): Promise<string | null> {
    if (fileId === "main") {
        const [s] = await db.select({ url: sessions.teacher_explanation_pdf }).from(sessions).where(eq(sessions.id, sessionId));
        await db.update(sessions).set({ teacher_explanation_pdf: null }).where(eq(sessions.id, sessionId));
        await syncMainColumn(sessionId);
        return s?.url ?? null;
    }
    const [row] = await db.select().from(sessionTeacherFiles)
        .where(and(eq(sessionTeacherFiles.id, fileId), eq(sessionTeacherFiles.sessionId, sessionId))).limit(1);
    if (!row) return null;
    await db.delete(sessionTeacherFiles).where(eq(sessionTeacherFiles.id, row.id));
    await syncMainColumn(sessionId);
    return row.url;
}
