import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool } from "../db";
import { sendVerificationEmail } from "../mailer";
import {
  getOperationalVerificationEmail,
  getPublicUserEmail,
  isOperationalRole,
  sendOperationalVerificationEmail,
} from "../verificationMailer";
import {
  requireAuth,
  type AuthRequest,
} from "../middleware/authMiddleware";

const router = Router();

const JWT_SECRET =
  process.env.JWT_SECRET || "cambia_esto";

const CODE_TTL_MIN = Number(
  process.env.CODE_TTL_MINUTES || 10,
);

function makeCode(): string {
  return String(
    Math.floor(100000 + Math.random() * 900000),
  );
}

function addMinutes(date: Date, minutes: number) {
  return new Date(
    date.getTime() + minutes * 60 * 1000,
  );
}

function normalizeIdentifier(value: unknown) {
  return String(value || "").trim();
}

async function findUserByIdentifier(identifier: string) {
  const identifierLower = identifier.toLowerCase();

  const [rows]: any = await pool.query(
    `SELECT
       u.id,
       u.numero_empleado,
       u.nombre,
       u.email,
       u.password_hash,
       u.turno_id,
       ct.nombre AS turno,
       u.role,
       u.activo,
       u.verificado,
       u.codigo_verificacion_hash,
       u.expiracion_codigo,
       u.unidad_id,
       un.nombre AS unidad_nombre,
       u.servicio_id,
       s.nombre AS servicio_nombre,
       s.activo AS servicio_activo
     FROM usuarios u
     LEFT JOIN catalogo_turnos ct ON ct.id = u.turno_id
     LEFT JOIN unidades un ON un.id = u.unidad_id
     LEFT JOIN servicios s ON s.id = u.servicio_id
     WHERE COALESCE(u.eliminado, 0) = 0
       AND (
         LOWER(COALESCE(u.numero_empleado, '')) = LOWER(?)
         OR LOWER(COALESCE(u.email, '')) = ?
       )
     ORDER BY
       CASE
         WHEN LOWER(COALESCE(u.numero_empleado, '')) = LOWER(?) THEN 0
         ELSE 1
       END
     LIMIT 1`,
    [identifier, identifierLower, identifier],
  );

  return rows.length > 0 ? rows[0] : null;
}

async function sendVerificationForUser(
  user: any,
  code: string,
) {
  const role = String(user.role || "guard");

  if (isOperationalRole(role)) {
    await sendOperationalVerificationEmail({
      nombre: String(user.nombre || "Usuario JLBS"),
      numeroEmpleado: String(user.numero_empleado || ""),
      code,
      servicio:
        role === "guard"
          ? String(user.servicio_nombre || "Servicio no identificado")
          : role === "operativo"
            ? "Recursos Humanos"
            : "Cobertura de supervisión",
      role,
    });

    return getOperationalVerificationEmail();
  }

  await sendVerificationEmail(
    String(user.email || ""),
    code,
  );

  return String(user.email || "");
}

/**
 * El alta pública desde la app está deshabilitada.
 * Las cuentas se crean desde el panel administrativo para garantizar
 * turno, servicio, rol y numeración de empleado correctos.
 */
router.post("/register", async (_req, res) => {
  return res.status(403).json({
    success: false,
    error:
      "El registro desde la app está deshabilitado. Solicita tu cuenta a Administración JLBS.",
  });
});

