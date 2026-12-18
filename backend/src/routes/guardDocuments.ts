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
/* EXPEDIENTE DIGITAL: MIS DOCUMENTOS                    */
/* ===================================================== */

/*
 * Los documentos personales (INE, CURP, etc.) son datos sensibles.
 * Por eso NO se guardan en /uploads (que es público vía express.static),
 * sino en private_uploads/, y solo se sirven por un endpoint autenticado
 * al propio guardia o a un administrador.
 */

type StoredState = "revision" | "aprobado" | "rechazado";
type VisibleState =
  | "pendiente"
  | "revision"
  | "aprobado"
  | "rechazado"
  | "por_vencer"
  | "vencido";

type StoredFile = {
  path: string;
  nombre: string;
  mime: string;
  size: number;
};

type DocumentDefinition = {
  tipo: string;
  nombre: string;
  descripcion: string;
  requiere_vencimiento: boolean;
  max_archivos: number;
  requisitos: string[];
};

const STAFF_ROLES = ["guard", "supervisor", "operativo"];
const EXPIRY_WARNING_DAYS = 30;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

const BASE_REQUIREMENTS = [
  "Que se vea completo, sin cortes",
  "Texto legible y sin reflejos",
];

export const DOCUMENT_CATALOG: DocumentDefinition[] = [
  {
    tipo: "ine",
    nombre: "INE",
    descripcion: "Frente y reverso",
    requiere_vencimiento: true,
    max_archivos: 2,
    requisitos: ["Sube frente y reverso", ...BASE_REQUIREMENTS],
  },
  {
    tipo: "curp",
    nombre: "CURP",
    descripcion: "Formato actualizado",
    requiere_vencimiento: false,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS],
  },
  {
    tipo: "domicilio",
    nombre: "Comprobante de domicilio",
    descripcion: "No mayor a 3 meses",
    requiere_vencimiento: false,
    max_archivos: 1,
    requisitos: [
      "Fecha de emisión no mayor a 3 meses",
      "A tu nombre o con carta de residencia",
      ...BASE_REQUIREMENTS,
    ],
  },
  {
    tipo: "no_penales",
    nombre: "Antecedentes no penales",
    descripcion: "Carta vigente",
    requiere_vencimiento: true,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS, "Indica la fecha de vencimiento"],
  },
  {
    tipo: "certificado_medico",
    nombre: "Certificado médico",
    descripcion: "Expedido por institución de salud",
    requiere_vencimiento: true,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS, "Indica la fecha de vencimiento"],
  },
  {
    tipo: "acta_nacimiento",
    nombre: "Acta de nacimiento",
    descripcion: "Copia legible",
    requiere_vencimiento: false,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS],
  },
  {
    tipo: "nss",
    nombre: "Número de Seguridad Social",
    descripcion: "Hoja de asignación IMSS",
    requiere_vencimiento: false,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS],
  },
  {
    tipo: "estudios",
    nombre: "Comprobante de estudios",
    descripcion: "Último grado concluido",
    requiere_vencimiento: false,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS],
  },
  {
    tipo: "situacion_fiscal",
    nombre: "Constancia de situación fiscal",
    descripcion: "SAT, mes en curso",
    requiere_vencimiento: false,
    max_archivos: 1,
    requisitos: [...BASE_REQUIREMENTS],
  },
];

const CATALOG_BY_TYPE = new Map(
  DOCUMENT_CATALOG.map((item) => [item.tipo, item]),
);

const MAX_FILES_ANY = Math.max(
  ...DOCUMENT_CATALOG.map((item) => item.max_archivos),
);

