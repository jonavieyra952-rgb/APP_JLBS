import { Router } from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { pool } from "../db";
import { requireAuth, requireRole, AuthRequest } from "../middleware/authMiddleware";
import { io } from "../server";
import { transporter } from "../mailer";

const router = Router();

const uploadDir = path.join(process.cwd(), "uploads", "supervisiones");
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const userId = (req as any).user?.id || "user";
    const ext = path.extname(file.originalname || "") || ".jpg";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    cb(null, `supervision-${userId}-${stamp}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Solo se permiten imágenes"));
  },
});

function normalizeOptionalNumber(value: any): number | null {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function normalizeTrackingDeviceId(value: unknown): string | null {
  const normalized = String(value || "").trim().slice(0, 80);
  return normalized || null;
}

type SupervisorCoverageMode = "todos" | "especificos";

type SupervisionAccess = {
  role: "supervisor" | "admin";
  coverage: SupervisorCoverageMode;
  serviceIds: number[];
};

function normalizeSupervisorCoverage(value: any): SupervisorCoverageMode {
  return String(value || "todos").trim().toLowerCase() === "especificos"
    ? "especificos"
    : "todos";
}

async function getSupervisionAccess(userId: number): Promise<SupervisionAccess> {
  const [userRows]: any = await pool.query(
    `SELECT
       id,
       role,
       COALESCE(supervisor_cobertura, 'todos') AS supervisor_cobertura
     FROM usuarios
     WHERE id = ?
       AND COALESCE(eliminado, 0) = 0
       AND activo = 1
     LIMIT 1`,
    [userId],
  );

  if (userRows.length === 0) {
    throw new Error("Usuario no encontrado o inactivo.");
  }

  const role = String(userRows[0].role || "").trim().toLowerCase();

  if (role === "admin") {
    return {
      role: "admin",
      coverage: "todos",
      serviceIds: [],
    };
  }

  if (role !== "supervisor") {
    throw new Error("El usuario no tiene permisos de supervisión.");
  }

  const coverage = normalizeSupervisorCoverage(
    userRows[0].supervisor_cobertura,
  );

  if (coverage === "todos") {
    return {
      role: "supervisor",
      coverage: "todos",
      serviceIds: [],
    };
  }

  const [serviceRows]: any = await pool.query(
    `SELECT servicio_id
     FROM supervisor_servicios
     WHERE supervisor_id = ?
     ORDER BY servicio_id ASC`,
    [userId],
  );

  return {
    role: "supervisor",
    coverage: "especificos",
    serviceIds: serviceRows
      .map((row: any) => Number(row.servicio_id))
      .filter((id: number) => Number.isInteger(id) && id > 0),
  };
}

function canAccessService(
  access: SupervisionAccess,
  serviceId: number,
): boolean {
  if (access.role === "admin") return true;
  if (access.coverage === "todos") return true;
  return access.serviceIds.includes(Number(serviceId));
}

router.get(
  "/supervision/services",
  requireAuth,
  requireRole("supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const userId = Number(req.user?.id);

      if (!userId || !Number.isFinite(userId)) {
        return res.status(401).json({
          success: false,
          error: "No autorizado",
        });
      }

      const access = await getSupervisionAccess(userId);

      if (
        access.role === "supervisor" &&
        access.coverage === "especificos" &&
        access.serviceIds.length === 0
      ) {
        return res.json({
          success: true,
          coverage: access.coverage,
          services: [],
        });
      }

      let sql = `
        SELECT
          id,
          nombre,
          direccion,
          gps_lat AS lat,
          gps_lng AS lng
        FROM servicios
        WHERE activo = 1
      `;

      const params: any[] = [];

      if (
        access.role === "supervisor" &&
        access.coverage === "especificos"
      ) {
        const placeholders = access.serviceIds.map(() => "?").join(", ");
        sql += ` AND id IN (${placeholders})`;
        params.push(...access.serviceIds);
      }

      sql += ` ORDER BY nombre ASC`;

      const [rows]: any = await pool.query(sql, params);

      return res.json({
        success: true,
        coverage: access.coverage,
        services: rows,
      });
    } catch (err: any) {
      console.error(
        "[SUPERVISION SERVICES ERROR]",
        err?.message || err,
      );

      return res.status(500).json({
        success: false,
        error: "Error al obtener los servicios disponibles.",
      });
    }
  },
);

router.post(
  "/supervision/report",
  requireAuth,
  requireRole("supervisor", "admin"),
  upload.single("foto"),
  async (req: AuthRequest, res) => {
    const uploadedFile = (req as any).file;

    try {
      const userId = req.user?.id;
      if (!userId) {
        if (uploadedFile?.path) fs.unlink(uploadedFile.path, () => {});
        return res.status(401).json({ success: false, error: "No autorizado" });
      }

      const {
        servicio_id,
        novedades,
        lat,
        lng,
        tipo,
        hay_incidencia,
        scheduled_supervision_id,
        tracking_device_id,
      } = req.body || {};

      if (!uploadedFile) {
        return res.status(400).json({
          success: false,
          error: "La foto es obligatoria para registrar la supervisión.",
        });
      }

      if (!servicio_id || !tipo) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(400).json({
          success: false,
          error: "Faltan datos (servicio_id, tipo)",
        });
      }

      const tipoNorm = String(tipo).toUpperCase().trim();

      if (!["IN", "OUT"].includes(tipoNorm)) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(400).json({
          success: false,
          error: "Tipo inválido. Usa IN o OUT.",
        });
      }

      const servicioIdNum = Number(servicio_id);
      if (!Number.isFinite(servicioIdNum)) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(400).json({
          success: false,
          error: "Servicio inválido",
        });
      }

      const scheduledSupervisionIdNum = normalizeOptionalNumber(scheduled_supervision_id);
      const trackingDeviceId = normalizeTrackingDeviceId(tracking_device_id);

      const hayIncidenciaNorm =
        Number(hay_incidencia) === 1 || String(hay_incidencia).trim() === "1" ? 1 : 0;

      const novedadesNorm = novedades ? String(novedades).trim() : null;

      if (hayIncidenciaNorm === 1 && !novedadesNorm) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(400).json({
          success: false,
          error: "Debes describir la incidencia en el campo de novedades.",
        });
      }

      const [serviceRows]: any = await pool.query(
        `SELECT id, nombre, activo
         FROM servicios
         WHERE id = ?
         LIMIT 1`,
        [servicioIdNum]
      );

      if (serviceRows.length === 0) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(404).json({
          success: false,
          error: "Servicio no encontrado",
        });
      }

      const servicio = serviceRows[0];

      if (Number(servicio.activo) !== 1) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(400).json({
          success: false,
          error: "El servicio está inactivo",
        });
      }

      const access = await getSupervisionAccess(Number(userId));

      if (!canAccessService(access, Number(servicio.id))) {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(403).json({
          success: false,
          error:
            "Este servicio no pertenece a tu cobertura de supervisión.",
        });
      }

      let scheduledSupervisionToUse: number | null = scheduledSupervisionIdNum;

      if (scheduledSupervisionIdNum) {
        const [scheduledRows]: any = await pool.query(
          `SELECT id, supervisor_id, servicio_id, estado
           FROM supervision_programada
           WHERE id = ?
           LIMIT 1`,
          [scheduledSupervisionIdNum]
        );

        if (scheduledRows.length === 0) {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(404).json({
            success: false,
            error: "La supervisión programada no existe.",
          });
        }

        const scheduled = scheduledRows[0];

        if (Number(scheduled.supervisor_id) !== Number(userId)) {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(403).json({
            success: false,
            error: "Esta supervisión programada no está asignada a tu usuario.",
          });
        }

        if (Number(scheduled.servicio_id) !== Number(servicio.id)) {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(400).json({
            success: false,
            error: "El servicio no coincide con la supervisión programada.",
          });
        }

        if (String(scheduled.estado || "").toLowerCase() === "cancelada") {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(400).json({
            success: false,
            error: "No puedes atender una supervisión programada cancelada.",
          });
        }
      }

      /*
       * Un supervisor sólo puede mantener una supervisión abierta a la vez.
       * Esto hace que el estado GPS tenga una única entrada activa y evita
       * que una segunda entrada en otro servicio deje dos monitoreos abiertos.
       */
      const [lastRows]: any = await pool.query(
        `SELECT
           id,
           tipo,
           hora,
           servicio_id,
           scheduled_supervision_id
         FROM supervisiones
         WHERE user_id = ?
         ORDER BY hora DESC, id DESC
         LIMIT 1`,
        [userId]
      );

      const lastMove = lastRows.length > 0 ? lastRows[0] : null;
      const lastTipo = lastMove
        ? String(lastMove.tipo || "").toUpperCase().trim()
        : null;

      if (tipoNorm === "IN" && lastTipo === "IN") {
        fs.unlink(uploadedFile.path, () => {});
        return res.status(409).json({
          success: false,
          error:
            "Ya tienes una entrada de supervisión abierta. Primero registra la salida.",
        });
      }

      if (tipoNorm === "OUT") {
        if (!lastTipo) {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(409).json({
            success: false,
            error: "No puedes registrar salida sin haber registrado una entrada antes.",
          });
        }

        if (lastTipo !== "IN") {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(409).json({
            success: false,
            error:
              "Ya no hay una entrada abierta. No puedes registrar otra salida.",
          });
        }

        if (Number(lastMove.servicio_id) !== Number(servicio.id)) {
          fs.unlink(uploadedFile.path, () => {});
          return res.status(409).json({
            success: false,
            error:
              "La salida debe registrarse en el mismo servicio de la entrada abierta.",
          });
        }

        if (!scheduledSupervisionToUse && lastMove?.scheduled_supervision_id) {
          scheduledSupervisionToUse = Number(lastMove.scheduled_supervision_id);
        }
      }

      const latNum = lat !== undefined && lat !== "" ? Number(lat) : null;
      const lngNum = lng !== undefined && lng !== "" ? Number(lng) : null;

      const latFinal = Number.isFinite(latNum as number) ? latNum : null;
      const lngFinal = Number.isFinite(lngNum as number) ? lngNum : null;

      const now = new Date();
      const fecha = now.toISOString().slice(0, 10);
      const foto_url = `/uploads/supervisiones/${uploadedFile.filename}`;

      const [result]: any = await pool.query(
        `INSERT INTO supervisiones (
          user_id,
          servicio_id,
          servicio_nombre,
          tipo,
          novedades,
          hay_incidencia,
          lat,
          lng,
          foto_url,
          fecha,
          hora,
          scheduled_supervision_id,
          tracking_device_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          servicio.id,
          servicio.nombre,
          tipoNorm,
          novedadesNorm,
          hayIncidenciaNorm,
          latFinal,
          lngFinal,
          foto_url,
          fecha,
          now,
          scheduledSupervisionToUse,
          tipoNorm === "IN" ? trackingDeviceId : null,
        ]
      );

              // obtener nombre del supervisor
        const [userRows]: any = await pool.query(
          `SELECT nombre, email 
          FROM usuarios 
          WHERE id = ? 
          LIMIT 1`,
          [userId]
        );

        const supervisor = userRows[0];

        // detectar si escribió novedad
        const tieneNovedad =
          novedadesNorm &&
          novedadesNorm.trim() !== "";

        // mensaje dinámico
        let mensaje = "";

        if (tipoNorm === "IN") {
          mensaje = tieneNovedad
            ? `${supervisor.nombre} registró entrada con novedad en supervisión`
            : `${supervisor.nombre} registró entrada de supervisión`;
        }

        if (tipoNorm === "OUT") {
          mensaje = tieneNovedad
            ? `${supervisor.nombre} registró salida con novedad en supervisión`
            : `${supervisor.nombre} registró salida de supervisión`;
        }

            await pool.query(
        `
        INSERT INTO notificaciones (
          tipo,
          mensaje,
          referencia_id,
          leida,
          vista
        )
        VALUES (?, ?, ?, 0, 0)
        `,
        [
          tipoNorm === "IN"
            ? "supervision_entrada"
            : "supervision_salida",
          mensaje,
          result.insertId
        ]
      );

      io.emit("supervision:estado", {
          tipo: tipoNorm,
          mensaje,
          nombre: supervisor.nombre
        });

        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: "seguridad@jlbservicios.com",
          subject: "Nueva supervisión registrada",
          html: `
            <div style="font-family: Arial;">
              <h2>Supervisión registrada</h2>
              
              <p><b>Supervisor:</b> ${supervisor.nombre}</p>
              <p><b>Correo:</b> ${supervisor.email}</p>
              <p><b>Servicio:</b> ${servicio.nombre}</p>
              <p><b>Movimiento:</b> ${
                tipoNorm === "IN" ? "Entrada" : "Salida"
              }</p>
              <p><b>Fecha:</b> ${fecha}</p>
              <p><b>Hora:</b> ${now.toLocaleTimeString()}</p>
              <p><b>Novedades:</b> ${
                novedadesNorm || "Sin novedades"
              }</p>
            </div>
          `,
        });

      if (tipoNorm === "OUT" && scheduledSupervisionToUse) {
        await pool.query(
          `UPDATE supervision_programada
           SET estado = 'realizada',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?
             AND supervisor_id = ?
             AND servicio_id = ?
             AND estado <> 'cancelada'`,
          [scheduledSupervisionToUse, userId, servicio.id]
        );
      }

      return res.json({
        success: true,
        item: {
          id: result.insertId,
          user_id: userId,
          servicio_id: servicio.id,
          servicio_nombre: servicio.nombre,
          tipo: tipoNorm,
          novedades: novedadesNorm,
          hay_incidencia: hayIncidenciaNorm,
          lat: latFinal,
          lng: lngFinal,
          foto_url,
          fecha,
          hora: now,
          scheduled_supervision_id: scheduledSupervisionToUse,
          tracking_device_id:
            tipoNorm === "IN" ? trackingDeviceId : null,
        },
      });
    } catch (err: any) {
      if (uploadedFile?.path) fs.unlink(uploadedFile.path, () => {});
      console.error("[SUPERVISION REPORT ERROR]", err?.message || err);
      return res.status(500).json({
        success: false,
        error: "Error al registrar supervisión",
        detail: err?.message || String(err),
      });
    }
  }
);