router.post("/verify", async (req, res) => {
  try {
    const identifier = normalizeIdentifier(
      req.body?.usuario ??
        req.body?.identifier ??
        req.body?.email,
    );
    const code = String(req.body?.code || "").trim();

    if (!identifier || !code) {
      return res.status(400).json({
        success: false,
        error: "Faltan datos",
      });
    }

    const user = await findUserByIdentifier(identifier);

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado",
      });
    }

    if (Number(user.verificado) === 1) {
      return res.json({
        success: true,
        message: "Tu cuenta ya estaba verificada.",
      });
    }

    if (
      !user.codigo_verificacion_hash ||
      !user.expiracion_codigo
    ) {
      return res.status(400).json({
        success: false,
        error:
          "No hay código activo. Solicita un código nuevo.",
      });
    }

    const exp = new Date(user.expiracion_codigo);

    if (
      Number.isNaN(exp.getTime()) ||
      Date.now() > exp.getTime()
    ) {
      return res.status(400).json({
        success: false,
        error:
          "El código expiró. Solicita un código nuevo.",
      });
    }

    const ok = await bcrypt.compare(
      code,
      user.codigo_verificacion_hash,
    );

    if (!ok) {
      return res.status(400).json({
        success: false,
        error: "Código incorrecto",
      });
    }

    await pool.query(
      `UPDATE usuarios
       SET
         verificado = 1,
         codigo_verificacion_hash = NULL,
         expiracion_codigo = NULL
       WHERE id = ?
         AND COALESCE(eliminado, 0) = 0`,
      [user.id],
    );

    return res.json({
      success: true,
      message: "Cuenta verificada con éxito.",
      usuario:
        user.numero_empleado || user.email,
    });
  } catch (e) {
    console.error("[VERIFY ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al verificar",
    });
  }
});

router.post("/resend-code", async (req, res) => {
  try {
    const identifier = normalizeIdentifier(
      req.body?.usuario ??
        req.body?.identifier ??
        req.body?.email,
    );

    if (!identifier) {
      return res.status(400).json({
        success: false,
        error: "Faltan datos",
      });
    }

    const user = await findUserByIdentifier(identifier);

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado",
      });
    }

    if (Number(user.verificado) === 1) {
      return res.json({
        success: true,
        message: "Tu cuenta ya está verificada.",
      });
    }

    const code = makeCode();
    const codeHash = await bcrypt.hash(code, 10);
    const expires = addMinutes(new Date(), CODE_TTL_MIN);

    await pool.query(
      `UPDATE usuarios
       SET
         codigo_verificacion_hash = ?,
         expiracion_codigo = ?
       WHERE id = ?
         AND COALESCE(eliminado, 0) = 0`,
      [codeHash, expires, user.id],
    );

    const destination =
      await sendVerificationForUser(user, code);

    return res.json({
      success: true,
      message:
        `Código reenviado a ${destination}.`,
      verification_destination: destination,
      verification_identifier:
        user.numero_empleado || user.email,
    });
  } catch (e) {
    console.error("[RESEND CODE ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al reenviar",
    });
  }
});

router.post("/login", async (req, res) => {
  try {
    const identifier = normalizeIdentifier(
      req.body?.usuario ?? req.body?.email,
    );
    const password = String(req.body?.password || "");

    if (!identifier || !password) {
      return res.status(400).json({
        success: false,
        error: "Faltan datos",
      });
    }

    const user = await findUserByIdentifier(identifier);

    if (!user) {
      return res.status(401).json({
        success: false,
        error: "Credenciales inválidas",
      });
    }

    const ok = await bcrypt.compare(
      password,
      user.password_hash,
    );

    if (!ok) {
      return res.status(401).json({
        success: false,
        error: "Credenciales inválidas",
      });
    }

    if (Number(user.activo) !== 1) {
      return res.status(403).json({
        success: false,
        error: "Usuario desactivado",
      });
    }

    const role = String(user.role || "guard");
    const publicEmail = getPublicUserEmail(role, user.email);
    const verificationDestination = isOperationalRole(role)
      ? getOperationalVerificationEmail()
      : String(user.email || "");
    const verificationIdentifier =
      String(user.numero_empleado || user.email || identifier);

    if (Number(user.verificado) !== 1) {
      return res.status(403).json({
        success: false,
        error:
          isOperationalRole(role)
            ? `Tu cuenta no está verificada. El código se envió a ${verificationDestination}.`
            : "Tu cuenta no está verificada. Revisa tu correo e ingresa el código.",
        needs_verification: true,
        verification_email: verificationDestination,
        verification_destination: verificationDestination,
        verification_identifier: verificationIdentifier,
      });
    }

    const token = jwt.sign(
      {
        id: user.id,
        numero_empleado:
          user.numero_empleado || null,
        email: publicEmail,
        role,
      },
      JWT_SECRET,
    );

    return res.json({
      success: true,
      token,
      user: {
        id: user.id,
        numero_empleado:
          user.numero_empleado || null,
        usuario:
          user.numero_empleado || null,
        nombre: user.nombre,
        email: publicEmail,
        correo_operativo:
          isOperationalRole(role)
            ? getOperationalVerificationEmail()
            : null,
        turno: user.turno || "",
        turno_id: user.turno_id ?? null,
        role,
        activo: Number(user.activo),
        verificado: Number(user.verificado),
        unidad_id: user.unidad_id ?? null,
        unidad_nombre:
          user.unidad_nombre || null,
        servicio_id: user.servicio_id ?? null,
        servicio_nombre:
          user.servicio_nombre || null,
      },
    });
  } catch (e) {
    console.error("[LOGIN ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error en login",
    });
  }
});

