import { mysqlTable, char, varchar, timestamp, uniqueIndex } from "drizzle-orm/mysql-core";
import { Student } from "./Student";
import { admins } from "./admin";

/** Risk zone, reasons set by hand (an assistant or admin). Today: "parents" = talkative / aggressive parents.
 *  The other reason — live sessions left 3, 2, 1, 0 — is worked out from the balance (utils/riskZone.ts), not stored. */
export const RISK_REASONS = ["parents"] as const;
export const RISK_PRIORITIES = ["high", "medium", "low"] as const;

export const studentRisks = mysqlTable("student_risks", {
    id: char("id", { length: 36 }).primaryKey(),
    studentId: char("student_id", { length: 36 }).notNull().references(() => Student.id, { onDelete: "cascade" }),
    reason: varchar("reason", { length: 30 }).$type<(typeof RISK_REASONS)[number]>().notNull().default("parents"),
    priority: varchar("priority", { length: 10 }).$type<(typeof RISK_PRIORITIES)[number]>().notNull().default("high"),
    note: varchar("note", { length: 500 }),
    addedBy: char("added_by", { length: 255 }).references(() => admins.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
}, (t) => ({
    studentReason: uniqueIndex("student_risks_student_reason").on(t.studentId, t.reason),
}));
