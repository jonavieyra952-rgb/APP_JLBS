import { Router } from "express";
import { pool } from "../db";
import * as firebaseAdminModule from "../firebaseAdmin";
import type { Messaging, SendResponse } from "firebase-admin/messaging";
import {
  AuthRequest,
  requireAuth,
  requireRole,
} from "../middleware/authMiddleware";

const router = Router();

router.use(requireAuth);

type FirebaseAdminModule = typeof firebaseAdminModule & {
  firebaseMessaging?: Messaging;
  getFirebaseMessaging?: () => Messaging;
};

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

type DestinoTipo = "todos" | "servicio" | "guardia";
type Prioridad = "normal" | "importante" | "urgente";

type AnnouncementPushRow = {
  id: number;
  titulo: string;
  mensaje: string;
  prioridad: Prioridad;
  destino_tipo: DestinoTipo;
  servicio_id: number | null;
  user_id: number | null;
  publicado: number;
  activo: number;
  fecha_inicio: string | Date;
  fecha_fin: string | Date | null;
  push_enviado_en: string | Date | null;
};

type PushDeliverySummary = {
  attempted: number;
  sent: number;
  failed: number;
  invalidTokens: number;
  skipped?: string;
};

function normalizeDateTime(value: unknown) {
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;

  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return null;

  const pad = (number: number) => String(number).padStart(2, "0");

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
    date.getSeconds(),
  )}`;
}

async function getGuardContext(userId: number) {
  const [rows]: any = await pool.query(
    `SELECT
       u.id,
       u.nombre,
       u.numero_empleado,
       u.servicio_id,
       s.nombre AS servicio_nombre,
       ct.nombre AS turno
     FROM usuarios u
     LEFT JOIN servicios s ON s.id = u.servicio_id
     LEFT JOIN catalogo_turnos ct ON ct.id = u.turno_id
     WHERE u.id = ?
     LIMIT 1`,
    [userId],
  );

  return rows?.[0] || null;
}

async function getVisibleAnnouncements(userId: number, servicioId: number | null) {
  const [rows]: any = await pool.query(
    `SELECT
       c.id,
       c.titulo,
       c.mensaje,
       c.prioridad,
       c.destino_tipo,
       c.servicio_id,
       c.user_id,
       c.fecha_inicio,
       c.fecha_fin,
       c.creado_en,
       s.nombre AS servicio_nombre,
       CASE WHEN cl.user_id IS NULL THEN 0 ELSE 1 END AS leido,
       cl.leido_en
     FROM comunicados c
     LEFT JOIN servicios s ON s.id = c.servicio_id
     LEFT JOIN comunicado_lecturas cl
       ON cl.comunicado_id = c.id
      AND cl.user_id = ?
     WHERE c.activo = 1
       AND c.publicado = 1
       AND c.fecha_inicio <= NOW()
       AND (c.fecha_fin IS NULL OR c.fecha_fin >= NOW())
       AND (
         c.destino_tipo = 'todos'
         OR (c.destino_tipo = 'guardia' AND c.user_id = ?)
         OR (c.destino_tipo = 'servicio' AND c.servicio_id = ?)
       )
     ORDER BY
       FIELD(c.prioridad, 'urgente', 'importante', 'normal'),
       c.fecha_inicio DESC,
       c.id DESC
     LIMIT 100`,
    [userId, userId, servicioId],
  );

  return rows || [];
}

async function getUpcomingRestDays(userId: number, days = 120) {
  const safeDays = Math.min(365, Math.max(30, Number(days) || 120));
  const mexicoToday = getMexicoTodayKey();

  const [rows]: any = await pool.query(
    `SELECT
       d.id,
       d.fecha,
       u.numero_empleado,
       u.nombre AS guardia,
       ct.nombre AS turno,
       s.nombre AS servicio
     FROM descansos_guardias d
     INNER JOIN usuarios u ON u.id = d.user_id
     LEFT JOIN catalogo_turnos ct ON ct.id = u.turno_id
     LEFT JOIN servicios s ON s.id = u.servicio_id
     WHERE d.user_id = ?
       AND d.fecha >= ?
       AND d.fecha <= DATE_ADD(?, INTERVAL ? DAY)
     ORDER BY d.fecha ASC`,
    [userId, mexicoToday, mexicoToday, safeDays],
  );

  return rows || [];
}

const INVALID_PUSH_TOKEN_CODES = new Set([
  "messaging/invalid-registration-token",
  "messaging/registration-token-not-registered",
]);

function buildPushResponseMessage(
  baseMessage: string,
  push: PushDeliverySummary | null,
) {
  if (!push) return baseMessage;
  if (push.sent > 0) {
    return `${baseMessage} Notificación enviada a ${push.sent} dispositivo(s).`;
  }
  if (push.skipped === "scheduled") {
    return `${baseMessage} El comunicado está programado para una fecha posterior.`;
  }
  if (push.skipped === "already_sent") {
    return `${baseMessage} La notificación push ya había sido enviada.`;
  }
  if (push.skipped === "not_published") {
    return `${baseMessage} Está guardado como borrador o inactivo.`;
  }
  if (push.skipped === "no_devices") {
    return `${baseMessage} No hay dispositivos push activos para los destinatarios.`;
  }
  if (push.failed > 0) {
    return `${baseMessage} No se pudo entregar la notificación push.`;
  }
  return baseMessage;
}

async function getAnnouncementForPush(id: number): Promise<AnnouncementPushRow | null> {
  const [rows]: any = await pool.query(
    `SELECT
       id, titulo, mensaje, prioridad, destino_tipo, servicio_id, user_id,
       publicado, activo, fecha_inicio, fecha_fin, push_enviado_en
     FROM comunicados
     WHERE id = ?
     LIMIT 1`,
    [id],
  );

  return rows?.[0] || null;
}

async function getAnnouncementPushTokens(
  announcement: AnnouncementPushRow,
): Promise<string[]> {
  const params: any[] = [];
  let destinationCondition = "";

  if (announcement.destino_tipo === "servicio") {
    destinationCondition = "AND u.servicio_id = ?";
    params.push(announcement.servicio_id);
  } else if (announcement.destino_tipo === "guardia") {
    destinationCondition = "AND u.id = ?";
    params.push(announcement.user_id);
  }

  const [rows]: any = await pool.query(
    `SELECT DISTINCT dp.push_token
     FROM dispositivos_push dp
     INNER JOIN usuarios u ON u.id = dp.user_id
     WHERE dp.activo = 1
       AND u.activo = 1
       AND u.role = 'guard'
       ${destinationCondition}`,
    params,
  );

  return (rows || [])
    .map((row: any): string => String(row.push_token || "").trim())
    .filter((token: string): boolean => Boolean(token));
}

async function disableInvalidPushTokens(tokens: string[]) {
  const uniqueTokens = Array.from(new Set(tokens.filter(Boolean)));
  if (!uniqueTokens.length) return;

  const placeholders = uniqueTokens.map(() => "?").join(", ");
  await pool.query(
    `UPDATE dispositivos_push
     SET activo = 0, actualizado_en = CURRENT_TIMESTAMP
     WHERE push_token IN (${placeholders})`,
    uniqueTokens,
  );
}


type RestDayPushKind = "assigned" | "updated" | "cancelled" | "today";

type RestDayPushOptions = {
  userId: number;
  fecha: string | Date;
  kind: RestDayPushKind;
  previousDate?: string | Date | null;
};

function normalizeRestDateKey(value: string | Date) {
  if (typeof value === "string") {
    const clean = value.trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
      return clean;
    }
  }

  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((part) => part.type === "year")?.value || "";
  const month = parts.find((part) => part.type === "month")?.value || "";
  const day = parts.find((part) => part.type === "day")?.value || "";

  return year && month && day ? `${year}-${month}-${day}` : "";
}

function getMexicoTodayKey() {
  return normalizeRestDateKey(new Date());
}

function getMexicoHour() {
  const hourText = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Mexico_City",
    hour: "2-digit",
    hour12: false,
  }).format(new Date());

  const hour = Number(hourText);
  return Number.isFinite(hour) ? hour : 0;
}

function formatRestDateForMessage(value: string | Date) {
  const key = normalizeRestDateKey(value);

  if (!key) {
    return "la fecha indicada";
  }

  const [year, month, day] = key.split("-").map(Number);
  const localDate = new Date(year, month - 1, day, 12, 0, 0);

  return localDate.toLocaleDateString("es-MX", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

async function getGuardPushTokens(userId: number): Promise<string[]> {
  const [rows]: any = await pool.query(
    `SELECT DISTINCT dp.push_token
     FROM dispositivos_push dp
     INNER JOIN usuarios u ON u.id = dp.user_id
     WHERE dp.user_id = ?
       AND dp.activo = 1
       AND u.activo = 1
       AND u.role IN ('guard', 'operativo')
       AND COALESCE(u.eliminado, 0) = 0`,
    [userId],
  );

  return (rows || [])
    .map((row: any): string => String(row.push_token || "").trim())
    .filter((token: string): boolean => Boolean(token));
}

function buildRestDayPushContent(options: RestDayPushOptions) {
  const formattedDate = formatRestDateForMessage(options.fecha);

  if (options.kind === "today") {
    return {
      title: "🛌 Hoy tienes descanso",
      body: "Tienes un descanso programado para hoy. No es necesario registrar entrada.",
    };
  }

  if (options.kind === "cancelled") {
    return {
      title: "📅 Descanso retirado",
      body: `El descanso que tenías programado para ${formattedDate} fue retirado. Revisa tu calendario de descansos.`,
    };
  }

  if (options.kind === "updated") {
    const previousDate = options.previousDate
      ? formatRestDateForMessage(options.previousDate)
      : null;

    return {
      title: "📅 Descanso actualizado",
      body: previousDate
        ? `Tu descanso cambió de ${previousDate} a ${formattedDate}.`
        : `Tu descanso fue actualizado para ${formattedDate}.`,
    };
  }

  const isToday = normalizeRestDateKey(options.fecha) === getMexicoTodayKey();

  return {
    title: isToday
      ? "🛌 Hoy tienes descanso programado"
      : "📅 Nuevo descanso programado",
    body: isToday
      ? "Administración te asignó descanso para hoy. No es necesario registrar entrada."
      : `Administración te asignó descanso para ${formattedDate}.`,
  };
}

export async function sendGuardRestDayPush(
  options: RestDayPushOptions,
): Promise<PushDeliverySummary> {
  const userId = Number(options.userId);
  const fechaKey = normalizeRestDateKey(options.fecha);

  if (!userId || !fechaKey) {
    return {
      attempted: 0,
      sent: 0,
      failed: 0,
      invalidTokens: 0,
      skipped: "invalid_data",
    };
  }

  const tokens = await getGuardPushTokens(userId);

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
  const content = buildRestDayPushContent(options);
  const invalidTokens: string[] = [];
  let sent = 0;
  let failed = 0;

  for (let start = 0; start < tokens.length; start += 500) {
    const batchTokens = tokens.slice(start, start + 500);

    const response = await messaging.sendEachForMulticast({
      tokens: batchTokens,
      notification: {
        title: content.title,
        body: content.body,
      },
      data: {
        screen: "rest-days",
        rest_date: fechaKey,
        rest_event: options.kind,
      },
      android: {
        priority: "high",
        ttl:
          options.kind === "assigned" || options.kind === "updated"
            ? 7 * 24 * 60 * 60 * 1000
            : 24 * 60 * 60 * 1000,
        notification: {
          channelId: "jlbs_comunicados",
          sound: "default",
          tag: `descanso-${options.kind}-${userId}-${fechaKey}`,
        },
      },
    });

    sent += response.successCount;
    failed += response.failureCount;

    response.responses.forEach((item: SendResponse, index: number) => {
      if (item.success) return;

      const code = String(item.error?.code || "");

      if (INVALID_PUSH_TOKEN_CODES.has(code)) {
        const invalidToken = batchTokens[index];
        if (invalidToken) invalidTokens.push(invalidToken);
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

let restDayPushLogTableReady = false;

async function ensureRestDayPushLogTable() {
  if (restDayPushLogTableReady) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS descanso_push_envios (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      descanso_id INT NOT NULL,
      user_id INT NOT NULL,
      fecha DATE NOT NULL,
      tipo VARCHAR(32) NOT NULL,
      estado VARCHAR(20) NOT NULL DEFAULT 'procesando',
      enviado_en DATETIME NULL,
      creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      actualizado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_descanso_push_envio (descanso_id, tipo, fecha)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  restDayPushLogTableReady = true;
}

export async function markTodayRestDayPushAsSent(
  restDayId: number,
  userId: number,
  fecha: string | Date,
) {
  const fechaKey = normalizeRestDateKey(fecha);

  if (!restDayId || !userId || !fechaKey) return;

  await ensureRestDayPushLogTable();

  await pool.query(
    `INSERT INTO descanso_push_envios
      (descanso_id, user_id, fecha, tipo, estado, enviado_en)
     VALUES (?, ?, ?, 'today', 'enviado', NOW())
     ON DUPLICATE KEY UPDATE
       estado = 'enviado',
       enviado_en = COALESCE(enviado_en, NOW()),
       actualizado_en = CURRENT_TIMESTAMP`,
    [restDayId, userId, fechaKey],
  );
}

export async function sendTodayRestDayPushes() {
  /*
   * El recordatorio del propio día comienza a enviarse a partir de las 07:00
   * (hora de México). Si el servidor estuvo reiniciado a esa hora, seguirá
   * intentando más tarde mientras el descanso siga vigente.
   */
  if (getMexicoHour() < 7) {
    return [] as Array<{
      id: number;
      userId: number;
      push: PushDeliverySummary;
    }>;
  }

  await ensureRestDayPushLogTable();

  const mexicoToday = getMexicoTodayKey();

  const [rows]: any = await pool.query(
    `SELECT
       d.id,
       d.user_id,
       d.fecha
     FROM descansos_guardias d
     INNER JOIN usuarios u ON u.id = d.user_id
     WHERE d.fecha = ?
       AND u.role IN ('guard', 'operativo')
       AND u.activo = 1
       AND COALESCE(u.eliminado, 0) = 0
     ORDER BY d.id ASC`,
    [mexicoToday],
  );

  const results: Array<{
    id: number;
    userId: number;
    push: PushDeliverySummary;
  }> = [];

  for (const row of rows || []) {
    const restDayId = Number(row.id);
    const userId = Number(row.user_id);
    const fechaKey = normalizeRestDateKey(row.fecha);

    if (!restDayId || !userId || !fechaKey) continue;

    const [claimResult]: any = await pool.query(
      `INSERT IGNORE INTO descanso_push_envios
        (descanso_id, user_id, fecha, tipo, estado)
       VALUES (?, ?, ?, 'today', 'procesando')`,
      [restDayId, userId, fechaKey],
    );

    if (Number(claimResult?.affectedRows || 0) !== 1) {
      continue;
    }

    try {
      /*
       * Revalidamos justo antes de enviar. Si administración movió o eliminó
       * el descanso entre la primera consulta y este punto, no mandamos un
       * aviso obsoleto.
       */
      const [stillValid]: any = await pool.query(
        `SELECT id
         FROM descansos_guardias
         WHERE id = ?
           AND user_id = ?
           AND fecha = ?
         LIMIT 1`,
        [restDayId, userId, mexicoToday],
      );

      if (!stillValid?.length) {
        await pool.query(
          `DELETE FROM descanso_push_envios
           WHERE descanso_id = ?
             AND tipo = 'today'
             AND fecha = ?`,
          [restDayId, fechaKey],
        );
        continue;
      }

      const push = await sendGuardRestDayPush({
        userId,
        fecha: fechaKey,
        kind: "today",
      });

      if (push.sent > 0) {
        await pool.query(
          `UPDATE descanso_push_envios
           SET estado = 'enviado',
               enviado_en = NOW()
           WHERE descanso_id = ?
             AND tipo = 'today'
             AND fecha = ?`,
          [restDayId, fechaKey],
        );
      } else {
        /*
         * Si aún no hay dispositivo activo o Firebase falló, liberamos la
         * marca para que el worker pueda reintentar más tarde ese mismo día.
         */
        await pool.query(
          `DELETE FROM descanso_push_envios
           WHERE descanso_id = ?
             AND tipo = 'today'
             AND fecha = ?`,
          [restDayId, fechaKey],
        );
      }

      results.push({
        id: restDayId,
        userId,
        push,
      });
    } catch (error) {
      await pool.query(
        `DELETE FROM descanso_push_envios
         WHERE descanso_id = ?
           AND tipo = 'today'
           AND fecha = ?`,
        [restDayId, fechaKey],
      ).catch(() => undefined);

      console.error(
        `[REST DAY TODAY PUSH ERROR ${restDayId}]`,
        error,
      );
    }
  }

  return results;
}

async function sendAnnouncementPushById(
  announcementId: number,
  options: { force?: boolean } = {},
): Promise<PushDeliverySummary> {
  const announcement = await getAnnouncementForPush(announcementId);

  if (!announcement) {
    return { attempted: 0, sent: 0, failed: 0, invalidTokens: 0, skipped: "not_found" };
  }

  if (!Number(announcement.publicado) || !Number(announcement.activo)) {
    return { attempted: 0, sent: 0, failed: 0, invalidTokens: 0, skipped: "not_published" };
  }

  const now = Date.now();
  const startsAt = new Date(announcement.fecha_inicio).getTime();
  const endsAt = announcement.fecha_fin
    ? new Date(announcement.fecha_fin).getTime()
    : null;

  if (Number.isFinite(startsAt) && startsAt > now) {
    return { attempted: 0, sent: 0, failed: 0, invalidTokens: 0, skipped: "scheduled" };
  }

  if (endsAt !== null && Number.isFinite(endsAt) && endsAt < now) {
    return { attempted: 0, sent: 0, failed: 0, invalidTokens: 0, skipped: "expired" };
  }

  if (announcement.push_enviado_en && !options.force) {
    return { attempted: 0, sent: 0, failed: 0, invalidTokens: 0, skipped: "already_sent" };
  }

  const tokens = await getAnnouncementPushTokens(announcement);

  if (!tokens.length) {
    return { attempted: 0, sent: 0, failed: 0, invalidTokens: 0, skipped: "no_devices" };
  }

  const messaging = resolveFirebaseMessaging();
  let sent = 0;
  let failed = 0;
  const invalidTokens: string[] = [];

  for (let start = 0; start < tokens.length; start += 500) {
    const batchTokens = tokens.slice(start, start + 500);

    const response = await messaging.sendEachForMulticast({
      tokens: batchTokens,
      notification: {
        title:
          announcement.prioridad === "urgente"
            ? `🚨 ${announcement.titulo}`
            : announcement.titulo,
        body: announcement.mensaje.slice(0, 220),
      },
      data: {
        screen: "announcements",
        comunicado_id: String(announcement.id),
        prioridad: announcement.prioridad,
      },
      android: {
        priority: announcement.prioridad === "normal" ? "normal" : "high",
        ttl: 7 * 24 * 60 * 60 * 1000,
        notification: {
          channelId: "jlbs_comunicados",
          sound: "default",
          tag: `comunicado-${announcement.id}`,
        },
      },
    });

    sent += response.successCount;
    failed += response.failureCount;

    response.responses.forEach((item: SendResponse, index: number) => {
      if (item.success) return;

      const code = String(item.error?.code || "");

      if (!INVALID_PUSH_TOKEN_CODES.has(code)) return;

      const invalidToken = batchTokens[index];

      if (invalidToken) {
        invalidTokens.push(invalidToken);
      }
    });
  }

  await disableInvalidPushTokens(invalidTokens);

  if (sent > 0) {
    await pool.query(
      `UPDATE comunicados
       SET push_enviado_en = NOW(), actualizado_en = NOW()
       WHERE id = ?`,
      [announcement.id],
    );
  }

  return {
    attempted: tokens.length,
    sent,
    failed,
    invalidTokens: invalidTokens.length,
  };
}

export async function sendPendingScheduledAnnouncementPushes() {
  const [rows]: any = await pool.query(
    `SELECT id
     FROM comunicados
     WHERE activo = 1
       AND publicado = 1
       AND push_enviado_en IS NULL
       AND fecha_inicio <= NOW()
       AND (fecha_fin IS NULL OR fecha_fin >= NOW())
     ORDER BY fecha_inicio ASC, id ASC
     LIMIT 50`,
  );

  const results: Array<{ id: number; push: PushDeliverySummary }> = [];

  for (const row of rows || []) {
    const id = Number(row.id);
    if (!id) continue;

    try {
      const push = await sendAnnouncementPushById(id);
      results.push({ id, push });
    } catch (error) {
      console.error(`[SCHEDULED ANNOUNCEMENT PUSH ERROR ${id}]`, error);
    }
  }

  return results;
}

router.post("/push/register", async (req: AuthRequest, res) => {
  const userId = Number(req.user?.id);
  const dispositivoId = String(req.body?.dispositivo_id || "").trim();
  const pushToken = String(req.body?.push_token || "").trim();
  const plataforma = String(req.body?.plataforma || "android").toLowerCase();

  if (!userId || !dispositivoId || !pushToken) {
    return res.status(400).json({
      success: false,
      error: "Faltan datos para registrar el dispositivo.",
    });
  }

  if (dispositivoId.length > 100 || pushToken.length > 512) {
    return res.status(400).json({
      success: false,
      error: "Los datos del dispositivo no son válidos.",
    });
  }

  if (!["android", "ios"].includes(plataforma)) {
    return res.status(400).json({
      success: false,
      error: "Plataforma no válida.",
    });
  }

  const [users]: any = await pool.query(
    `SELECT id, role, activo
     FROM usuarios
     WHERE id = ?
     LIMIT 1`,
    [userId],
  );

  const user = users?.[0];
  const pushAllowedRole =
    user?.role === "guard" ||
    user?.role === "supervisor" ||
    user?.role === "operativo";

  if (!user || !pushAllowedRole || Number(user.activo) !== 1) {
    return res.status(403).json({
      success: false,
      error:
        "Solo un guardia, supervisor u operativo activo puede registrar este dispositivo.",
    });
  }

  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // El mismo teléfono no debe seguir asociado a una sesión anterior.
    await connection.query(
      `UPDATE dispositivos_push
       SET activo = 0
       WHERE dispositivo_id = ?
         AND user_id <> ?`,
      [dispositivoId, userId],
    );

    // Un token FCM tampoco debe quedar activo para dos cuentas distintas.
    await connection.query(
      `UPDATE dispositivos_push
       SET activo = 0
       WHERE push_token = ?
         AND user_id <> ?`,
      [pushToken, userId],
    );

    await connection.query(
      `INSERT INTO dispositivos_push
        (user_id, dispositivo_id, push_token, plataforma, activo, ultima_conexion)
       VALUES (?, ?, ?, ?, 1, NOW())
       ON DUPLICATE KEY UPDATE
         push_token = VALUES(push_token),
         plataforma = VALUES(plataforma),
         activo = 1,
         ultima_conexion = NOW(),
         actualizado_en = CURRENT_TIMESTAMP`,
      [userId, dispositivoId, pushToken, plataforma],
    );

    await connection.commit();

    return res.json({
      success: true,
      message: "Dispositivo registrado para notificaciones.",
    });
  } catch (error) {
    await connection.rollback();
    console.error("[PUSH DEVICE REGISTER ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo registrar el dispositivo.",
    });
  } finally {
    connection.release();
  }
});

router.post("/push/deactivate", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);
    const dispositivoId = String(req.body?.dispositivo_id || "").trim();

    if (!userId || !dispositivoId) {
      return res.status(400).json({
        success: false,
        error: "Faltan datos del dispositivo.",
      });
    }

    await pool.query(
      `UPDATE dispositivos_push
       SET activo = 0, ultima_conexion = NOW()
       WHERE user_id = ?
         AND dispositivo_id = ?`,
      [userId, dispositivoId],
    );

    return res.json({ success: true });
  } catch (error) {
    console.error("[PUSH DEVICE DEACTIVATE ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo desactivar el dispositivo.",
    });
  }
});

router.get("/push/status", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);
    const [rows]: any = await pool.query(
      `SELECT id, dispositivo_id, plataforma, activo, ultima_conexion, actualizado_en
       FROM dispositivos_push
       WHERE user_id = ?
       ORDER BY actualizado_en DESC`,
      [userId],
    );

    return res.json({ success: true, items: rows || [] });
  } catch (error) {
    console.error("[PUSH DEVICE STATUS ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo consultar el estado push.",
    });
  }
});

router.get("/dashboard", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Sesión no válida.",
      });
    }

    const guard = await getGuardContext(userId);

    if (!guard) {
      return res.status(404).json({
        success: false,
        error: "No se encontró el usuario.",
      });
    }

    const [announcements, restDays] = await Promise.all([
      getVisibleAnnouncements(
        userId,
        guard.servicio_id == null ? null : Number(guard.servicio_id),
      ),
      getUpcomingRestDays(userId),
    ]);

    return res.json({
      success: true,
      guard,
      announcements,
      unread_count: announcements.filter(
        (item: any) => Number(item.leido) !== 1,
      ).length,
      rest_days: restDays,
      server_now: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[GUARD OPERATIONS DASHBOARD ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo cargar la información operativa.",
    });
  }
});

router.get("/announcements", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);
    const guard = await getGuardContext(userId);

    if (!guard) {
      return res.status(404).json({
        success: false,
        error: "No se encontró el usuario.",
      });
    }

    const items = await getVisibleAnnouncements(
      userId,
      guard.servicio_id == null ? null : Number(guard.servicio_id),
    );

    return res.json({
      success: true,
      items,
      unread_count: items.filter((item: any) => Number(item.leido) !== 1)
        .length,
    });
  } catch (error) {
    console.error("[GUARD ANNOUNCEMENTS ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudieron cargar los comunicados.",
    });
  }
});

router.post(
  "/announcements/:id/read",
  async (req: AuthRequest, res) => {
    try {
      const userId = Number(req.user?.id);
      const comunicadoId = Number(req.params.id);

      if (!userId || !comunicadoId) {
        return res.status(400).json({
          success: false,
          error: "Datos incompletos.",
        });
      }

      const guard = await getGuardContext(userId);

      const [visible]: any = await pool.query(
        `SELECT c.id
         FROM comunicados c
         WHERE c.id = ?
           AND c.activo = 1
           AND c.publicado = 1
           AND c.fecha_inicio <= NOW()
           AND (c.fecha_fin IS NULL OR c.fecha_fin >= NOW())
           AND (
             c.destino_tipo = 'todos'
             OR (c.destino_tipo = 'guardia' AND c.user_id = ?)
             OR (c.destino_tipo = 'servicio' AND c.servicio_id = ?)
           )
         LIMIT 1`,
        [comunicadoId, userId, guard?.servicio_id || null],
      );

      if (!visible?.length) {
        return res.status(404).json({
          success: false,
          error: "El comunicado no está disponible.",
        });
      }

      await pool.query(
        `INSERT INTO comunicado_lecturas
          (comunicado_id, user_id, leido_en)
         VALUES (?, ?, NOW())
         ON DUPLICATE KEY UPDATE leido_en = VALUES(leido_en)`,
        [comunicadoId, userId],
      );

      return res.json({ success: true });
    } catch (error) {
      console.error("[MARK ANNOUNCEMENT READ ERROR]", error);
      return res.status(500).json({
        success: false,
        error: "No se pudo marcar el comunicado como leído.",
      });
    }
  },
);

router.get("/rest-days", async (req: AuthRequest, res) => {
  try {
    const userId = Number(req.user?.id);
    const days = Number(req.query.days || 120);
    const items = await getUpcomingRestDays(userId, days);

    return res.json({
      success: true,
      items,
      next_rest_day: items[0] || null,
    });
  } catch (error) {
    console.error("[GUARD REST DAYS ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudieron cargar los días de descanso.",
    });
  }
});

router.use("/admin", requireRole("admin"));

router.get("/admin/announcements", async (_req, res) => {
  try {
    const [rows]: any = await pool.query(
      `SELECT
         c.id,
         c.titulo,
         c.mensaje,
         c.prioridad,
         c.destino_tipo,
         c.servicio_id,
         c.user_id,
         c.publicado,
         c.activo,
         c.fecha_inicio,
         c.fecha_fin,
         c.creado_en,
         c.actualizado_en,
         s.nombre AS servicio_nombre,
         u.nombre AS guardia_nombre,
         u.numero_empleado,
         creador.nombre AS creado_por_nombre,
         COUNT(cl.user_id) AS lecturas
       FROM comunicados c
       LEFT JOIN servicios s ON s.id = c.servicio_id
       LEFT JOIN usuarios u ON u.id = c.user_id
       LEFT JOIN usuarios creador ON creador.id = c.creado_por
       LEFT JOIN comunicado_lecturas cl ON cl.comunicado_id = c.id
       GROUP BY c.id
       ORDER BY c.creado_en DESC, c.id DESC`,
    );

    return res.json({ success: true, items: rows || [] });
  } catch (error) {
    console.error("[ADMIN ANNOUNCEMENTS LIST ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudieron cargar los comunicados.",
    });
  }
});

router.post("/admin/announcements", async (req: AuthRequest, res) => {
  try {
    const {
      titulo,
      mensaje,
      prioridad = "normal",
      destino_tipo = "todos",
      servicio_id,
      user_id,
      publicado = 1,
      activo = 1,
      fecha_inicio,
      fecha_fin,
    } = req.body || {};

    const tituloLimpio = String(titulo || "").trim();
    const mensajeLimpio = String(mensaje || "").trim();
    const prioridadNormalizada = String(prioridad) as Prioridad;
    const destinoNormalizado = String(destino_tipo) as DestinoTipo;

    if (!tituloLimpio || !mensajeLimpio) {
      return res.status(400).json({
        success: false,
        error: "El título y el mensaje son obligatorios.",
      });
    }

    if (!["normal", "importante", "urgente"].includes(prioridadNormalizada)) {
      return res.status(400).json({
        success: false,
        error: "Prioridad no válida.",
      });
    }

    if (!["todos", "servicio", "guardia"].includes(destinoNormalizado)) {
      return res.status(400).json({
        success: false,
        error: "Destino no válido.",
      });
    }

    const servicioId =
      destinoNormalizado === "servicio" ? Number(servicio_id) || null : null;
    const userId =
      destinoNormalizado === "guardia" ? Number(user_id) || null : null;

    if (destinoNormalizado === "servicio" && !servicioId) {
      return res.status(400).json({
        success: false,
        error: "Selecciona el servicio destinatario.",
      });
    }

    if (destinoNormalizado === "guardia" && !userId) {
      return res.status(400).json({
        success: false,
        error: "Selecciona el guardia destinatario.",
      });
    }

    const fechaInicio = normalizeDateTime(fecha_inicio) || new Date();
    const fechaFin = normalizeDateTime(fecha_fin);

    const [result]: any = await pool.query(
      `INSERT INTO comunicados
        (titulo, mensaje, prioridad, destino_tipo, servicio_id, user_id,
         publicado, activo, fecha_inicio, fecha_fin, creado_por,
         creado_en, actualizado_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        tituloLimpio,
        mensajeLimpio,
        prioridadNormalizada,
        destinoNormalizado,
        servicioId,
        userId,
        Number(publicado) ? 1 : 0,
        Number(activo) ? 1 : 0,
        fechaInicio,
        fechaFin,
        req.user?.id || null,
      ],
    );

    let push: PushDeliverySummary | null = null;

    try {
      push = await sendAnnouncementPushById(Number(result.insertId));
    } catch (pushError) {
      console.error("[ANNOUNCEMENT PUSH SEND ERROR]", pushError);
      push = { attempted: 0, sent: 0, failed: 1, invalidTokens: 0 };
    }

    return res.status(201).json({
      success: true,
      id: result.insertId,
      push,
      message: buildPushResponseMessage(
        "Comunicado creado correctamente.",
        push,
      ),
    });
  } catch (error) {
    console.error("[ADMIN CREATE ANNOUNCEMENT ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo crear el comunicado.",
    });
  }
});

