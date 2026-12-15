// src/middlewares/authenticated.ts

import { Request, Response, NextFunction } from "express";
import { verifyToken } from "../utils/auth";
import { UnauthorizedError } from "../Errors";
import { checkPasswordStamp } from "../utils/passwordStamp";

export const authenticated = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw new UnauthorizedError("No token provided");
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyToken(token);
    // a login made before the account's password was changed is over
    await checkPasswordStamp(decoded);

    req.user = decoded;
    next();
  } catch (err) {
    next(err);
  }
};
