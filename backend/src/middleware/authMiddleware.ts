import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { pool } from "../db";
import {
  getOperationalVerificationEmail,
  isOperationalRole,
} from "../verificationMailer";

const JWT_SECRET =
  process.env.JWT_SECRET || "cambia_esto";

export type AuthRequest = Request & {
  user?: {
    id: number;
    email: string;
    role: string;
    numero_empleado?: string | null;
  };
};

export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const header = req.headers.authorization || "";
    const [type, token] = header.split(" ");

    if (type !== "Bearer" || !token) {
      return res.status(401).json({
        success: false,
        error: "No autorizado",
      });
    }

    const payload = jwt.verify(
      token,
      JWT_SECRET,
    ) as {
      id?: number;
      email?: string;
      role?: string;
      numero_empleado?: string | null;
    };

    const userId = Number(payload.id);

    if (!userId || !Number.isFinite(userId)) {
      return res.status(401).json({
        success: false,
        error: "Token inválido",
      });
    }

    const [rows]: any = await pool.query(
      `SELECT
         id,
         numero_empleado,
         email,
         role,
         activo,
         verificado,
         eliminado
       FROM usuarios
       WHERE id = ?
       LIMIT 1`,
      [userId],
    );

    if (rows.length === 0) {
      return res.status(401).json({
        success: false,
        error: "La sesión ya no es válida.",
      });
    }

    const user = rows[0];
    const role = String(user.role || "guard");

    if (Number(user.eliminado) === 1) {
      return res.status(401).json({
        success: false,
        error: "La cuenta fue eliminada.",
      });
    }

    if (Number(user.activo) !== 1) {
      return res.status(403).json({
        success: false,
        error: "Usuario desactivado.",
      });
    }

    if (Number(user.verificado) !== 1) {
      const verificationDestination = isOperationalRole(role)
        ? getOperationalVerificationEmail()
        : String(user.email || "");

      return res.status(403).json({
        success: false,
        error: "La cuenta requiere verificación.",
        needs_verification: true,
        verification_email: verificationDestination,
        verification_destination: verificationDestination,
        verification_identifier:
          String(user.numero_empleado || user.email || ""),
      });
    }

    req.user = {
      id: Number(user.id),
      numero_empleado:
        user.numero_empleado
          ? String(user.numero_empleado)
          : null,
      email: String(user.email || ""),
      role,
    };

    return next();
  } catch (err: any) {
    if (err?.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        error:
          "La sesión expiró. Inicia sesión nuevamente.",
      });
    }

    return res.status(401).json({
      success: false,
      error: "Token inválido",
    });
  }
}

export function requireRole(...roles: string[]) {
  return (
    req: AuthRequest,
    res: Response,
    next: NextFunction,
  ) => {
    const currentRole = req.user?.role || "";

    if (!currentRole || !roles.includes(currentRole)) {
      return res.status(403).json({
        success: false,
        error:
          "No tienes permisos para realizar esta acción",
      });
    }

    return next();
  };
}
