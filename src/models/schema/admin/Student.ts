import { mysqlTable, varchar, char, mysqlEnum, boolean, int } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { category } from "./category";
import { grade } from "./grade";
import { v4 as uuidv4 } from "uuid";
export const Student = mysqlTable("student", {
    id: char("id", { length: 36 }).primaryKey().$defaultFn(() => uuidv4()),
    firstname:varchar("first_name", { length: 255 }).notNull(),
    lastname:varchar("last_name",{length:255}).notNull(),
    nickname:varchar("nickname",{length:255}).notNull(),
    email:varchar("email",{length:255}).notNull().unique(),
    password:varchar("password",{length:255}).notNull(),
    phone:varchar("phone",{length:255}).notNull(),
    category:char("category",{length:36}).notNull().references(() => category.id, { onDelete: "cascade" }),
    grade:char("grade",{length:36}).notNull().references(() => grade.id, { onDelete: "cascade" }),
    parentphone:varchar("parent_phone",{length:255}),
    isVerified:boolean("is_verified").notNull().default(false),

    livebalance: int("live_balance").notNull().default(0),
    exambalance: int("exam_balance").notNull().default(0),
    questionbalance: int("question_balance").notNull().default(0),
    // Planner follow-up: Inactive students don't raise "waiting for approval" alerts for admin
    plannerActive: boolean("planner_active").notNull().default(true),
    
    avatar:varchar("avatar",{length:255}),
    // the assistant (an admin with the "Assistant" role) who follows this student — FK in the DB, ON DELETE SET NULL
    assistantId: char("assistant_id", { length: 255 }),
})