router.put("/admin/announcements/:id", async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    const {
      titulo,
      mensaje,
      prioridad = "normal",
      destino_tipo = "todos",
      servicio_id,
      user_id,
      publicado = 1,
      activo = 1,
      fecha_inicio,
      fecha_fin,
    } = req.body || {};

    const tituloLimpio = String(titulo || "").trim();
    const mensajeLimpio = String(mensaje || "").trim();
    const destinoNormalizado = String(destino_tipo) as DestinoTipo;

    if (!id || !tituloLimpio || !mensajeLimpio) {
      return res.status(400).json({
        success: false,
        error: "Datos incompletos.",
      });
    }

    const servicioId =
      destinoNormalizado === "servicio" ? Number(servicio_id) || null : null;
    const userId =
      destinoNormalizado === "guardia" ? Number(user_id) || null : null;

    await pool.query(
      `UPDATE comunicados
       SET titulo = ?,
           mensaje = ?,
           prioridad = ?,
           destino_tipo = ?,
           servicio_id = ?,
           user_id = ?,
           publicado = ?,
           activo = ?,
           fecha_inicio = ?,
           fecha_fin = ?,
           actualizado_en = NOW()
       WHERE id = ?`,
      [
        tituloLimpio,
        mensajeLimpio,
        prioridad,
        destinoNormalizado,
        servicioId,
        userId,
        Number(publicado) ? 1 : 0,
        Number(activo) ? 1 : 0,
        normalizeDateTime(fecha_inicio) || new Date(),
        normalizeDateTime(fecha_fin),
        id,
      ],
    );

    let push: PushDeliverySummary | null = null;

    try {
      push = await sendAnnouncementPushById(id);
    } catch (pushError) {
      console.error("[ANNOUNCEMENT UPDATE PUSH ERROR]", pushError);
      push = { attempted: 0, sent: 0, failed: 1, invalidTokens: 0 };
    }

    return res.json({
      success: true,
      push,
      message: buildPushResponseMessage(
        "Comunicado actualizado correctamente.",
        push,
      ),
    });
  } catch (error) {
    console.error("[ADMIN UPDATE ANNOUNCEMENT ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo actualizar el comunicado.",
    });
  }
});

