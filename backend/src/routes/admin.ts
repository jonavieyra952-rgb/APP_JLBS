import { Router } from "express";
import bcrypt from "bcryptjs";
import { pool } from "../db";
import { sendVerificationEmail } from "../mailer";
import {
  getOperationalVerificationEmail,
  getPublicUserEmail,
  isOperationalRole,
  sendOperationalVerificationEmail,
} from "../verificationMailer";
import { requireAuth, requireRole, AuthRequest } from "../middleware/authMiddleware";
import {
  markTodayRestDayPushAsSent,
  sendGuardRestDayPush,
} from "./guardOperations";
import { ensureOperativoSchema } from "./operativo";

const router = Router();

console.log("[ADMIN ROUTES] admin.ts cargado con ajustes de asistencia");

const ROLES_VALIDOS = ["guard", "supervisor", "admin", "operativo"] as const;
const ROLES_CON_UNIDAD = ["guard", "supervisor"] as const;
const ROLES_CON_SERVICIO = ["guard"] as const;

const puedeTenerUnidad = (role: string) =>
  ROLES_CON_UNIDAD.includes(role as (typeof ROLES_CON_UNIDAD)[number]);

const puedeTenerServicio = (role: string) =>
  ROLES_CON_SERVICIO.includes(role as (typeof ROLES_CON_SERVICIO)[number]);

const SUPERVISOR_COBERTURAS = ["todos", "especificos"] as const;
type SupervisorCobertura = (typeof SUPERVISOR_COBERTURAS)[number];

function normalizeSupervisorCoverage(value: any): SupervisorCobertura {
  const normalized = String(value || "todos").trim().toLowerCase();
  return normalized === "especificos" ? "especificos" : "todos";
}

function normalizeSupervisorServiceIds(value: any): number[] {
  if (!Array.isArray(value)) return [];

  return Array.from(
    new Set(
      value
        .map((item) => Number(item))
        .filter((item) => Number.isInteger(item) && item > 0),
    ),
  );
}

async function validateSupervisorServices(
  executor: { query: (...args: any[]) => Promise<any> },
  serviceIds: number[],
) {
  if (serviceIds.length === 0) {
    throw new Error("Selecciona al menos un servicio para la cobertura específica.");
  }

  const placeholders = serviceIds.map(() => "?").join(", ");
  const [rows]: any = await executor.query(
    `SELECT id, nombre, activo
     FROM servicios
     WHERE id IN (${placeholders})`,
    serviceIds,
  );

  if (rows.length !== serviceIds.length) {
    throw new Error("Uno o más servicios seleccionados no existen.");
  }

  const inactive = rows.find((row: any) => Number(row.activo) !== 1);
  if (inactive) {
    throw new Error(
      `El servicio "${String(inactive.nombre || inactive.id)}" está inactivo.`,
    );
  }

  return rows;
}

async function replaceSupervisorServices(
  connection: any,
  supervisorId: number,
  coverage: SupervisorCobertura,
  serviceIds: number[],
) {
  await connection.query(
    "DELETE FROM supervisor_servicios WHERE supervisor_id = ?",
    [supervisorId],
  );

  if (coverage !== "especificos") return;

  for (const servicioId of serviceIds) {
    await connection.query(
      `INSERT INTO supervisor_servicios (supervisor_id, servicio_id)
       VALUES (?, ?)`,
      [supervisorId, servicioId],
    );
  }
}

const CODE_TTL_MIN = Number(process.env.CODE_TTL_MINUTES || 10);

function makeVerificationCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function addMinutes(date: Date, minutes: number) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}


function getMexicoDateKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);

  const year = parts.find((part) => part.type === "year")?.value || "";
  const month = parts.find((part) => part.type === "month")?.value || "";
  const day = parts.find((part) => part.type === "day")?.value || "";

  return year && month && day
    ? `${year}-${month}-${day}`
    : value.toISOString().slice(0, 10);
}

function getEmployeePrefix(role: string) {
  if (role === "supervisor") return "Superv";
  if (role === "admin") return "Admin";
  // Personal operativo / Recursos Humanos: Oper01, Oper02, ...
  if (role === "operativo") return "Oper";

  throw new Error("Rol inválido para generar número de empleado general");
}

function buildServiceEmployeePrefix(serviceName: string) {
  const letters = String(serviceName || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z]/g, "");

  const prefix = letters.slice(0, 3);

  if (prefix.length !== 3) {
    throw new Error(
      `El servicio "${serviceName}" no tiene al menos 3 letras válidas para generar el usuario.`,
    );
  }

  return prefix;
}