const ALLOWED_MIME = new Map<string, string>([
  ["application/pdf", ".pdf"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
]);

const storageRoot = path.join(
  process.cwd(),
  "private_uploads",
  "documentos_guardia",
);
fs.mkdirSync(storageRoot, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, storageRoot),
    filename: (req, file, cb) => {
      const userId = Number((req as AuthRequest).user?.id || 0) || "user";
      const tipo = String(req.params.tipo || "doc").replace(/[^a-z_]/g, "");
      const ext = ALLOWED_MIME.get(file.mimetype) || ".bin";
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const rand = Math.random().toString(36).slice(2, 8);
      cb(null, `doc-${userId}-${tipo}-${stamp}-${rand}${ext}`);
    },
  }),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES_ANY },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(new Error("Formato no permitido. Usa PDF, JPG o PNG."));
  },
});

function safeUnlink(filePath?: string | null) {
  if (!filePath) return;
  fs.unlink(filePath, () => undefined);
}

function resolveStoredPath(fileName: string) {
  const resolved = path.resolve(storageRoot, path.basename(fileName));
  return resolved.startsWith(path.resolve(storageRoot)) ? resolved : null;
}

let tableReady = false;

async function ensureTable() {
  if (tableReady) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS documentos_guardia (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      user_id INT NOT NULL,
      tipo VARCHAR(40) NOT NULL,
      estado VARCHAR(20) NOT NULL DEFAULT 'revision',
      archivos LONGTEXT NULL,
      fecha_vencimiento DATE NULL,
      motivo_rechazo VARCHAR(500) NULL,
      enviado_en DATETIME NULL,
      revisado_en DATETIME NULL,
      revisado_por INT NULL,
      creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      actualizado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_documento_guardia (user_id, tipo),
      KEY idx_documento_estado (estado)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  tableReady = true;
}

function parseFiles(value: unknown): StoredFile[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toDateOnly(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(
      value.getDate(),
    )}`;
  }
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function daysUntil(dateOnly: string) {
  const [y, m, d] = dateOnly.split("-").map(Number);
  const target = new Date(y, m - 1, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - today.getTime()) / 86400000);
}

function visibleState(row: any | null): {
  estado: VisibleState;
  dias_para_vencer: number | null;
} {
  if (!row) return { estado: "pendiente", dias_para_vencer: null };

  const stored = String(row.estado) as StoredState;
  const expiry = toDateOnly(row.fecha_vencimiento);
  const days = expiry ? daysUntil(expiry) : null;

  if (stored === "revision") return { estado: "revision", dias_para_vencer: days };
  if (stored === "rechazado") return { estado: "rechazado", dias_para_vencer: days };

  if (days !== null && days < 0) return { estado: "vencido", dias_para_vencer: days };
  if (days !== null && days <= EXPIRY_WARNING_DAYS) {
    return { estado: "por_vencer", dias_para_vencer: days };
  }
  return { estado: "aprobado", dias_para_vencer: days };
}

function serializeDocument(def: DocumentDefinition, row: any | null) {
  const state = visibleState(row);
  const files = row ? parseFiles(row.archivos) : [];

  return {
    tipo: def.tipo,
    nombre: def.nombre,
    descripcion: def.descripcion,
    requiere_vencimiento: def.requiere_vencimiento,
    max_archivos: def.max_archivos,
    requisitos: def.requisitos,
    id: row ? Number(row.id) : null,
    estado: state.estado,
    dias_para_vencer: state.dias_para_vencer,
    fecha_vencimiento: row ? toDateOnly(row.fecha_vencimiento) : null,
    motivo_rechazo: row?.motivo_rechazo || null,
    enviado_en: row?.enviado_en || null,
    revisado_en: row?.revisado_en || null,
    archivos: files.map((file, index) => ({
      index,
      nombre: file.nombre,
      mime: file.mime,
      size: file.size,
    })),
    puede_subir: state.estado !== "aprobado",
  };
}

function buildSummary(items: ReturnType<typeof serializeDocument>[]) {
  const total = items.length;
  const aprobados = items.filter(
    (item) => item.estado === "aprobado" || item.estado === "por_vencer",
  ).length;
  const por_atender = items.filter((item) =>
    ["pendiente", "rechazado", "por_vencer", "vencido"].includes(item.estado),
  ).length;
  const en_revision = items.filter((item) => item.estado === "revision").length;

  return {
    total,
    aprobados,
    por_atender,
    en_revision,
    porcentaje: total ? Math.round((aprobados / total) * 100) : 0,
  };
}

async function getUserDocuments(userId: number) {
  await ensureTable();

  const [rows]: any = await pool.query(
    `SELECT * FROM documentos_guardia WHERE user_id = ?`,
    [userId],
  );

  const byType = new Map<string, any>(
    (rows || []).map((row: any) => [String(row.tipo), row]),
  );

  const items = DOCUMENT_CATALOG.map((def) =>
    serializeDocument(def, byType.get(def.tipo) || null),
  );

  return { items, summary: buildSummary(items) };
}

const router = Router();

router.use(requireAuth);

/* ===================================================== */
/* GUARDIA                                               */
/* ===================================================== */

router.get("/", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);
    const data = await getUserDocuments(userId);

    return res.json({ success: true, ...data });
  } catch (error) {
    console.error("[GUARD DOCUMENTS LIST ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudieron cargar tus documentos.",
    });
  }
});

router.post(
  "/:tipo",
  (req, res, next) => {
    upload.array("archivos", MAX_FILES_ANY)(req, res, (err: any) => {
      if (!err) return next();

      const message =
        err?.code === "LIMIT_FILE_SIZE"
          ? "Cada archivo debe pesar máximo 10 MB."
          : err?.code === "LIMIT_FILE_COUNT" || err?.code === "LIMIT_UNEXPECTED_FILE"
            ? "Enviaste más archivos de los permitidos."
            : err?.message || "No se pudo recibir el archivo.";

      return res.status(400).json({ success: false, error: message });
    });
  },
  async (req: AuthRequest, res) => {
    const uploaded = ((req as any).files || []) as Express.Multer.File[];
    const discardUploads = () => uploaded.forEach((file) => safeUnlink(file.path));

    try {
      const userId = Number(req.user?.id);
      const tipo = String(req.params.tipo || "");
      const def = CATALOG_BY_TYPE.get(tipo);

      if (!def) {
        discardUploads();
        return res.status(404).json({
          success: false,
          error: "Tipo de documento no válido.",
        });
      }

      if (!uploaded.length) {
        return res.status(400).json({
          success: false,
          error: "Adjunta una foto o archivo del documento.",
        });
      }

      if (uploaded.length > def.max_archivos) {
        discardUploads();
        return res.status(400).json({
          success: false,
          error: `Este documento admite máximo ${def.max_archivos} archivo(s).`,
        });
      }

      let fechaVencimiento: string | null = null;

      if (def.requiere_vencimiento) {
        fechaVencimiento = toDateOnly(req.body?.fecha_vencimiento);

        if (!fechaVencimiento) {
          discardUploads();
          return res.status(400).json({
            success: false,
            error: "Indica la fecha de vencimiento del documento.",
          });
        }

        if (daysUntil(fechaVencimiento) < 0) {
          discardUploads();
          return res.status(400).json({
            success: false,
            error: "El documento ya está vencido. Sube uno vigente.",
          });
        }
      }

      await ensureTable();

      const [existingRows]: any = await pool.query(
        `SELECT * FROM documentos_guardia WHERE user_id = ? AND tipo = ? LIMIT 1`,
        [userId, tipo],
      );
      const existing = existingRows?.[0] || null;

      if (existing && visibleState(existing).estado === "aprobado") {
        discardUploads();
        return res.status(409).json({
          success: false,
          error: "Este documento ya está aprobado y vigente.",
        });
      }

      const files: StoredFile[] = uploaded.map((file) => ({
        path: file.filename,
        nombre: String(file.originalname || file.filename).slice(0, 180),
        mime: file.mimetype,
        size: file.size,
      }));

      await pool.query(
        `INSERT INTO documentos_guardia
           (user_id, tipo, estado, archivos, fecha_vencimiento,
            motivo_rechazo, enviado_en, revisado_en, revisado_por)
         VALUES (?, ?, 'revision', ?, ?, NULL, NOW(), NULL, NULL)
         ON DUPLICATE KEY UPDATE
           estado = 'revision',
           archivos = VALUES(archivos),
           fecha_vencimiento = VALUES(fecha_vencimiento),
           motivo_rechazo = NULL,
           enviado_en = NOW(),
           revisado_en = NULL,
           revisado_por = NULL`,
        [userId, tipo, JSON.stringify(files), fechaVencimiento],
      );

      if (existing) {
        parseFiles(existing.archivos).forEach((file) => {
          safeUnlink(resolveStoredPath(file.path));
        });
      }

      const data = await getUserDocuments(userId);
      const item = data.items.find((doc) => doc.tipo === tipo) || null;

      return res.json({ success: true, item, ...data });
    } catch (error) {
      discardUploads();
      console.error("[GUARD DOCUMENT UPLOAD ERROR]", error);
      return res.status(500).json({
        success: false,
        error: "No se pudo enviar el documento.",
      });
    }
  },
);

/* Archivo del documento: solo su dueño o un administrador. */
router.get("/file/:id/:index", async (req: AuthRequest, res) => {
  try {
    await ensureTable();

    const docId = Number(req.params.id);
    const index = Number(req.params.index);

    const [rows]: any = await pool.query(
      `SELECT * FROM documentos_guardia WHERE id = ? LIMIT 1`,
      [docId],
    );
    const row = rows?.[0];

    const isOwner = row && Number(row.user_id) === Number(req.user?.id);
    const isAdmin = req.user?.role === "admin";

    if (!row || (!isOwner && !isAdmin)) {
      return res.status(404).json({
        success: false,
        error: "Documento no encontrado.",
      });
    }

    const file = parseFiles(row.archivos)[index];
    const fullPath = file ? resolveStoredPath(file.path) : null;

    if (!file || !fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({
        success: false,
        error: "Archivo no encontrado.",
      });
    }

    res.setHeader("Content-Type", file.mime);
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${encodeURIComponent(file.nombre)}"`,
    );
    return res.sendFile(fullPath);
  } catch (error) {
    console.error("[GUARD DOCUMENT FILE ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo abrir el archivo.",
    });
  }
});

