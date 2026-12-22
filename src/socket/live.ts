// Live updates: after any successful change (POST / PUT / PATCH / DELETE) the backend sends a small signal
// "data:changed" { area, by, at } over socket.io. It carries NO data — the sites only use it to quietly reload what is
// on screen (admin, teacher, student and parent sites), so everyone sees changes without refreshing.
// Rooms (joined in socket.ts): "admins", "teachers", "students", "parents", and "user:<id>" for one account.
import { Request, Response, NextFunction } from "express";
import type { Server } from "socket.io";

let io: Server | null = null;
export const setLiveServer = (server: Server) => { io = server; };

/** Requests that change nothing anyone else looks at, or happen too often (each saved answer, sign-in…). */
const QUIET = [
    /\/auth\//, /\/login$/, /\/signup$/, /forgot-password|reset-password|validate-reset-code|resend-verification/,
    /\/draft$/, /show-answer$/, /\/parallel\/questions$/, /promo-codes\/validate$/,
    /notifications\/read$/, /^\/api\/drive\//,
];

/** "/api/admin/student/5f…/x" → "admin/student" (no ids: the signal says which part changed, never which record) */
const areaOf = (path: string) => path.replace(/^\/api\//, "").split("/").filter(Boolean)
    .filter((p) => !/^[0-9a-f-]{16,}$/i.test(p) && !/^\d+$/.test(p)).slice(0, 2).join("/");

export function emitChanged(path: string, user?: { id?: string; role?: string } | null, childId?: string) {
    if (!io) return;
    const area = areaOf(path);
    const by = user?.role || "guest";
    const msg = { area, by, at: Date.now() };
    const top = area.split("/")[0];
    if (top === "user") {
        // a student's own action: staff and parents may be looking at it; other students aren't
        let to = io.to("admins").to("teachers").to("parents");
        if (user?.id) to = to.to(`user:${user.id}`);
        to.emit("data:changed", msg);
    } else if (top === "parent") {
        let to = io.to("admins");
        if (user?.id) to = to.to(`user:${user.id}`);
        if (childId) to = to.to(`user:${childId}`);
        to.emit("data:changed", msg);
    } else {
        // admin / teacher / payment gateways: sessions, content, prices, approvals… can concern anyone
        io.emit("data:changed", msg);
    }
}

/** Express middleware (on /api): after a successful write, tell the sites. */
export function liveChanges(req: Request, res: Response, next: NextFunction) {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const path = req.originalUrl.split("?")[0];
    if (QUIET.some((r) => r.test(path))) return next();
    res.on("finish", () => {
        if (res.statusCode >= 400) return;
        try {
            const childId = /^\/api\/parent\/children\/([^/]+)/.exec(path)?.[1];
            // a parent acting for a child: req.user is the child then, req.parent the parent (routes/parent)
            const who = (req as any).parent ? { id: (req as any).parent.id, role: "parent" } : (req as any).user;
            emitChanged(path, who, childId);
        } catch { /* a live signal must never break a request */ }
    });
    next();
}
