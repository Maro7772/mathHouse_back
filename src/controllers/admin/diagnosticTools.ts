// Admin → diagnostic tests: build several balanced tests for a course from its question bank, see the results of a
// test (every student, class averages per chapter, the hardest questions), open any student's full report, and let a
// student take a test again.
import { Request, Response } from "express";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { db } from "../../models/connection";
import {
    courses, diagnosticExam, diagnosticExamQuestions, questions, questionOptions, lessons, chapters, rawScore,
    diagnosticExamAttempt, studentDiagnosticAnswers,
} from "../../models/schema";
import { Student } from "../../models/schema/admin/Student";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { buildDiagnosticReport, levelOf, LEVELS } from "../user/diagnosticReport";

const int = (v: any, def: number, min: number, max: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

/** A small seeded shuffle, so the same course always gives the same mix for the same batch. */
function shuffle<T>(xs: T[], seed: number) {
    const a = [...xs];
    let s = seed || 1;
    for (let i = a.length - 1; i > 0; i--) {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        const j = s % (i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

/**
 * POST /api/admin/diagnosticExam/generate
 * { courseId, count = 5, questionsPerExam = 20, duration?, passPercent = 60, rawScoreId?, isActive = true }
 * Builds `count` tests from the course's question bank. Each test covers every chapter (in proportion to how many
 * questions the chapter has), mixes difficulty levels and question types, and the tests share as few questions as
 * the bank allows (questions already in this course's diagnostic tests are used last).
 */
export const generateDiagnosticExams = async (req: Request, res: Response) => {
    const { courseId } = req.body || {};
    if (!courseId) throw new BadRequest("Choose the course");
    const [course] = await db.select({ id: courses.id, name: courses.name }).from(courses).where(eq(courses.id, courseId));
    if (!course) throw new NotFound("Course not found");
    const count = int(req.body.count, 5, 1, 10);
    const perExam = int(req.body.questionsPerExam, 20, 5, 100);
    const duration = int(req.body.duration, Math.max(20, Math.round(perExam * 1.5)), 5, 300);
    const passPercent = int(req.body.passPercent, 60, 1, 100);
    const isActive = req.body.isActive !== false;

    // the bank: questions of this course's lessons that can be graded (a correct option / correct grid-in answer)
    const bank = await db.select({
        id: questions.id, type: questions.answerType, difficulty: questions.difficulty, questionType: questions.questionType,
        lessonId: lessons.id, lessonOrder: lessons.order, chapterId: chapters.id, chapterName: chapters.name, chapterOrder: chapters.order,
    })
        .from(questions)
        .innerJoin(lessons, eq(lessons.id, questions.lessonId))
        .innerJoin(chapters, eq(chapters.id, lessons.chapterId))
        .where(and(
            eq(lessons.courseId, courseId),
            sql`EXISTS (SELECT 1 FROM question_options o WHERE o.question_id = ${questions.id} AND o.is_correct = 1)`,
        ));
    if (bank.length < 5) throw new BadRequest(`This course has only ${bank.length} gradable question${bank.length === 1 ? "" : "s"} in the question bank — add questions first`);
    const size = Math.min(perExam, bank.length);

    // practice ("Parallel") questions and questions already in this course's tests go last
    const used = new Set((await db.select({ q: diagnosticExamQuestions.questionId }).from(diagnosticExamQuestions)
        .innerJoin(diagnosticExam, eq(diagnosticExam.id, diagnosticExamQuestions.diagnosticExamId))
        .where(eq(diagnosticExam.courseId, courseId))).map(r => r.q));
    const usage = new Map<string, number>(); // how often a question was picked in this batch
    const cost = (q: typeof bank[number]) => (usage.get(q.id) ?? 0) * 10 + (used.has(q.id) ? 3 : 0) + (q.questionType === "Parallel" ? 2 : 0);

    // chapters, in course order, with their share of each test
    const byChapter = new Map<string, typeof bank>();
    for (const q of bank) byChapter.set(q.chapterId, [...(byChapter.get(q.chapterId) ?? []), q]);
    const chapterList = [...byChapter.entries()].sort((x, y) => (x[1][0].chapterOrder ?? 0) - (y[1][0].chapterOrder ?? 0));
    const quota = (n: number) => {
        // at least one question per chapter (when the test is big enough), the rest by the chapter's size
        const out = new Map<string, number>();
        let left = n;
        if (n >= chapterList.length) for (const [id] of chapterList) { out.set(id, 1); left--; }
        const weights = chapterList.map(([id, qs]) => ({ id, w: qs.length / bank.length, max: qs.length }));
        while (left > 0) {
            const pick = weights
                .filter(w => (out.get(w.id) ?? 0) < w.max)
                .sort((a, b) => (a.w * n - (out.get(a.id) ?? 0)) < (b.w * n - (out.get(b.id) ?? 0)) ? 1 : -1)[0];
            if (!pick) break;
            out.set(pick.id, (out.get(pick.id) ?? 0) + 1);
            left--;
        }
        return out;
    };

    // raw score: the one chosen, else the course's own, else a new "100 points" one for the course
    let raw = req.body.rawScoreId
        ? (await db.select().from(rawScore).where(eq(rawScore.id, req.body.rawScoreId)))[0]
        : (await db.select().from(rawScore).where(eq(rawScore.courseId, courseId)).orderBy(asc(rawScore.createdAt)))[0];
    if (req.body.rawScoreId && !raw) throw new BadRequest("Raw score not found");
    if (!raw) {
        const id = randomUUID();
        await db.insert(rawScore).values({ id, name: "Diagnostic — 100 points", courseId, score: 100, is_giftingScore: false, giftingScore: 0 });
        raw = (await db.select().from(rawScore).where(eq(rawScore.id, id)))[0];
    }
    const points = raw.score - (raw.is_giftingScore ? raw.giftingScore : 0);
    // the pass mark is on the whole scale (the score includes the free "gift" points)
    const passScore = Math.max(1, Math.round((raw.score * passPercent) / 100));
    const perQuestion = Math.round(points / size);

    const [{ n: existing }] = await db.select({ n: sql<number>`COUNT(*)` }).from(diagnosticExam).where(eq(diagnosticExam.courseId, courseId));
    const made: any[] = [];
    for (let k = 0; k < count; k++) {
        const want = quota(size);
        const chosen: typeof bank = [];
        chapterList.forEach(([chapterId, qs], ci) => {
            const n = want.get(chapterId) ?? 0;
            if (!n) return;
            // spread over the chapter's lessons and difficulty levels: cheapest first, then rotate lessons
            const ordered = shuffle(qs, (k + 1) * 7919 + ci * 104729).sort((a, b) => cost(a) - cost(b));
            const byLesson = new Map<string, typeof qs>();
            for (const q of ordered) byLesson.set(q.lessonId, [...(byLesson.get(q.lessonId) ?? []), q]);
            const queues = [...byLesson.values()];
            const levels = new Set<string>();
            let i = 0;
            while (chosen.filter(c => c.chapterId === chapterId).length < n && queues.some(qu => qu.length)) {
                const qu = queues[i++ % queues.length];
                if (!qu.length) continue;
                // prefer a difficulty level this chapter doesn't have yet in this test
                const idx = Math.max(0, qu.findIndex(q => !levels.has(q.difficulty) && cost(q) === cost(qu[0])));
                const [q] = qu.splice(idx, 1);
                levels.add(q.difficulty);
                chosen.push(q);
            }
        });
        chosen.forEach(q => usage.set(q.id, (usage.get(q.id) ?? 0) + 1));
        chosen.sort((a, b) => (a.chapterOrder ?? 0) - (b.chapterOrder ?? 0) || (a.lessonOrder ?? 0) - (b.lessonOrder ?? 0) || a.difficulty.localeCompare(b.difficulty));

        const id = randomUUID();
        const title = `${course.name} — Diagnostic ${Number(existing) + k + 1}`;
        await db.insert(diagnosticExam).values({
            id, title, description: `${chosen.length} questions across ${new Set(chosen.map(c => c.chapterId)).size} chapters`,
            duration, totalScore: raw.score, passScore, rawScoreId: raw.id, numberOfQuestions: chosen.length, courseId, isActive, calculators: [],
            createdAt: new Date(Date.now() + k * 1000), // Diagnostic 1, 2, 3… list in their order
        });
        const base = Date.now();
        await db.insert(diagnosticExamQuestions).values(chosen.map((q, i) => ({
            id: randomUUID(), diagnosticExamId: id, questionId: q.id, score: perQuestion,
            createdAt: new Date(base + i * 1000), // keeps the test's question order
        })));
        made.push({
            id, title, questions: chosen.length, chapters: new Set(chosen.map(c => c.chapterId)).size,
            difficulty: Object.fromEntries(["A", "B", "C", "D", "E"].map(d => [d, chosen.filter(c => c.difficulty === d).length]).filter(([, v]) => v)),
            gridIn: chosen.filter(c => c.type === "Grid in").length,
        });
    }
    const all = made.flatMap(m => m.questions);
    return SuccessResponse(res, {
        message: `${made.length} diagnostic test${made.length === 1 ? "" : "s"} created for ${course.name}`,
        exams: made, duration, passScore, totalScore: raw.score, rawScore: { id: raw.id, name: raw.name },
        bank: bank.length, questionsUsed: new Set([...usage.keys()]).size, questionsPicked: all.reduce((a: number, b: number) => a + b, 0),
    }, 201);
};

/** GET /api/admin/diagnosticExam/:id/results — every student's result, class averages per chapter, item analysis */
export const getDiagnosticResults = async (req: Request, res: Response) => {
    const [exam] = await db.select({
        id: diagnosticExam.id, title: diagnosticExam.title, duration: diagnosticExam.duration, totalScore: diagnosticExam.totalScore,
        passScore: diagnosticExam.passScore, isActive: diagnosticExam.isActive, courseId: courses.id, courseName: courses.name,
    }).from(diagnosticExam).leftJoin(courses, eq(courses.id, diagnosticExam.courseId)).where(eq(diagnosticExam.id, req.params.id));
    if (!exam) throw new NotFound("Diagnostic test not found");

    const attempts = await db.select({
        id: diagnosticExamAttempt.id, studentId: diagnosticExamAttempt.studentId, score: diagnosticExamAttempt.score,
        isCompleted: diagnosticExamAttempt.isCompleted, startedAt: diagnosticExamAttempt.startedAt, endedAt: diagnosticExamAttempt.endedAt,
        firstName: Student.firstname, lastName: Student.lastname, phone: Student.phone,
    }).from(diagnosticExamAttempt)
        .leftJoin(Student, eq(Student.id, diagnosticExamAttempt.studentId))
        .where(eq(diagnosticExamAttempt.diagnosticExamId, exam.id));
    const done = attempts.filter(a => a.isCompleted);
    const total = exam.totalScore || 0;
    const pct = (s: number | null) => (total ? Math.round(((s ?? 0) / total) * 1000) / 10 : null);

    const qs = await db.select({
        id: questions.id, text: questions.question, image: questions.image, type: questions.answerType, difficulty: questions.difficulty,
        lessonName: lessons.name, chapterId: chapters.id, chapterName: chapters.name, chapterOrder: chapters.order,
    }).from(diagnosticExamQuestions)
        .innerJoin(questions, eq(questions.id, diagnosticExamQuestions.questionId))
        .leftJoin(lessons, eq(lessons.id, questions.lessonId))
        .leftJoin(chapters, eq(chapters.id, lessons.chapterId))
        .where(eq(diagnosticExamQuestions.diagnosticExamId, exam.id))
        .orderBy(asc(diagnosticExamQuestions.createdAt), asc(diagnosticExamQuestions.id));
    const answers = done.length && qs.length
        ? await db.select({ attemptId: studentDiagnosticAnswers.attemptId, questionId: studentDiagnosticAnswers.questionId, isCorrect: studentDiagnosticAnswers.isCorrect, optionId: studentDiagnosticAnswers.studentAnswerId, typed: studentDiagnosticAnswers.studentGridInAnswer })
            .from(studentDiagnosticAnswers).where(inArray(studentDiagnosticAnswers.attemptId, done.map(d => d.id)))
        : [];

    const items = qs.map((q, i) => {
        const rows = answers.filter(a => a.questionId === q.id);
        const right = rows.filter(r => r.isCorrect).length;
        const blank = rows.filter(r => !r.optionId && !(r.typed || "").trim()).length;
        return {
            number: i + 1, id: q.id, text: q.text, image: q.image, type: q.type, difficulty: q.difficulty, lesson: q.lessonName, chapter: q.chapterName,
            answered: rows.length, correctPercent: rows.length ? Math.round((right / rows.length) * 100) : null,
            blankPercent: rows.length ? Math.round((blank / rows.length) * 100) : null,
        };
    });
    const chapterMap = new Map<string, { id: string; name: string; order: number; right: number; all: number }>();
    for (const q of qs) {
        if (!q.chapterId) continue;
        const c = chapterMap.get(q.chapterId) ?? { id: q.chapterId, name: q.chapterName ?? "", order: q.chapterOrder ?? 0, right: 0, all: 0 };
        const rows = answers.filter(a => a.questionId === q.id);
        c.right += rows.filter(r => r.isCorrect).length;
        c.all += rows.length;
        chapterMap.set(q.chapterId, c);
    }
    const scores = done.map(d => d.score ?? 0);
    return SuccessResponse(res, {
        exam: { ...exam, questions: qs.length },
        stats: {
            started: attempts.length, finished: done.length, inProgress: attempts.length - done.length,
            averagePercent: scores.length ? pct(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
            highestPercent: scores.length ? pct(Math.max(...scores)) : null,
            lowestPercent: scores.length ? pct(Math.min(...scores)) : null,
            passRate: scores.length ? Math.round((scores.filter(s => s >= exam.passScore).length / scores.length) * 100) : null,
        },
        students: attempts.map(a => {
            const p = a.isCompleted ? pct(a.score) : null;
            const mine = answers.filter(x => x.attemptId === a.id);
            const accuracy = a.isCompleted && qs.length ? Math.round((mine.filter(x => x.isCorrect).length / qs.length) * 1000) / 10 : null;
            const lv = levelOf(accuracy);
            return {
                attemptId: a.id, studentId: a.studentId, name: `${a.firstName ?? ""} ${a.lastName ?? ""}`.trim(), phone: a.phone,
                status: a.isCompleted ? "finished" : "in_progress", score: a.isCompleted ? a.score : null, percent: p, accuracy,
                correct: a.isCompleted ? mine.filter(x => x.isCorrect).length : null,
                passed: a.isCompleted ? (a.score ?? 0) >= exam.passScore : null, level: lv, levelLabel: lv ? LEVELS[lv] : null,
                date: a.isCompleted ? a.endedAt : a.startedAt,
                minutes: a.isCompleted && a.startedAt && a.endedAt ? Math.max(1, Math.round((new Date(a.endedAt).getTime() - new Date(a.startedAt).getTime()) / 60000)) : null,
            };
        }).sort((x, y) => (y.percent ?? -1) - (x.percent ?? -1)),
        chapters: [...chapterMap.values()].sort((a, b) => a.order - b.order)
            .map(c => ({ id: c.id, name: c.name, correctPercent: c.all ? Math.round((c.right / c.all) * 100) : null })),
        questions: items,
    });
};

/** GET /api/admin/diagnosticExam/attempts/:attemptId/report — any student's full report */
export const getDiagnosticAttemptReportAdmin = async (req: Request, res: Response) => {
    return SuccessResponse(res, { data: await buildDiagnosticReport(req.params.attemptId) });
};

/** DELETE /api/admin/diagnosticExam/attempts/:attemptId — removes the attempt so the student can take the test again */
export const resetDiagnosticAttempt = async (req: Request, res: Response) => {
    const [a] = await db.select({ id: diagnosticExamAttempt.id }).from(diagnosticExamAttempt).where(eq(diagnosticExamAttempt.id, req.params.attemptId));
    if (!a) throw new NotFound("Attempt not found");
    await db.delete(studentDiagnosticAnswers).where(eq(studentDiagnosticAnswers.attemptId, a.id));
    await db.delete(diagnosticExamAttempt).where(eq(diagnosticExamAttempt.id, a.id));
    return SuccessResponse(res, { message: "Attempt removed — the student can take the test again" });
};

/** GET /api/admin/diagnosticExam/generate/preview?courseId — how many gradable questions the course has, per chapter */
export const previewDiagnosticBank = async (req: Request, res: Response) => {
    const courseId = String(req.query.courseId || "");
    if (!courseId) throw new BadRequest("Choose the course");
    const rows = await db.select({ chapterId: chapters.id, name: chapters.name, order: chapters.order, n: sql<number>`COUNT(DISTINCT ${questions.id})` })
        .from(questions)
        .innerJoin(lessons, eq(lessons.id, questions.lessonId))
        .innerJoin(chapters, eq(chapters.id, lessons.chapterId))
        .innerJoin(questionOptions, and(eq(questionOptions.questionId, questions.id), eq(questionOptions.isCorrect, true)))
        .where(eq(lessons.courseId, courseId))
        .groupBy(chapters.id, chapters.name, chapters.order);
    const raws = await db.select({ id: rawScore.id, name: rawScore.name, score: rawScore.score }).from(rawScore).where(eq(rawScore.courseId, courseId));
    const [{ n: tests }] = await db.select({ n: sql<number>`COUNT(*)` }).from(diagnosticExam).where(eq(diagnosticExam.courseId, courseId));
    const [course] = await db.select({ id: courses.id, name: courses.name }).from(courses).where(eq(courses.id, courseId));
    return SuccessResponse(res, {
        course: course ?? null,
        questions: rows.reduce((a, r) => a + Number(r.n), 0),
        chapters: rows.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(r => ({ id: r.chapterId, name: r.name, questions: Number(r.n) })),
        rawScores: raws, existingTests: Number(tests),
    });
};
