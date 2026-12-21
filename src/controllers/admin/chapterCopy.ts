// POST /api/admin/chapters/:id/copy   { courseId, semesterId?, name? }
// Copies one chapter, with everything that belongs to it, into any course (and semester):
//   the chapter and its price plans · its lessons and their price plans and files · lesson ideas ·
//   questions (+ options, solutions, parallel questions + their options) · quizzes (+ which questions they use).
// Nothing a student did is copied (attendance, attempts, answers, purchases), nor promo codes or live sessions.
// Rows are copied column by column (so columns added later come along too) with new ids; uploaded files
// (anything under /uploads/) are duplicated on disk, so deleting a file from the copy never touches the original.
// Everything runs in one transaction: on any error nothing is saved and the duplicated files are removed.
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import path from "path";
import fs from "fs/promises";
import type { PoolConnection } from "mysql2/promise";
import { pool } from "../../models/connection";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors";

const UPLOADS_ROOT = path.resolve(__dirname, "../../../");
const TIMESTAMP_COLS = new Set(["created_at", "updated_at", "createdAt", "updatedAt"]);

type Row = Record<string, any>;

class Copier {
    private generated = new Map<string, Set<string>>();
    newFiles: string[] = [];
    counts: Record<string, number> = {};

    constructor(private conn: PoolConnection) {}

    async init() {
        const [rows]: any = await this.conn.query(
            `SELECT TABLE_NAME t, COLUMN_NAME c FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
               AND (EXTRA LIKE '%VIRTUAL GENERATED%' OR EXTRA LIKE '%STORED GENERATED%' OR EXTRA LIKE '%PERSISTENT%')`);
        // (only computed columns: "DEFAULT_GENERATED" is MySQL's label for a column with a default, e.g. id = uuid())
        for (const r of rows) {
            if (!this.generated.has(r.t)) this.generated.set(r.t, new Set());
            this.generated.get(r.t)!.add(r.c);
        }
    }

    async select(table: string, where: string, params: any[]): Promise<Row[]> {
        const [rows]: any = await this.conn.query(`SELECT * FROM \`${table}\` WHERE ${where}`, params);
        return rows;
    }

