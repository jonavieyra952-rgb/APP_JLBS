import { Router } from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { pool } from "../db";
import {
  type AuthRequest,
  requireAuth,
  requireRole,
} from "../middleware/authMiddleware";

/* ===================================================== */
/* PERSONAL OPERATIVO (RECURSOS HUMANOS)                 */
/* ===================================================== */

/*
 * Rol "operativo": personal de Recursos Humanos / oficina.
 * - Inicia sesión con su ID (Oper01, Oper02, ...) igual que guardias y
 *   supervisores; la verificación llega al correo operativo compartido.
 * - Registra entrada y salida con fotografía (evidencia) y GPS.
 * - Consulta su calendario de descansos (/api/guard-operations/rest-days).
 * - Sube sus documentos de requisitos (/api/guard-documents).
 */

const uploadDir = path.join(process.cwd(), "uploads", "operativo");
fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const userId = Number((req as AuthRequest).user?.id || 0) || "user";
      const ext =
        file.mimetype === "image/png"
          ? ".png"
          : file.mimetype === "image/webp"
            ? ".webp"
            : ".jpg";
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const rand = Math.random().toString(36).slice(2, 8);
      cb(null, `operativo-${userId}-${stamp}-${rand}${ext}`);
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
      return;
    }
    cb(new Error("Solo se permiten imágenes."));
  },
});

function safeUnlink(filePath?: string | null) {
  if (!filePath) return;
  fs.unlink(filePath, () => undefined);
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

function toOptionalNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/* ===================================================== */
/* ESQUEMA                                               */
/* ===================================================== */

/*
 * Si la columna "role" es ENUM y aún no admite 'operativo', se agrega el
 * valor al final (cambio solo de metadatos, no reescribe filas). Si la
 * columna es VARCHAR no se toca nada.
 */
async function ensureEnumAllowsOperativo(table: string, column: string) {
  const [rows]: any = await pool.query(
    `SELECT DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = ?
       AND COLUMN_NAME = ?
     LIMIT 1`,
    [table, column],
  );

  const info = rows?.[0];
  if (!info) return;

  const dataType = String(info.DATA_TYPE || "").toLowerCase();
  const columnType = String(info.COLUMN_TYPE || "");

  if (dataType !== "enum" || columnType.includes("'operativo'")) return;

  const newType = columnType.replace(/\)\s*$/, ",'operativo')");
  const nullable = String(info.IS_NULLABLE).toUpperCase() === "YES";

  let defaultClause = "";
  const rawDefault = info.COLUMN_DEFAULT;

  if (rawDefault !== null && rawDefault !== undefined) {
    const clean = String(rawDefault).replace(/^'(.*)'$/, "$1");
    if (clean.toUpperCase() !== "NULL") {
      defaultClause = ` DEFAULT ${pool.escape(clean)}`;
    }
  }

  await pool.query(
    `ALTER TABLE \`${table}\`
     MODIFY COLUMN \`${column}\` ${newType} ${nullable ? "NULL" : "NOT NULL"}${defaultClause}`,
  );

  console.log(
    `[OPERATIVO] Columna ${table}.${column} actualizada para admitir 'operativo'.`,
  );
}

async function ensureUsuariosAreaColumn() {
  const [rows]: any = await pool.query(
    `SELECT COLUMN_NAME
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'usuarios'
       AND COLUMN_NAME = 'area'
     LIMIT 1`,
  );

  if (rows?.length) return;

  await pool.query(
    "ALTER TABLE `usuarios` ADD COLUMN `area` VARCHAR(120) NULL DEFAULT NULL",
  );

  console.log("[OPERATIVO] Columna usuarios.area creada.");
}

let schemaReady = false;
let schemaPromise: Promise<void> | null = null;

