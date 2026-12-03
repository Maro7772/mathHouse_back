// Student coach — GET /api/user/coach
// What the student should know or do now, worked out live from their data (so a reminder disappears by itself once
// it's done): a live session starting soon, extra homework due / late, lessons to study again because of mistakes in
// their latest quizzes and exams, quizzes still to solve, exams assigned to them, access to a course ending soon,
// live sessions running out, a study plan waiting for an answer — and some encouragement when they do well.
// The student site shows them as toasts, in a "For you" card on Home and in the notifications bell.
//
// Each nudge: { key, kind, level: "urgent" | "soon" | "normal" | "win", title, text, action: { label, to }, minutes? }
// `key` changes when the situation changes (e.g. homework becomes late), so a dismissed reminder comes back then.
import { Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "../../models/connection";
import { SuccessResponse } from "../../utils/response";
import { cairoNow } from "../../utils/cairoTime";
import { getRemainingHomework } from "./Quizzes";

type Level = "urgent" | "soon" | "normal" | "win";
type Nudge = {
    key: string; kind: string; level: Level; title: string; text: string;
    action: { label: string; to: string } | null; minutes?: number | null;
};
const RANK: Record<Level, number> = { urgent: 0, soon: 1, normal: 2, win: 3 };
const MISTAKE_DAYS = 21;

const rowsOf = (r: any) => ((Array.isArray(r) ? r[0] : r?.rows) ?? []) as any[];
const plural = (n: number, w: string, ws = `${w}s`) => `${n} ${n === 1 ? w : ws}`;
/** "in 2 hours" / "in 3 days" / "2 days ago" from minutes (negative = past) */
const inTime = (m: number) => {
    const a = Math.abs(m);
    const t = a < 60 ? plural(Math.max(1, a), "minute") : a < 60 * 24 ? plural(Math.round(a / 60), "hour") : plural(Math.round(a / 1440), "day");
    return m >= 0 ? `in ${t}` : `${t} ago`;
};
const clock = (hhmm: string) => {
    const [h, m] = String(hhmm).split(":").map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

/** Run another student endpoint's handler and get its payload (one source of truth for "quizzes to solve"). */
async function payloadOf(handler: (req: Request, res: Response) => Promise<any>, req: Request, query: any = {}) {
    let out: any;
    const res: any = { status() { return res; }, json(b: any) { out = b; return res; } };
    await handler(Object.assign(Object.create(req), { query }), res);
    return out?.data;
}

export const getCoach = async (req: Request, res: Response) => {
    const studentId = (req as any).user.id as string;
    const { stamp } = cairoNow();
    const today = stamp.slice(0, 10);
    const nudges: Nudge[] = [];
    const safe = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { console.error("[coach]", e); } };

    await Promise.all([
        // 1) a live session starting within the next 30 hours (Cairo wall clock, like the sessions themselves)
        safe(async () => {
            const rows = rowsOf(await db.execute(sql`
                SELECT s.id, s.name, TIME_FORMAT(s.time_from, '%H:%i') AS timeFrom,
                       DATE_FORMAT(COALESCE(s.session_date, s.start_date), '%Y-%m-%d') AS day,
                       TIMESTAMPDIFF(MINUTE, ${stamp}, CONCAT(DATE_FORMAT(COALESCE(s.session_date, s.start_date), '%Y-%m-%d'), ' ', TIME_FORMAT(s.time_from, '%H:%i:%s'))) AS minutes
                FROM sessions s
                WHERE s.status = 'scheduled'
                  AND (EXISTS (SELECT 1 FROM session_users su WHERE su.session_id = s.id AND su.student_id = ${studentId})
                       OR EXISTS (SELECT 1 FROM session_groups sg JOIN group_students gs ON gs.group_id = sg.group_id
                                  WHERE sg.session_id = s.id AND gs.student_id = ${studentId}))
                  AND NOT EXISTS (SELECT 1 FROM student_cancel_requests cr WHERE cr.session_id = s.id AND cr.student_id = ${studentId} AND cr.status = 'accepted')
                HAVING minutes BETWEEN -10 AND 1800
                ORDER BY minutes LIMIT 2`));
            rows.forEach((s) => {
                const m = Number(s.minutes);
                const when = m <= 0 ? "is starting now" : s.day === today ? `starts today at ${clock(s.timeFrom)} (${inTime(m)})` : `is tomorrow at ${clock(s.timeFrom)}`;
                nudges.push({
                    key: `session:${s.id}:${m <= 60 ? "now" : s.day === today ? "today" : "tomorrow"}`, kind: "session",
                    level: m <= 180 ? "urgent" : "soon", minutes: m,
                    title: m <= 60 ? "Your live session is about to start" : "Live session coming up",
                    text: `${s.name} ${when}. Be ready a few minutes early.`,
                    action: { label: "Open session", to: `/user/session/${s.id}` },
                });
            });
        }),

        // 2) extra homework not sent yet: late, due today, or due soon
        safe(async () => {
            const rows = rowsOf(await db.execute(sql`
                SELECT hs.id, h.title, TIMESTAMPDIFF(MINUTE, NOW(), h.due_date) AS minutes
                FROM extra_homework_students hs JOIN extra_homework h ON h.id = hs.homework_id
                WHERE hs.student_id = ${studentId} AND hs.status = 'assigned'
                ORDER BY h.due_date IS NULL, h.due_date`));
            rows.forEach((h) => {
                const m = h.minutes == null ? null : Number(h.minutes);
                const bucket = m == null ? "open" : m < 0 ? "late" : m <= 24 * 60 ? "today" : m <= 3 * 24 * 60 ? "soon" : "later";
                nudges.push({
                    key: `hw:${h.id}:${bucket}`, kind: "homework",
                    level: bucket === "late" || bucket === "today" ? "urgent" : bucket === "soon" ? "soon" : "normal", minutes: m,
                    title: bucket === "late" ? "Homework is late" : bucket === "today" ? "Homework due soon" : "You have homework",
                    text: bucket === "late" ? `"${h.title}" was due ${inTime(m!)}. Send it now — late is better than never.`
                        : m == null ? `"${h.title}" is waiting for your answers.`
                        : `"${h.title}" is due ${inTime(m)}.`,
                    action: { label: "Open homework", to: "/user/remaining?tab=extra" },
                });
            });
        }),

        // 3) lessons to study again: mistakes in the latest try of each quiz / exam (last 3 weeks), grouped by lesson
        safe(async () => {
            const [quizRows, examRows] = await Promise.all([
                db.execute(sql`
                    SELECT x.attemptId, x.title, x.passed, l.id AS lessonId, l.name AS lessonName, COUNT(*) AS wrong
                    FROM (SELECT qa.id AS attemptId, q.title, (qa.score >= q.pass_score) AS passed,
                                 ROW_NUMBER() OVER (PARTITION BY qa.quiz_id ORDER BY qa.started_at DESC) AS rn
                          FROM quiz_attempts qa JOIN quizzes q ON q.id = qa.quiz_id
                          WHERE qa.student_id = ${studentId} AND qa.status IN ('completed', 'timed_out')
                            AND COALESCE(qa.ended_at, qa.started_at) >= NOW() - INTERVAL ${MISTAKE_DAYS} DAY) x
                    JOIN student_quiz_answers a ON a.attempt_id = x.attemptId AND a.is_correct = 0
                    JOIN questions qu ON qu.id = a.question_id
                    JOIN lessons l ON l.id = qu.lesson_id
                    WHERE x.rn = 1
                    GROUP BY x.attemptId, x.title, x.passed, l.id, l.name`),
                db.execute(sql`
                    SELECT x.attemptId, x.title, x.passed, l.id AS lessonId, l.name AS lessonName, COUNT(*) AS wrong
                    FROM (SELECT ea.id AS attemptId, e.title, ea.is_passed AS passed,
                                 ROW_NUMBER() OVER (PARTITION BY ea.exam_id ORDER BY ea.started_at DESC) AS rn
                          FROM exam_attempts ea JOIN exams e ON e.id = ea.exam_id
                          WHERE ea.student_id = ${studentId} AND ea.status IN ('completed', 'timed_out')
                            AND COALESCE(ea.ended_at, ea.started_at) >= NOW() - INTERVAL ${MISTAKE_DAYS} DAY) x
                    JOIN student_answers a ON a.attempt_id = x.attemptId AND a.is_correct = 0
                    JOIN questions qu ON qu.id = a.question_id
                    JOIN lessons l ON l.id = qu.lesson_id
                    WHERE x.rn = 1
                    GROUP BY x.attemptId, x.title, x.passed, l.id, l.name`),
            ]);
            const byLesson = new Map<string, { name: string; wrong: number; from: Set<string>; failed: boolean; attempts: Set<string> }>();
            [...rowsOf(quizRows).map((r) => ({ ...r, src: `quiz "${r.title}"` })), ...rowsOf(examRows).map((r) => ({ ...r, src: `exam "${r.title}"` }))].forEach((r) => {
                const cur = byLesson.get(r.lessonId) || { name: r.lessonName, wrong: 0, from: new Set<string>(), failed: false, attempts: new Set<string>() };
                cur.wrong += Number(r.wrong);
                cur.from.add(r.src);
                cur.attempts.add(r.attemptId);
                cur.failed = cur.failed || !Number(r.passed);
                byLesson.set(r.lessonId, cur);
            });
            [...byLesson.entries()].sort((a, b) => Number(b[1].failed) - Number(a[1].failed) || b[1].wrong - a[1].wrong).slice(0, 5)
                .forEach(([lessonId, l]) => {
                    const from = [...l.from];
                    nudges.push({
                        key: `study:${lessonId}:${[...l.attempts].sort().join(",")}`, kind: "study",
                        level: l.failed ? "soon" : "normal",
                        title: `Study "${l.name}" again`,
                        text: `You got ${plural(l.wrong, "question")} wrong on this lesson in your ${from.slice(0, 2).join(" and ")}${from.length > 2 ? ` and ${from.length - 2} more` : ""}. Review it, then try again.`,
                        action: { label: "Study the lesson", to: `/user/lesson/${lessonId}` },
                    });
                });
        }),

        // 4) quizzes still to solve (same list as the Homework page) + "all caught up"
        safe(async () => {
            const d = await payloadOf(getRemainingHomework, req);
            const left = (d?.quizzes || []) as any[];
            if (left.length) {
                const started = left.find((q) => q.status === "in_progress");
                const first = started || left[0];
                nudges.push({
                    key: `quizzes:${left.length}:${started ? started.id : ""}`, kind: "quizzes", level: started ? "soon" : "normal",
                    title: started ? "Finish the quiz you started" : `${plural(left.length, "quiz", "quizzes")} to solve`,
                    text: started ? `You started "${started.title}"${started.lesson?.name ? ` (${started.lesson.name})` : ""} — finish it before it times out.`
                        : `Next: "${first.title}"${first.lesson?.name ? ` on ${first.lesson.name}` : ""}. A little every day keeps it easy.`,
                    action: { label: "Open homework", to: first.lesson?.id ? `/user/remaining?lessonId=${first.lesson.id}` : "/user/remaining" },
                });
            } else if (Number(d?.summary?.total) > 0) {
                nudges.push({
                    key: `caughtup:${today}`, kind: "win", level: "win",
                    title: "All quizzes done 🎉", text: "You've solved every quiz on your lessons. Great work — keep it up!",
                    action: { label: "See my reports", to: "/user/reports/quizzes" },
                });
            }
        }),

        // 5) exams assigned to the student (or their group) and not started
        safe(async () => {
            const rows = rowsOf(await db.execute(sql`
                SELECT e.id, e.title FROM exams e
                WHERE e.is_active = 1
                  AND (EXISTS (SELECT 1 FROM exam_students es WHERE es.exam_id = e.id AND es.student_id = ${studentId})
                       OR EXISTS (SELECT 1 FROM exam_groups eg JOIN group_students gs ON gs.group_id = eg.group_id
                                  WHERE eg.exam_id = e.id AND gs.student_id = ${studentId}))
                  AND NOT EXISTS (SELECT 1 FROM exam_attempts ea WHERE ea.exam_id = e.id AND ea.student_id = ${studentId})
                LIMIT 3`));
            rows.forEach((e) => nudges.push({
                key: `exam:${e.id}`, kind: "exam", level: "soon",
                title: "An exam is waiting for you", text: `Your teacher assigned "${e.title}". Find a quiet time and take it.`,
                action: { label: "Go to exams", to: "/user/exams" },
            }));
        }),

        // 6) access to a course / chapter / lesson ending within 7 days
        safe(async () => {
            const rows = rowsOf(await db.execute(sql`
                SELECT e.id, COALESCE(l.name, ch.name, co.name) AS name, TIMESTAMPDIFF(MINUTE, NOW(), e.expiresAt) AS minutes
                FROM enrolledItems e
                LEFT JOIN lessons l ON l.id = e.lessonId
                LEFT JOIN chapters ch ON ch.id = e.chapterId
                LEFT JOIN courses co ON co.id = e.courseId
                WHERE e.studentId = ${studentId} AND e.status = 'active' AND e.expiresAt IS NOT NULL
                  AND e.expiresAt BETWEEN NOW() AND NOW() + INTERVAL 7 DAY
                ORDER BY e.expiresAt LIMIT 3`));
            rows.forEach((r) => {
                const m = Number(r.minutes);
                nudges.push({
                    key: `access:${r.id}:${m <= 3 * 1440 ? "3d" : "7d"}`, kind: "access", level: m <= 3 * 1440 ? "soon" : "normal", minutes: m,
                    title: "Your access ends soon", text: `${r.name || "Your course"} ends ${inTime(m)}. Finish what's left, or renew to keep it.`,
                    action: { label: "My purchases", to: "/user/mypurchases" },
                });
            });
        }),

        // 7) live sessions running out (students who use live sessions)
        safe(async () => {
            const [s] = rowsOf(await db.execute(sql`
                SELECT st.live_balance AS live,
                       (st.live_balance > 0
                        OR EXISTS (SELECT 1 FROM session_attendance a WHERE a.student_id = st.id)
                        OR EXISTS (SELECT 1 FROM session_package_deductions d WHERE d.student_id COLLATE utf8mb4_general_ci = st.id COLLATE utf8mb4_general_ci)) AS usesLive
                FROM student st WHERE st.id = ${studentId}`));
            const live = Number(s?.live ?? 0);
            if (s && Number(s.usesLive) && live <= 1) {
                nudges.push({
                    key: `live:${live}`, kind: "balance", level: live === 0 ? "soon" : "normal",
                    title: live === 0 ? "No live sessions left" : "1 live session left",
                    text: live === 0 ? "Renew your live sessions to keep your place in class." : "Renew soon so you don't miss a class.",
                    action: { label: "Go to store", to: "/user/payment" },
                });
            }
        }),

        // 8) a study plan waiting for the student's answer
        safe(async () => {
            const [p] = rowsOf(await db.execute(sql`
                SELECT COUNT(*) AS n FROM student_availability_plans
                WHERE student_id = ${studentId} AND status = 'plan_proposed'`));
            const n = Number(p?.n ?? 0);
            if (n) nudges.push({
                key: `plans:${n}`, kind: "plan", level: "soon",
                title: "Your study plan is ready", text: `${n === 1 ? "A plan was" : `${n} plans were`} proposed for your free times. Accept it to book your sessions.`,
                action: { label: "Review the plan", to: "/user/availability-plans" },
            });
        }),

        // 9) wins: quizzes passed in the last 2 days
        safe(async () => {
            const rows = rowsOf(await db.execute(sql`
                SELECT qa.id, q.title, ROUND(qa.score / NULLIF(q.total_score, 0) * 100) AS pct
                FROM quiz_attempts qa JOIN quizzes q ON q.id = qa.quiz_id
                WHERE qa.student_id = ${studentId} AND qa.status = 'completed' AND qa.score >= q.pass_score
                  AND COALESCE(qa.ended_at, qa.started_at) >= NOW() - INTERVAL 2 DAY
                ORDER BY qa.started_at DESC LIMIT 2`));
            rows.forEach((r) => nudges.push({
                key: `win:${r.id}`, kind: "win", level: "win",
                title: "Well done! 🎉", text: `You passed "${r.title}"${r.pct != null ? ` with ${r.pct}%` : ""}. Keep going!`,
                action: null,
            }));
        }),
    ]);

    nudges.sort((a, b) => RANK[a.level] - RANK[b.level] || (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
    return SuccessResponse(res, { nudges, at: stamp });
};
