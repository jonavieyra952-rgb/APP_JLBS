import { Router } from "express";
import type { Server } from "socket.io";
import fs from "fs";
import path from "path";
import multer from "multer";
import { pool } from "../db";
import * as firebaseAdminModule from "../firebaseAdmin";
import type { Messaging, SendResponse } from "firebase-admin/messaging";
import {
  type AuthRequest,
  requireAuth,
  requireRole,
} from "../middleware/authMiddleware";

type TrackingRole = "guard" | "supervisor";
type VerificationStatus = "PENDING" | "COMPLETED" | "EXPIRED" | "CANCELLED";

type FirebaseAdminModule = typeof firebaseAdminModule & {
  firebaseMessaging?: Messaging;
  getFirebaseMessaging?: () => Messaging;
};

type ActiveContext = {
  userId: number;
  role: TrackingRole;
  recordId: number;
  serviceId: number | null;
  serviceName: string | null;
};

type PushSummary = {
  attempted: number;
  sent: number;
  failed: number;
  invalidTokens: number;
  skipped?: string;
};

const PHOTO_VERIFICATION_CONSENT_VERSION = "photo_verification_v1";
const FIRST_RESPONSE_SECONDS = 20;
const REMINDER_INTERVAL_SECONDS = 20;

const INVALID_PUSH_TOKEN_CODES = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
]);