/* ===================================================== */
/* ADMINISTRACIÓN (RH): revisión de documentos           */
/* ===================================================== */

router.use("/admin", requireRole("admin"));

router.get("/admin/list", async (req, res) => {
  try {
    await ensureTable();

    const estado = String(req.query.estado || "revision");
    const rol = String(req.query.rol || "");
    const q = String(req.query.q || "").trim().slice(0, 80);
    const params: any[] = [];
    const conditions: string[] = [];

    if (["revision", "aprobado", "rechazado"].includes(estado)) {
      conditions.push("d.estado = ?");
      params.push(estado);
    }

    if (STAFF_ROLES.includes(rol)) {
      conditions.push("u.role = ?");
      params.push(rol);
    }

    if (q) {
      conditions.push("(u.nombre LIKE ? OR u.numero_empleado LIKE ?)");
      params.push(`%${q}%`, `%${q}%`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const [rows]: any = await pool.query(
      `SELECT
         d.*,
         u.nombre AS guardia,
         u.numero_empleado,
         u.role AS rol
       FROM documentos_guardia d
       INNER JOIN usuarios u ON u.id = d.user_id
       ${where}
       ORDER BY d.enviado_en DESC
       LIMIT 500`,
      params,
    );

    const items = (rows || []).map((row: any) => {
      const def = CATALOG_BY_TYPE.get(String(row.tipo));
      return {
        ...(def ? serializeDocument(def, row) : {}),
        user_id: Number(row.user_id),
        guardia: row.guardia,
        numero_empleado: row.numero_empleado,
        rol: row.rol,
      };
    });

    return res.json({ success: true, items });
  } catch (error) {
    console.error("[ADMIN GUARD DOCUMENTS LIST ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudieron cargar los documentos.",
    });
  }
});

/* Expedientes: avance de documentos de cada guardia, supervisor y operativo. */
router.get("/admin/people", async (req, res) => {
  try {
    await ensureTable();

    const rol = String(req.query.rol || "");
    const roles = STAFF_ROLES.includes(rol) ? [rol] : STAFF_ROLES;

    const [users]: any = await pool.query(
      `SELECT id, nombre, numero_empleado, role, activo
       FROM usuarios
       WHERE COALESCE(eliminado, 0) = 0 AND role IN (?)
       ORDER BY nombre ASC`,
      [roles],
    );

    const [docs]: any = await pool.query(`SELECT * FROM documentos_guardia`);

    const docsByUser = new Map<number, Map<string, any>>();
    for (const row of docs || []) {
      const userId = Number(row.user_id);
      if (!docsByUser.has(userId)) docsByUser.set(userId, new Map());
      docsByUser.get(userId)!.set(String(row.tipo), row);
    }

    const items = (users || []).map((user: any) => {
      const byType = docsByUser.get(Number(user.id)) || new Map();
      const docItems = DOCUMENT_CATALOG.map((def) =>
        serializeDocument(def, byType.get(def.tipo) || null),
      );
      const envios = docItems
        .map((item) => (item.enviado_en ? new Date(item.enviado_en).getTime() : NaN))
        .filter((time) => !Number.isNaN(time));
      const ultimoEnvio = envios.length
        ? new Date(Math.max(...envios)).toISOString()
        : null;

      return {
        user_id: Number(user.id),
        nombre: user.nombre,
        numero_empleado: user.numero_empleado,
        rol: user.role,
        activo: Number(user.activo) === 1,
        ultimo_envio: ultimoEnvio,
        summary: buildSummary(docItems),
      };
    });

    return res.json({ success: true, items });
  } catch (error) {
    console.error("[ADMIN DOCUMENT PEOPLE ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudieron cargar los expedientes.",
    });
  }
});