export async function ensureOperativoSchema() {
  if (schemaReady) return;

  if (!schemaPromise) {
    schemaPromise = (async () => {
      await ensureEnumAllowsOperativo("usuarios", "role");
      await ensureEnumAllowsOperativo("usuario_consecutivos", "role");
      await ensureUsuariosAreaColumn();

      await pool.query(`
        CREATE TABLE IF NOT EXISTS operativo_asistencias (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          user_id INT NOT NULL,
          tipo VARCHAR(3) NOT NULL,
          fecha DATE NOT NULL,
          hora DATETIME NOT NULL,
          lat DECIMAL(10, 7) NULL,
          lng DECIMAL(10, 7) NULL,
          foto_url VARCHAR(255) NOT NULL,
          notas VARCHAR(500) NULL,
          creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_operativo_user_hora (user_id, hora),
          KEY idx_operativo_fecha (fecha)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);

      schemaReady = true;
    })().finally(() => {
      schemaPromise = null;
    });
  }

  await schemaPromise;
}

/* ===================================================== */
/* CONSULTAS                                             */
/* ===================================================== */

function serializeRecord(row: any) {
  return {
    id: Number(row.id),
    tipo: String(row.tipo || "").toUpperCase() === "OUT" ? "OUT" : "IN",
    fecha: row.fecha,
    hora: row.hora,
    lat: row.lat === null ? null : Number(row.lat),
    lng: row.lng === null ? null : Number(row.lng),
    foto_url: row.foto_url || null,
    notas: row.notas || null,
  };
}

async function getLastRecord(userId: number) {
  const [rows]: any = await pool.query(
    `SELECT *
     FROM operativo_asistencias
     WHERE user_id = ?
     ORDER BY hora DESC, id DESC
     LIMIT 1`,
    [userId],
  );

  return rows?.[0] ? serializeRecord(rows[0]) : null;
}

async function getStatus(userId: number) {
  await ensureOperativoSchema();

  const today = getMexicoDateKey();
  const last = await getLastRecord(userId);

  const [todayRows]: any = await pool.query(
    `SELECT *
     FROM operativo_asistencias
     WHERE user_id = ?
       AND fecha = ?
     ORDER BY hora ASC, id ASC`,
    [userId, today],
  );

  const openEntry = last && last.tipo === "IN" ? last : null;

  return {
    fecha: today,
    in_shift: Boolean(openEntry),
    open_entry: openEntry,
    elapsed_seconds: openEntry
      ? Math.max(
          0,
          Math.floor((Date.now() - new Date(openEntry.hora).getTime()) / 1000),
        )
      : 0,
    last_record: last,
    today: (todayRows || []).map(serializeRecord),
  };
}

/* ===================================================== */
/* RUTAS                                                 */
/* ===================================================== */

const router = Router();

router.use(requireAuth);

// Panel administrativo: consulta de asistencias del personal operativo.
router.get(
  "/admin/asistencias",
  requireRole("admin"),
  async (req: AuthRequest, res) => {
    try {
      await ensureOperativoSchema();

      const start = String(req.query.inicio || "").slice(0, 10);
      const end = String(req.query.fin || "").slice(0, 10);
      const userId = Number(req.query.user_id || 0);
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

      const conditions: string[] = [];
      const params: any[] = [];

      if (dateRegex.test(start)) {
        conditions.push("a.fecha >= ?");
        params.push(start);
      }
      if (dateRegex.test(end)) {
        conditions.push("a.fecha <= ?");
        params.push(end);
      }
      if (userId > 0) {
        conditions.push("a.user_id = ?");
        params.push(userId);
      }

      const where = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";

      const [rows]: any = await pool.query(
        `SELECT
           a.*,
           u.nombre,
           u.numero_empleado
         FROM operativo_asistencias a
         INNER JOIN usuarios u ON u.id = a.user_id
         ${where}
         ORDER BY a.hora DESC, a.id DESC
         LIMIT 1000`,
        params,
      );

      return res.json({
        success: true,
        items: (rows || []).map((row: any) => ({
          ...serializeRecord(row),
          user_id: Number(row.user_id),
          nombre: row.nombre,
          numero_empleado: row.numero_empleado,
        })),
      });
    } catch (error) {
      console.error("[OPERATIVO ADMIN LIST ERROR]", error);
      return res.status(500).json({
        success: false,
        error: "No se pudieron cargar las asistencias del personal operativo.",
      });
    }
  },
);

router.use(requireRole("operativo"));

router.get("/status", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);
    const status = await getStatus(userId);

    return res.json({
      success: true,
      numero_empleado: req.user?.numero_empleado || null,
      ...status,
    });
  } catch (error) {
    console.error("[OPERATIVO STATUS ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo cargar tu estado de asistencia.",
    });
  }
});

router.get("/history", async (req: AuthRequest, res) => {
  try {
    await ensureOperativoSchema();

    const userId = Number(req.user?.id);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));

    const [rows]: any = await pool.query(
      `SELECT *
       FROM operativo_asistencias
       WHERE user_id = ?
       ORDER BY hora DESC, id DESC
       LIMIT ?`,
      [userId, limit],
    );

    return res.json({
      success: true,
      items: (rows || []).map(serializeRecord),
    });
  } catch (error) {
    console.error("[OPERATIVO HISTORY ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo cargar tu historial.",
    });
  }
});

router.post(
  "/punch",
  (req, res, next) => {
    upload.single("foto")(req, res, (err: any) => {
      if (!err) return next();

      const message =
        err?.code === "LIMIT_FILE_SIZE"
          ? "La foto supera el tamaño máximo de 8 MB."
          : err?.message || "No se pudo recibir la foto.";

      return res.status(400).json({ success: false, error: message });
    });
  },
  async (req: AuthRequest, res) => {
    const uploadedFile = (req as any).file as Express.Multer.File | undefined;

    try {
      await ensureOperativoSchema();

      const userId = Number(req.user?.id);
      const tipo = String(req.body?.tipo || "").toUpperCase().trim();

      if (!uploadedFile) {
        return res.status(400).json({
          success: false,
          error: "La fotografía de evidencia es obligatoria.",
        });
      }

      if (!["IN", "OUT"].includes(tipo)) {
        safeUnlink(uploadedFile.path);
        return res.status(400).json({
          success: false,
          error: "Tipo inválido. Usa IN o OUT.",
        });
      }

      const last = await getLastRecord(userId);

      if (tipo === "IN" && last?.tipo === "IN") {
        safeUnlink(uploadedFile.path);
        return res.status(409).json({
          success: false,
          error: "Ya tienes una entrada abierta. Primero registra tu salida.",
        });
      }

      if (tipo === "OUT" && last?.tipo !== "IN") {
        safeUnlink(uploadedFile.path);
        return res.status(409).json({
          success: false,
          error: "No puedes registrar salida sin una entrada abierta.",
        });
      }

      const lat = toOptionalNumber(req.body?.lat);
      const lng = toOptionalNumber(req.body?.lng);
      const notas = String(req.body?.notas || "").trim().slice(0, 500) || null;

      const now = new Date();
      const fecha = getMexicoDateKey(now);
      const fotoUrl = `/uploads/operativo/${uploadedFile.filename}`;

      const [result]: any = await pool.query(
        `INSERT INTO operativo_asistencias
          (user_id, tipo, fecha, hora, lat, lng, foto_url, notas)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          tipo,
          fecha,
          now,
          lat !== null && Math.abs(lat) <= 90 ? lat : null,
          lng !== null && Math.abs(lng) <= 180 ? lng : null,
          fotoUrl,
          notas,
        ],
      );

      const status = await getStatus(userId);

      return res.json({
        success: true,
        message:
          tipo === "IN"
            ? "Entrada registrada correctamente."
            : "Salida registrada correctamente.",
        id: Number(result.insertId),
        ...status,
      });
    } catch (error) {
      safeUnlink(uploadedFile?.path);
      console.error("[OPERATIVO PUNCH ERROR]", error);
      return res.status(500).json({
        success: false,
        error: "No se pudo registrar tu asistencia.",
      });
    }
  },
);

export default router;