router.get(
  "/me",
  requireAuth,
  async (req: AuthRequest, res) => {
    try {
      const userId = req.user?.id;

      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "No autorizado",
        });
      }

      const [rows]: any = await pool.query(
        `SELECT
           u.id,
           u.numero_empleado,
           u.nombre,
           u.email,
           u.turno_id,
           ct.nombre AS turno,
           u.role,
           u.activo,
           u.verificado,
           u.unidad_id,
           un.nombre AS unidad_nombre,
           u.servicio_id,
           s.nombre AS servicio_nombre,
           s.activo AS servicio_activo
         FROM usuarios u
         LEFT JOIN catalogo_turnos ct ON ct.id = u.turno_id
         LEFT JOIN unidades un ON un.id = u.unidad_id
         LEFT JOIN servicios s ON s.id = u.servicio_id
         WHERE u.id = ?
           AND COALESCE(u.eliminado, 0) = 0
         LIMIT 1`,
        [userId],
      );

      if (rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: "Usuario no encontrado",
        });
      }

      const user = rows[0];
      const role = String(user.role || "guard");

      if (Number(user.activo) !== 1) {
        return res.status(403).json({
          success: false,
          error: "Usuario desactivado",
        });
      }

      if (Number(user.verificado) !== 1) {
        const verificationDestination = isOperationalRole(role)
          ? getOperationalVerificationEmail()
          : String(user.email || "");

        return res.status(403).json({
          success: false,
          error: "La cuenta no está verificada.",
          needs_verification: true,
          verification_email: verificationDestination,
          verification_destination: verificationDestination,
          verification_identifier:
            user.numero_empleado || user.email,
        });
      }

      const publicEmail = getPublicUserEmail(role, user.email);

      return res.json({
        success: true,
        user: {
          id: user.id,
          numero_empleado:
            user.numero_empleado || null,
          usuario:
            user.numero_empleado || null,
          nombre: user.nombre,
          email: publicEmail,
          correo_operativo:
            isOperationalRole(role)
              ? getOperationalVerificationEmail()
              : null,
          turno: user.turno || "",
          turno_id: user.turno_id ?? null,
          role,
          activo: Number(user.activo),
          verificado: Number(user.verificado),
          unidad_id: user.unidad_id ?? null,
          unidad_nombre:
            user.unidad_nombre || null,
          servicio_id: user.servicio_id ?? null,
          servicio_nombre:
            user.servicio_nombre || null,
          servicio_activo:
            user.servicio_activo ?? null,
        },
      });
    } catch (e) {
      console.error("[AUTH ME ERROR]", e);
      return res.status(500).json({
        success: false,
        error: "Error al obtener perfil",
      });
    }
  },
);

export default router;