/* Expediente completo de una persona. */
router.get("/admin/user/:userId", async (req, res) => {
  try {
    const userId = Number(req.params.userId);

    const [users]: any = await pool.query(
      `SELECT id, nombre, numero_empleado, role, email
       FROM usuarios WHERE id = ? LIMIT 1`,
      [userId],
    );
    const user = users?.[0];

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado.",
      });
    }

    const data = await getUserDocuments(userId);

    return res.json({
      success: true,
      user: {
        user_id: Number(user.id),
        nombre: user.nombre,
        numero_empleado: user.numero_empleado,
        rol: user.role,
        email: user.email,
      },
      ...data,
    });
  } catch (error) {
    console.error("[ADMIN DOCUMENT USER ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo cargar el expediente.",
    });
  }
});

router.patch("/admin/:id/review", async (req: AuthRequest, res) => {
  try {
    await ensureTable();

    const docId = Number(req.params.id);
    const decision = String(req.body?.decision || "");
    const motivo = String(req.body?.motivo || "").trim().slice(0, 500);

    if (!docId || !["aprobado", "rechazado"].includes(decision)) {
      return res.status(400).json({
        success: false,
        error: "Indica si el documento se aprueba o se rechaza.",
      });
    }

    if (decision === "rechazado" && !motivo) {
      return res.status(400).json({
        success: false,
        error: "Escribe el motivo del rechazo para el guardia.",
      });
    }

    const [result]: any = await pool.query(
      `UPDATE documentos_guardia
       SET estado = ?,
           motivo_rechazo = ?,
           revisado_en = NOW(),
           revisado_por = ?
       WHERE id = ?`,
      [decision, decision === "rechazado" ? motivo : null, req.user?.id || null, docId],
    );

    if (!result?.affectedRows) {
      return res.status(404).json({
        success: false,
        error: "Documento no encontrado.",
      });
    }

    return res.json({ success: true });
  } catch (error) {
    console.error("[ADMIN GUARD DOCUMENT REVIEW ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo guardar la revisión.",
    });
  }
});

export default router;