router.patch(
  "/admin/announcements/:id/status",
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      const { activo, publicado } = req.body || {};
      const fields: string[] = [];
      const params: any[] = [];

      if (typeof activo !== "undefined") {
        fields.push("activo = ?");
        params.push(Number(activo) ? 1 : 0);
      }

      if (typeof publicado !== "undefined") {
        fields.push("publicado = ?");
        params.push(Number(publicado) ? 1 : 0);
      }

      if (!id || !fields.length) {
        return res.status(400).json({
          success: false,
          error: "No hay cambios para aplicar.",
        });
      }

      params.push(id);

      await pool.query(
        `UPDATE comunicados
         SET ${fields.join(", ")}, actualizado_en = NOW()
         WHERE id = ?`,
        params,
      );

      let push: PushDeliverySummary | null = null;

      try {
        push = await sendAnnouncementPushById(id);
      } catch (pushError) {
        console.error("[ANNOUNCEMENT STATUS PUSH ERROR]", pushError);
      }

      return res.json({ success: true, push });
    } catch (error) {
      console.error("[ADMIN ANNOUNCEMENT STATUS ERROR]", error);
      return res.status(500).json({
        success: false,
        error: "No se pudo cambiar el estado.",
      });
    }
  },
);

router.post(
  "/admin/announcements/:id/push",
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!id) {
        return res.status(400).json({
          success: false,
          error: "Identificador no válido.",
        });
      }

      const push = await sendAnnouncementPushById(id, {
        force: Boolean(req.body?.force),
      });

      return res.json({
        success: true,
        push,
        message: buildPushResponseMessage(
          "Proceso de notificación finalizado.",
          push,
        ),
      });
    } catch (error) {
      console.error("[ADMIN MANUAL ANNOUNCEMENT PUSH ERROR]", error);
      return res.status(500).json({
        success: false,
        error: "No se pudo enviar la notificación push.",
      });
    }
  },
);

router.delete("/admin/announcements/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);

    if (!id) {
      return res.status(400).json({
        success: false,
        error: "Identificador no válido.",
      });
    }

    await pool.query("DELETE FROM comunicados WHERE id = ?", [id]);
    return res.json({ success: true });
  } catch (error) {
    console.error("[ADMIN DELETE ANNOUNCEMENT ERROR]", error);
    return res.status(500).json({
      success: false,
      error: "No se pudo eliminar el comunicado.",
    });
  }
});

export default router;