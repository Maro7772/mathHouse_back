import { mysqlTable, char, int, timestamp, mysqlEnum, boolean, varchar, decimal } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { paymentMethod } from "./paymentMethod";
import { Student } from "./Student";
import { parents } from "./parent";
import { packages } from "./Package";
import { promoCodes } from "./promoCodes";
import { courses } from "./courses";

export const payment = mysqlTable("payment", {
    id: char("id", { length: 255 }).primaryKey().notNull().default(sql`(uuid())`),
    amount: int("amount").notNull(),
    paymentMethodId: char("paymentMethodId", { length: 36 }).notNull().references(() => paymentMethod.id, { onDelete: "cascade" }),
    studentId: char("studentId", { length: 36 }).references(() => Student.id, { onDelete: "cascade" }),
    parentId: char("parentId", { length: 255 }).references(() => parents.id, { onDelete: "cascade" }),
    status: mysqlEnum("status", ["pending", "completed", "rejected"]).notNull().default("pending"),
    receiptImg: char("receiptImg", { length: 255 }),
    source: mysqlEnum("source", ["student", "parent"]).notNull(),
    purpose: mysqlEnum("purpose", ["wallet_recharge", "purchase"]).notNull(),
    packageId: char("packageId", { length: 36 }).references(() => packages.id, { onDelete: "cascade" }),
    promoCodeId: char("promoCodeId", { length: 255 }).references(() => promoCodes.id, { onDelete: "set null" }),
    includedAnswers: boolean("includedAnswers").default(false).notNull(), 
    // what the student saw and pays: EGP in Egypt; abroad the USD price in their currency (amount stays the EGP equivalent, for reports)
    currency: varchar("currency", { length: 3 }).notNull().default("EGP"),
    currencyAmount: decimal("currency_amount", { precision: 12, scale: 2 }),
    // a payment the admin recorded by hand (Reports → Student accounts): the live sessions it paid for and their course,
    // without a package. NULL = take the sessions from the package (every other payment).
    liveSessions: int("live_sessions"),
    courseId: char("course_id", { length: 255 }).references(() => courses.id, { onDelete: "set null" }),
    reason: char("reason", { length: 255 }),
    isDeleted: boolean("isDeleted").default(false).notNull(),
    deletedAt: timestamp("deletedAt"),
    createdAt: timestamp("createdAt").defaultNow(),
});