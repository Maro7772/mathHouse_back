import { mysqlTable, char, varchar, text, timestamp, index } from "drizzle-orm/mysql-core";
import { admins } from "./admin";

/** Notes for one admin account.
 *  type "students_assigned": an assistant is told about students given to them; studentIds = JSON array; while unread,
 *    new students given to the same assistant are added to the same note ("3 new students added to you").
 *  type "parent_added": every admin is told a parent account was added; refId = the parent, studentIds = their children. */
export const adminNotifications = mysqlTable("admin_notifications", {
    id: char("id", { length: 36 }).primaryKey(),
    adminId: char("admin_id", { length: 255 }).notNull().references(() => admins.id, { onDelete: "cascade" }),
    type: varchar("type", { length: 40 }).notNull(),
    studentIds: text("student_ids"),
    refId: char("ref_id", { length: 36 }),
    byAdminId: char("by_admin_id", { length: 255 }),
    readAt: timestamp("read_at"),
    createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
    adminIdx: index("admin_notifications_admin_idx").on(t.adminId, t.readAt),
}));