function buildOperationalInternalEmail(numeroEmpleado: string) {
  const safe = String(numeroEmpleado || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

  return `${safe}@operativos.jlbs.internal`;
}

async function getNextEmployeeNumber(
  connection: any,
  role: string,
): Promise<string> {
  if (role === "guard") {
    throw new Error(
      "Los guardias deben generar su usuario a partir del servicio.",
    );
  }

  await connection.query(
    `INSERT INTO usuario_consecutivos (role, ultimo_numero)
     VALUES (?, 0)
     ON DUPLICATE KEY UPDATE role = VALUES(role)`,
    [role],
  );

  const [counterRows]: any = await connection.query(
    `SELECT ultimo_numero
     FROM usuario_consecutivos
     WHERE role = ?
     FOR UPDATE`,
    [role],
  );

  if (counterRows.length === 0) {
    throw new Error("No se pudo obtener el consecutivo del usuario");
  }

  const nextNumber = Number(counterRows[0].ultimo_numero) + 1;

  if (!Number.isFinite(nextNumber) || nextNumber < 1) {
    throw new Error("El consecutivo de usuario es inválido");
  }

  await connection.query(
    `UPDATE usuario_consecutivos
     SET ultimo_numero = ?
     WHERE role = ?`,
    [nextNumber, role],
  );

  const prefix = getEmployeePrefix(role);
  return `${prefix}${String(nextNumber).padStart(2, "0")}`;
}

async function getNextGuardEmployeeNumber(
  connection: any,
  servicioId: number,
  servicioNombre: string,
): Promise<string> {
  const generatedPrefix = buildServiceEmployeePrefix(servicioNombre);

  const [prefixCollisionRows]: any = await connection.query(
    `SELECT
       sc.servicio_id,
       s.nombre AS servicio_nombre
     FROM servicio_consecutivos sc
     INNER JOIN servicios s ON s.id = sc.servicio_id
     WHERE sc.prefijo = ?
       AND sc.servicio_id <> ?
     LIMIT 1`,
    [generatedPrefix, servicioId],
  );

  if (prefixCollisionRows.length > 0) {
    const error: any = new Error(
      `El prefijo ${generatedPrefix} ya está asignado al servicio "${String(
        prefixCollisionRows[0].servicio_nombre || "otro servicio",
      )}". Se necesita definir un prefijo distinto antes de crear este guardia.`,
    );
    error.code = "SERVICE_PREFIX_CONFLICT";
    throw error;
  }

  await connection.query(
    `INSERT INTO servicio_consecutivos (
       servicio_id,
       prefijo,
       ultimo_numero
     )
     VALUES (?, ?, 0)
     ON DUPLICATE KEY UPDATE
       servicio_id = VALUES(servicio_id)`,
    [servicioId, generatedPrefix],
  );

  const [counterRows]: any = await connection.query(
    `SELECT prefijo, ultimo_numero
     FROM servicio_consecutivos
     WHERE servicio_id = ?
     FOR UPDATE`,
    [servicioId],
  );

  if (counterRows.length === 0) {
    throw new Error(
      "No se pudo obtener el consecutivo del servicio.",
    );
  }

  const prefix = String(counterRows[0].prefijo || generatedPrefix);
  let currentNumber = Number(counterRows[0].ultimo_numero || 0);

  if (!Number.isFinite(currentNumber) || currentNumber < 0) {
    currentNumber = 0;
  }

  /*
   * Si ya existiera algún usuario con nomenclatura nueva antes de crear
   * esta tabla, tomamos el mayor número para nunca reutilizar códigos.
   */
  const [existingRows]: any = await connection.query(
    `SELECT numero_empleado
     FROM usuarios
     WHERE numero_empleado REGEXP ?`,
    [`^${prefix}[0-9]+$`],
  );

  for (const row of existingRows) {
    const match = String(row.numero_empleado || "").match(
      new RegExp(`^${prefix}(\\d+)$`, "i"),
    );
    const found = match ? Number(match[1]) : 0;
    if (Number.isFinite(found) && found > currentNumber) {
      currentNumber = found;
    }
  }

  const nextNumber = currentNumber + 1;

  if (!Number.isFinite(nextNumber) || nextNumber < 1) {
    throw new Error(
      "El consecutivo del servicio es inválido.",
    );
  }

  await connection.query(
    `UPDATE servicio_consecutivos
     SET ultimo_numero = ?
     WHERE servicio_id = ?`,
    [nextNumber, servicioId],
  );

  return `${prefix}${String(nextNumber).padStart(2, "0")}`;
}

function getNoveltyTimestamp(value: any) {
  const date = value ? new Date(value) : null;

  if (!date || Number.isNaN(date.getTime())) {
    return null;
  }

  return date.getTime();
}

function classifyReportNovelties<
  T extends {
    id: number;
    tipo_novedad?: string | null;
    creado_en: Date | string;
    novedad?: string | null;
    fotos?: Array<{
      id: number;
      foto_url: string;
      creado_en?: Date | string | null;
    }>;
  }
>(
  rows: T[],
  entradaHora: Date | string,
  salidaHora: Date | string
) {
  const sorted = [...rows].sort((a, b) => {
    const aTime =
      getNoveltyTimestamp(a.creado_en) || 0;
    const bTime =
      getNoveltyTimestamp(b.creado_en) || 0;

    return aTime - bTime;
  });

  let entradaNovedad =
    sorted.find(
      (item) =>
        String(item.tipo_novedad || "").toLowerCase() ===
        "entrada"
    ) || null;

  let salidaNovedad =
    [...sorted]
      .reverse()
      .find(
        (item) =>
          String(item.tipo_novedad || "").toLowerCase() ===
          "salida"
      ) || null;

  const usedIds = new Set<number>();

  if (entradaNovedad) {
    usedIds.add(Number(entradaNovedad.id));
  }

  if (salidaNovedad) {
    usedIds.add(Number(salidaNovedad.id));
  }

  const entradaTime =
    getNoveltyTimestamp(entradaHora);
  const salidaTime =
    getNoveltyTimestamp(salidaHora);
  const legacyWindowMs =
    15 * 60 * 1000;

  /*
   * Compatibilidad para registros anteriores
   * que se guardaron sin tipo_novedad.
   */
  if (!entradaNovedad && entradaTime != null) {
    const legacyEntrada = sorted
      .filter((item) => {
        if (usedIds.has(Number(item.id))) {
          return false;
        }

        const tipo = String(
          item.tipo_novedad || "turno"
        ).toLowerCase();

        const createdTime =
          getNoveltyTimestamp(item.creado_en);

        return (
          tipo === "turno" &&
          createdTime != null &&
          createdTime <= entradaTime &&
          entradaTime - createdTime <= legacyWindowMs
        );
      })
      .at(-1);

    if (legacyEntrada) {
      entradaNovedad = legacyEntrada;
      usedIds.add(Number(legacyEntrada.id));
    }
  }

  if (!salidaNovedad && salidaTime != null) {
    const legacySalida = sorted
      .filter((item) => {
        if (usedIds.has(Number(item.id))) {
          return false;
        }

        const tipo = String(
          item.tipo_novedad || "turno"
        ).toLowerCase();

        const createdTime =
          getNoveltyTimestamp(item.creado_en);

        return (
          tipo === "turno" &&
          createdTime != null &&
          createdTime <= salidaTime &&
          salidaTime - createdTime <= legacyWindowMs &&
          (entradaTime == null || createdTime >= entradaTime)
        );
      })
      .at(-1);

    if (legacySalida) {
      salidaNovedad = legacySalida;
      usedIds.add(Number(legacySalida.id));
    }
  }

  const novedadesTurno = sorted.filter((item) => {
    const tipo = String(
      item.tipo_novedad || "turno"
    ).toLowerCase();

    return (
      tipo === "turno" &&
      !usedIds.has(Number(item.id))
    );
  });

  return {
    entradaNovedad,
    salidaNovedad,
    novedadesTurno,
  };
}

router.use(requireAuth, requireRole("admin"));

/**
 * ============================
 * USUARIOS
 * ============================
 */

router.get("/users", async (_req: AuthRequest, res) => {
  try {
    await ensureOperativoSchema();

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
         COALESCE(u.supervisor_cobertura, 'todos') AS supervisor_cobertura,
         u.area
       FROM usuarios u
       LEFT JOIN unidades un ON un.id = u.unidad_id
       LEFT JOIN servicios s ON s.id = u.servicio_id
       LEFT JOIN catalogo_turnos ct ON ct.id = u.turno_id
       WHERE COALESCE(u.eliminado, 0) = 0
       ORDER BY u.id ASC`,
    );

    const [coverageRows]: any = await pool.query(
      `SELECT
         ss.supervisor_id,
         s.id AS servicio_id,
         s.nombre AS servicio_nombre,
         s.activo AS servicio_activo
       FROM supervisor_servicios ss
       INNER JOIN servicios s ON s.id = ss.servicio_id
       INNER JOIN usuarios u ON u.id = ss.supervisor_id
       WHERE COALESCE(u.eliminado, 0) = 0
       ORDER BY ss.supervisor_id ASC, s.nombre ASC`,
    );

    const coverageBySupervisor = new Map<number, any[]>();

    for (const row of coverageRows) {
      const supervisorId = Number(row.supervisor_id);
      const current = coverageBySupervisor.get(supervisorId) || [];

      current.push({
        id: Number(row.servicio_id),
        nombre: String(row.servicio_nombre || ""),
        activo: Number(row.servicio_activo) === 1 ? 1 : 0,
      });

      coverageBySupervisor.set(supervisorId, current);
    }

    const users = rows.map((row: any) => {
      const supervisorServices =
        String(row.role || "") === "supervisor"
          ? coverageBySupervisor.get(Number(row.id)) || []
          : [];

      const rowRole = String(row.role || "");

      return {
        ...row,
        email: getPublicUserEmail(rowRole, row.email),
        correo_operativo: isOperationalRole(rowRole)
          ? getOperationalVerificationEmail()
          : null,
        supervisor_cobertura:
          rowRole === "supervisor"
            ? normalizeSupervisorCoverage(row.supervisor_cobertura)
            : "todos",
        supervisor_servicios: supervisorServices,
        supervisor_servicio_ids: supervisorServices.map(
          (service: any) => Number(service.id),
        ),
      };
    });

    return res.json({ success: true, users });
  } catch (e) {
    console.error("[ADMIN USERS LIST ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al obtener usuarios",
    });
  }
});

router.post("/users", async (req: AuthRequest, res) => {
  try {
    const {
      nombre,
      email,
      password,
      turno_id,
      role,
      unidad_id,
      servicio_id,
      supervisor_cobertura,
      supervisor_servicio_ids,
      area,
    } = req.body;

    if (!nombre || !password || !role) {
      return res.status(400).json({
        success: false,
        error: "Faltan datos obligatorios",
      });
    }

    const nombreNorm = String(nombre).trim();
    const emailNorm = String(email || "").trim().toLowerCase();
    const roleNorm = String(role).trim().toLowerCase();
    const passwordNorm = String(password);

    const turnoIdNorm =
      turno_id === null || turno_id === "" || typeof turno_id === "undefined"
        ? null
        : Number(turno_id);

    const unidadIdNorm =
      unidad_id === null || unidad_id === "" || typeof unidad_id === "undefined"
        ? null
        : Number(unidad_id);

    const servicioIdNorm =
      servicio_id === null || servicio_id === "" || typeof servicio_id === "undefined"
        ? null
        : Number(servicio_id);

    if (!nombreNorm) {
      return res.status(400).json({
        success: false,
        error: "El nombre es obligatorio",
      });
    }

    if (passwordNorm.length < 6) {
      return res.status(400).json({
        success: false,
        error: "La contraseña debe tener al menos 6 caracteres.",
      });
    }

    if (!ROLES_VALIDOS.includes(roleNorm as (typeof ROLES_VALIDOS)[number])) {
      return res.status(400).json({
        success: false,
        error: "Rol inválido",
      });
    }

    await ensureOperativoSchema();

    const areaNorm = String(area || "").trim().slice(0, 120);

    if (roleNorm === "operativo" && !areaNorm) {
      return res.status(400).json({
        success: false,
        error: "Debes escribir el área a la que se asignará el operativo.",
      });
    }

    const areaFinal = roleNorm === "operativo" ? areaNorm : null;

    const isOperational = isOperationalRole(roleNorm);

    if (roleNorm === "admin") {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!emailRegex.test(emailNorm)) {
        return res.status(400).json({
          success: false,
          error: "Debes ingresar un correo válido para el administrador.",
        });
      }

      if (emailNorm === getOperationalVerificationEmail().toLowerCase()) {
        return res.status(400).json({
          success: false,
          error:
            "El correo operativo compartido no puede utilizarse como correo de administrador.",
        });
      }

      const [exists]: any = await pool.query(
        "SELECT id FROM usuarios WHERE email = ? LIMIT 1",
        [emailNorm],
      );

      if (exists.length > 0) {
        return res.status(409).json({
          success: false,
          error: "Ese correo ya existe",
        });
      }
    }

    let turnoFinal: number | null = null;
    let turnoNombre: string | null = null;

    if (
      roleNorm === "guard" &&
      (turnoIdNorm === null || !Number.isFinite(turnoIdNorm))
    ) {
      return res.status(400).json({
        success: false,
        error: "Debes seleccionar un turno para el guardia.",
      });
    }

    if (roleNorm !== "admin" && turnoIdNorm !== null) {
      if (!Number.isFinite(turnoIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado es inválido.",
        });
      }

      const [shiftRows]: any = await pool.query(
        "SELECT id, nombre, activo FROM catalogo_turnos WHERE id = ? LIMIT 1",
        [turnoIdNorm],
      );

      if (shiftRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado no existe.",
        });
      }

      if (Number(shiftRows[0].activo) !== 1) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado está inactivo.",
        });
      }

      turnoFinal = Number(shiftRows[0].id);
      turnoNombre = String(shiftRows[0].nombre || "");
    }

    let unidadIdFinal: number | null = null;
    let unidadNombre: string | null = null;

    if (puedeTenerUnidad(roleNorm) && unidadIdNorm !== null) {
      if (!Number.isFinite(unidadIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "Unidad inválida.",
        });
      }

      const [unitRows]: any = await pool.query(
        "SELECT id, nombre, activa FROM unidades WHERE id = ? LIMIT 1",
        [unidadIdNorm],
      );

      if (unitRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "La unidad seleccionada no existe.",
        });
      }

      if (Number(unitRows[0].activa) !== 1) {
        return res.status(400).json({
          success: false,
          error: "La unidad seleccionada está inactiva.",
        });
      }

      unidadIdFinal = Number(unitRows[0].id);
      unidadNombre = String(unitRows[0].nombre || "");
    }

    let servicioIdFinal: number | null = null;
    let servicioNombre: string | null = null;

    if (roleNorm === "guard") {
      if (servicioIdNorm === null || !Number.isFinite(servicioIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "Debes seleccionar un servicio para el guardia.",
        });
      }

      const [serviceRows]: any = await pool.query(
        "SELECT id, nombre, activo FROM servicios WHERE id = ? LIMIT 1",
        [servicioIdNorm],
      );

      if (serviceRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "El servicio seleccionado no existe.",
        });
      }

      if (Number(serviceRows[0].activo) !== 1) {
        return res.status(400).json({
          success: false,
          error: "El servicio seleccionado está inactivo.",
        });
      }

      servicioIdFinal = Number(serviceRows[0].id);
      servicioNombre = String(serviceRows[0].nombre || "");
    }

    const supervisorCoberturaFinal: SupervisorCobertura =
      roleNorm === "supervisor"
        ? normalizeSupervisorCoverage(supervisor_cobertura)
        : "todos";

    const supervisorServiceIdsFinal =
      roleNorm === "supervisor" &&
      supervisorCoberturaFinal === "especificos"
        ? normalizeSupervisorServiceIds(supervisor_servicio_ids)
        : [];

    let supervisorServicesFinal: any[] = [];

    if (
      roleNorm === "supervisor" &&
      supervisorCoberturaFinal === "especificos"
    ) {
      try {
        supervisorServicesFinal = await validateSupervisorServices(
          pool as any,
          supervisorServiceIdsFinal,
        );
      } catch (validationError: any) {
        return res.status(400).json({
          success: false,
          error:
            validationError?.message ||
            "La cobertura de servicios del supervisor no es válida.",
        });
      }
    }

    const password_hash = await bcrypt.hash(passwordNorm, 10);
    const verificationCode = makeVerificationCode();
    const verificationCodeHash = await bcrypt.hash(verificationCode, 10);
    const verificationExpires = addMinutes(new Date(), CODE_TTL_MIN);

    const connection = await pool.getConnection();
    let result: any;
    let numeroEmpleado = "";
    let emailToStore = "";

    try {
      await connection.beginTransaction();

      if (roleNorm === "guard") {
        numeroEmpleado = await getNextGuardEmployeeNumber(
          connection,
          Number(servicioIdFinal),
          String(servicioNombre || ""),
        );
      } else {
        numeroEmpleado = await getNextEmployeeNumber(
          connection,
          roleNorm,
        );
      }

      emailToStore = isOperational
        ? buildOperationalInternalEmail(numeroEmpleado)
        : emailNorm;

      [result] = await connection.query(
        `INSERT INTO usuarios (
           numero_empleado,
           nombre,
           email,
           password_hash,
           turno_id,
           role,
           activo,
           eliminado,
           eliminado_en,
           verificado,
           codigo_verificacion_hash,
           expiracion_codigo,
           unidad_id,
           servicio_id,
           supervisor_cobertura,
           area
         )
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, NULL, 0, ?, ?, ?, ?, ?, ?)`,
        [
          numeroEmpleado,
          nombreNorm,
          emailToStore,
          password_hash,
          turnoFinal,
          roleNorm,
          verificationCodeHash,
          verificationExpires,
          unidadIdFinal,
          servicioIdFinal,
          supervisorCoberturaFinal,
          areaFinal,
        ],
      );

      await replaceSupervisorServices(
        connection,
        Number(result.insertId),
        supervisorCoberturaFinal,
        supervisorServiceIdsFinal,
      );

      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    let verificationEmailSent = true;
    const verificationDestination = isOperational
      ? getOperationalVerificationEmail()
      : emailNorm;

    const supervisorCoverageLabel =
      roleNorm === "supervisor"
        ? supervisorCoberturaFinal === "todos"
          ? "Todos los servicios"
          : supervisorServicesFinal
              .map((service: any) => String(service.nombre || ""))
              .filter(Boolean)
              .join(", ") || "Servicios específicos"
        : null;

    try {
      if (isOperational) {
        await sendOperationalVerificationEmail({
          nombre: nombreNorm,
          numeroEmpleado,
          code: verificationCode,
          servicio:
            roleNorm === "guard"
              ? servicioNombre
              : roleNorm === "operativo"
                ? "Recursos Humanos"
                : supervisorCoverageLabel,
          role: roleNorm,
        });
      } else {
        await sendVerificationEmail(
          emailNorm,
          verificationCode,
        );
      }
    } catch (mailError) {
      verificationEmailSent = false;
      console.error(
        "[ADMIN CREATE USER VERIFICATION EMAIL ERROR]",
        mailError,
      );
    }

    return res.json({
      success: true,
      message: verificationEmailSent
        ? `Usuario ${numeroEmpleado} creado. Se envió el código de verificación a ${verificationDestination}.`
        : `Usuario ${numeroEmpleado} creado, pero no se pudo enviar el código de verificación. Puedes reenviarlo.`,
      needs_verification: true,
      email_sent: verificationEmailSent,
      verification_destination: verificationDestination,
      verification_identifier: numeroEmpleado,
      operational_email:
        isOperational
          ? getOperationalVerificationEmail()
          : null,
      user: {
        id: result.insertId,
        numero_empleado: numeroEmpleado,
        usuario: numeroEmpleado,
        nombre: nombreNorm,
        email: getPublicUserEmail(roleNorm, emailToStore),
        correo_operativo:
          isOperational
            ? getOperationalVerificationEmail()
            : null,
        turno: turnoNombre,
        turno_id: turnoFinal,
        role: roleNorm,
        activo: 1,
        verificado: 0,
        unidad_id: unidadIdFinal,
        unidad_nombre: unidadNombre,
        servicio_id: servicioIdFinal,
        servicio_nombre: servicioNombre,
        supervisor_cobertura: supervisorCoberturaFinal,
        area: areaFinal,
        supervisor_servicio_ids: supervisorServiceIdsFinal,
        supervisor_servicios: supervisorServicesFinal.map((service: any) => ({
          id: Number(service.id),
          nombre: String(service.nombre || ""),
          activo: Number(service.activo) === 1 ? 1 : 0,
        })),
      },
    });
  } catch (e: any) {
    console.error("[CREATE ADMIN USER ERROR]", e);

    if (e?.code === "SERVICE_PREFIX_CONFLICT") {
      return res.status(409).json({
        success: false,
        error: e.message,
      });
    }

    if (e?.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        error:
          "No se pudo generar un identificador único para el usuario. Revisa el prefijo del servicio e intenta nuevamente.",
      });
    }

    if (e?.code === "ER_NO_SUCH_TABLE") {
      return res.status(500).json({
        success: false,
        error:
          "Falta la tabla servicio_consecutivos. Ejecuta primero la migración SQL de numeración por servicio.",
      });
    }

    return res.status(500).json({
      success: false,
      error: e?.message || "Error al crear usuario",
    });
  }
});

router.patch("/users/:id", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);
    const {
      nombre,
      email,
      turno_id,
      role,
      unidad_id,
      servicio_id,
      activo,
      supervisor_cobertura,
      supervisor_servicio_ids,
    } = req.body;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID inválido",
      });
    }

    const nombreNorm = String(nombre || "").trim();
    const emailNorm = String(email || "").trim().toLowerCase();
    const roleNorm = String(role || "").trim().toLowerCase();
    const activoNorm = Number(activo) === 1 ? 1 : 0;

    const turnoIdNorm =
      turno_id === null || turno_id === "" || typeof turno_id === "undefined"
        ? null
        : Number(turno_id);

    const unidadIdNorm =
      unidad_id === null || unidad_id === "" || typeof unidad_id === "undefined"
        ? null
        : Number(unidad_id);

    const servicioIdNorm =
      servicio_id === null ||
      servicio_id === "" ||
      typeof servicio_id === "undefined"
        ? null
        : Number(servicio_id);

    if (!nombreNorm) {
      return res.status(400).json({
        success: false,
        error: "El nombre es obligatorio",
      });
    }

    const isOperational = isOperationalRole(roleNorm);

    if (roleNorm === "admin") {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!emailRegex.test(emailNorm)) {
        return res.status(400).json({
          success: false,
          error: "Correo inválido para el administrador",
        });
      }

      if (emailNorm === getOperationalVerificationEmail().toLowerCase()) {
        return res.status(400).json({
          success: false,
          error:
            "El correo operativo compartido no puede utilizarse como correo de administrador.",
        });
      }
    }

    if (!ROLES_VALIDOS.includes(roleNorm as (typeof ROLES_VALIDOS)[number])) {
      return res.status(400).json({
        success: false,
        error: "Rol inválido",
      });
    }

    if (roleNorm === "operativo") {
      await ensureOperativoSchema();
    }

    const [rows]: any = await pool.query(
      `SELECT
         id,
         role,
         activo,
         email,
         numero_empleado,
         verificado,
         eliminado,
         COALESCE(supervisor_cobertura, 'todos') AS supervisor_cobertura
       FROM usuarios
       WHERE id = ?
       LIMIT 1`,
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado",
      });
    }

    const currentUser = rows[0];
    const currentRole = String(currentUser.role || "").trim().toLowerCase();
    const numeroEmpleadoNorm = String(
      currentUser.numero_empleado || "",
    ).trim();

    if (!numeroEmpleadoNorm) {
      return res.status(500).json({
        success: false,
        error:
          "El usuario no tiene un número de empleado válido. Corrige la migración antes de editarlo.",
      });
    }

    if (roleNorm === "admin") {
      const [emailRows]: any = await pool.query(
        "SELECT id FROM usuarios WHERE email = ? AND id <> ? LIMIT 1",
        [emailNorm, userId],
      );

      if (emailRows.length > 0) {
        return res.status(409).json({
          success: false,
          error: "Ese correo ya existe",
        });
      }
    }

    if (req.user?.id === userId && roleNorm !== "admin") {
      return res.status(400).json({
        success: false,
        error: "No puedes quitarte a ti mismo el rol de administrador.",
      });
    }

    if (req.user?.id === userId && activoNorm === 0) {
      return res.status(400).json({
        success: false,
        error: "No puedes desactivarte a ti mismo.",
      });
    }

    let turnoFinal: number | null = null;
    let turnoNombre: string | null = null;

    if (
      roleNorm === "guard" &&
      (turnoIdNorm === null || !Number.isFinite(turnoIdNorm))
    ) {
      return res.status(400).json({
        success: false,
        error: "Debes seleccionar un turno para el guardia.",
      });
    }

    if (
      roleNorm !== "admin" &&
      turnoIdNorm !== null
    ) {
      if (!Number.isFinite(turnoIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado es inválido.",
        });
      }

      const [shiftRows]: any = await pool.query(
        "SELECT id, nombre, activo FROM catalogo_turnos WHERE id = ? LIMIT 1",
        [turnoIdNorm],
      );

      if (shiftRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "El turno no existe",
        });
      }

      if (Number(shiftRows[0].activo) !== 1) {
        return res.status(400).json({
          success: false,
          error: "Turno inactivo",
        });
      }

      turnoFinal = Number(shiftRows[0].id);
      turnoNombre = String(shiftRows[0].nombre || "");
    }

    let unidadIdFinal: number | null = null;

    if (puedeTenerUnidad(roleNorm) && unidadIdNorm !== null) {
      if (!Number.isFinite(unidadIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "Unidad inválida.",
        });
      }

      const [unitRows]: any = await pool.query(
        "SELECT id, activa FROM unidades WHERE id = ? LIMIT 1",
        [unidadIdNorm],
      );

      if (unitRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "La unidad seleccionada no existe.",
        });
      }

      if (Number(unitRows[0].activa) !== 1) {
        return res.status(400).json({
          success: false,
          error: "La unidad seleccionada está inactiva.",
        });
      }

      unidadIdFinal = Number(unitRows[0].id);
    }

    let servicioIdFinal: number | null = null;

    if (roleNorm === "guard") {
      if (servicioIdNorm === null || !Number.isFinite(servicioIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "Debes seleccionar un servicio válido para el guardia.",
        });
      }

      const [serviceRows]: any = await pool.query(
        "SELECT id, activo FROM servicios WHERE id = ? LIMIT 1",
        [servicioIdNorm],
      );

      if (serviceRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "El servicio seleccionado no existe.",
        });
      }

      if (Number(serviceRows[0].activo) !== 1) {
        return res.status(400).json({
          success: false,
          error: "El servicio seleccionado está inactivo.",
        });
      }

      servicioIdFinal = Number(serviceRows[0].id);
    }

    const supervisorCoberturaFinal: SupervisorCobertura =
      roleNorm === "supervisor"
        ? typeof supervisor_cobertura === "undefined" ||
          supervisor_cobertura === null ||
          supervisor_cobertura === ""
          ? currentRole === "supervisor"
            ? normalizeSupervisorCoverage(currentUser.supervisor_cobertura)
            : "todos"
          : normalizeSupervisorCoverage(supervisor_cobertura)
        : "todos";

    let supervisorServiceIdsFinal: number[] = [];

    if (
      roleNorm === "supervisor" &&
      supervisorCoberturaFinal === "especificos"
    ) {
      if (Array.isArray(supervisor_servicio_ids)) {
        supervisorServiceIdsFinal =
          normalizeSupervisorServiceIds(supervisor_servicio_ids);
      } else if (currentRole === "supervisor") {
        const [currentServiceRows]: any = await pool.query(
          `SELECT servicio_id
           FROM supervisor_servicios
           WHERE supervisor_id = ?
           ORDER BY servicio_id ASC`,
          [userId],
        );

        supervisorServiceIdsFinal = currentServiceRows.map(
          (row: any) => Number(row.servicio_id),
        );
      }

      try {
        await validateSupervisorServices(
          pool as any,
          supervisorServiceIdsFinal,
        );
      } catch (validationError: any) {
        return res.status(400).json({
          success: false,
          error:
            validationError?.message ||
            "La cobertura de servicios del supervisor no es válida.",
        });
      }
    }

    const emailToStore =
      roleNorm === "admin"
        ? emailNorm
        : String(currentUser.email || "").trim().toLowerCase();

    const emailChanged =
      roleNorm === "admin" &&
      emailToStore !== String(currentUser.email || "").trim().toLowerCase();

    let verificationCode: string | null = null;
    let verificationCodeHash: string | null = null;
    let verificationExpires: Date | null = null;

    if (emailChanged) {
      verificationCode = makeVerificationCode();
      verificationCodeHash = await bcrypt.hash(verificationCode, 10);
      verificationExpires = addMinutes(new Date(), CODE_TTL_MIN);
    }

    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      if (emailChanged) {
        await connection.query(
          `UPDATE usuarios
           SET nombre = ?,
               email = ?,
               turno_id = ?,
               role = ?,
               unidad_id = ?,
               servicio_id = ?,
               supervisor_cobertura = ?,
               activo = ?,
               verificado = 0,
               codigo_verificacion_hash = ?,
               expiracion_codigo = ?
           WHERE id = ? AND eliminado = 0`,
          [
            nombreNorm,
            emailToStore,
            turnoFinal,
            roleNorm,
            unidadIdFinal,
            servicioIdFinal,
            supervisorCoberturaFinal,
            activoNorm,
            verificationCodeHash,
            verificationExpires,
            userId,
          ],
        );
      } else {
        await connection.query(
          `UPDATE usuarios
           SET nombre = ?,
               email = ?,
               turno_id = ?,
               role = ?,
               unidad_id = ?,
               servicio_id = ?,
               supervisor_cobertura = ?,
               activo = ?
           WHERE id = ? AND eliminado = 0`,
          [
            nombreNorm,
            emailToStore,
            turnoFinal,
            roleNorm,
            unidadIdFinal,
            servicioIdFinal,
            supervisorCoberturaFinal,
            activoNorm,
            userId,
          ],
        );
      }

      await replaceSupervisorServices(
        connection,
        userId,
        supervisorCoberturaFinal,
        supervisorServiceIdsFinal,
      );

      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    let verificationEmailSent: boolean | null = null;

    if (emailChanged && verificationCode) {
      verificationEmailSent = true;

      try {
        await sendVerificationEmail(emailToStore, verificationCode);
      } catch (mailError) {
        verificationEmailSent = false;
        console.error(
          "[ADMIN EDIT USER VERIFICATION EMAIL ERROR]",
          mailError,
        );
      }
    }

    return res.json({
      success: true,
      message: emailChanged
        ? verificationEmailSent
          ? "Usuario actualizado. El nuevo correo debe verificarse con el código enviado."
          : "Usuario actualizado. El nuevo correo quedó pendiente de verificación y el código no pudo enviarse."
        : "Usuario actualizado correctamente",
      needs_verification: emailChanged,
      email_sent: verificationEmailSent,
      verification_destination:
        emailChanged ? emailToStore : null,
      verification_identifier:
        emailChanged ? numeroEmpleadoNorm : null,
      user: {
        id: userId,
        numero_empleado: numeroEmpleadoNorm,
        nombre: nombreNorm,
        email: getPublicUserEmail(roleNorm, emailToStore),
        correo_operativo:
          isOperational
            ? getOperationalVerificationEmail()
            : null,
        turno: turnoNombre,
        turno_id: turnoFinal,
        role: roleNorm,
        activo: activoNorm,
        verificado: emailChanged
          ? 0
          : Number(currentUser.verificado),
        unidad_id: unidadIdFinal,
        servicio_id: servicioIdFinal,
        supervisor_cobertura: supervisorCoberturaFinal,
        supervisor_servicio_ids: supervisorServiceIdsFinal,
      },
    });
  } catch (e) {
    console.error("[ADMIN USER UPDATE ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al actualizar usuario",
    });
  }
});

router.patch("/users/:id/role", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);
    const roleNorm = String(req.body?.role || "").trim().toLowerCase();

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID inválido",
      });
    }

    if (!ROLES_VALIDOS.includes(roleNorm as (typeof ROLES_VALIDOS)[number])) {
      return res.status(400).json({
        success: false,
        error: "Rol inválido",
      });
    }

    if (roleNorm === "operativo") {
      await ensureOperativoSchema();
    }

    const [rows]: any = await pool.query(
      `SELECT
         id,
         role,
         turno_id,
         servicio_id,
         eliminado,
         COALESCE(supervisor_cobertura, 'todos') AS supervisor_cobertura
       FROM usuarios
       WHERE id = ?
       LIMIT 1`,
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado",
      });
    }

    if (req.user?.id === userId && roleNorm !== "admin") {
      return res.status(400).json({
        success: false,
        error: "No puedes quitarte a ti mismo el rol de administrador.",
      });
    }

    if (roleNorm === "guard" && !rows[0].turno_id) {
      return res.status(400).json({
        success: false,
        error: "Asigna primero un turno antes de cambiar el usuario a guardia.",
      });
    }

    if (roleNorm === "guard" && !rows[0].servicio_id) {
      return res.status(400).json({
        success: false,
        error:
          "Asigna primero un servicio antes de cambiar el usuario a guardia.",
      });
    }

    const currentRole = String(rows[0].role || "").trim().toLowerCase();
    const coverageToKeep: SupervisorCobertura =
      roleNorm === "supervisor" && currentRole === "supervisor"
        ? normalizeSupervisorCoverage(rows[0].supervisor_cobertura)
        : "todos";

    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      await connection.query(
        `UPDATE usuarios
         SET role = ?,
             turno_id = CASE
               WHEN ? = 'admin' THEN NULL
               ELSE turno_id
             END,
             unidad_id = CASE
               WHEN ? IN ('guard', 'supervisor') THEN unidad_id
               ELSE NULL
             END,
             servicio_id = CASE
               WHEN ? = 'guard' THEN servicio_id
               ELSE NULL
             END,
             supervisor_cobertura = ?
         WHERE id = ? AND eliminado = 0`,
        [
          roleNorm,
          roleNorm,
          roleNorm,
          roleNorm,
          coverageToKeep,
          userId,
        ],
      );

      if (roleNorm !== "supervisor") {
        await connection.query(
          "DELETE FROM supervisor_servicios WHERE supervisor_id = ?",
          [userId],
        );
      }

      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    return res.json({
      success: true,
      message: "Rol actualizado correctamente",
    });
  } catch (e) {
    console.error("[ADMIN USER ROLE ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al actualizar rol",
    });
  }
});

router.patch("/users/:id/status", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);
    const activoNorm = Number(req.body?.activo) === 1 ? 1 : 0;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const [rows]: any = await pool.query(
      "SELECT id, activo, role, eliminado FROM usuarios WHERE id = ? LIMIT 1",
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }
    if (req.user?.id === userId && activoNorm === 0) {
      return res.status(400).json({ success: false, error: "No puedes desactivarte a ti mismo." });
    }

    await pool.query(
      "UPDATE usuarios SET activo = ? WHERE id = ? AND eliminado = 0",
      [activoNorm, userId],
    );

    return res.json({
      success: true,
      message: activoNorm === 1 ? "Usuario activado" : "Usuario desactivado",
    });
  } catch (e) {
    console.error("[ADMIN USER STATUS ERROR]", e);
    return res.status(500).json({ success: false, error: "Error al actualizar estado" });
  }
});

router.patch("/users/:id/assigned-unit", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);
    const { unidad_id } = req.body;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const unidadIdNorm =
      unidad_id === null || unidad_id === "" || typeof unidad_id === "undefined"
        ? null
        : Number(unidad_id);

    const [rows]: any = await pool.query(
      "SELECT id, role, eliminado FROM usuarios WHERE id = ? LIMIT 1",
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }
    if (!puedeTenerUnidad(rows[0].role)) {
      return res.status(400).json({ success: false, error: "Solo guardias y supervisores pueden tener unidad asignada." });
    }

    let unidadIdFinal: number | null = null;
    if (unidadIdNorm !== null) {
      if (!Number.isFinite(unidadIdNorm)) {
        return res.status(400).json({ success: false, error: "Unidad inválida." });
      }
      const [unitRows]: any = await pool.query(
        "SELECT id, activa FROM unidades WHERE id = ? LIMIT 1",
        [unidadIdNorm],
      );
      if (unitRows.length === 0) {
        return res.status(400).json({ success: false, error: "La unidad seleccionada no existe." });
      }
      if (Number(unitRows[0].activa) !== 1) {
        return res.status(400).json({ success: false, error: "La unidad seleccionada está inactiva." });
      }
      unidadIdFinal = Number(unitRows[0].id);
    }

    await pool.query(
      "UPDATE usuarios SET unidad_id = ? WHERE id = ? AND eliminado = 0",
      [unidadIdFinal, userId],
    );

    return res.json({
      success: true,
      message: unidadIdFinal ? "Unidad asignada correctamente" : "Unidad desasignada correctamente",
    });
  } catch (e) {
    console.error("[ADMIN USER UNIT ERROR]", e);
    return res.status(500).json({ success: false, error: "Error al actualizar unidad asignada" });
  }
});

router.patch("/users/:id/assigned-service", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);
    const { servicio_id } = req.body;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const servicioIdNorm =
      servicio_id === null || servicio_id === "" || typeof servicio_id === "undefined"
        ? null
        : Number(servicio_id);

    const [rows]: any = await pool.query(
      "SELECT id, role, eliminado FROM usuarios WHERE id = ? LIMIT 1",
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }
    if (!puedeTenerServicio(rows[0].role)) {
      return res.status(400).json({ success: false, error: "Solo los guardias pueden tener servicio asignado." });
    }
    if (servicioIdNorm === null || !Number.isFinite(servicioIdNorm)) {
      return res.status(400).json({ success: false, error: "El servicio es obligatorio para los guardias." });
    }

    const [serviceRows]: any = await pool.query(
      "SELECT id, activo FROM servicios WHERE id = ? LIMIT 1",
      [servicioIdNorm],
    );
    if (serviceRows.length === 0) {
      return res.status(400).json({ success: false, error: "El servicio seleccionado no existe." });
    }
    if (Number(serviceRows[0].activo) !== 1) {
      return res.status(400).json({ success: false, error: "El servicio seleccionado está inactivo." });
    }

    await pool.query(
      "UPDATE usuarios SET servicio_id = ? WHERE id = ? AND eliminado = 0",
      [Number(serviceRows[0].id), userId],
    );

    return res.json({ success: true, message: "Servicio asignado correctamente" });
  } catch (e) {
    console.error("[ADMIN USER SERVICE ERROR]", e);
    return res.status(500).json({ success: false, error: "Error al actualizar servicio asignado" });
  }
});

router.patch("/users/:id/shift", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);
    const { turno_id } = req.body;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const turnoIdNorm =
      turno_id === null || turno_id === "" || typeof turno_id === "undefined"
        ? null
        : Number(turno_id);

    const [rows]: any = await pool.query(
      "SELECT id, role, eliminado FROM usuarios WHERE id = ? LIMIT 1",
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }

    const roleNorm = String(rows[0].role || "").toLowerCase();
    if (roleNorm === "admin") {
      return res.status(400).json({ success: false, error: "Los administradores no tienen turno asignado." });
    }
    if (roleNorm === "guard" && turnoIdNorm === null) {
      return res.status(400).json({
        success: false,
        error: "El turno es obligatorio para los guardias.",
      });
    }

    if (turnoIdNorm !== null) {
      if (!Number.isFinite(turnoIdNorm)) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado es inválido.",
        });
      }

      const [shiftRows]: any = await pool.query(
        "SELECT id, nombre, activo FROM catalogo_turnos WHERE id = ? LIMIT 1",
        [turnoIdNorm],
      );
      if (shiftRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado no existe",
        });
      }
      if (Number(shiftRows[0].activo) !== 1) {
        return res.status(400).json({
          success: false,
          error: "El turno seleccionado está inactivo",
        });
      }
    }

    await pool.query(
      "UPDATE usuarios SET turno_id = ? WHERE id = ? AND eliminado = 0",
      [turnoIdNorm, userId],
    );

    return res.json({ success: true, message: "Turno actualizado correctamente" });
  } catch (e) {
    console.error("[ADMIN USER SHIFT ERROR]", e);
    return res.status(500).json({ success: false, error: "Error al actualizar el turno" });
  }
});

router.delete("/users/:id", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.id);

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }
    if (req.user?.id === userId) {
      return res.status(400).json({
        success: false,
        error: "No puedes eliminar la cuenta con la que tienes iniciada la sesión.",
      });
    }

    const [rows]: any = await pool.query(
      `SELECT id, numero_empleado, nombre, role, activo, eliminado
       FROM usuarios WHERE id = ? LIMIT 1`,
      [userId],
    );

    if (rows.length === 0 || Number(rows[0].eliminado) === 1) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }

    const userRow = rows[0];

    if (String(userRow.role) === "guard") {
      const [openShiftRows]: any = await pool.query(
        `SELECT f.id
         FROM fichajes f
         WHERE f.user_id = ?
           AND f.tipo = 'IN'
           AND NOT EXISTS (
             SELECT 1
             FROM fichajes fo
             WHERE fo.user_id = f.user_id
               AND fo.tipo = 'OUT'
               AND fo.id > f.id
           )
         ORDER BY f.id DESC
         LIMIT 1`,
        [userId],
      );

      if (openShiftRows.length > 0) {
        return res.status(409).json({
          success: false,
          error: "No puedes eliminar este guardia mientras tenga un turno abierto. Registra primero su salida.",
        });
      }
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      await connection.query(
        `UPDATE usuarios
         SET activo = 0, eliminado = 1, eliminado_en = NOW()
         WHERE id = ? AND eliminado = 0`,
        [userId],
      );

      await connection.query("DELETE FROM dispositivos_push WHERE user_id = ?", [userId]);
      await connection.query(
        "DELETE FROM supervisor_servicios WHERE supervisor_id = ?",
        [userId],
      );
      await connection.query("DELETE FROM sesiones WHERE usuario_id = ?", [userId]);

      await connection.commit();
    } catch (transactionError) {
      await connection.rollback();
      throw transactionError;
    } finally {
      connection.release();
    }

    return res.json({
      success: true,
      message: "Usuario eliminado correctamente.",
      user: {
        id: userId,
        numero_empleado: userRow.numero_empleado || null,
        nombre: userRow.nombre,
      },
    });
  } catch (e) {
    console.error("[ADMIN USER SOFT DELETE ERROR]", e);
    return res.status(500).json({ success: false, error: "Error al eliminar usuario" });
  }
});

/* =========================================
   GUARDIAS ACTIVOS EN TURNO
========================================= */
router.get("/guardias-en-turno", async (_req: AuthRequest, res) => {
  try {
    const [rows]: any = await pool.query(`
      SELECT *
      FROM fichajes
      WHERE tipo = 'IN'
      AND id = (
        SELECT MAX(id)
        FROM fichajes f2
        WHERE f2.user_id = fichajes.user_id
      )
      ORDER BY id DESC
    `);

    console.log("GUARDIAS ACTIVOS RAW:", rows);

    return res.json({
      success: true,
      guardias: rows
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      error: "Error al obtener guardias activos"
    });
  }
});
/**
 * ============================
 * SERVICIOS
 * ============================
 */
router.get("/services", async (_req, res) => {
  try {
    const [rows]: any = await pool.query(
      `SELECT
        s.id,
        s.nombre,
        s.direccion,
        s.responsable_cliente,
        s.telefono_contacto,
        s.guardias_requeridos,
        s.turno_id,
        ct.nombre AS turno,
        s.activo,
        s.created_at
       FROM servicios s
       LEFT JOIN catalogo_turnos ct ON ct.id = s.turno_id
       ORDER BY s.id DESC`
    );

    return res.json({ success: true, services: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al obtener servicios" });
  }
});

router.post("/services", async (req: AuthRequest, res) => {
  try {
    const {
      nombre,
      direccion,
      responsable_cliente,
      telefono_contacto,
      guardias_requeridos,
      turno_id,
    } = req.body;

    if (!nombre) {
      return res.status(400).json({ success: false, error: "El nombre es obligatorio" });
    }

    const nombreNorm = String(nombre).trim();
    const direccionNorm = direccion ? String(direccion).trim() : null;
    const responsableNorm = responsable_cliente ? String(responsable_cliente).trim() : null;
    const telefonoNorm = telefono_contacto ? String(telefono_contacto).trim() : null;

    const guardiasNum = Number(guardias_requeridos);
    const guardiasFinal = Number.isFinite(guardiasNum) && guardiasNum > 0 ? guardiasNum : 1;

    const turnoIdNorm =
      turno_id === null || turno_id === "" || typeof turno_id === "undefined"
        ? null
        : Number(turno_id);

    if (turnoIdNorm === null || !Number.isFinite(turnoIdNorm)) {
      return res.status(400).json({ success: false, error: "Debes seleccionar un turno válido" });
    }

    const [shiftRows]: any = await pool.query(
      "SELECT id, nombre, activo FROM catalogo_turnos WHERE id = ? LIMIT 1",
      [turnoIdNorm]
    );

    if (shiftRows.length === 0) {
      return res.status(400).json({ success: false, error: "El turno seleccionado no existe" });
    }

    if (Number(shiftRows[0].activo) !== 1) {
      return res.status(400).json({ success: false, error: "El turno seleccionado está inactivo" });
    }

    const [exists]: any = await pool.query(
      "SELECT id FROM servicios WHERE nombre = ? LIMIT 1",
      [nombreNorm]
    );

    if (exists.length > 0) {
      return res.status(409).json({ success: false, error: "Ese servicio ya existe" });
    }

    const [result]: any = await pool.query(
      `INSERT INTO servicios (
        nombre,
        direccion,
        responsable_cliente,
        telefono_contacto,
        guardias_requeridos,
        turno_id,
        activo
      )
      VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [
        nombreNorm,
        direccionNorm,
        responsableNorm,
        telefonoNorm,
        guardiasFinal,
        turnoIdNorm,
      ]
    );

    return res.json({
      success: true,
      message: "Servicio creado correctamente",
      service: {
          id: result.insertId,
          nombre: nombreNorm,
          direccion: direccionNorm,
          responsable_cliente: responsableNorm,
          telefono_contacto: telefonoNorm,
          guardias_requeridos: guardiasFinal,
          turno: String(shiftRows[0].nombre),
          turno_id: turnoIdNorm,
          activo: 1,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al crear servicio" });
  }
});

router.put("/services/:id", async (req: AuthRequest, res) => {
  try {
    const serviceId = Number(req.params.id);
    const {
      nombre,
      direccion,
      responsable_cliente,
      telefono_contacto,
      guardias_requeridos,
      turno_id,
      activo,
      created_at,
    } = req.body;

    if (!serviceId || Number.isNaN(serviceId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    if (!nombre) {
      return res.status(400).json({ success: false, error: "El nombre es obligatorio" });
    }

    const nombreNorm = String(nombre).trim();
    const direccionNorm = direccion ? String(direccion).trim() : null;
    const responsableNorm = responsable_cliente ? String(responsable_cliente).trim() : null;
    const telefonoNorm = telefono_contacto ? String(telefono_contacto).trim() : null;

    const guardiasNum = Number(guardias_requeridos);
    const guardiasFinal = Number.isFinite(guardiasNum) && guardiasNum > 0 ? guardiasNum : 1;
    const activoNorm = Number(activo) === 0 ? 0 : 1;

    const turnoIdNorm =
      turno_id === null || turno_id === "" || typeof turno_id === "undefined"
        ? null
        : Number(turno_id);

    if (turnoIdNorm === null || !Number.isFinite(turnoIdNorm)) {
      return res.status(400).json({ success: false, error: "Debes seleccionar un turno válido" });
    }

    const [rows]: any = await pool.query(
      "SELECT id FROM servicios WHERE id = ? LIMIT 1",
      [serviceId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Servicio no encontrado" });
    }

    const [duplicate]: any = await pool.query(
      "SELECT id FROM servicios WHERE nombre = ? AND id <> ? LIMIT 1",
      [nombreNorm, serviceId]
    );

    if (duplicate.length > 0) {
      return res
        .status(409)
        .json({ success: false, error: "Ya existe otro servicio con ese nombre" });
    }

    const [shiftRows]: any = await pool.query(
      "SELECT id, nombre, activo FROM catalogo_turnos WHERE id = ? LIMIT 1",
      [turnoIdNorm]
    );

    if (shiftRows.length === 0) {
      return res.status(400).json({ success: false, error: "El turno seleccionado no existe" });
    }

    if (Number(shiftRows[0].activo) !== 1) {
      return res.status(400).json({ success: false, error: "El turno seleccionado está inactivo" });
    }

    await pool.query(
      `UPDATE servicios
       SET
         nombre = ?,
         direccion = ?,
         responsable_cliente = ?,
         telefono_contacto = ?,
         guardias_requeridos = ?,
         turno_id = ?,
         activo = ?,
         created_at = COALESCE(?, created_at)
       WHERE id = ?`,
      [
        nombreNorm,
        direccionNorm,
        responsableNorm,
        telefonoNorm,
        guardiasFinal,
        turnoIdNorm,
        activoNorm,
        created_at || null,
        serviceId,
      ]
    );

    return res.json({
      success: true,
      message: "Servicio actualizado correctamente",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al actualizar servicio" });
  }
});

router.patch("/services/:id/status", async (req: AuthRequest, res) => {
  try {
    const serviceId = Number(req.params.id);
    const { activo } = req.body;

    if (!serviceId || Number.isNaN(serviceId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const activoNorm = Number(activo) === 1 ? 1 : 0;

    const [rows]: any = await pool.query(
      "SELECT id FROM servicios WHERE id = ? LIMIT 1",
      [serviceId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Servicio no encontrado" });
    }

    await pool.query("UPDATE servicios SET activo = ? WHERE id = ?", [activoNorm, serviceId]);

    return res.json({
      success: true,
      message: activoNorm === 1 ? "Servicio activado" : "Servicio desactivado",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({
      success: false,
      error: "Error al actualizar estado del servicio",
    });
  }
});

router.delete("/services/:id", async (req: AuthRequest, res) => {
  try {
    const serviceId = Number(req.params.id);

    if (!serviceId || Number.isNaN(serviceId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const [rows]: any = await pool.query(
      "SELECT id FROM servicios WHERE id = ? LIMIT 1",
      [serviceId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Servicio no encontrado" });
    }

    await pool.query("DELETE FROM servicios WHERE id = ?", [serviceId]);

    return res.json({
      success: true,
      message: "Servicio eliminado correctamente",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al eliminar servicio" });
  }
});

/**
 * ============================
 * UNIDADES
 * ============================
 */
router.get("/units", async (_req, res) => {
  try {
    const [rows]: any = await pool.query(
      `SELECT id, nombre, tipo, placa, descripcion, activa, created_at
       FROM unidades
       ORDER BY id DESC`
    );

    return res.json({ success: true, units: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al obtener unidades" });
  }
});

router.post("/units", async (req: AuthRequest, res) => {
  try {
    const { nombre, tipo, placa, descripcion } = req.body;

    const nombreNorm = String(nombre || "").trim();
    const tipoNorm = String(tipo || "").trim() || null;
    const placaNorm = String(placa || "").trim() || null;
    const descripcionNorm = String(descripcion || "").trim() || null;

    if (!nombreNorm) {
      return res.status(400).json({
        success: false,
        error: "El nombre de la unidad es obligatorio",
      });
    }

    const [exists]: any = await pool.query(
      "SELECT id FROM unidades WHERE nombre = ? LIMIT 1",
      [nombreNorm]
    );

    if (exists.length > 0) {
      return res.status(409).json({ success: false, error: "Esa unidad ya existe" });
    }

    const [result]: any = await pool.query(
      `INSERT INTO unidades (nombre, tipo, placa, descripcion, activa)
       VALUES (?, ?, ?, ?, 1)`,
      [nombreNorm, tipoNorm, placaNorm, descripcionNorm]
    );

    return res.json({
      success: true,
      message: "Unidad creada correctamente",
      unit: {
        id: result.insertId,
        nombre: nombreNorm,
        tipo: tipoNorm,
        placa: placaNorm,
        descripcion: descripcionNorm,
        activa: 1,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al crear unidad" });
  }
});

router.put("/units/:id", async (req: AuthRequest, res) => {
  try {
    const unitId = Number(req.params.id);
    const { nombre, tipo, placa, descripcion, activa } = req.body;

    if (!unitId || Number.isNaN(unitId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const nombreNorm = String(nombre || "").trim();
    const tipoNorm = String(tipo || "").trim() || null;
    const placaNorm = String(placa || "").trim() || null;
    const descripcionNorm = String(descripcion || "").trim() || null;
    const activaNorm = Number(activa) === 0 ? 0 : 1;

    if (!nombreNorm) {
      return res.status(400).json({
        success: false,
        error: "El nombre de la unidad es obligatorio",
      });
    }

    const [rows]: any = await pool.query(
      "SELECT id FROM unidades WHERE id = ? LIMIT 1",
      [unitId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Unidad no encontrada" });
    }

    const [duplicate]: any = await pool.query(
      "SELECT id FROM unidades WHERE nombre = ? AND id <> ? LIMIT 1",
      [nombreNorm, unitId]
    );

    if (duplicate.length > 0) {
      return res
        .status(409)
        .json({ success: false, error: "Ya existe otra unidad con ese nombre" });
    }

    await pool.query(
      `UPDATE unidades
       SET nombre = ?, tipo = ?, placa = ?, descripcion = ?, activa = ?
       WHERE id = ?`,
      [nombreNorm, tipoNorm, placaNorm, descripcionNorm, activaNorm, unitId]
    );

    return res.json({ success: true, message: "Unidad actualizada correctamente" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al actualizar unidad" });
  }
});

router.patch("/units/:id/status", async (req: AuthRequest, res) => {
  try {
    const unitId = Number(req.params.id);
    const { activa } = req.body;

    if (!unitId || Number.isNaN(unitId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const activaNorm = Number(activa) === 1 ? 1 : 0;

    const [rows]: any = await pool.query(
      "SELECT id FROM unidades WHERE id = ? LIMIT 1",
      [unitId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Unidad no encontrada" });
    }

    await pool.query("UPDATE unidades SET activa = ? WHERE id = ?", [activaNorm, unitId]);

    if (activaNorm === 0) {
      await pool.query("UPDATE usuarios SET unidad_id = NULL WHERE unidad_id = ?", [unitId]);
    }

    return res.json({
      success: true,
      message: activaNorm === 1 ? "Unidad activada" : "Unidad desactivada",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({
      success: false,
      error: "Error al actualizar estado de la unidad",
    });
  }
});

router.delete("/units/:id", async (req: AuthRequest, res) => {
  try {
    const unitId = Number(req.params.id);

    if (!unitId || Number.isNaN(unitId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const [rows]: any = await pool.query(
      "SELECT id, nombre FROM unidades WHERE id = ? LIMIT 1",
      [unitId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Unidad no encontrada" });
    }

    await pool.query("UPDATE usuarios SET unidad_id = NULL WHERE unidad_id = ?", [unitId]);
    await pool.query("DELETE FROM unidades WHERE id = ?", [unitId]);

    return res.json({
      success: true,
      message: "Unidad eliminada correctamente",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al eliminar unidad" });
  }
});

/**
 * ============================
 * CATALOGO DE TURNOS
 * ============================
 */
router.get("/shifts", async (_req, res) => {
  try {
    const [rows]: any = await pool.query(
      `SELECT id, nombre, descripcion, activo, created_at
       FROM catalogo_turnos
       ORDER BY id DESC`
    );

    return res.json({ success: true, shifts: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al obtener turnos" });
  }
});

router.post("/shifts", async (req: AuthRequest, res) => {
  try {
    const { nombre, descripcion } = req.body;

    const nombreNorm = String(nombre || "").trim();
    const descripcionNorm = String(descripcion || "").trim() || null;

    if (!nombreNorm) {
      return res.status(400).json({
        success: false,
        error: "El nombre del turno es obligatorio",
      });
    }

    const [exists]: any = await pool.query(
      "SELECT id FROM catalogo_turnos WHERE nombre = ? LIMIT 1",
      [nombreNorm]
    );

    if (exists.length > 0) {
      return res.status(409).json({ success: false, error: "Ese turno ya existe" });
    }

    const [result]: any = await pool.query(
      `INSERT INTO catalogo_turnos (nombre, descripcion, activo)
       VALUES (?, ?, 1)`,
      [nombreNorm, descripcionNorm]
    );

    return res.json({
      success: true,
      message: "Turno creado correctamente",
      shift: {
        id: result.insertId,
        nombre: nombreNorm,
        descripcion: descripcionNorm,
        activo: 1,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al crear turno" });
  }
});

router.patch("/shifts/:id/status", async (req: AuthRequest, res) => {
  try {
    const shiftId = Number(req.params.id);
    const { activo } = req.body;

    if (!shiftId || Number.isNaN(shiftId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const activoNorm = Number(activo) === 1 ? 1 : 0;

    const [rows]: any = await pool.query(
      "SELECT id FROM catalogo_turnos WHERE id = ? LIMIT 1",
      [shiftId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Turno no encontrado" });
    }

    await pool.query("UPDATE catalogo_turnos SET activo = ? WHERE id = ?", [
      activoNorm,
      shiftId,
    ]);

    return res.json({
      success: true,
      message: activoNorm === 1 ? "Turno activado" : "Turno desactivado",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({
      success: false,
      error: "Error al actualizar estado del turno",
    });
  }
});

router.delete("/shifts/:id", async (req: AuthRequest, res) => {
  try {
    const shiftId = Number(req.params.id);

    if (!shiftId || Number.isNaN(shiftId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const [rows]: any = await pool.query(
      "SELECT id, nombre FROM catalogo_turnos WHERE id = ? LIMIT 1",
      [shiftId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: "Turno no encontrado" });
    }

    await pool.query("DELETE FROM catalogo_turnos WHERE id = ?", [shiftId]);

    return res.json({
      success: true,
      message: "Turno eliminado correctamente",
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al eliminar turno" });
  }
});

/**
 * ============================
 * INSPECCIONES DE UNIDAD
 * ============================
 */
router.get("/unit-inspections/summary", async (_req, res) => {
  try {
    const [totalRows]: any = await pool.query(
      "SELECT COUNT(*) AS total FROM inspecciones_unidad"
    );

    const [incRows]: any = await pool.query(
      `SELECT COUNT(*) AS total
       FROM inspecciones_unidad
       WHERE golpes_estado = 'Con detalle'
          OR gasolina_nivel = 'Bajo'
          OR aceite_estado = 'Bajo'
          OR liquido_frenos_estado = 'Bajo'
          OR llantas_estado = 'Revisar'`
    );

    const [unitsRows]: any = await pool.query(
      "SELECT COUNT(DISTINCT unidad) AS total FROM inspecciones_unidad"
    );

    const [latestRows]: any = await pool.query(
      "SELECT MAX(hora) AS ultima_inspeccion FROM inspecciones_unidad"
    );

    return res.json({
      success: true,
      summary: {
        total: Number(totalRows?.[0]?.total || 0),
        incidencias: Number(incRows?.[0]?.total || 0),
        unidades: Number(unitsRows?.[0]?.total || 0),
        ultima_inspeccion: latestRows?.[0]?.ultima_inspeccion || null,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({
      success: false,
      error: "Error al obtener resumen de inspecciones",
    });
  }
});

router.get("/unit-inspections", async (req: AuthRequest, res) => {
  try {
    const unidad = String(req.query.unidad || "").trim();
    const guardia = String(req.query.guardia || "").trim();
    const fechaDesde = String(req.query.fecha_desde || "").trim();
    const fechaHasta = String(req.query.fecha_hasta || "").trim();
    const soloIncidencias = String(req.query.solo_incidencias || "").trim() === "1";
    const rawLimit = Number(req.query.limit || 100);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, 300))
      : 100;

    const where: string[] = [];
    const params: any[] = [];

    if (unidad) {
      where.push("i.unidad = ?");
      params.push(unidad);
    }

    if (guardia) {
      where.push("u.nombre LIKE ?");
      params.push(`%${guardia}%`);
    }

    if (fechaDesde) {
      where.push("i.fecha >= ?");
      params.push(fechaDesde);
    }

    if (fechaHasta) {
      where.push("i.fecha <= ?");
      params.push(fechaHasta);
    }

    if (soloIncidencias) {
      where.push(`(
        i.golpes_estado = 'Con detalle'
        OR i.gasolina_nivel = 'Bajo'
        OR i.aceite_estado = 'Bajo'
        OR i.liquido_frenos_estado = 'Bajo'
        OR i.llantas_estado = 'Revisar'
        OR i.luces_estado = 'Revisar'
        OR i.parabrisas_estado = 'Revisar'
        OR i.espejos_estado = 'Revisar'
        OR i.limpieza_estado = 'Mala'
        OR i.nivel_agua_estado = 'Bajo'
      )`);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `SELECT
        i.id,
        i.user_id,

        i.unidad AS unidad,
        i.turno AS turno,
        i.servicio AS servicio,

        i.golpes_estado,
        i.gasolina_nivel,
        i.aceite_estado,
        i.liquido_frenos_estado,
        i.llantas_estado,
        i.luces_estado,
        i.parabrisas_estado,
        i.espejos_estado,
        i.limpieza_estado,
        i.nivel_agua_estado,
        i.observaciones,
        i.foto_url,
        i.fecha,
        i.hora,
        i.creado_en,

        u.nombre AS guardia_nombre,
        u.email AS guardia_email,

        CASE
            WHEN i.golpes_estado='Con detalle'
            OR i.gasolina_nivel='Bajo'
            OR i.aceite_estado='Bajo'
            OR i.liquido_frenos_estado='Bajo'
            OR i.llantas_estado='Revisar'
            OR i.luces_estado='Revisar'
            OR i.parabrisas_estado='Revisar'
            OR i.espejos_estado='Revisar'
            OR i.limpieza_estado='Mala'
            OR i.nivel_agua_estado='Bajo'
            THEN 1
            ELSE 0
    END AS hay_incidencia
      FROM inspecciones_unidad i
      INNER JOIN usuarios u ON u.id = i.user_id
      ${whereSql}
      ORDER BY i.hora DESC
      LIMIT ?`,
      [...params, limit]
    );

    const inspectionIds = rows.map((row: any) => Number(row.id));

    let fotosPorInspeccion = new Map<number, string[]>();

    if (inspectionIds.length > 0) {
      const [fotoRows]: any = await pool.query(
        `SELECT inspeccion_id, foto_url
         FROM inspecciones_unidad_fotos
         WHERE inspeccion_id IN (?)
         ORDER BY id ASC`,
        [inspectionIds]
      );

      fotosPorInspeccion = fotoRows.reduce(
        (acc: Map<number, string[]>, row: any) => {
          const key = Number(row.inspeccion_id);
          const current = acc.get(key) || [];
          if (row.foto_url) current.push(row.foto_url);
          acc.set(key, current);
          return acc;
        },
        new Map<number, string[]>()
      );
    }

    const items = rows.map((row: any) => {
      const fotos = fotosPorInspeccion.get(Number(row.id)) || [];
      const allFotos = Array.from(
        new Set([...(fotos || []), ...(row.foto_url ? [row.foto_url] : [])])
      );

      return {
        ...row,
        fotos: allFotos,
      };
    });

    return res.json({
      success: true,
      items,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({
      success: false,
      error: "Error al obtener inspecciones de unidad",
    });
  }
});

/**
 * ============================
 * REPORTES / BITÁCORAS DE TURNO
 * ============================
 */

// Listar todos los reportes de turno generados por guardias
router.get("/reportes-turno", async (req: AuthRequest, res) => {
  try {
    const guardia = String(req.query.guardia || "").trim();
    const servicio = String(req.query.servicio || "").trim();
    const fechaDesde = String(req.query.fecha_desde || "").trim();
    const fechaHasta = String(req.query.fecha_hasta || "").trim();

    const rawLimit = Number(req.query.limit || 100);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, 300))
      : 100;

    const where: string[] = [];
    const params: any[] = [];

    if (guardia) {
      where.push("(u.nombre LIKE ? OR u.email LIKE ?)");
      params.push(`%${guardia}%`, `%${guardia}%`);
    }

    if (servicio) {
      where.push("rt.servicio LIKE ?");
      params.push(`%${servicio}%`);
    }

    if (fechaDesde) {
      where.push("rt.fecha >= ?");
      params.push(fechaDesde);
    }

    if (fechaHasta) {
      where.push("rt.fecha <= ?");
      params.push(fechaHasta);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `SELECT
        rt.id,
        rt.user_id,
        u.nombre AS guardia_nombre,
        u.email AS guardia_email,
        u.numero_empleado AS numero_empleado,
        rt.fichaje_entrada_id,
        rt.fichaje_salida_id,
        rt.servicio,
        rt.turno,
        rt.jornada,
        rt.fecha,
        rt.hora_entrada,
        rt.hora_salida,
        (
          SELECT COUNT(*)
          FROM guard_novedades gn_count
          WHERE gn_count.user_id = rt.user_id
            AND gn_count.fichaje_entrada_id = rt.fichaje_entrada_id
            AND gn_count.tipo_novedad = 'turno'
        ) AS total_novedades,
        rt.pdf_url,
        rt.firma_url,
        CASE
          WHEN NOT EXISTS (
            SELECT 1
            FROM fichajes f_in
            WHERE f_in.id = rt.fichaje_entrada_id
              AND f_in.user_id = rt.user_id
              AND f_in.tipo = 'IN'
          )
          OR NOT EXISTS (
            SELECT 1
            FROM fichajes f_out
            WHERE f_out.id = rt.fichaje_salida_id
              AND f_out.user_id = rt.user_id
              AND f_out.tipo = 'OUT'
          )
            THEN 'INCONSISTENTE'
          WHEN COALESCE(TRIM(rt.pdf_url), '') = ''
            THEN 'PENDIENTE_PDF'
          WHEN COALESCE(TRIM(rt.firma_url), '') = ''
            THEN 'SIN_FIRMA'
          ELSE 'COMPLETO'
        END AS estado_reporte,
        rt.creado_en
       FROM reportes_turno rt
       INNER JOIN usuarios u ON u.id = rt.user_id
       ${whereSql}
       ORDER BY rt.creado_en DESC
       LIMIT ?`,
      [...params, limit]
    );

    return res.json({
      success: true,
      items: rows,
    });
  } catch (e) {
    console.error("[ADMIN REPORTES TURNO ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al obtener reportes de turno",
    });
  }
});

// Ver detalle completo de una bitácora de turno
router.get("/reportes-turno/:id", async (req: AuthRequest, res) => {
  try {
    const reporteId = Number(req.params.id);

    if (!reporteId || Number.isNaN(reporteId)) {
      return res.status(400).json({
        success: false,
        error: "ID inválido",
      });
    }

    const [reportRows]: any = await pool.query(
      `SELECT
        rt.id,
        rt.user_id,
        u.nombre AS guardia_nombre,
        u.email AS guardia_email,
        u.numero_empleado AS numero_empleado,
        rt.fichaje_entrada_id,
        rt.fichaje_salida_id,
        rt.servicio,
        rt.turno,
        rt.jornada,
        rt.fecha,
        rt.hora_entrada,
        rt.hora_salida,
        (
          SELECT COUNT(*)
          FROM guard_novedades gn_count
          WHERE gn_count.user_id = rt.user_id
            AND gn_count.fichaje_entrada_id = rt.fichaje_entrada_id
            AND gn_count.tipo_novedad = 'turno'
        ) AS total_novedades,
        rt.pdf_url,
        rt.firma_url,
        CASE
          WHEN NOT EXISTS (
            SELECT 1
            FROM fichajes f_in
            WHERE f_in.id = rt.fichaje_entrada_id
              AND f_in.user_id = rt.user_id
              AND f_in.tipo = 'IN'
          )
          OR NOT EXISTS (
            SELECT 1
            FROM fichajes f_out
            WHERE f_out.id = rt.fichaje_salida_id
              AND f_out.user_id = rt.user_id
              AND f_out.tipo = 'OUT'
          )
            THEN 'INCONSISTENTE'
          WHEN COALESCE(TRIM(rt.pdf_url), '') = ''
            THEN 'PENDIENTE_PDF'
          WHEN COALESCE(TRIM(rt.firma_url), '') = ''
            THEN 'SIN_FIRMA'
          ELSE 'COMPLETO'
        END AS estado_reporte,
        rt.creado_en
       FROM reportes_turno rt
       INNER JOIN usuarios u ON u.id = rt.user_id
       WHERE rt.id = ?
       LIMIT 1`,
      [reporteId]
    );

    if (reportRows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Reporte no encontrado",
      });
    }

    const report = reportRows[0];

    const [entradaRows]: any = await pool.query(
      `SELECT
        id,
        tipo,
        turno,
        lugar_trabajo,
        lugar_trabajo AS servicio,
        jornada,
        fecha,
        hora,
        lat,
        lng,
        foto_url,
        novedades
       FROM fichajes
       WHERE id = ?
         AND user_id = ?
         AND tipo = 'IN'
       LIMIT 1`,
      [
        report.fichaje_entrada_id,
        report.user_id,
      ]
    );

    const [salidaRows]: any = await pool.query(
      `SELECT
        id,
        tipo,
        turno,
        lugar_trabajo,
        lugar_trabajo AS servicio,
        jornada,
        fecha,
        hora,
        lat,
        lng,
        foto_url,
        novedades
       FROM fichajes
       WHERE id = ?
         AND user_id = ?
         AND tipo = 'OUT'
       LIMIT 1`,
      [
        report.fichaje_salida_id,
        report.user_id,
      ]
    );

    const [novedadRows]: any = await pool.query(
      `SELECT
        gn.id,
        gn.user_id,
        gn.fichaje_entrada_id,
        gn.servicio,
        gn.turno,
        gn.jornada,
        gn.tipo_novedad,
        gn.novedad,
        gn.lat,
        gn.lng,
        gn.creado_en
       FROM guard_novedades gn
       WHERE gn.user_id = ?
         AND gn.fichaje_entrada_id = ?
       ORDER BY gn.creado_en ASC`,
      [report.user_id, report.fichaje_entrada_id]
    );

    const novedadIds = novedadRows.map((row: any) => Number(row.id));

    let fotosPorNovedad = new Map<number, any[]>();

    if (novedadIds.length > 0) {
      const [fotoRows]: any = await pool.query(
        `SELECT
          id,
          novedad_id,
          foto_url,
          creado_en
         FROM guard_novedad_fotos
         WHERE novedad_id IN (?)
         ORDER BY id ASC`,
        [novedadIds]
      );

      fotosPorNovedad = fotoRows.reduce((acc: Map<number, any[]>, row: any) => {
        const key = Number(row.novedad_id);
        const current = acc.get(key) || [];

        current.push({
          id: row.id,
          foto_url: row.foto_url,
          creado_en: row.creado_en,
        });

        acc.set(key, current);
        return acc;
      }, new Map<number, any[]>());
    }

    const allNovedades = novedadRows.map((row: any) => ({
      ...row,
      fotos:
        fotosPorNovedad.get(
          Number(row.id)
        ) || [],
    }));

    const entradaBase =
      entradaRows[0] || null;
    const salidaBase =
      salidaRows[0] || null;

    const {
      entradaNovedad,
      salidaNovedad,
      novedadesTurno,
    } = classifyReportNovelties(
      allNovedades,
      entradaBase?.hora,
      salidaBase?.hora
    );

    const entrada = entradaBase
      ? {
          ...entradaBase,
          novedades:
            entradaNovedad?.novedad ||
            entradaBase.novedades ||
            null,
          novedad_fotos:
            entradaNovedad?.fotos || [],
          novedad_registro:
            entradaNovedad || null,
        }
      : null;

    const salida = salidaBase
      ? {
          ...salidaBase,
          novedades:
            salidaNovedad?.novedad ||
            salidaBase.novedades ||
            null,
          novedad_fotos:
            salidaNovedad?.fotos || [],
          novedad_registro:
            salidaNovedad || null,
        }
      : null;

    const integrityWarnings: string[] = [];

    if (!entradaBase) {
      integrityWarnings.push(
        "El reporte no tiene una entrada válida asociada al mismo guardia."
      );
    }

    if (!salidaBase) {
      integrityWarnings.push(
        "El reporte no tiene una salida válida asociada al mismo guardia."
      );
    }

    if (
      !String(report.pdf_url || "").trim()
    ) {
      integrityWarnings.push(
        "El turno está cerrado, pero el PDF de bitácora está pendiente de generación."
      );
    }

    if (
      !String(report.firma_url || "").trim()
    ) {
      integrityWarnings.push(
        "Este reporte no tiene una firma de cierre asociada."
      );
    }

    return res.json({
      success: true,
      report: {
        ...report,
        total_novedades:
          novedadesTurno.length,
      },
      entrada,
      salida,
      novedades: novedadesTurno,
      integrity_warnings: integrityWarnings,
    });
  } catch (e) {
    console.error("[ADMIN REPORTE TURNO DETAIL ERROR]", e);
    return res.status(500).json({
      success: false,
      error: "Error al obtener detalle del reporte de turno",
    });
  }
});

router.get("/fichajes", async (_req: AuthRequest, res) => {
  try {
    const [rows]: any = await pool.query(`
      SELECT
        f.id,
        f.user_id,
        u.nombre as guardia_nombre,
        u.email as guardia_email,
        f.tipo,
        f.lugar_trabajo as servicio,
        f.turno,
        f.jornada,
        f.fecha,
        f.hora,
        f.lat,
        f.lng,
        f.foto_url,
        f.novedades
      FROM fichajes f
      INNER JOIN usuarios u ON u.id = f.user_id
      ORDER BY f.id DESC
    `);

    return res.json({
      success: true,
      items: rows
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      error: "Error al obtener fichajes"
    });
  }
});

router.get("/asistencias-semanales", async (req: AuthRequest, res) => {
  try {
    const fechaInicioRaw = String(req.query.fechaInicio || "").trim();
    const fechaFinRaw = String(req.query.fechaFin || "").trim();

    const pad = (value: number) => String(value).padStart(2, "0");

    const toDateKey = (date: Date) => {
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
        date.getDate()
      )}`;
    };

    const parseDate = (value: string) => {
      if (!value) return null;

      if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return new Date(`${value}T00:00:00`);
      }

      if (/^\d{2}\/\d{2}\/\d{4}$/.test(value)) {
        const [day, month, year] = value.split("/");
        return new Date(`${year}-${month}-${day}T00:00:00`);
      }

      const date = new Date(value);

      if (Number.isNaN(date.getTime())) {
        return null;
      }

      return date;
    };

    const inicioDate = parseDate(fechaInicioRaw);
    const finDate = parseDate(fechaFinRaw);

    if (!inicioDate || !finDate) {
      return res.status(400).json({
        success: false,
        error: "Debes seleccionar una fecha de inicio y una fecha fin válidas",
      });
    }

    const fechaInicio = toDateKey(inicioDate);
    const fechaFin = toDateKey(finDate);

    const diasCortos = ["DOM", "LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];

    const mesesCortos = [
      "ene",
      "feb",
      "mar",
      "abr",
      "may",
      "jun",
      "jul",
      "ago",
      "sep",
      "oct",
      "nov",
      "dic",
    ];

    const textoPorEstado = (estado: string) => {
      if (estado === "A") return "Asistencia";
      if (estado === "D") return "Descanso";
      if (estado === "F") return "Falta";
      if (estado === "E") return "En proceso";
      if (estado === "P") return "Pendiente";
      return "Sin registro";
    };

    const fechasSemana: {
      fecha: string;
      dia: string;
      diaNumero: string;
      mes: string;
      anio: string;
    }[] = [];

    const cursor = new Date(inicioDate);

    while (cursor <= finDate) {
      fechasSemana.push({
        fecha: toDateKey(cursor),
        dia: diasCortos[cursor.getDay()],
        diaNumero: pad(cursor.getDate()),
        mes: mesesCortos[cursor.getMonth()],
        anio: String(cursor.getFullYear()),
      });

      cursor.setDate(cursor.getDate() + 1);
    }

    const [guardias]: any = await pool.query(
      `
      SELECT
        u.id,
        u.numero_empleado,
        u.nombre,
        COALESCE(ct.nombre, 'Sin turno') AS jornada,
        COALESCE(s.nombre, 'Sin servicio') AS servicio,
        u.activo
      FROM usuarios u
      LEFT JOIN catalogo_turnos ct
        ON ct.id = u.turno_id
      LEFT JOIN servicios s
        ON s.id = u.servicio_id
      WHERE u.role = 'guard'
        AND (
          u.activo = 1
          OR EXISTS (
            SELECT 1
            FROM fichajes fx
            WHERE fx.user_id = u.id
              AND fx.tipo = 'IN'
              AND fx.fecha BETWEEN ? AND ?
          )
          OR EXISTS (
            SELECT 1
            FROM descansos_guardias dg
            WHERE dg.user_id = u.id
              AND dg.fecha BETWEEN ? AND ?
          )
          OR EXISTS (
            SELECT 1
            FROM asistencia_ajustes aa_hist
            WHERE aa_hist.user_id = u.id
              AND aa_hist.fecha BETWEEN ? AND ?
          )
        )
      ORDER BY u.nombre ASC
      `,
      [
        fechaInicio,
        fechaFin,
        fechaInicio,
        fechaFin,
        fechaInicio,
        fechaFin,
      ]
    );

    const [fichajes]: any = await pool.query(
      `
      SELECT DISTINCT
        user_id,
        DATE(fecha) AS fecha
      FROM fichajes
      WHERE tipo = 'IN'
        AND fecha BETWEEN ? AND ?
      `,
      [fechaInicio, fechaFin]
    );

    const [descansos]: any = await pool.query(
      `
      SELECT
        user_id,
        DATE(fecha) AS fecha
      FROM descansos_guardias
      WHERE fecha BETWEEN ? AND ?
      `,
      [fechaInicio, fechaFin]
    );

    const [ajustes]: any = await pool.query(
      `
      SELECT
        id,
        user_id,
        DATE(fecha) AS fecha,
        estado_original,
        estado_nuevo,
        motivo,
        actualizado_por,
        creado_en,
        actualizado_en
      FROM asistencia_ajustes
      WHERE fecha BETWEEN ? AND ?
      `,
      [fechaInicio, fechaFin]
    );

    const normalizarFecha = (value: any) => {
      if (!value) return "";

      if (value instanceof Date) {
        return toDateKey(value);
      }

      return String(value).slice(0, 10);
    };

    const fichajesSet = new Set(
      fichajes.map(
        (f: any) => `${Number(f.user_id)}|${normalizarFecha(f.fecha)}`
      )
    );

    const descansosSet = new Set(
      descansos.map(
        (d: any) => `${Number(d.user_id)}|${normalizarFecha(d.fecha)}`
      )
    );

    const ajustesMap = new Map(
      ajustes.map((ajuste: any) => [
        `${Number(ajuste.user_id)}|${normalizarFecha(ajuste.fecha)}`,
        ajuste,
      ])
    );

    const hoyKey = toDateKey(new Date());

    const diasLegacy = [
      "lunes",
      "martes",
      "miercoles",
      "jueves",
      "viernes",
      "sabado",
      "domingo",
    ];

    const asistencia = guardias.map((guardia: any) => {
      const dias = fechasSemana.map((dia) => {
        const key = `${Number(guardia.id)}|${dia.fecha}`;

        let estadoOriginal = "P";
        let textoOriginal = "Pendiente";

        /*
         * Un fichaje IN real tiene prioridad sobre un descanso programado.
         * Si el guardia acudió y fichó, el calendario debe mostrar asistencia.
         * Los ajustes administrativos siguen teniendo la última palabra abajo.
         */
        if (fichajesSet.has(key)) {
          estadoOriginal = "A";
          textoOriginal = "Asistencia";
        } else if (descansosSet.has(key)) {
          estadoOriginal = "D";
          textoOriginal = "Descanso";
        } else if (dia.fecha > hoyKey) {
          estadoOriginal = "P";
          textoOriginal = "Pendiente";
        } else if (dia.fecha === hoyKey) {
          estadoOriginal = "E";
          textoOriginal = "En proceso";
        } else {
          estadoOriginal = "F";
          textoOriginal = "Falta";
        }

        const ajuste: any = ajustesMap.get(key);

        const estadoFinal = ajuste?.estado_nuevo || estadoOriginal;
        const textoFinal = ajuste ? textoPorEstado(estadoFinal) : textoOriginal;

        return {
          fecha: dia.fecha,
          dia: dia.dia,
          diaNumero: dia.diaNumero,
          mes: dia.mes,
          anio: dia.anio,
          estado: estadoFinal,
          texto: textoFinal,
          estado_original: ajuste?.estado_original || estadoOriginal,
          texto_original: textoPorEstado(ajuste?.estado_original || estadoOriginal),
          ajuste_manual: Boolean(ajuste),
          ajuste_id: ajuste?.id || null,
          motivo_ajuste: ajuste?.motivo || null,
          actualizado_por: ajuste?.actualizado_por || null,
          actualizado_en: ajuste?.actualizado_en || null,
        };
      });

      const diasCompatibles: Record<string, string> = {};

      diasLegacy.forEach((key, index) => {
        diasCompatibles[key] = dias[index]?.estado || "P";
      });

      return {
        id: guardia.id,
        numero_empleado: guardia.numero_empleado,
        guardia: guardia.nombre,
        jornada: guardia.jornada,
        servicio: guardia.servicio,
        dias,
        ...diasCompatibles,
      };
    });

    return res.json({
      success: true,
      fechas: fechasSemana,
      items: asistencia,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      error: "Error obteniendo asistencias",
    });
  }
});


router.get("/asistencia-ajustes-health", async (_req: AuthRequest, res) => {
  return res.json({
    success: true,
    message: "Rutas de ajustes de asistencia activas",
  });
});

router.get("/asistencia-ajustes/:userId", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.userId);
    const fechaInicio = String(req.query.fechaInicio || "").trim();
    const fechaFin = String(req.query.fechaFin || "").trim();

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID de guardia inválido",
      });
    }

    const params: any[] = [userId];
    let filtroFechas = "";

    if (fechaInicio && fechaFin) {
      filtroFechas = "AND aa.fecha BETWEEN ? AND ?";
      params.push(fechaInicio, fechaFin);
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        aa.id,
        aa.user_id,
        DATE(aa.fecha) AS fecha,
        aa.estado_original,
        aa.estado_nuevo,
        aa.motivo,
        aa.actualizado_por,
        admin.nombre AS actualizado_por_nombre,
        aa.creado_en,
        aa.actualizado_en
      FROM asistencia_ajustes aa
      LEFT JOIN usuarios admin
        ON admin.id = aa.actualizado_por
      WHERE aa.user_id = ?
      ${filtroFechas}
      ORDER BY aa.fecha DESC
      `,
      params
    );

    return res.json({
      success: true,
      items: rows,
    });
  } catch (error) {
    console.error("[ASISTENCIA AJUSTES GET ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error obteniendo ajustes de asistencia",
    });
  }
});

router.post("/asistencia-ajustes", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.body.user_id);
    const fecha = String(req.body.fecha || "").slice(0, 10);
    const estadoOriginal = String(req.body.estado_original || "").trim().toUpperCase();
    const estadoNuevo = String(req.body.estado_nuevo || "").trim().toUpperCase();
    const motivo = String(req.body.motivo || "").trim();
    const actualizadoPor = req.user?.id || null;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID de guardia inválido",
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
      return res.status(400).json({
        success: false,
        error: "Fecha inválida",
      });
    }

    if (!["A", "D", "F"].includes(estadoNuevo)) {
      return res.status(400).json({
        success: false,
        error: "El nuevo estado debe ser A, D o F",
      });
    }

    if (!motivo || motivo.length < 5) {
      return res.status(400).json({
        success: false,
        error: "Debes escribir un motivo de al menos 5 caracteres",
      });
    }

    const [guardiaRows]: any = await pool.query(
      "SELECT id FROM usuarios WHERE id = ? AND role = 'guard' LIMIT 1",
      [userId]
    );

    if (guardiaRows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Guardia no encontrado",
      });
    }

    await pool.query(
      `
      INSERT INTO asistencia_ajustes (
        user_id,
        fecha,
        estado_original,
        estado_nuevo,
        motivo,
        actualizado_por
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        estado_original = VALUES(estado_original),
        estado_nuevo = VALUES(estado_nuevo),
        motivo = VALUES(motivo),
        actualizado_por = VALUES(actualizado_por),
        actualizado_en = CURRENT_TIMESTAMP
      `,
      [
        userId,
        fecha,
        estadoOriginal || null,
        estadoNuevo,
        motivo,
        actualizadoPor,
      ]
    );

    const [rows]: any = await pool.query(
      `
      SELECT
        id,
        user_id,
        DATE(fecha) AS fecha,
        estado_original,
        estado_nuevo,
        motivo,
        actualizado_por,
        creado_en,
        actualizado_en
      FROM asistencia_ajustes
      WHERE user_id = ? AND fecha = ?
      LIMIT 1
      `,
      [userId, fecha]
    );

    return res.json({
      success: true,
      message: "Ajuste guardado correctamente",
      item: rows[0] || null,
    });
  } catch (error) {
    console.error("[ASISTENCIA AJUSTES POST ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error guardando ajuste de asistencia",
    });
  }
});

router.delete("/asistencia-ajustes/:id", async (req: AuthRequest, res) => {
  try {
    const ajusteId = Number(req.params.id);

    if (!ajusteId || Number.isNaN(ajusteId)) {
      return res.status(400).json({
        success: false,
        error: "ID de ajuste inválido",
      });
    }

    const [rows]: any = await pool.query(
      "SELECT id FROM asistencia_ajustes WHERE id = ? LIMIT 1",
      [ajusteId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Ajuste no encontrado",
      });
    }

    await pool.query("DELETE FROM asistencia_ajustes WHERE id = ?", [ajusteId]);

    return res.json({
      success: true,
      message: "Ajuste eliminado correctamente",
    });
  } catch (error) {
    console.error("[ASISTENCIA AJUSTES DELETE ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error eliminando ajuste de asistencia",
    });
  }
});

router.get("/asistencias-historial/:userId",
  async (req: AuthRequest, res) => {

    try {

      const userId = Number(req.params.userId);

      const [rows]: any = await pool.query(
        `
        SELECT
          fecha,
          hora,
          tipo,
          lugar_trabajo
        FROM fichajes
        WHERE user_id = ?
        ORDER BY fecha DESC, hora DESC
        LIMIT 20
        `,
        [userId]
      );

      return res.json({
        success: true,
        items: rows
      });

    } catch (error) {

      console.error(error);

      return res.status(500).json({
        success: false,
        error: "Error obteniendo historial"
      });

    }

  }
);

router.get("/guardias", async (_req: AuthRequest, res) => {
  try {
    const [rows]: any = await pool.query(`
      SELECT 
        id,
        nombre,
        email
      FROM usuarios
      WHERE role = 'guard'
      ORDER BY nombre ASC
    `);

    return res.json({
      success: true,
      items: rows
    });

  } catch (error) {
    console.error("Error obteniendo guardias:", error);

    return res.status(500).json({
      success: false,
      error: "Error al obtener guardias"
    });
  }
});

/* =========================================
   NOVEDADES DE GUARDIAS
========================================= */
router.get("/novedades", async (_req: AuthRequest, res) => {
  try {
    /*
     * Una novedad puede tener hasta seis fotografías. Se devuelve una sola
     * fila por novedad y un arreglo "fotos" con todas sus evidencias.
     * "foto_url" se conserva como compatibilidad para vistas anteriores.
     */
    const [rows]: any = await pool.query(`
      SELECT
        gn.id,
        gn.user_id,
        gn.fichaje_entrada_id,
        u.nombre AS guardia_nombre,
        u.numero_empleado,
        gn.servicio,
        gn.turno,
        gn.jornada,
        gn.tipo_novedad,
        gn.novedad,
        gn.creado_en AS hora,
        gn.lat,
        gn.lng,
        gn.client_uuid
      FROM guard_novedades gn
      INNER JOIN usuarios u
        ON u.id = gn.user_id
      ORDER BY gn.creado_en DESC, gn.id DESC
    `);

    const novedadIds = rows.map(
      (row: any) => Number(row.id)
    );

    const fotosPorNovedad =
      new Map<number, Array<{
        id: number;
        foto_url: string;
        creado_en: any;
      }>>();

    if (novedadIds.length > 0) {
      const [fotoRows]: any = await pool.query(
        `SELECT
           id,
           novedad_id,
           foto_url,
           creado_en
         FROM guard_novedad_fotos
         WHERE novedad_id IN (?)
         ORDER BY novedad_id ASC, id ASC`,
        [novedadIds]
      );

      fotoRows.forEach((foto: any) => {
        const novedadId = Number(
          foto.novedad_id
        );

        const current =
          fotosPorNovedad.get(novedadId) || [];

        current.push({
          id: Number(foto.id),
          foto_url: String(
            foto.foto_url || ""
          ),
          creado_en: foto.creado_en,
        });

        fotosPorNovedad.set(
          novedadId,
          current
        );
      });
    }

    const items = rows.map((row: any) => {
      const fotos =
        fotosPorNovedad.get(
          Number(row.id)
        ) || [];

      return {
        ...row,
        fotos,
        fotos_count: fotos.length,
        foto_url:
          fotos[0]?.foto_url || null,
      };
    });

    return res.json({
      success: true,
      items,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      error: "Error al obtener novedades",
    });
  }
});

/**
 * ============================
 * NOTIFICACIONES
 * ============================
 */

router.get("/notificaciones", async (_req: AuthRequest, res) => {
  try {
    const [rows]: any = await pool.query(`
      SELECT
        id,
        tipo,
        mensaje,
        referencia_id,
        COALESCE(leida, 0) AS leida,
        COALESCE(vista, 0) AS vista,
        created_at
      FROM notificaciones
      ORDER BY created_at DESC, id DESC
      LIMIT 200
    `);

    return res.json({
      success: true,
      notifications: rows || [],
    });
  } catch (error) {
    console.error("[ADMIN NOTIFICATIONS LIST ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error obteniendo notificaciones",
    });
  }
});

router.get(
  "/notificaciones/unread-count",
  async (_req: AuthRequest, res) => {
    try {
      const [rows]: any = await pool.query(`
        SELECT COUNT(*) AS total
        FROM notificaciones
        WHERE COALESCE(vista, 0) = 0
      `);

      return res.json({
        success: true,
        total: Number(rows?.[0]?.total || 0),
      });
    } catch (error) {
      console.error("[ADMIN NOTIFICATIONS COUNT ERROR]", error);

      return res.status(500).json({
        success: false,
        error: "Error obteniendo contador",
      });
    }
  },
);

router.patch(
  "/notificaciones/marcar-vistas",
  async (_req: AuthRequest, res) => {
    try {
      const [result]: any = await pool.query(`
        UPDATE notificaciones
        SET vista = 1
        WHERE COALESCE(vista, 0) = 0
      `);

      return res.json({
        success: true,
        updated: Number(result?.affectedRows || 0),
        message: "Notificaciones marcadas como vistas",
      });
    } catch (error) {
      console.error("[ADMIN NOTIFICATIONS MARK SEEN ERROR]", error);

      return res.status(500).json({
        success: false,
        error: "Error marcando notificaciones",
      });
    }
  },
);

//ruta descansos guardias
router.get("/descansos", async (_req: AuthRequest, res) => {
  try {

    const [rows]: any = await pool.query(`
      SELECT
        d.id,
        d.user_id,
        u.nombre AS guardia,
        u.numero_empleado,
        d.fecha
      FROM descansos_guardias d
      INNER JOIN usuarios u
        ON u.id = d.user_id
      ORDER BY d.fecha DESC
    `);

    return res.json({
      success: true,
      items: rows
    });

  } catch (error) {

    console.error(error);

    return res.status(500).json({
      success: false,
      error: "Error obteniendo descansos"
    });

  }
});

router.post("/descansos", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.body?.user_id);
    const fecha = String(req.body?.fecha || "").trim().slice(0, 10);

    if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
      return res.status(400).json({
        success: false,
        error: "Datos incompletos o fecha inválida",
      });
    }

    const [guardRows]: any = await pool.query(
      `SELECT id, nombre, role, activo, eliminado
       FROM usuarios
       WHERE id = ?
       LIMIT 1`,
      [userId],
    );

    const guard = guardRows?.[0];

    if (
      !guard ||
      !["guard", "operativo"].includes(String(guard.role)) ||
      Number(guard.activo) !== 1 ||
      Number(guard.eliminado) === 1
    ) {
      return res.status(400).json({
        success: false,
        error: "El guardia seleccionado no está disponible.",
      });
    }

    const [insertResult]: any = await pool.query(
      `INSERT INTO descansos_guardias
        (user_id, fecha)
       VALUES (?, ?)`,
      [userId, fecha],
    );

    let push: any = null;

    try {
      push = await sendGuardRestDayPush({
        userId,
        fecha,
        kind: "assigned",
      });

      /*
       * Si el descanso se asignó para HOY y el push inmediato sí llegó,
       * lo contamos también como recordatorio del día para evitar duplicarlo
       * un minuto después desde el worker del servidor.
       */
      if (Number(push?.sent || 0) > 0) {
        const mexicoToday = getMexicoDateKey();

        if (fecha === mexicoToday) {
          await markTodayRestDayPushAsSent(
            Number(insertResult.insertId),
            userId,
            fecha,
          );
        }
      }
    } catch (pushError) {
      console.error("[REST DAY ASSIGNED PUSH ERROR]", pushError);
    }

    return res.json({
      success: true,
      id: insertResult.insertId,
      push,
      message:
        Number(push?.sent || 0) > 0
          ? "Descanso registrado y notificación enviada al guardia."
          : "Descanso registrado.",
    });
  } catch (error: any) {
    console.error("[ADMIN REST DAY CREATE ERROR]", error);

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(400).json({
        success: false,
        error: "Ese descanso ya existe",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Error guardando descanso",
    });
  }
});

/*
 * Ruta opcional para cambiar una fecha sin tener que eliminar y volver a
 * crear. Si el panel actual todavía usa DELETE + POST, seguirá funcionando;
 * esta ruta deja preparado el backend para una edición directa posterior.
 */
router.patch("/descansos/:id", async (req: AuthRequest, res) => {
  try {
    const restDayId = Number(req.params.id);
    const newDate = String(req.body?.fecha || "").trim().slice(0, 10);

    if (!restDayId || !/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
      return res.status(400).json({
        success: false,
        error: "Identificador o fecha inválidos.",
      });
    }

    const [rows]: any = await pool.query(
      `SELECT
         id,
         user_id,
         DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha
       FROM descansos_guardias
       WHERE id = ?
       LIMIT 1`,
      [restDayId],
    );

    const current = rows?.[0];

    if (!current) {
      return res.status(404).json({
        success: false,
        error: "Descanso no encontrado.",
      });
    }

    const oldDate = String(current.fecha || "").slice(0, 10);
    const userId = Number(current.user_id);

    if (oldDate === newDate) {
      return res.json({
        success: true,
        id: restDayId,
        unchanged: true,
        message: "La fecha del descanso no cambió.",
      });
    }

    await pool.query(
      `UPDATE descansos_guardias
       SET fecha = ?
       WHERE id = ?`,
      [newDate, restDayId],
    );

    let push: any = null;

    try {
      push = await sendGuardRestDayPush({
        userId,
        fecha: newDate,
        previousDate: oldDate,
        kind: "updated",
      });

      if (Number(push?.sent || 0) > 0) {
        const mexicoToday = getMexicoDateKey();

        if (newDate === mexicoToday) {
          await markTodayRestDayPushAsSent(
            restDayId,
            userId,
            newDate,
          );
        }
      }
    } catch (pushError) {
      console.error("[REST DAY UPDATED PUSH ERROR]", pushError);
    }

    return res.json({
      success: true,
      id: restDayId,
      old_date: oldDate,
      new_date: newDate,
      push,
      message:
        Number(push?.sent || 0) > 0
          ? "Descanso actualizado y notificación enviada al guardia."
          : "Descanso actualizado.",
    });
  } catch (error: any) {
    console.error("[ADMIN REST DAY UPDATE ERROR]", error);

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(400).json({
        success: false,
        error: "El guardia ya tiene descanso en esa fecha.",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Error actualizando descanso",
    });
  }
});

router.delete("/descansos/:id", async (req: AuthRequest, res) => {
  try {
    const restDayId = Number(req.params.id);

    if (!restDayId) {
      return res.status(400).json({
        success: false,
        error: "Identificador inválido.",
      });
    }

    /*
     * Leemos el descanso ANTES de borrarlo para saber exactamente a qué
     * guardia y fecha corresponde el aviso de cancelación.
     */
    const [rows]: any = await pool.query(
      `SELECT
         id,
         user_id,
         DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha
       FROM descansos_guardias
       WHERE id = ?
       LIMIT 1`,
      [restDayId],
    );

    const current = rows?.[0];

    if (!current) {
      return res.status(404).json({
        success: false,
        error: "Descanso no encontrado.",
      });
    }

    const userId = Number(current.user_id);
    const fecha = String(current.fecha || "").slice(0, 10);

    await pool.query(
      `DELETE
       FROM descansos_guardias
       WHERE id = ?`,
      [restDayId],
    );

    /*
     * También borramos cualquier marca del recordatorio del día. Esto no
     * reactiva un descanso: únicamente mantiene limpio el control interno.
     */
    await pool.query(
      `DELETE FROM descanso_push_envios
       WHERE descanso_id = ?`,
      [restDayId],
    ).catch(() => undefined);

    let push: any = null;

    try {
      push = await sendGuardRestDayPush({
        userId,
        fecha,
        kind: "cancelled",
      });
    } catch (pushError) {
      console.error("[REST DAY CANCELLED PUSH ERROR]", pushError);
    }

    return res.json({
      success: true,
      push,
      message:
        Number(push?.sent || 0) > 0
          ? "Descanso eliminado y notificación enviada al guardia."
          : "Descanso eliminado.",
    });
  } catch (error) {
    console.error("[ADMIN REST DAY DELETE ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error eliminando descanso",
    });
  }
});
/**
 * ============================
 * AJUSTES ADMINISTRATIVOS DE ASISTENCIA
 * ============================
 */

router.get("/asistencia-ajustes/:userId", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.params.userId);
    const fechaInicio = String(req.query.fechaInicio || "").trim();
    const fechaFin = String(req.query.fechaFin || "").trim();

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID de guardia inválido",
      });
    }

    const params: any[] = [userId];
    let filtroFechas = "";

    if (fechaInicio && fechaFin) {
      filtroFechas = "AND aa.fecha BETWEEN ? AND ?";
      params.push(fechaInicio, fechaFin);
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        aa.id,
        aa.user_id,
        DATE_FORMAT(aa.fecha, '%Y-%m-%d') AS fecha,
        aa.estado_original,
        aa.estado_nuevo,
        aa.motivo,
        aa.actualizado_por,
        admin.nombre AS actualizado_por_nombre,
        aa.creado_en,
        aa.actualizado_en
      FROM asistencia_ajustes aa
      LEFT JOIN usuarios admin
        ON admin.id = aa.actualizado_por
      WHERE aa.user_id = ?
      ${filtroFechas}
      ORDER BY aa.fecha DESC
      `,
      params
    );

    return res.json({
      success: true,
      items: rows,
    });
  } catch (error) {
    console.error("[ASISTENCIA AJUSTES GET ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error obteniendo ajustes de asistencia",
    });
  }
});

router.post("/asistencia-ajustes", async (req: AuthRequest, res) => {
  try {
    console.log("[ASISTENCIA AJUSTES POST]", req.body);

    const userId = Number(req.body.user_id);
    const fecha = String(req.body.fecha || "").slice(0, 10);
    const estadoOriginal = String(req.body.estado_original || "")
      .trim()
      .toUpperCase();
    const estadoNuevo = String(req.body.estado_nuevo || "")
      .trim()
      .toUpperCase();
    const motivo = String(req.body.motivo || "").trim();
    const actualizadoPor = req.user?.id || null;

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID de guardia inválido",
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
      return res.status(400).json({
        success: false,
        error: "Fecha inválida",
      });
    }

    if (!["A", "D", "F"].includes(estadoNuevo)) {
      return res.status(400).json({
        success: false,
        error: "El nuevo estado debe ser A, D o F",
      });
    }

    if (!motivo || motivo.length < 5) {
      return res.status(400).json({
        success: false,
        error: "Debes escribir un motivo de al menos 5 caracteres",
      });
    }

    const [guardiaRows]: any = await pool.query(
      `
      SELECT id
      FROM usuarios
      WHERE id = ?
        AND role = 'guard'
      LIMIT 1
      `,
      [userId]
    );

    if (guardiaRows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Guardia no encontrado",
      });
    }

    await pool.query(
      `
      INSERT INTO asistencia_ajustes (
        user_id,
        fecha,
        estado_original,
        estado_nuevo,
        motivo,
        actualizado_por
      )
      VALUES (?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        estado_original = VALUES(estado_original),
        estado_nuevo = VALUES(estado_nuevo),
        motivo = VALUES(motivo),
        actualizado_por = VALUES(actualizado_por),
        actualizado_en = CURRENT_TIMESTAMP
      `,
      [
        userId,
        fecha,
        estadoOriginal || null,
        estadoNuevo,
        motivo,
        actualizadoPor,
      ]
    );

    const [rows]: any = await pool.query(
      `
      SELECT
        id,
        user_id,
        DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha,
        estado_original,
        estado_nuevo,
        motivo,
        actualizado_por,
        creado_en,
        actualizado_en
      FROM asistencia_ajustes
      WHERE user_id = ?
        AND fecha = ?
      LIMIT 1
      `,
      [userId, fecha]
    );

    return res.json({
      success: true,
      message: "Ajuste guardado correctamente",
      item: rows[0] || null,
    });
  } catch (error) {
    console.error("[ASISTENCIA AJUSTES POST ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error guardando ajuste de asistencia",
    });
  }
});

router.delete("/asistencia-ajustes/:id", async (req: AuthRequest, res) => {
  try {
    const ajusteId = Number(req.params.id);

    if (!ajusteId || Number.isNaN(ajusteId)) {
      return res.status(400).json({
        success: false,
        error: "ID de ajuste inválido",
      });
    }

    const [rows]: any = await pool.query(
      `
      SELECT id
      FROM asistencia_ajustes
      WHERE id = ?
      LIMIT 1
      `,
      [ajusteId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Ajuste no encontrado",
      });
    }

    await pool.query(
      `
      DELETE FROM asistencia_ajustes
      WHERE id = ?
      `,
      [ajusteId]
    );

    return res.json({
      success: true,
      message: "Ajuste eliminado correctamente",
    });
  } catch (error) {
    console.error("[ASISTENCIA AJUSTES DELETE ERROR]", error);

    return res.status(500).json({
      success: false,
      error: "Error eliminando ajuste de asistencia",
    });
  }
});
export default router;