import { mysqlTable, varchar, char, timestamp, mysqlEnum, boolean, text } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { Currency } from "./currency";

export const paymentMethod = mysqlTable("paymentMethod", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    name: varchar("name", { length: 255 }).notNull(),
    description: varchar("description", { length: 255 }).notNull(),
    type: mysqlEnum("type", ["Manual", "Automatic"]).notNull(),
    logo: varchar("logo", { length: 255 }).notNull(),
    isActive: boolean("isActive").notNull().default(true),
    // shown to students outside Egypt (they pay the USD price in their currency, by bank transfer only)
    availableAbroad: boolean("available_abroad").notNull().default(false),
    // bank transfer: the receiving account shown to the student (JSON text — utils/bankDetails.ts) and the
    // account's currency; abroad, the student is asked to send the price in this currency
    bankDetails: text("bank_details"),
    accountCurrency: varchar("account_currency", { length: 3 }),
    createdAt: timestamp("createdAt").defaultNow(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow(),
});

export const paymentMethodCurrency = mysqlTable("paymentMethodCurrency", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    paymentMethodId: char("paymentMethodId", { length: 36 }).references(() => paymentMethod.id, { onDelete: "cascade" }).notNull(),
    currencyId: char("currencyId", { length: 36 }).references(() => Currency.id, { onDelete: "cascade" }).notNull(),
    createdAt: timestamp("createdAt").defaultNow(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow(),
});
