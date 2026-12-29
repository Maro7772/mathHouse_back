// The full report of one finished diagnostic exam attempt: score and level, every question reviewed, results by
// chapter / lesson / difficulty / question type, how the student compares with everyone who took the same test,
// strengths, what to work on (a study plan in order), and a written summary.
// Used by the student (their own attempt), the parent (their child's) and admin (any attempt).
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    courses, diagnosticExam, diagnosticExamQuestions, questions, questionOptions, questionAnswers,
    diagnosticExamAttempt, studentDiagnosticAnswers, lessons, chapters,
} from "../../models/schema";
import { Student } from "../../models/schema/admin/Student";
import { resolveSolutionVideo } from "../../utils/mistakes";
import { BadRequest, NotFound } from "../../Errors";

export type Level = "excellent" | "good" | "fair" | "weak";
export const LEVELS: Record<Level, string> = { excellent: "Excellent", good: "Good", fair: "Fair", weak: "Needs support" };
export const levelOf = (pct: number | null): Level | null =>
    pct == null ? null : pct >= 85 ? "excellent" : pct >= 70 ? "good" : pct >= 50 ? "fair" : "weak";
const pctOf = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);

type Row = { key: string; name: string; order: number; correct: number; total: number; skipped: number };
const group = (items: any[], keyOf: (q: any) => { key: string; name: string; order: number } | null) => {
    const map = new Map<string, Row>();
    for (const q of items) {
        const k = keyOf(q);
        if (!k) continue;
        const row = map.get(k.key) ?? { ...k, correct: 0, total: 0, skipped: 0 };
        row.total++;
        if (q.isCorrect) row.correct++;
        if (q.skipped) row.skipped++;
        map.set(k.key, row);
    }
    return [...map.values()]
        .map(r => ({ id: r.key, name: r.name, order: r.order, correct: r.correct, total: r.total, skipped: r.skipped, percent: pctOf(r.correct, r.total), level: levelOf(pctOf(r.correct, r.total)) }))
        .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, undefined, { numeric: true }));
};

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** opts.studentId: only that student's attempt (student / parent); omitted for admin. */
export async function buildDiagnosticReport(attemptId: string, opts: { studentId?: string } = {}) {
    const [a] = await db.select({
        id: diagnosticExamAttempt.id, studentId: diagnosticExamAttempt.studentId, score: diagnosticExamAttempt.score,
        isCompleted: diagnosticExamAttempt.isCompleted, startedAt: diagnosticExamAttempt.startedAt, endedAt: diagnosticExamAttempt.endedAt,
        examId: diagnosticExam.id, title: diagnosticExam.title, description: diagnosticExam.description, duration: diagnosticExam.duration,
        totalScore: diagnosticExam.totalScore, passScore: diagnosticExam.passScore, numberOfQuestions: diagnosticExam.numberOfQuestions,
        courseId: courses.id, courseName: courses.name,
        firstName: Student.firstname, lastName: Student.lastname,
    })
        .from(diagnosticExamAttempt)
        .innerJoin(diagnosticExam, eq(diagnosticExam.id, diagnosticExamAttempt.diagnosticExamId))
        .leftJoin(courses, eq(courses.id, diagnosticExam.courseId))
        .leftJoin(Student, eq(Student.id, diagnosticExamAttempt.studentId))
        .where(eq(diagnosticExamAttempt.id, attemptId));
    if (!a || (opts.studentId && a.studentId !== opts.studentId)) throw new NotFound("Diagnostic attempt not found");
    if (!a.isCompleted) throw new BadRequest("This diagnostic test isn't finished yet");

    // the exam's questions, in exam order, with their lesson and chapter
    const qs = await db.select({
        id: questions.id, text: questions.question, image: questions.image, type: questions.answerType, difficulty: questions.difficulty,
        lessonId: lessons.id, lessonName: lessons.name, lessonOrder: lessons.order,
        chapterId: chapters.id, chapterName: chapters.name, chapterOrder: chapters.order,
    })
        .from(diagnosticExamQuestions)
        .innerJoin(questions, eq(questions.id, diagnosticExamQuestions.questionId))
        .leftJoin(lessons, eq(lessons.id, questions.lessonId))
        .leftJoin(chapters, eq(chapters.id, lessons.chapterId))
        .where(eq(diagnosticExamQuestions.diagnosticExamId, a.examId))
        .orderBy(asc(diagnosticExamQuestions.createdAt), asc(diagnosticExamQuestions.id));
    const qIds = qs.map(q => q.id);
    const [answers, options, solutions] = qIds.length ? await Promise.all([
        db.select().from(studentDiagnosticAnswers).where(eq(studentDiagnosticAnswers.attemptId, a.id)),
        db.select({ id: questionOptions.id, questionId: questionOptions.questionId, answer: questionOptions.answer, isCorrect: questionOptions.isCorrect, order: questionOptions.order })
            .from(questionOptions).where(inArray(questionOptions.questionId, qIds)),
        db.select({ questionId: questionAnswers.questionId, id: questionAnswers.id, pdf: questionAnswers.pdf, video: questionAnswers.video, image: questionAnswers.image, text: questionAnswers.text })
            .from(questionAnswers).where(inArray(questionAnswers.questionId, qIds)),
    ]) : [[], [], []];
    const ansOf = new Map(answers.map(x => [x.questionId, x]));

    const items = qs.map((q, i) => {
        const an = ansOf.get(q.id);
        // choices are often pictures with no text: then a choice is named by its letter (A, B, C, D)
        const opts = options.filter(o => o.questionId === q.id)
            .sort((x, y) => String(x.order ?? "").localeCompare(String(y.order ?? "")))
            .map((o, k) => ({ ...o, answer: (o.answer || "").trim() || `Choice ${(o.order || "").trim() || "ABCDEFGH"[k] || k + 1}` }));
        const grid = q.type === "Grid in";
        const chosen = an?.studentAnswerId ? opts.find(o => o.id === an.studentAnswerId) : null;
        const typed = an?.studentGridInAnswer?.trim() || null;
        const skipped = grid ? !typed : !an?.studentAnswerId;
        return {
            number: i + 1, id: q.id, text: q.text, image: q.image, type: q.type, difficulty: q.difficulty,
            lesson: q.lessonId ? { id: q.lessonId, name: q.lessonName } : null,
            chapter: q.chapterId ? { id: q.chapterId, name: q.chapterName } : null,
            isCorrect: !!an?.isCorrect, skipped,
            yourAnswer: grid ? typed : chosen?.answer ?? null,
            correctAnswers: opts.filter(o => o.isCorrect).map(o => o.answer),
            options: grid ? [] : opts.map(o => ({ id: o.id, answer: o.answer, isCorrect: !!o.isCorrect, chosen: o.id === an?.studentAnswerId })),
            solutions: solutions.filter(s => s.questionId === q.id).map(s => ({ id: s.id, pdf: s.pdf, video: resolveSolutionVideo(s.video), image: s.image, text: s.text })),
            _chapterOrder: q.chapterOrder ?? 0, _lessonOrder: q.lessonOrder ?? 0,
        };
    });

    const n = items.length;
    const correct = items.filter(q => q.isCorrect).length;
    const skipped = items.filter(q => q.skipped).length;
    const wrong = n - correct - skipped;
    const total = a.totalScore || 0;
    const score = a.score ?? 0;
    const percent = total ? pctOf(score, total) : pctOf(correct, n);
    const passed = score >= (a.passScore ?? 0);
    // the level is about how many questions were right (the score may include free "gift" points)
    const accuracy = pctOf(correct, n);
    const start = a.startedAt ? new Date(a.startedAt).getTime() : null;
    const end = a.endedAt ? new Date(a.endedAt).getTime() : null;
    const minutesUsed = start && end && end > start ? Math.min(a.duration, Math.max(1, Math.round((end - start) / 60000))) : null;

    const byChapter = group(items, q => q.chapter ? { key: q.chapter.id, name: q.chapter.name, order: q._chapterOrder } : null);
    const byLesson = group(items, q => q.lesson ? { key: q.lesson.id, name: q.lesson.name, order: q._chapterOrder * 1000 + q._lessonOrder } : null)
        .map(l => ({ ...l, chapter: items.find(q => q.lesson?.id === l.id)?.chapter ?? null }));
    const byDifficulty = group(items, q => q.difficulty ? { key: q.difficulty, name: `Level ${q.difficulty}`, order: "ABCDE".indexOf(q.difficulty) } : null);
    const byType = group(items, q => ({ key: q.type, name: q.type === "Grid in" ? "Grid-in (type the answer)" : "Multiple choice", order: q.type === "MCQ" ? 0 : 1 }));

    // everyone who finished this test: average, rank, percentile
    const peers = await db.select({ id: diagnosticExamAttempt.id, score: diagnosticExamAttempt.score })
        .from(diagnosticExamAttempt)
        .where(and(eq(diagnosticExamAttempt.diagnosticExamId, a.examId), eq(diagnosticExamAttempt.isCompleted, true)));
    const scores = peers.map(p => p.score ?? 0);
    const others = peers.filter(p => p.id !== a.id).map(p => p.score ?? 0);
    const comparison = {
        students: peers.length,
        averagePercent: total && scores.length ? pctOf(scores.reduce((x, y) => x + y, 0) / scores.length, total) : null,
        rank: 1 + others.filter(s => s > score).length,
        betterThanPercent: others.length ? Math.round((others.filter(s => s < score).length / others.length) * 100) : null,
    };

    // strengths / what to work on (chapters with at least 2 questions say more than one lucky answer)
    const solid = byChapter.filter(c => c.total >= 2 || byChapter.length <= 2);
    const strengths = solid.filter(c => (c.percent ?? 0) >= 80).sort((x, y) => (y.percent ?? 0) - (x.percent ?? 0));
    const weaknesses = solid.filter(c => (c.percent ?? 0) < 60).sort((x, y) => (x.percent ?? 0) - (y.percent ?? 0));

    // study plan: weakest chapter first, then inside it the lessons with the most lost questions
    const missedLessons = byLesson.filter(l => l.correct < l.total);
    const chapterRank = new Map(byChapter.map(c => [c.id, c.percent ?? 0]));
    const studyPlan = missedLessons
        .map(l => ({ lessonId: l.id, lessonName: l.name, chapter: l.chapter, missed: l.total - l.correct, total: l.total, percent: l.percent }))
        .sort((x, y) => (chapterRank.get(x.chapter?.id ?? "") ?? 0) - (chapterRank.get(y.chapter?.id ?? "") ?? 0) || y.missed - x.missed)
        .map((l, i) => ({ step: i + 1, ...l, priority: (l.percent ?? 0) < 50 ? "high" : "medium" }));

    // the written summary
    const first = (a.firstName || "The student").trim();
    const level = levelOf(accuracy);
    const summary: string[] = [];
    summary.push(`${first} scored ${score} of ${total} — ${correct} of ${n} questions right (${accuracy ?? 0}%), level: ${level ? LEVELS[level] : "—"}. ${passed ? `That passes this test (pass mark ${a.passScore}).` : `That is below the pass mark of ${a.passScore}.`}`);
    summary.push(`${wrong ? `${wrong} wrong` : "No wrong answers"}${skipped ? `, ${skipped} left blank` : ""}${minutesUsed ? `; finished in ${minutesUsed} of ${a.duration} minutes` : ""}.`);
    if (strengths.length) summary.push(`Strongest: ${list(strengths.slice(0, 3).map(c => `${c.name} (${c.percent}%)`))}.`);
    if (weaknesses.length) summary.push(`Needs the most work: ${list(weaknesses.slice(0, 3).map(c => `${c.name} (${c.percent}%)`))}.`);
    const diffs = byDifficulty.filter(d => d.total >= 2);
    if (diffs.length >= 2) {
        const easy = diffs[0], hard = diffs[diffs.length - 1];
        if ((easy.percent ?? 0) - (hard.percent ?? 0) >= 25) summary.push(`Handles ${easy.name} questions well (${easy.percent}%) but drops on ${hard.name} (${hard.percent}%): the next step is harder, multi-step problems.`);
        else if ((easy.percent ?? 0) < 60) summary.push(`Even ${easy.name} questions are at ${easy.percent}%: the basics of these topics need to be rebuilt first.`);
    }
    const mcq = byType.find(t => t.id === "MCQ"), gridIn = byType.find(t => t.id === "Grid in");
    if (mcq && gridIn && mcq.total >= 2 && gridIn.total >= 2 && (mcq.percent ?? 0) - (gridIn.percent ?? 0) >= 25)
        summary.push(`Grid-in questions (typing the answer, ${gridIn.percent}%) are much weaker than multiple choice (${mcq.percent}%): practise working each problem to a final value instead of checking the choices.`);
    if (skipped >= Math.max(2, Math.ceil(n * 0.15))) summary.push(`${skipped} questions were left blank — there is no penalty for guessing, so every question should get an answer.`);
    if (minutesUsed != null && a.duration) {
        if (minutesUsed >= a.duration * 0.95 && skipped > 0) summary.push("Time ran short: practise timed sets to build speed.");
        else if (minutesUsed <= a.duration * 0.4 && (accuracy ?? 0) < 70) summary.push(`Finished in ${minutesUsed} of ${a.duration} minutes with mistakes — slowing down and checking each answer would raise the score.`);
    }
    if (comparison.students > 1 && comparison.betterThanPercent != null) summary.push(`Better than ${comparison.betterThanPercent}% of the ${comparison.students - 1} other students who took this test (rank ${comparison.rank} of ${comparison.students}).`);
    if (studyPlan.length) summary.push(`Start with: ${list(studyPlan.slice(0, 3).map(s => s.lessonName || "—"))}.`);
    else if (n) summary.push("Every question was right — ready for the next level.");

    return {
        attempt: { id: a.id, startedAt: a.startedAt, finishedAt: a.endedAt, minutesUsed },
        student: { id: a.studentId, name: `${a.firstName ?? ""} ${a.lastName ?? ""}`.trim() },
        exam: { id: a.examId, title: a.title, description: a.description, duration: a.duration, totalScore: total, passScore: a.passScore, questions: n },
        course: a.courseId ? { id: a.courseId, name: a.courseName } : null,
        result: { score, total, percent, accuracy, passed, level, levelLabel: level ? LEVELS[level] : null, correct, wrong, skipped },
        comparison,
        byChapter, byLesson, byDifficulty, byType,
        strengths, weaknesses, studyPlan,
        summary,
        questions: items.map(({ _chapterOrder, _lessonOrder, ...q }) => q),
    };
}