    /** A copy of an uploaded file next to the original; anything else (external links) is kept as is. */
    async dupFile(value: any) {
        if (typeof value !== "string" || !value.includes("/uploads/") || value.length > 1000) return value;
        const rel = "uploads/" + value.split("/uploads/")[1].split(/[?#]/)[0];
        const src = path.join(UPLOADS_ROOT, rel);
        if (!src.startsWith(path.join(UPLOADS_ROOT, "uploads"))) return value;
        try {
            await fs.access(src);
        } catch {
            return value; // file not on this server: keep the same link
        }
        const ext = path.extname(src).replace(/[^.a-zA-Z0-9]/g, "") || ".bin";
        const name = `${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
        const dest = path.join(path.dirname(src), name);
        await fs.copyFile(src, dest);
        this.newFiles.push(dest);
        const base = value.slice(0, value.lastIndexOf("/") + 1);
        return base + name;
    }

    /** Inserts a copy of `row` with `changes` applied: new timestamps, generated columns left out, files duplicated. */
    async insert(table: string, row: Row, changes: Row) {
        const skip = this.generated.get(table) || new Set();
        const out: Row = {};
        const now = new Date();
        for (const [k, v] of Object.entries(row)) {
            if (skip.has(k)) continue;
            if (k in changes) out[k] = changes[k];
            else if (TIMESTAMP_COLS.has(k)) out[k] = now;
            else out[k] = await this.dupFile(v);
        }
        const cols = Object.keys(out);
        await this.conn.query(
            `INSERT INTO \`${table}\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
            cols.map((c) => out[c]),
        );
        this.counts[table] = (this.counts[table] || 0) + 1;
    }

    async copyPrices(targetType: "chapter" | "lesson", fromId: string, toId: string) {
        for (const p of await this.select("prices", "target_type = ? AND target_id = ?", [targetType, fromId])) {
            await this.insert("prices", p, { id: randomUUID(), target_id: toId });
        }
    }
}

/**
 * Copies lessons into a chapter: each lesson with its prices, ideas, questions (+ options, solutions,
 * parallel questions) and its quizzes (+ the questions they use, pointed at the copied questions).
 * `withChapterQuizzes`: also copy the quizzes that belong to the source chapter itself (chapter copy).
 * `orderFrom`: first `order` to give the copied lessons (else they keep their own).
 */
async function copyLessons(
    copier: Copier,
    lessonRows: Row[],
    t: { fromChapterId: string; toChapterId: string; courseId: string; categoryId: string; withChapterQuizzes?: boolean; orderFrom?: number; names?: Map<string, string> },
) {
    const lessonMap = new Map<string, string>();
    const questionMap = new Map<string, string>();
    let order = t.orderFrom;
    for (const l of lessonRows) {
        const newLessonId = randomUUID();
        lessonMap.set(l.id, newLessonId);
        const changes: Row = { id: newLessonId, chapter_id: t.toChapterId, course_id: t.courseId, category_id: t.categoryId };
        if (order !== undefined) changes.order = order++;
        if (t.names?.has(l.id)) changes.name = t.names.get(l.id);
        await copier.insert("lessons", l, changes);
        await copier.copyPrices("lesson", l.id, newLessonId);

        for (const idea of await copier.select("lesson_ideas", "lesson_id = ?", [l.id])) {
            await copier.insert("lesson_ideas", idea, { id: randomUUID(), lesson_id: newLessonId });
        }

        for (const q of await copier.select("questions", "lesson_id = ?", [l.id])) {
            const newQ = randomUUID();
            questionMap.set(q.id, newQ);
            await copier.insert("questions", q, { id: newQ, lesson_id: newLessonId });
            for (const o of await copier.select("question_options", "question_id = ?", [q.id])) {
                await copier.insert("question_options", o, { id: randomUUID(), question_id: newQ });
            }
            for (const a of await copier.select("question_answers", "question_id = ?", [q.id])) {
                await copier.insert("question_answers", a, { id: randomUUID(), question_id: newQ });
            }
        }

        for (const pq of await copier.select("parallel_questions", "lesson_id = ?", [l.id])) {
            const newPq = randomUUID();
            await copier.insert("parallel_questions", pq, {
                id: newPq, lesson_id: newLessonId, question_id: questionMap.get(pq.question_id) || pq.question_id,
            });
            for (const o of await copier.select("parallel_question_options", "question_id = ?", [pq.id])) {
                await copier.insert("parallel_question_options", o, { id: randomUUID(), question_id: newPq });
            }
        }
    }

    // quizzes of the lessons (and of the chapter itself for a chapter copy), with the questions they use
    const lessonIds = [...lessonMap.keys()];
    const where: string[] = [];
    const params: any[] = [];
    if (t.withChapterQuizzes) { where.push("chapter_id = ?"); params.push(t.fromChapterId); }
    if (lessonIds.length) { where.push(`lesson_id IN (${lessonIds.map(() => "?").join(", ")})`); params.push(...lessonIds); }
    const quizRows = where.length ? await copier.select("quizzes", where.join(" OR "), params) : [];
    for (const qz of quizRows) {
        const newQuiz = randomUUID();
        await copier.insert("quizzes", qz, {
            id: newQuiz,
            chapter_id: qz.chapter_id === t.fromChapterId ? t.toChapterId : qz.chapter_id,
            lesson_id: qz.lesson_id ? lessonMap.get(qz.lesson_id) || qz.lesson_id : null,
            course_id: t.courseId,
            category_id: t.categoryId,
        });
        for (const qq of await copier.select("quiz_questions", "quiz_id = ?", [qz.id])) {
            await copier.insert("quiz_questions", qq, {
                id: randomUUID(), quiz_id: newQuiz, question_id: questionMap.get(qq.question_id) || qq.question_id,
            });
        }
    }
    return lessonMap;
}

// POST /api/admin/lessons/:id/copy   { chapterId, name? }
// Copies one lesson (prices, files, ideas, questions, its quizzes) into any chapter of any course, as the last lesson.
export const copyLesson = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { chapterId, name } = req.body || {};
    if (!chapterId) throw new BadRequest("Choose the chapter to copy the lesson into");

    const conn = await pool.getConnection();
    const copier = new Copier(conn);
    try {
        const [[src]]: any = await conn.query(`SELECT * FROM lessons WHERE id = ?`, [id]);
        if (!src) throw new NotFound("Lesson not found");
        const [[target]]: any = await conn.query(`SELECT id, course_id, category_id FROM chapters WHERE id = ?`, [chapterId]);
        if (!target) throw new BadRequest("Chapter not found");
        const newName = String(name ?? src.name).trim();
        if (!newName) throw new BadRequest("Lesson name is required");
        const [dup]: any = await conn.query(
            `SELECT id FROM lessons WHERE chapter_id = ? AND TRIM(LOWER(name)) = TRIM(LOWER(?))`, [chapterId, newName]);
        if (dup.length) throw new BadRequest(`"${newName}" already exists in that chapter — give the copy another name`);

        await copier.init();
        await conn.beginTransaction();
        const [[mx]]: any = await conn.query(`SELECT IFNULL(MAX(\`order\`), 0) + 1 n FROM lessons WHERE chapter_id = ?`, [chapterId]);
        const lessonMap = await copyLessons(copier, [src], {
            fromChapterId: src.chapter_id, toChapterId: chapterId, courseId: target.course_id, categoryId: target.category_id,
            orderFrom: mx.n, names: new Map([[src.id, newName]]),
        });
        await conn.commit();
        return SuccessResponse(res, {
            message: `Copied lesson "${src.name}"`,
            lessonId: lessonMap.get(src.id),
            copied: copier.counts,
            filesCopied: copier.newFiles.length,
        }, 201);
    } catch (err) {
        try { await conn.rollback(); } catch { /* not started */ }
        await Promise.all(copier.newFiles.map((f) => fs.unlink(f).catch(() => {})));
        throw err;
    } finally {
        conn.release();
    }
};

export const copyChapter = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { courseId, semesterId, name } = req.body || {};
    if (!courseId) throw new BadRequest("Choose the course to copy the chapter into");

    const conn = await pool.getConnection();
    const copier = new Copier(conn);
    try {
        const [[src]]: any = await conn.query(`SELECT * FROM chapters WHERE id = ?`, [id]);
        if (!src) throw new NotFound("Chapter not found");
        const [[course]]: any = await conn.query(`SELECT id, category_id FROM courses WHERE id = ?`, [courseId]);
        if (!course) throw new BadRequest("Course not found");
        let semId: string | null = semesterId || null;
        if (semId) {
            const [[sem]]: any = await conn.query(`SELECT course_id FROM semesters WHERE id = ?`, [semId]);
            if (!sem) throw new BadRequest("Semester not found");
            if (sem.course_id !== courseId) throw new BadRequest("The semester does not belong to that course");
        }
        const newName = String(name ?? src.name).trim();
        if (!newName) throw new BadRequest("Chapter name is required");
        const [dup]: any = await conn.query(
            `SELECT id FROM chapters WHERE course_id = ? AND ${semId ? "semester_id = ?" : "semester_id IS NULL"} AND TRIM(LOWER(name)) = TRIM(LOWER(?))`,
            semId ? [courseId, semId, newName] : [courseId, newName]);
        if (dup.length) throw new BadRequest(`"${newName}" already exists in that course — give the copy another name`);

        await copier.init();
        await conn.beginTransaction();

        // the chapter (last in the target course) + its prices
        const [[mx]]: any = await conn.query(`SELECT IFNULL(MAX(\`order\`), 0) + 1 n FROM chapters WHERE course_id = ?`, [courseId]);
        const newChapterId = randomUUID();
        await copier.insert("chapters", src, {
            id: newChapterId, name: newName, course_id: courseId, semester_id: semId, category_id: course.category_id, order: mx.n,
        });
        await copier.copyPrices("chapter", src.id, newChapterId);

        // its lessons (with everything in them) and its quizzes
        const lessonRows = await copier.select("lessons", "chapter_id = ? ORDER BY `order`", [src.id]);
        const lessonMap = await copyLessons(copier, lessonRows, {
            fromChapterId: src.id, toChapterId: newChapterId, courseId, categoryId: course.category_id, withChapterQuizzes: true,
        });

        await conn.commit();
        return SuccessResponse(res, {
            message: `Copied "${src.name}" with ${lessonMap.size} lesson${lessonMap.size === 1 ? "" : "s"}`,
            chapterId: newChapterId,
            copied: copier.counts,
            filesCopied: copier.newFiles.length,
        }, 201);
    } catch (err) {
        try { await conn.rollback(); } catch { /* not started */ }
        await Promise.all(copier.newFiles.map((f) => fs.unlink(f).catch(() => {})));
        throw err;
    } finally {
        conn.release();
    }
};
