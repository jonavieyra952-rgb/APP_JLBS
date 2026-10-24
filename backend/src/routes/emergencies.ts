import { Router } from "express";
import type { Server } from "socket.io";

import { pool } from "../db";
import {
  AuthRequest,
  requireAuth,
  requireRole,
} from "../middleware/authMiddleware";

import {
  sendGuardEmergencyNotification,
  sendGuardEmergencyStatusNotification,
} from "../mailer";

type EmergencyType =
  | "medica"
  | "incendio"
  | "seguridad"
  | "accidente"
  | "otra";

type EmergencyStatus =
  | "activa"
  | "en_camino"
  | "en_atencion"
  | "cerrada";

const EMERGENCY_TYPES = new Set<EmergencyType>([
  "medica",
  "incendio",
  "seguridad",
  "accidente",
  "otra",
]);

const EMERGENCY_STATUSES = new Set<EmergencyStatus>([
  "activa",
  "en_camino",
  "en_atencion",
  "cerrada",
]);

const EMERGENCY_STATUS_LABELS: Record<EmergencyStatus, string> = {
  activa: "Activa",
  en_camino: "Personal en camino",
  en_atencion: "En atención",
  cerrada: "Atendida",
};

function normalizeText(
  value: unknown,
  maxLength = 5000,
): string {
  return String(value ?? "")
    .trim()
    .slice(0, maxLength);
}