router.get(
  "/supervision/history",
  requireAuth,
  requireRole("supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: "No autorizado" });
      }

      const limit = Math.min(Number(req.query.limit || 20), 100);

      const [rows]: any = await pool.query(
        `SELECT
          id,
          user_id,
          servicio_id,
          servicio_nombre,
          tipo,
          novedades,
          hay_incidencia,
          lat,
          lng,
          foto_url,
          fecha,
          hora,
          scheduled_supervision_id
         FROM supervisiones
         WHERE user_id = ?
         ORDER BY hora DESC
         LIMIT ?`,
        [userId, limit]
      );

      return res.json({ success: true, items: rows });
    } catch (err: any) {
      console.error("[SUPERVISION HISTORY ERROR]", err?.message || err);
      return res.status(500).json({
        success: false,
        error: "Error al obtener historial de supervisión",
      });
    }
  }
);

router.get(
  "/supervision/guards/history",
  requireAuth,
  requireRole("supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const userId = Number(req.user?.id);

      if (!userId || !Number.isFinite(userId)) {
        return res.status(401).json({
          success: false,
          error: "No autorizado",
        });
      }

      const access = await getSupervisionAccess(userId);

      if (
        access.role === "supervisor" &&
        access.coverage === "especificos" &&
        access.serviceIds.length === 0
      ) {
        return res.json({
          success: true,
          items: [],
        });
      }

      const limit = Math.min(
        Math.max(Number(req.query.limit || 50), 1),
        200,
      );

      const fecha = req.query.fecha
        ? String(req.query.fecha).trim()
        : "";

      const servicio = req.query.servicio
        ? String(req.query.servicio).trim()
        : "";

      const guardiaId = req.query.guardia_id
        ? Number(req.query.guardia_id)
        : null;

      let sql = `
        SELECT
          f.id,
          f.user_id,
          u.nombre AS guardia_nombre,
          u.email AS guardia_email,
          f.tipo,
          f.turno,
          f.lugar_trabajo,
          f.jornada,
          f.fecha,
          f.hora,
          f.lat,
          f.lng,
          f.foto_url
        FROM fichajes f
        INNER JOIN usuarios u ON u.id = f.user_id
        LEFT JOIN servicios sf ON sf.nombre = f.lugar_trabajo
        WHERE u.role = 'guard'
          AND COALESCE(u.eliminado, 0) = 0
      `;

      const params: any[] = [];

      if (
        access.role === "supervisor" &&
        access.coverage === "especificos"
      ) {
        const placeholdersHistorical = access.serviceIds
          .map(() => "?")
          .join(", ");

        const placeholdersCurrent = access.serviceIds
          .map(() => "?")
          .join(", ");

        /*
         * Preferimos el servicio histórico del fichaje cuando puede
         * resolverse por nombre. Para registros antiguos cuyo nombre ya
         * no coincide con el catálogo, usamos como respaldo el servicio
         * que actualmente tiene asignado el guardia.
         */
        sql += `
          AND (
            (
              sf.id IS NOT NULL
              AND sf.id IN (${placeholdersHistorical})
            )
            OR
            (
              sf.id IS NULL
              AND u.servicio_id IN (${placeholdersCurrent})
            )
          )
        `;

        params.push(
          ...access.serviceIds,
          ...access.serviceIds,
        );
      }

      if (fecha) {
        sql += ` AND f.fecha = ?`;
        params.push(fecha);
      }

      if (servicio) {
        if (
          access.role === "supervisor" &&
          access.coverage === "especificos"
        ) {
          const [requestedServiceRows]: any = await pool.query(
            `SELECT id
             FROM servicios
             WHERE nombre = ?
             LIMIT 1`,
            [servicio],
          );

          if (
            requestedServiceRows.length > 0 &&
            !canAccessService(
              access,
              Number(requestedServiceRows[0].id),
            )
          ) {
            return res.status(403).json({
              success: false,
              error:
                "El servicio solicitado no pertenece a tu cobertura.",
            });
          }
        }

        sql += ` AND f.lugar_trabajo = ?`;
        params.push(servicio);
      }

      if (guardiaId && Number.isFinite(guardiaId)) {
        sql += ` AND f.user_id = ?`;
        params.push(guardiaId);
      }

      sql += ` ORDER BY f.hora DESC LIMIT ?`;
      params.push(limit);

      const [rows]: any = await pool.query(sql, params);

      return res.json({
        success: true,
        items: rows,
      });
    } catch (err: any) {
      console.error(
        "[SUPERVISION GUARDS HISTORY ERROR]",
        err?.message || err,
      );

      return res.status(500).json({
        success: false,
        error: "Error al obtener fichajes de guardias",
      });
    }
  },
);

router.get(
  "/admin/supervision/history",
  requireAuth,
  requireRole("admin"),
  async (_req, res) => {
    try {
      const [rows]: any = await pool.query(
        `SELECT
          s.id,
          s.user_id,
          u.nombre AS supervisor_nombre,
          s.servicio_id,
          s.servicio_nombre,
          s.tipo,
          s.novedades,
          s.hay_incidencia,
          s.lat,
          s.lng,
          s.foto_url,
          s.fecha,
          s.hora,
          s.scheduled_supervision_id
         FROM supervisiones s
         INNER JOIN usuarios u ON u.id = s.user_id
         ORDER BY s.hora DESC
         LIMIT 200`
      );

      return res.json({ success: true, items: rows });
    } catch (err: any) {
      console.error("[ADMIN SUPERVISION HISTORY ERROR]", err?.message || err);
      return res.status(500).json({
        success: false,
        error: "Error al obtener supervisiones",
      });
    }
  }
);

export default router;
