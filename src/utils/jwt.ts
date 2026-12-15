import jwt from "jsonwebtoken";
import { UnauthorizedError } from "../Errors";
import { TokenPayload, Role, Permission } from "../types/custom";
import "dotenv/config";
import { passwordStamp } from "./passwordStamp";

const JWT_SECRET = process.env.JWT_SECRET as string;


export const generateAdminToken = (data: {
    id: string;
    name: string;
    role: Role;
    /** the admin's stored password hash: changing the password later ends this login */
    passwordHash?: string | null;
    // permissions: Permission[];
}): string => {
    const payload: TokenPayload = {
        id: data.id,
        name: data.name,
        role: data.role,
        ...(data.passwordHash ? { pv: passwordStamp(data.passwordHash) } : {}),
        // permissions: data.permissions,
    };
    return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d" });
};