function normalizeNullableNumber(
  value: unknown,
): number | null {
  if (
    value === null ||
    typeof value === "undefined" ||
    value === ""
  ) {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : null;
}

function isValidLatitude(value: number | null) {
  return (
    value !== null &&
    value >= -90 &&
    value <= 90
  );
}

function isValidLongitude(value: number | null) {
  return (
    value !== null &&
    value >= -180 &&
    value <= 180
  );
}

function isValidDate(value: unknown) {
  return /^\d{4}-\d{2}-\d{2}$/.test(
    String(value || ""),
  );
}

async function getGuardEmergencyContext(
  userId: number,
) {
  const [rows]: any = await pool.query(
    `
    SELECT
      u.id,
      u.nombre,
      u.numero_empleado,
      u.email,
      u.servicio_id,

      s.nombre AS servicio_asignado,
      ct.nombre AS jornada_asignada,

      entrada.lugar_trabajo AS servicio_activo,
      entrada.jornada AS jornada_activa,
      entrada.hora AS hora_entrada

    FROM usuarios u

    LEFT JOIN servicios s
      ON s.id = u.servicio_id

    LEFT JOIN catalogo_turnos ct
      ON ct.id = u.turno_id

    LEFT JOIN fichajes entrada
      ON entrada.id = (
        SELECT fi.id
        FROM fichajes fi

        WHERE fi.user_id = u.id
          AND fi.tipo = 'IN'

          AND NOT EXISTS (
            SELECT 1
            FROM fichajes fo

            WHERE fo.user_id = fi.user_id
              AND fo.tipo = 'OUT'
              AND fo.hora > fi.hora
          )

        ORDER BY fi.hora DESC, fi.id DESC
        LIMIT 1
      )

    WHERE u.id = ?
      AND u.activo = 1
      AND u.role = 'guard'

    LIMIT 1
    `,
    [userId],
  );

  return rows?.[0] || null;
}

async function getEmergencyById(
  emergencyId: number,
) {
  const [rows]: any = await pool.query(
    `
    SELECT
      e.id,
      e.client_uuid,
      e.user_id,

      u.numero_empleado,
      u.nombre AS guardia_nombre,
      u.email AS guardia_email,

      e.servicio_id,
      e.servicio,
      e.jornada,

      e.tipo,
      e.descripcion,

      e.lat,
      e.lng,
      e.precision_metros,

      e.estado,

      e.atendida_por,
      administrador.nombre AS atendida_por_nombre,

      e.gestion_iniciada_en,
      e.atendida_en,
      e.cerrada_en,
      e.ultima_nota,
      e.actualizado_por,
      actualizador.nombre AS actualizado_por_nombre,

      e.eliminada,
      e.eliminada_por,
      eliminador.nombre AS eliminada_por_nombre,
      e.eliminada_en,

      e.creado_en,
      e.actualizado_en

    FROM emergencias_guardias e

    INNER JOIN usuarios u
      ON u.id = e.user_id

    LEFT JOIN usuarios administrador
      ON administrador.id = e.atendida_por

    LEFT JOIN usuarios actualizador
      ON actualizador.id = e.actualizado_por

    LEFT JOIN usuarios eliminador
      ON eliminador.id = e.eliminada_por

    WHERE e.id = ?

    LIMIT 1
    `,
    [emergencyId],
  );

  return rows?.[0] || null;
}

async function getEmergencyByUuid(
  clientUuid: string,
  userId: number,
) {
  const [rows]: any = await pool.query(
    `
    SELECT id
    FROM emergencias_guardias

    WHERE client_uuid = ?
      AND user_id = ?

    LIMIT 1
    `,
    [clientUuid, userId],
  );

  const emergencyId = Number(rows?.[0]?.id);

  if (!emergencyId) {
    return null;
  }

  return getEmergencyById(emergencyId);
}

export default function createEmergencyRoutes(
  io: Server,
) {
  const router = Router();

  router.use(requireAuth);

  /*
   * =====================================================
   * GUARDIA: REGISTRAR EMERGENCIA
   * POST /api/emergencies
   * =====================================================
   */
  router.post(
    "/",
    requireRole("guard"),
    async (req: AuthRequest, res) => {
      try {
        const userId = Number(req.user?.id);

        if (!userId) {
          return res.status(401).json({
            success: false,
            error: "La sesión del guardia no es válida.",
          });
        }

        const clientUuid = normalizeText(
          req.body?.client_uuid,
          80,
        );

        const emergencyType = normalizeText(
          req.body?.tipo,
          30,
        ).toLowerCase() as EmergencyType;

        const description =
          normalizeText(
            req.body?.descripcion,
            5000,
          ) || null;

        const latitude =
          normalizeNullableNumber(req.body?.lat);

        const longitude =
          normalizeNullableNumber(req.body?.lng);

        const accuracy =
          normalizeNullableNumber(
            req.body?.precision_metros,
          );

        if (!clientUuid) {
          return res.status(400).json({
            success: false,
            error:
              "No se recibió el identificador de la emergencia.",
          });
        }

        if (!EMERGENCY_TYPES.has(emergencyType)) {
          return res.status(400).json({
            success: false,
            error:
              "Selecciona un tipo de emergencia válido.",
          });
        }

        if (
          !isValidLatitude(latitude) ||
          !isValidLongitude(longitude)
        ) {
          return res.status(400).json({
            success: false,
            error:
              "No se pudo validar la ubicación de la emergencia.",
          });
        }

        /*
         * Comprobamos si el dispositivo ya mandó
         * esta misma emergencia anteriormente.
         */
        const existingEmergency =
          await getEmergencyByUuid(
            clientUuid,
            userId,
          );

        if (existingEmergency) {
          return res.json({
            success: true,
            duplicated: true,
            message:
              "La emergencia ya estaba registrada.",
            emergency: existingEmergency,
          });
        }

        const guard =
          await getGuardEmergencyContext(userId);

        if (!guard) {
          return res.status(404).json({
            success: false,
            error:
              "No se encontró un guardia activo para registrar la emergencia.",
          });
        }

        const bodyService =
          normalizeText(req.body?.servicio, 150) ||
          null;

        const bodyShift =
          normalizeText(req.body?.jornada, 50) ||
          null;

        /*
         * Primero usamos los datos del turno activo.
         * En segundo lugar, los enviados por la app.
         * Finalmente, los datos asignados al usuario.
         */
        const service =
          guard.servicio_activo ||
          bodyService ||
          guard.servicio_asignado ||
          null;

        const shift =
          guard.jornada_activa ||
          bodyShift ||
          guard.jornada_asignada ||
          null;

        const serviceId =
          guard.servicio_id === null ||
          typeof guard.servicio_id === "undefined"
            ? null
            : Number(guard.servicio_id);

        let result: any;

        try {
          [result] = await pool.query(
            `
            INSERT INTO emergencias_guardias (
              client_uuid,
              user_id,
              servicio_id,
              servicio,
              jornada,
              tipo,
              descripcion,
              lat,
              lng,
              precision_metros,
              estado
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'activa')
            `,
            [
              clientUuid,
              userId,
              serviceId,
              service,
              shift,
              emergencyType,
              description,
              latitude,
              longitude,
              accuracy,
            ],
          );
        } catch (error: any) {
          /*
           * Puede ocurrir si la misma petición
           * llegó dos veces casi simultáneamente.
           */
          if (error?.code === "ER_DUP_ENTRY") {
            const duplicatedEmergency =
              await getEmergencyByUuid(
                clientUuid,
                userId,
              );

            if (duplicatedEmergency) {
              return res.json({
                success: true,
                duplicated: true,
                message:
                  "La emergencia ya estaba registrada.",
                emergency: duplicatedEmergency,
              });
            }
          }

          throw error;
        }

        const emergencyId = Number(
          result.insertId,
        );

        const emergency =
          await getEmergencyById(emergencyId);

        /*
         * Historial y aviso de campana. Son secundarios: si una de estas
         * escrituras falla, la emergencia principal ya quedó registrada.
         */
        try {
          await pool.query(
            `INSERT INTO emergencia_estados_historial (
               emergencia_id,
               estado_anterior,
               estado_nuevo,
               nota,
               cambiado_por
             ) VALUES (?, NULL, 'activa', NULL, NULL)`,
            [emergencyId],
          );
        } catch (historyError) {
          console.error(
            "[EMERGENCY INITIAL HISTORY ERROR]",
            historyError,
          );
        }

        try {
          const typeLabel =
            emergencyType === "medica"
              ? "médica"
              : emergencyType === "otra"
                ? "otra"
                : emergencyType;

          await pool.query(
            `INSERT INTO notificaciones (
               tipo,
               mensaje,
               referencia_id,
               leida,
               vista
             ) VALUES (?, ?, ?, 0, 0)`,
            [
              "emergencia_nueva",
              `${guard.nombre || "Guardia"} reportó una emergencia ${typeLabel}${
                service ? ` en ${service}` : ""
              }.`,
              emergencyId,
            ],
          );
        } catch (notificationError) {
          console.error(
            "[EMERGENCY NEW NOTIFICATION ERROR]",
            notificationError,
          );
        }

        /*
         * Aviso en tiempo real para el panel.
         */
        io.emit("emergency:new", {
          emergency,
        });

        /*
         * El correo no bloquea la respuesta.
         * La emergencia permanece registrada aunque
         * el servidor de correo falle temporalmente.
         */
        void sendGuardEmergencyNotification({
          emergencyId,
          nombre: guard.nombre || "Guardia",
          numeroEmpleado:
            guard.numero_empleado || "Sin número",
          correo: guard.email || "",
          servicio:
            service || "Servicio no identificado",
          jornada:
            shift || "Jornada no identificada",
          tipo: emergencyType,
          descripcion:
            description || "Sin descripción adicional",
          lat: Number(latitude),
          lng: Number(longitude),
          precisionMetros: accuracy,
          fechaHora: new Date().toLocaleString(
            "es-MX",
            {
              dateStyle: "full",
              timeStyle: "medium",
            },
          ),
        }).catch((error) => {
          console.error(
            "[EMERGENCY EMAIL ERROR]",
            error,
          );
        });

        return res.status(201).json({
          success: true,
          duplicated: false,
          message:
            "La emergencia fue registrada y enviada al panel administrativo.",
          emergency,
        });
      } catch (error) {
        console.error(
          "[CREATE GUARD EMERGENCY ERROR]",
          error,
        );

        return res.status(500).json({
          success: false,
          error:
            "No se pudo registrar la emergencia. Comunícate directamente con administración.",
        });
      }
    },
  );

  /*
   * =====================================================
   * GUARDIA: CONSULTAR SUS ÚLTIMAS EMERGENCIAS
   * GET /api/emergencies/mine
   * =====================================================
   */
  router.get(
    "/mine",
    requireRole("guard"),
    async (req: AuthRequest, res) => {
      try {
        const userId = Number(req.user?.id);

        const requestedLimit = Number(
          req.query.limit || 10,
        );

        const limit = Math.min(
          50,
          Math.max(
            1,
            Number.isFinite(requestedLimit)
              ? requestedLimit
              : 10,
          ),
        );

        const [rows]: any = await pool.query(
          `
          SELECT
            id,
            servicio,
            jornada,
            tipo,
            descripcion,
            lat,
            lng,
            precision_metros,
            estado,
            gestion_iniciada_en,
            atendida_en,
            cerrada_en,
            ultima_nota,
            creado_en,
            actualizado_en

          FROM emergencias_guardias

          WHERE user_id = ?
            AND COALESCE(eliminada, 0) = 0

          ORDER BY creado_en DESC, id DESC

          LIMIT ?
          `,
          [userId, limit],
        );

        return res.json({
          success: true,
          items: rows || [],
        });
      } catch (error) {
        console.error(
          "[GET GUARD EMERGENCIES ERROR]",
          error,
        );

        return res.status(500).json({
          success: false,
          error:
            "No se pudieron consultar las emergencias.",
        });
      }
    },
  );

  /*
   * A partir de esta línea solamente pueden
   * continuar usuarios administradores.
   */
  router.use("/admin", requireRole("admin"));

  /*
   * =====================================================
   * ADMIN: LISTADO DE EMERGENCIAS
   * GET /api/emergencies/admin
   * =====================================================
   */
  router.get(
    "/admin",
    async (req: AuthRequest, res) => {
      try {
        const requestedStatus = normalizeText(
          req.query.estado,
          30,
        ).toLowerCase();

        const requestedType = normalizeText(
          req.query.tipo,
          30,
        ).toLowerCase();

        const fromDate = normalizeText(
          req.query.desde,
          10,
        );

        const toDate = normalizeText(
          req.query.hasta,
          10,
        );

        const requestedLimit = Number(
          req.query.limit || 200,
        );

        const limit = Math.min(
          500,
          Math.max(
            1,
            Number.isFinite(requestedLimit)
              ? requestedLimit
              : 200,
          ),
        );

        const conditions: string[] = [
          "COALESCE(e.eliminada, 0) = 0",
        ];
        const params: Array<
          string | number
        > = [];

        if (
          requestedStatus &&
          EMERGENCY_STATUSES.has(
            requestedStatus as EmergencyStatus,
          )
        ) {
          conditions.push("e.estado = ?");
          params.push(requestedStatus);
        }

        if (
          requestedType &&
          EMERGENCY_TYPES.has(
            requestedType as EmergencyType,
          )
        ) {
          conditions.push("e.tipo = ?");
          params.push(requestedType);
        }

        if (isValidDate(fromDate)) {
          conditions.push(
            "DATE(e.creado_en) >= ?",
          );
          params.push(fromDate);
        }

        if (isValidDate(toDate)) {
          conditions.push(
            "DATE(e.creado_en) <= ?",
          );
          params.push(toDate);
        }

        const whereClause = conditions.length
          ? `WHERE ${conditions.join(" AND ")}`
          : "";

        params.push(limit);

        const [rows]: any = await pool.query(
          `
          SELECT
            e.id,
            e.client_uuid,
            e.user_id,

            u.numero_empleado,
            u.nombre AS guardia_nombre,
            u.email AS guardia_email,

            e.servicio_id,
            e.servicio,
            e.jornada,

            e.tipo,
            e.descripcion,

            e.lat,
            e.lng,
            e.precision_metros,

            e.estado,

            e.atendida_por,
            administrador.nombre
              AS atendida_por_nombre,

            e.gestion_iniciada_en,
            e.atendida_en,
            e.cerrada_en,
            e.ultima_nota,
            e.actualizado_por,
            actualizador.nombre
              AS actualizado_por_nombre,
            e.creado_en,
            e.actualizado_en

          FROM emergencias_guardias e

          INNER JOIN usuarios u
            ON u.id = e.user_id

          LEFT JOIN usuarios administrador
            ON administrador.id =
              e.atendida_por

          LEFT JOIN usuarios actualizador
            ON actualizador.id =
              e.actualizado_por

          ${whereClause}

          ORDER BY
            FIELD(
              e.estado,
              'activa',
              'en_camino',
              'en_atencion',
              'cerrada'
            ),
            e.creado_en DESC,
            e.id DESC

          LIMIT ?
          `,
          params,
        );

        return res.json({
          success: true,
          items: rows || [],
        });
      } catch (error) {
        console.error(
          "[GET ADMIN EMERGENCIES ERROR]",
          error,
        );

        return res.status(500).json({
          success: false,
          error:
            "No se pudieron cargar las emergencias.",
        });
      }
    },
  );

  /*
   * =====================================================
   * ADMIN: DETALLE DE EMERGENCIA
   * GET /api/emergencies/admin/:id
   * =====================================================
   */
  router.get(
    "/admin/:id",
    async (req: AuthRequest, res) => {
      try {
        const emergencyId = Number(
          req.params.id,
        );

        if (!emergencyId) {
          return res.status(400).json({
            success: false,
            error:
              "Identificador de emergencia inválido.",
          });
        }

        const emergency =
          await getEmergencyById(emergencyId);

        if (!emergency || Number(emergency.eliminada) === 1) {
          return res.status(404).json({
            success: false,
            error:
              "No se encontró la emergencia.",
          });
        }

        return res.json({
          success: true,
          emergency,
        });
      } catch (error) {
        console.error(
          "[GET EMERGENCY DETAIL ERROR]",
          error,
        );

        return res.status(500).json({
          success: false,
          error:
            "No se pudo consultar la emergencia.",
        });
      }
    },
  );

  /*
   * =====================================================
   * ADMIN: CAMBIAR ESTADO
   * PATCH /api/emergencies/admin/:id/status
   * =====================================================
   */
  router.patch(
    "/admin/:id/status",
    async (req: AuthRequest, res) => {
      try {
        const emergencyId = Number(
          req.params.id,
        );

        const adminId = Number(
          req.user?.id,
        );

        const status = normalizeText(
          req.body?.estado,
          30,
        ).toLowerCase() as EmergencyStatus;

        if (!emergencyId) {
          return res.status(400).json({
            success: false,
            error:
              "Identificador de emergencia inválido.",
          });
        }

        if (!EMERGENCY_STATUSES.has(status)) {
          return res.status(400).json({
            success: false,
            error:
              "Selecciona un estado válido.",
          });
        }

        if (!adminId) {
          return res.status(401).json({
            success: false,
            error: "La sesión del administrador no es válida.",
          });
        }

        const note =
          normalizeText(req.body?.nota, 1000) ||
          null;

        const currentEmergency =
          await getEmergencyById(emergencyId);

        if (!currentEmergency) {
          return res.status(404).json({
            success: false,
            error:
              "No se encontró la emergencia.",
          });
        }

        if (Number(currentEmergency.eliminada) === 1) {
          return res.status(409).json({
            success: false,
            error:
              "Esta emergencia fue eliminada del historial y ya no puede modificarse.",
          });
        }

        const previousStatus = String(
          currentEmergency.estado || "activa",
        ) as EmergencyStatus;

        if (previousStatus === status) {
          return res.json({
            success: true,
            message: `La emergencia ya se encuentra en estado "${EMERGENCY_STATUS_LABELS[status]}".`,
            emergency: currentEmergency,
          });
        }

        const connection = await pool.getConnection();

        try {
          await connection.beginTransaction();

          if (status === "activa") {
            await connection.query(
              `
              UPDATE emergencias_guardias
              SET
                estado = 'activa',
                atendida_por = NULL,
                gestion_iniciada_en = NULL,
                atendida_en = NULL,
                cerrada_en = NULL,
                ultima_nota = ?,
                actualizado_por = ?,
                actualizado_en = NOW()
              WHERE id = ?
              `,
              [note, adminId, emergencyId],
            );
          }

          if (status === "en_camino") {
            await connection.query(
              `
              UPDATE emergencias_guardias
              SET
                estado = 'en_camino',
                atendida_por = COALESCE(atendida_por, ?),
                gestion_iniciada_en = COALESCE(gestion_iniciada_en, NOW()),
                cerrada_en = NULL,
                ultima_nota = ?,
                actualizado_por = ?,
                actualizado_en = NOW()
              WHERE id = ?
              `,
              [adminId, note, adminId, emergencyId],
            );
          }

          if (status === "en_atencion") {
            await connection.query(
              `
              UPDATE emergencias_guardias
              SET
                estado = 'en_atencion',
                atendida_por = COALESCE(atendida_por, ?),
                gestion_iniciada_en = COALESCE(gestion_iniciada_en, NOW()),
                atendida_en = COALESCE(atendida_en, NOW()),
                cerrada_en = NULL,
                ultima_nota = ?,
                actualizado_por = ?,
                actualizado_en = NOW()
              WHERE id = ?
              `,
              [adminId, note, adminId, emergencyId],
            );
          }

          if (status === "cerrada") {
            await connection.query(
              `
              UPDATE emergencias_guardias
              SET
                estado = 'cerrada',
                atendida_por = COALESCE(atendida_por, ?),
                gestion_iniciada_en = COALESCE(gestion_iniciada_en, NOW()),
                atendida_en = COALESCE(atendida_en, NOW()),
                cerrada_en = NOW(),
                ultima_nota = ?,
                actualizado_por = ?,
                actualizado_en = NOW()
              WHERE id = ?
              `,
              [adminId, note, adminId, emergencyId],
            );
          }

          await connection.query(
            `INSERT INTO emergencia_estados_historial (
               emergencia_id,
               estado_anterior,
               estado_nuevo,
               nota,
               cambiado_por
             ) VALUES (?, ?, ?, ?, ?)`,
            [
              emergencyId,
              previousStatus,
              status,
              note,
              adminId,
            ],
          );

          await connection.commit();
        } catch (transactionError) {
          await connection.rollback();
          throw transactionError;
        } finally {
          connection.release();
        }

        const updatedEmergency =
          await getEmergencyById(emergencyId);

        if (!updatedEmergency) {
          throw new Error(
            "La emergencia se actualizó, pero no pudo recuperarse su detalle.",
          );
        }

        const statusMessage =
          status === "en_camino"
            ? "Administración atendió la emergencia y marcó personal en camino."
            : status === "en_atencion"
              ? "La atención de la emergencia fue iniciada."
              : status === "cerrada"
                ? "La emergencia fue marcada como atendida."
                : "La emergencia fue reabierta.";

        try {
          await pool.query(
            `INSERT INTO notificaciones (
               tipo,
               mensaje,
               referencia_id,
               leida,
               vista
             ) VALUES (?, ?, ?, 0, 0)`,
            [
              "emergencia_estado",
              `Emergencia #${emergencyId}: ${statusMessage}${
                note ? ` Nota: ${note}` : ""
              }`,
              emergencyId,
            ],
          );
        } catch (notificationError) {
          console.error(
            "[EMERGENCY STATUS NOTIFICATION ERROR]",
            notificationError,
          );
        }

        io.emit("emergency:updated", {
          emergency: updatedEmergency,
        });

        void sendGuardEmergencyStatusNotification({
          emergencyId,
          to: String(updatedEmergency.guardia_email || ""),
          guardiaNombre: String(
            updatedEmergency.guardia_nombre || "Guardia",
          ),
          numeroEmpleado: String(
            updatedEmergency.numero_empleado || "Sin número",
          ),
          servicio: String(
            updatedEmergency.servicio || "Servicio no identificado",
          ),
          tipo: String(updatedEmergency.tipo || "otra"),
          estado: status,
          actualizadoPor: String(
            updatedEmergency.actualizado_por_nombre ||
              updatedEmergency.atendida_por_nombre ||
              "Administración JLBS",
          ),
          nota: note,
          fechaHora: new Intl.DateTimeFormat("es-MX", {
            dateStyle: "full",
            timeStyle: "medium",
            timeZone: "America/Mexico_City",
          }).format(new Date()),
        }).catch((mailError) => {
          console.error(
            "[EMERGENCY STATUS EMAIL ERROR]",
            mailError,
          );
        });

        return res.json({
          success: true,
          message: statusMessage,
          emergency: updatedEmergency,
        });
      } catch (error) {
        console.error(
          "[UPDATE EMERGENCY STATUS ERROR]",
          error,
        );

        return res.status(500).json({
          success: false,
          error:
            "No se pudo actualizar la emergencia.",
        });
      }
    },
  );

  /*
   * =====================================================
   * ADMIN: ELIMINAR DEL HISTORIAL (ELIMINACIÓN LÓGICA)
   * DELETE /api/emergencies/admin/:id
   *
   * No borra físicamente el registro. Conserva la
   * emergencia para auditoría, pero deja de aparecer
   * en los listados normales del panel y de la app.
   * Solo una emergencia atendida/cerrada puede eliminarse.
   * =====================================================
   */
  router.delete(
    "/admin/:id",
    async (req: AuthRequest, res) => {
      try {
        const emergencyId = Number(req.params.id);
        const adminId = Number(req.user?.id);

        if (!emergencyId || !adminId) {
          return res.status(400).json({
            success: false,
            error: "Identificador de emergencia inválido.",
          });
        }

        const currentEmergency =
          await getEmergencyById(emergencyId);

        if (!currentEmergency || Number(currentEmergency.eliminada) === 1) {
          return res.status(404).json({
            success: false,
            error: "No se encontró la emergencia.",
          });
        }

        if (String(currentEmergency.estado) !== "cerrada") {
          return res.status(409).json({
            success: false,
            error:
              "Solo se pueden eliminar del historial las emergencias que ya fueron atendidas.",
          });
        }

        await pool.query(
          `
          UPDATE emergencias_guardias

          SET
            eliminada = 1,
            eliminada_por = ?,
            eliminada_en = NOW(),
            actualizado_en = NOW()

          WHERE id = ?
            AND COALESCE(eliminada, 0) = 0
          `,
          [adminId, emergencyId],
        );

        io.emit("emergency:deleted", {
          emergencyId,
        });

        return res.json({
          success: true,
          message:
            "La emergencia se eliminó del historial visible. El registro se conserva para auditoría.",
          emergency_id: emergencyId,
        });
      } catch (error) {
        console.error(
          "[SOFT DELETE EMERGENCY ERROR]",
          error,
        );

        return res.status(500).json({
          success: false,
          error:
            "No se pudo eliminar la emergencia del historial.",
        });
      }
    },
  );

  return router;
}