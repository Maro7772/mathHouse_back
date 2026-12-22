import { Server } from "socket.io";
import { QueueEvents } from "bullmq";
import { verifyToken } from "../utils/auth";
import { checkPasswordStamp } from "../utils/passwordStamp";
import { TokenPayload } from "../types/custom";
import { setLiveServer } from "./live";

export const initSocket = (io: Server) => {
    setLiveServer(io); // live updates: socket/live.ts
    // Middleware for Authentication
    io.use((socket, next) => {
        try {
            const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.split(" ")[1];

            if (!token) {
                return next(new Error("Authentication error: No token provided"));
            }

            const decoded = verifyToken(token);

            // every signed-in site: admin (and super admin), teacher, student, parent
            if (!["admin", "superadmin", "teacher", "student", "parent"].includes(decoded.role)) {
                return next(new Error("Authentication error: Unauthorized role"));
            }

            // Attach user to socket data for later use (not for a login made before a password change)
            checkPasswordStamp(decoded)
                .then(() => { socket.data.user = decoded; next(); })
                .catch(() => next(new Error("Authentication error: password changed, log in again")));
        } catch (err) {
            next(new Error("Authentication error: Invalid Token"));
        }
    });

    io.on("connection", (socket) => {
        const user = socket.data.user as TokenPayload;
        // rooms for live updates (socket/live.ts): one per kind of account, and one per account
        const kind = user.role === "superadmin" ? "admins" : `${user.role}s`;
        socket.join(kind);
        if (user.id) socket.join(`user:${user.id}`);

        // Client can join a "room" to listen for their specific job
        socket.on("join-job-room", (jobId) => {
            socket.join(`job-${jobId}`);
            console.log(`[Socket] ${user.name} joined room job-${jobId}`);
        });

        socket.on("disconnect", () => { /* rooms are left automatically */ });
    });

    // --- Queue Events Listener ---
    // This listens to the Redis queue and notifies the frontend when done
    const queueEvents = new QueueEvents("parallel-question-generation", {
        connection: {
            host: process.env.REDIS_HOST || "localhost",
            port: parseInt(process.env.REDIS_PORT || "6379"),
            password: process.env.REDIS_PASSWORD,
        },
    });

    queueEvents.on("completed", async ({ jobId, returnvalue }) => {
        console.log(`[QueueEvents] Job ${jobId} completed!`);

        // Notify Frontend via WebSocket
        io.to(`job-${jobId}`).emit("question-ready", returnvalue);
    });

    queueEvents.on("failed", ({ jobId, failedReason }) => {
        console.log(`[QueueEvents] Job ${jobId} failed: ${failedReason}`);
        io.to(`job-${jobId}`).emit("question-failed", { error: failedReason });
    });
};
