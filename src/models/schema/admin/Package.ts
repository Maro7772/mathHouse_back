import { mysqlTable, varchar, char, timestamp, int, decimal, mysqlEnum, boolean } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { category } from "./category";
import { courses } from "./courses";

export const packages = mysqlTable("packages", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    name: varchar("name", { length: 255 }).notNull(),
    type: mysqlEnum("type", ["exam", "question", "live"]).notNull(),
    categoryId: char("category_id", { length: 36 }).notNull().references(() => category.id, { onDelete: "cascade" }),
    courseId: char("course_id", { length: 36 }).notNull().references(() => courses.id, { onDelete: "cascade" }),
    number: int("number").notNull(),
    price: decimal("price", { precision: 10, scale: 2 }).notNull(),                 // local price (EGP, students in Egypt)
    priceUsd: decimal("price_usd", { precision: 10, scale: 2 }).default("0.00").notNull(), // global price (USD, students abroad)
    duration: int("duration").notNull(),

    hasAnswers: boolean("has_answers").default(false).notNull(),
    answersPrice: decimal("answers_price", { precision: 10, scale: 2 }).default("0.00").notNull(),
    answersPriceUsd: decimal("answers_price_usd", { precision: 10, scale: 2 }).default("0.00").notNull(),
    

    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
});