const uploadDir = path.join(process.cwd(), "uploads", "verificaciones_fotograficas");
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const userId = Number((req as AuthRequest).user?.id || 0) || "user";
    const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
    const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    cb(null, `verificacion-${userId}-${stamp}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 6 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
      return;
    }
    cb(new Error("Solo se permiten imágenes."));
  },
});

function resolveFirebaseMessaging(): Messaging {
  const firebaseModule = firebaseAdminModule as FirebaseAdminModule;

  if (typeof firebaseModule.getFirebaseMessaging === "function") {
    return firebaseModule.getFirebaseMessaging();
  }

  if (firebaseModule.firebaseMessaging) {
    return firebaseModule.firebaseMessaging;
  }

  throw new Error(
    "firebaseAdmin.ts debe exportar firebaseMessaging o getFirebaseMessaging().",
  );
}

function safeUnlink(filePath?: string | null) {
  if (!filePath) return;
  fs.unlink(filePath, () => undefined);
}

function normalizeRole(value: unknown): TrackingRole | null {
  const role = String(value || "").trim().toLowerCase();
  return role === "guard" || role === "supervisor" ? role : null;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function getActiveContext(userId: number, role: TrackingRole): Promise<ActiveContext | null> {
  if (role === "guard") {
    const [rows]: any = await pool.query(
      `SELECT
         u.id AS user_id,
         f.id AS record_id,
         COALESCE(s.id, u.servicio_id) AS servicio_id,
         COALESCE(s.nombre, f.lugar_trabajo) AS servicio_nombre
       FROM usuarios u
       INNER JOIN fichajes f
         ON f.id = (
           SELECT f2.id
           FROM fichajes f2
           WHERE f2.user_id = u.id
           ORDER BY f2.id DESC
           LIMIT 1
         )
       LEFT JOIN servicios s
         ON s.id = COALESCE(
           (
             SELECT s2.id
             FROM servicios s2
             WHERE s2.nombre = f.lugar_trabajo
             ORDER BY s2.id ASC
             LIMIT 1
           ),
           u.servicio_id
         )
       WHERE u.id = ?
         AND u.role = 'guard'
         AND u.activo = 1
         AND COALESCE(u.eliminado, 0) = 0
         AND f.tipo = 'IN'
       LIMIT 1`,
      [userId],
    );

    const row = rows?.[0];
    if (!row) return null;

    return {
      userId: Number(row.user_id),
      role,
      recordId: Number(row.record_id),
      serviceId: row.servicio_id == null ? null : Number(row.servicio_id),
      serviceName: row.servicio_nombre ? String(row.servicio_nombre) : null,
    };
  }

  const [rows]: any = await pool.query(
    `SELECT
       u.id AS user_id,
       sp.id AS record_id,
       sp.servicio_id,
       COALESCE(s.nombre, sp.servicio_nombre) AS servicio_nombre
     FROM usuarios u
     INNER JOIN supervisiones sp
       ON sp.id = (
         SELECT sp2.id
         FROM supervisiones sp2
         WHERE sp2.user_id = u.id
         ORDER BY sp2.hora DESC, sp2.id DESC
         LIMIT 1
       )
     LEFT JOIN servicios s ON s.id = sp.servicio_id
     WHERE u.id = ?
       AND u.role = 'supervisor'
       AND u.activo = 1
       AND COALESCE(u.eliminado, 0) = 0
       AND sp.tipo = 'IN'
     LIMIT 1`,
    [userId],
  );

  const row = rows?.[0];
  if (!row) return null;

  return {
    userId: Number(row.user_id),
    role,
    recordId: Number(row.record_id),
    serviceId: row.servicio_id == null ? null : Number(row.servicio_id),
    serviceName: row.servicio_nombre ? String(row.servicio_nombre) : null,
  };
}

async function hasCurrentConsent(userId: number): Promise<boolean> {
  const [rows]: any = await pool.query(
    `SELECT user_id
     FROM verificacion_fotografica_consentimientos
     WHERE user_id = ?
       AND consent_version = ?
       AND revoked_at IS NULL
     LIMIT 1`,
    [userId, PHOTO_VERIFICATION_CONSENT_VERSION],
  );

  return Boolean(rows?.[0]);
}

async function getPushTokens(userId: number): Promise<string[]> {
  const [rows]: any = await pool.query(
    `SELECT DISTINCT push_token
     FROM dispositivos_push
     WHERE user_id = ?
       AND activo = 1
       AND push_token IS NOT NULL
       AND push_token <> ''`,
    [userId],
  );

  return (rows || [])
    .map((row: any) => String(row.push_token || "").trim())
    .filter(Boolean);
}

async function disableInvalidPushTokens(tokens: string[]) {
  const uniqueTokens = Array.from(new Set(tokens.filter(Boolean)));
  if (!uniqueTokens.length) return;

  const placeholders = uniqueTokens.map(() => "?").join(", ");
  await pool.query(
    `UPDATE dispositivos_push
     SET activo = 0,
         actualizado_en = CURRENT_TIMESTAMP
     WHERE push_token IN (${placeholders})`,
    uniqueTokens,
  );
}

async function sendVerificationPush(params: {
  verificationId: number;
  userId: number;
  reminder: boolean;
}): Promise<PushSummary> {
  const tokens = await getPushTokens(params.userId);

  if (!tokens.length) {
    return {
      attempted: 0,
      sent: 0,
      failed: 0,
      invalidTokens: 0,
      skipped: "no_devices",
    };
  }

  const messaging = resolveFirebaseMessaging();
  const invalidTokens: string[] = [];
  let sent = 0;
  let failed = 0;

  const title = params.reminder
    ? "📸 Verificación JLBS pendiente"
    : "📸 Verificación de jornada";
  const body = params.reminder
    ? "La verificación sigue pendiente. Abre JLBS para atenderla ahora."
    : "Administración solicita una comprobación fotográfica inmediata. Abre JLBS para atenderla.";

  for (let start = 0; start < tokens.length; start += 500) {
    const batchTokens = tokens.slice(start, start + 500);

    const response = await messaging.sendEachForMulticast({
      tokens: batchTokens,
      notification: { title, body },
      data: {
        screen: "photo-verification",
        verification_id: String(params.verificationId),
        verification_event: params.reminder ? "reminder" : "requested",
      },
      android: {
        priority: "high",
        ttl: 45 * 1000,
        notification: {
          channelId: "jlbs_verificacion",
          sound: "default",
          tag: `jlbs-verificacion-${params.verificationId}`,
        },
      },
    });

    sent += response.successCount;
    failed += response.failureCount;

    response.responses.forEach((item: SendResponse, index: number) => {
      if (item.success) return;
      const code = String(item.error?.code || "");
      if (INVALID_PUSH_TOKEN_CODES.has(code)) {
        const token = batchTokens[index];
        if (token) invalidTokens.push(token);
      }
    });
  }

  await disableInvalidPushTokens(invalidTokens);

  return {
    attempted: tokens.length,
    sent,
    failed,
    invalidTokens: invalidTokens.length,
  };
}

async function getVerificationById(id: number) {
  const [rows]: any = await pool.query(
    `SELECT
       vf.*,
       u.nombre AS persona_nombre,
       u.numero_empleado,
       admin.nombre AS solicitado_por_nombre,
       CASE
         WHEN vf.estado = 'PENDING' AND NOW() > vf.first_deadline_at THEN 1
         ELSE 0
       END AS overdue
     FROM verificaciones_fotograficas vf
     INNER JOIN usuarios u ON u.id = vf.user_id
     LEFT JOIN usuarios admin ON admin.id = vf.requested_by_admin_id
     WHERE vf.id = ?
     LIMIT 1`,
    [id],
  );

  return rows?.[0] || null;
}

async function emitVerification(io: Server, id: number, eventName = "photo-verification:updated") {
  const item = await getVerificationById(id);
  if (item) {
    io.emit(eventName, { verification: item });
  }
  return item;
}

export type PhotoVerificationRoutesBundle = {
  router: Router;
  runReminderPass: () => Promise<void>;
};

export default function createPhotoVerificationRoutes(io: Server): PhotoVerificationRoutesBundle {
  const router = Router();
  router.use(requireAuth);

  router.get(
    "/consent",
    requireRole("guard", "supervisor"),
    async (req: AuthRequest, res) => {
      try {
        const userId = Number(req.user?.id);
        const accepted = await hasCurrentConsent(userId);

        return res.json({
          success: true,
          accepted,
          required_version: PHOTO_VERIFICATION_CONSENT_VERSION,
        });
      } catch (error) {
        console.error("[PHOTO VERIFICATION CONSENT GET ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo consultar el aviso de verificación fotográfica.",
        });
      }
    },
  );

  router.post(
    "/consent",
    requireRole("guard", "supervisor"),
    async (req: AuthRequest, res) => {
      try {
        const userId = Number(req.user?.id);

        await pool.query(
          `INSERT INTO verificacion_fotografica_consentimientos
            (user_id, consent_version, accepted_at, revoked_at)
           VALUES (?, ?, NOW(), NULL)
           ON DUPLICATE KEY UPDATE
             consent_version = VALUES(consent_version),
             accepted_at = NOW(),
             revoked_at = NULL,
             updated_at = CURRENT_TIMESTAMP`,
          [userId, PHOTO_VERIFICATION_CONSENT_VERSION],
        );

        return res.json({
          success: true,
          accepted: true,
          required_version: PHOTO_VERIFICATION_CONSENT_VERSION,
        });
      } catch (error) {
        console.error("[PHOTO VERIFICATION CONSENT POST ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo guardar la aceptación del aviso.",
        });
      }
    },
  );

  router.get(
    "/mine/pending",
    requireRole("guard", "supervisor"),
    async (req: AuthRequest, res) => {
      try {
        const userId = Number(req.user?.id);
        const role = normalizeRole(req.user?.role);
        if (!role) {
          return res.status(403).json({ success: false, error: "Rol no válido." });
        }

        const [rows]: any = await pool.query(
          `SELECT *
           FROM verificaciones_fotograficas
           WHERE user_id = ?
             AND tracking_role = ?
             AND estado = 'PENDING'
           ORDER BY id DESC
           LIMIT 1`,
          [userId, role],
        );

        const pending = rows?.[0];
        if (!pending) {
          return res.json({ success: true, item: null });
        }

        const context = await getActiveContext(userId, role);
        if (!context || Number(context.recordId) !== Number(pending.active_record_id)) {
          await pool.query(
            `UPDATE verificaciones_fotograficas
             SET estado = 'EXPIRED', expired_at = NOW()
             WHERE id = ? AND estado = 'PENDING'`,
            [pending.id],
          );
          await emitVerification(io, Number(pending.id));
          return res.json({ success: true, item: null });
        }

        const item = await getVerificationById(Number(pending.id));
        return res.json({ success: true, item });
      } catch (error) {
        console.error("[PHOTO VERIFICATION PENDING ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo consultar la verificación pendiente.",
        });
      }
    },
  );

  router.post(
    "/mine/:id/complete",
    requireRole("guard", "supervisor"),
    upload.single("foto"),
    async (req: AuthRequest, res) => {
      const uploadedFile = (req as any).file as Express.Multer.File | undefined;

      try {
        const verificationId = Number(req.params.id);
        const userId = Number(req.user?.id);
        const role = normalizeRole(req.user?.role);
        const lat = finiteNumber(req.body?.lat);
        const lng = finiteNumber(req.body?.lng);
        const accuracy = finiteNumber(req.body?.accuracy_m);

        if (!verificationId || !role) {
          safeUnlink(uploadedFile?.path);
          return res.status(400).json({ success: false, error: "Solicitud inválida." });
        }

        if (!uploadedFile) {
          return res.status(400).json({ success: false, error: "La fotografía es obligatoria." });
        }

        if (lat == null || lng == null) {
          safeUnlink(uploadedFile.path);
          return res.status(400).json({
            success: false,
            error: "La ubicación es obligatoria para completar la verificación.",
          });
        }

        const [rows]: any = await pool.query(
          `SELECT id, user_id, tracking_role, active_record_id, estado
           FROM verificaciones_fotograficas
           WHERE id = ?
           LIMIT 1`,
          [verificationId],
        );

        const verification = rows?.[0];
        if (!verification || Number(verification.user_id) !== userId || verification.tracking_role !== role) {
          safeUnlink(uploadedFile.path);
          return res.status(404).json({ success: false, error: "Verificación no encontrada." });
        }

        if (verification.estado !== "PENDING") {
          safeUnlink(uploadedFile.path);
          return res.status(409).json({
            success: false,
            error: "La verificación ya no está pendiente.",
          });
        }

        const context = await getActiveContext(userId, role);
        if (!context || Number(context.recordId) !== Number(verification.active_record_id)) {
          safeUnlink(uploadedFile.path);
          await pool.query(
            `UPDATE verificaciones_fotograficas
             SET estado = 'EXPIRED', expired_at = NOW()
             WHERE id = ? AND estado = 'PENDING'`,
            [verificationId],
          );
          await emitVerification(io, verificationId);
          return res.status(409).json({
            success: false,
            error: "La jornada asociada a esta verificación ya terminó.",
          });
        }

        const relativePath = `/uploads/verificaciones_fotograficas/${uploadedFile.filename}`;

        const [result]: any = await pool.query(
          `UPDATE verificaciones_fotograficas
           SET estado = 'COMPLETED',
               foto_url = ?,
               lat = ?,
               lng = ?,
               accuracy_m = ?,
               captured_at = NOW(),
               completed_at = NOW()
           WHERE id = ?
             AND user_id = ?
             AND estado = 'PENDING'`,
          [relativePath, lat, lng, accuracy, verificationId, userId],
        );

        if (!result?.affectedRows) {
          safeUnlink(uploadedFile.path);
          return res.status(409).json({
            success: false,
            error: "La verificación cambió de estado antes de guardar la fotografía.",
          });
        }

        const item = await emitVerification(io, verificationId, "photo-verification:completed");

        return res.json({
          success: true,
          message: "Verificación fotográfica completada.",
          item,
        });
      } catch (error) {
        safeUnlink(uploadedFile?.path);
        console.error("[PHOTO VERIFICATION COMPLETE ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo completar la verificación fotográfica.",
        });
      }
    },
  );

  router.post(
    "/admin/request",
    requireRole("admin"),
    async (req: AuthRequest, res) => {
      try {
        const adminId = Number(req.user?.id);
        const userId = Number(req.body?.user_id);
        const role = normalizeRole(req.body?.tracking_role);

        if (!adminId || !userId || !role) {
          return res.status(400).json({
            success: false,
            error: "Selecciona una persona válida para verificar.",
          });
        }

        const [users]: any = await pool.query(
          `SELECT id, nombre, role, activo, COALESCE(eliminado, 0) AS eliminado
           FROM usuarios
           WHERE id = ?
           LIMIT 1`,
          [userId],
        );

        const user = users?.[0];
        if (
          !user ||
          String(user.role) !== role ||
          Number(user.activo) !== 1 ||
          Number(user.eliminado) === 1
        ) {
          return res.status(404).json({
            success: false,
            error: "La persona seleccionada no está disponible.",
          });
        }

        const consentAccepted = await hasCurrentConsent(userId);
        if (!consentAccepted) {
          return res.status(409).json({
            success: false,
            code: "PHOTO_VERIFICATION_CONSENT_REQUIRED",
            error:
              "El usuario todavía no ha aceptado el aviso de verificación fotográfica en la app.",
          });
        }

        const context = await getActiveContext(userId, role);
        if (!context) {
          return res.status(409).json({
            success: false,
            error: "Solo se puede solicitar una fotografía durante una jornada activa.",
          });
        }

        const [pendingRows]: any = await pool.query(
          `SELECT id
           FROM verificaciones_fotograficas
           WHERE user_id = ?
             AND estado = 'PENDING'
           ORDER BY id DESC
           LIMIT 1`,
          [userId],
        );

        if (pendingRows?.[0]?.id) {
          const existingId = Number(pendingRows[0].id);
          const push = await sendVerificationPush({
            verificationId: existingId,
            userId,
            reminder: true,
          });

          await pool.query(
            `UPDATE verificaciones_fotograficas
             SET last_push_at = NOW(), reminder_count = reminder_count + 1
             WHERE id = ?`,
            [existingId],
          );

          const item = await emitVerification(io, existingId);
          return res.json({
            success: true,
            existing: true,
            message: "La persona ya tiene una verificación pendiente. Se envió otro aviso.",
            push,
            item,
          });
        }

        const [result]: any = await pool.query(
          `INSERT INTO verificaciones_fotograficas (
             user_id,
             tracking_role,
             servicio_id,
             servicio_nombre_snapshot,
             active_record_id,
             requested_by_admin_id,
             estado,
             requested_at,
             first_deadline_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', NOW(), DATE_ADD(NOW(), INTERVAL ? SECOND))`,
          [
            userId,
            role,
            context.serviceId,
            context.serviceName,
            context.recordId,
            adminId,
            FIRST_RESPONSE_SECONDS,
          ],
        );

        const verificationId = Number(result.insertId);
        const push = await sendVerificationPush({
          verificationId,
          userId,
          reminder: false,
        });

        await pool.query(
          `UPDATE verificaciones_fotograficas
           SET last_push_at = NOW()
           WHERE id = ?`,
          [verificationId],
        );

        const item = await emitVerification(io, verificationId, "photo-verification:requested");

        return res.json({
          success: true,
          message:
            push.sent > 0
              ? "Verificación solicitada y notificación enviada."
              : "Verificación solicitada. No se encontró un dispositivo push activo; la app también la detectará al abrirse.",
          push,
          item,
        });
      } catch (error) {
        console.error("[PHOTO VERIFICATION REQUEST ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo solicitar la verificación fotográfica.",
        });
      }
    },
  );

  router.get(
    "/admin/recent",
    requireRole("admin"),
    async (req: AuthRequest, res) => {
      try {
        const requestedLimit = Number(req.query.limit || 100);
        const limit = Math.max(1, Math.min(200, Number.isFinite(requestedLimit) ? requestedLimit : 100));

        const [rows]: any = await pool.query(
          `SELECT
             vf.*,
             u.nombre AS persona_nombre,
             u.numero_empleado,
             admin.nombre AS solicitado_por_nombre,
             CASE
               WHEN vf.estado = 'PENDING' AND NOW() > vf.first_deadline_at THEN 1
               ELSE 0
             END AS overdue,
             TIMESTAMPDIFF(SECOND, vf.requested_at, COALESCE(vf.completed_at, NOW())) AS elapsed_seconds
           FROM verificaciones_fotograficas vf
           INNER JOIN usuarios u ON u.id = vf.user_id
           LEFT JOIN usuarios admin ON admin.id = vf.requested_by_admin_id
           ORDER BY vf.id DESC
           LIMIT ?`,
          [limit],
        );

        return res.json({ success: true, items: rows || [] });
      } catch (error) {
        console.error("[PHOTO VERIFICATION RECENT ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo cargar el historial de verificaciones.",
        });
      }
    },
  );

  router.post(
    "/admin/:id/cancel",
    requireRole("admin"),
    async (req: AuthRequest, res) => {
      try {
        const verificationId = Number(req.params.id);
        if (!verificationId) {
          return res.status(400).json({ success: false, error: "ID inválido." });
        }

        const [result]: any = await pool.query(
          `UPDATE verificaciones_fotograficas
           SET estado = 'CANCELLED', cancelled_at = NOW()
           WHERE id = ? AND estado = 'PENDING'`,
          [verificationId],
        );

        if (!result?.affectedRows) {
          return res.status(409).json({
            success: false,
            error: "La verificación ya no está pendiente.",
          });
        }

        const item = await emitVerification(io, verificationId);
        return res.json({ success: true, item });
      } catch (error) {
        console.error("[PHOTO VERIFICATION CANCEL ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo cancelar la verificación.",
        });
      }
    },
  );

  router.delete(
    "/admin/:id",
    requireRole("admin"),
    async (req: AuthRequest, res) => {
      try {
        const verificationId = Number(req.params.id);

        if (!verificationId || !Number.isFinite(verificationId)) {
          return res.status(400).json({
            success: false,
            error: "ID de verificación inválido.",
          });
        }

        const [rows]: any = await pool.query(
          `SELECT id, estado, foto_url
           FROM verificaciones_fotograficas
           WHERE id = ?
           LIMIT 1`,
          [verificationId],
        );

        const verification = rows?.[0];

        if (!verification) {
          return res.status(404).json({
            success: false,
            error: "La verificación ya no existe.",
          });
        }

        const status = String(verification.estado || "").toUpperCase();

        /*
         * Una solicitud pendiente representa una acción operativa activa.
         * Primero debe cancelarse desde el panel; después puede eliminarse
         * del historial. Esto evita dejar al teléfono con una verificación
         * que desapareció sin haber recibido una cancelación explícita.
         */
        if (status === "PENDING") {
          return res.status(409).json({
            success: false,
            error:
              "La verificación sigue pendiente. Cancélala primero y después podrás eliminarla.",
          });
        }

        const [result]: any = await pool.query(
          `DELETE FROM verificaciones_fotograficas
           WHERE id = ?
             AND estado <> 'PENDING'`,
          [verificationId],
        );

        if (!result?.affectedRows) {
          return res.status(409).json({
            success: false,
            error: "No se pudo eliminar la verificación.",
          });
        }

        const photoUrl = String(verification.foto_url || "").trim();

        if (photoUrl.startsWith("/uploads/verificaciones_fotograficas/")) {
          const filename = path.basename(photoUrl);
          if (filename) {
            safeUnlink(path.join(uploadDir, filename));
          }
        }

        io.emit("photo-verification:deleted", {
          verification_id: verificationId,
        });

        return res.json({
          success: true,
          deleted_id: verificationId,
          message: "Verificación eliminada correctamente.",
        });
      } catch (error) {
        console.error("[PHOTO VERIFICATION DELETE ERROR]", error);
        return res.status(500).json({
          success: false,
          error: "No se pudo eliminar la verificación.",
        });
      }
    },
  );

  let reminderPassRunning = false;

  const runReminderPass = async () => {
    if (reminderPassRunning) return;
    reminderPassRunning = true;

    try {
      const [rows]: any = await pool.query(
        `SELECT id, user_id, tracking_role, active_record_id, last_push_at
         FROM verificaciones_fotograficas
         WHERE estado = 'PENDING'
           AND (
             last_push_at IS NULL
             OR last_push_at <= DATE_SUB(NOW(), INTERVAL ? SECOND)
           )
         ORDER BY id ASC
         LIMIT 100`,
        [REMINDER_INTERVAL_SECONDS],
      );

      for (const row of rows || []) {
        const id = Number(row.id);
        const userId = Number(row.user_id);
        const role = normalizeRole(row.tracking_role);
        if (!id || !userId || !role) continue;

        const context = await getActiveContext(userId, role);
        if (!context || Number(context.recordId) !== Number(row.active_record_id)) {
          await pool.query(
            `UPDATE verificaciones_fotograficas
             SET estado = 'EXPIRED', expired_at = NOW()
             WHERE id = ? AND estado = 'PENDING'`,
            [id],
          );
          await emitVerification(io, id);
          continue;
        }

        try {
          await sendVerificationPush({
            verificationId: id,
            userId,
            reminder: true,
          });
        } catch (pushError) {
          console.error(`[PHOTO VERIFICATION REMINDER PUSH ${id}]`, pushError);
        }

        await pool.query(
          `UPDATE verificaciones_fotograficas
           SET last_push_at = NOW(), reminder_count = reminder_count + 1
           WHERE id = ? AND estado = 'PENDING'`,
          [id],
        );
      }
    } catch (error) {
      console.error("[PHOTO VERIFICATION REMINDER PASS ERROR]", error);
    } finally {
      reminderPassRunning = false;
    }
  };

  return { router, runReminderPass };
}
