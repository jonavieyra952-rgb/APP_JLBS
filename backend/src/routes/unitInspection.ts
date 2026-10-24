import { Router } from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { pool } from "../db";
import type { AuthRequest } from "../middleware/authMiddleware";
import { sendUnitInspectionNotification } from "../mailer";
import { io } from "../server";

const router = Router();

const GOLPES_VALIDOS = ["Sin novedad", "Con detalle"];
const GASOLINA_VALIDOS = ["Alto", "Medio", "Bajo"];
const ACEITE_VALIDOS = ["Correcto", "Bajo"];
const FRENOS_VALIDOS = ["Correcto", "Bajo"];
const LLANTAS_VALIDOS = ["Correctas", "Revisar"];
const LUCES_VALIDOS = ["Correctas", "Revisar"];
const PARABRISAS_VALIDOS = ["Correcto", "Revisar"];
const ESPEJOS_VALIDOS = ["Correctos", "Revisar"];
const LIMPIEZA_VALIDOS = ["Buena", "Regular", "Mala"];
const NIVEL_AGUA_VALIDOS = ["Correcto", "Bajo"];

const uploadDir = path.join(process.cwd(), "uploads", "inspecciones_unidad");
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const userId = (req as any).user?.id || "user";
    const ext = path.extname(file.originalname || "") || ".jpg";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const random = Math.random().toString(36).slice(2, 8);
    cb(null, `inspeccion-${userId}-${stamp}-${random}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 8 * 1024 * 1024,
    files: 6,
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Solo se permiten imágenes"));
  },
});

function safeUnlink(filePath?: string) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

function safeUnlinkMany(files?: Express.Multer.File[]) {
  if (!files?.length) return;
  files.forEach((file) => safeUnlink(file.path));
}

function normalizeClientUuid(value: unknown) {
  const normalized = String(value || "").trim();
  return normalized ? normalized.slice(0, 64) : null;
}

async function getOpenEntry(userId: number) {
  const [rows]: any = await pool.query(
    `SELECT id, tipo, hora, turno, lugar_trabajo, jornada
     FROM fichajes
     WHERE user_id = ?
     ORDER BY hora DESC
     LIMIT 1`,
    [userId]
  );

  const last = rows?.[0] || null;
  return last && String(last.tipo).toUpperCase() === "IN" ? last : null;
}

router.get("/my-assigned-unit", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "No autorizado",
      });
    }

    const [rows]: any = await pool.query(
      `
      SELECT
        u.id,
        u.nombre,
        u.email,
        un.id AS unidad_asignada_id,
        un.nombre AS unidad_asignada,
        COALESCE(un.intervalo_inspeccion_minutos, 240) AS intervalo_inspeccion_minutos,
        COALESCE(un.primera_inspeccion_gracia_minutos, 30) AS primera_inspeccion_gracia_minutos,
        t.nombre AS turno_asignado,
        s.nombre AS servicio_asignado
      FROM usuarios u
      LEFT JOIN unidades un ON un.id = u.unidad_id
      LEFT JOIN catalogo_turnos t ON t.id = u.turno_id
      LEFT JOIN servicios s ON s.id = u.servicio_id
      WHERE u.id = ?
      LIMIT 1
      `,
      [userId]
    );

    const user = rows?.[0];

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado",
      });
    }

    return res.json({
      success: true,
      unit: user.unidad_asignada
        ? {
            id: Number(user.unidad_asignada_id),
            nombre: String(user.unidad_asignada).trim(),
            intervalo_inspeccion_minutos: Number(user.intervalo_inspeccion_minutos || 240),
            primera_inspeccion_gracia_minutos: Number(user.primera_inspeccion_gracia_minutos || 30),
          }
        : null,
      shift: user.turno_asignado
        ? {
            nombre: String(user.turno_asignado).trim(),
          }
        : null,
      service: user.servicio_asignado
        ? {
            nombre: String(user.servicio_asignado).trim(),
          }
        : null,
    });
  } catch (err: any) {
    console.error("[MY ASSIGNED UNIT ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Error al obtener la unidad asignada",
    });
  }
});

router.get("/options", async (_req: AuthRequest, res) => {
  try {

    /*
      =========================
      UNIDADES ACTIVAS
      =========================
    */
    const [unitRows]: any = await pool.query(
      `
      SELECT
        id,
        nombre,
        COALESCE(intervalo_inspeccion_minutos, 240) AS intervalo_inspeccion_minutos,
        COALESCE(primera_inspeccion_gracia_minutos, 30) AS primera_inspeccion_gracia_minutos
      FROM unidades
      WHERE activa = 1
      ORDER BY nombre ASC
      `
    );

    /*
      =========================
      TURNOS ACTIVOS
      =========================
    */
    const [shiftRows]: any = await pool.query(
      `
      SELECT
        id,
        nombre
      FROM catalogo_turnos
      WHERE activo = 1
      ORDER BY nombre ASC
      `
    );

    /*
      =========================
      SERVICIOS ACTIVOS
      =========================
    */
    const [serviceRows]: any = await pool.query(
      `
      SELECT
        id,
        nombre
      FROM servicios
      WHERE activo = 1
      ORDER BY nombre ASC
      `
    );

    return res.json({
      success: true,
      units: unitRows,
      shifts: shiftRows,
      services: serviceRows,
    });

  } catch (err: any) {

    console.error(
      "[UNIT INSPECTION OPTIONS ERROR]",
      err?.message || err
    );

    return res.status(500).json({
      success: false,
      error: "Error al obtener opciones de inspección",
    });
  }
});


router.get("/current-status", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    const openEntry = await getOpenEntry(Number(userId));

    const [assignmentRows]: any = await pool.query(
      `SELECT
         u.unidad_id,
         un.nombre AS unidad_nombre,
         COALESCE(un.intervalo_inspeccion_minutos, 240) AS intervalo_inspeccion_minutos,
         COALESCE(un.primera_inspeccion_gracia_minutos, 30) AS primera_inspeccion_gracia_minutos
       FROM usuarios u
       LEFT JOIN unidades un ON un.id = u.unidad_id
       WHERE u.id = ?
       LIMIT 1`,
      [userId]
    );

    const assignment = assignmentRows?.[0] || null;

    if (!openEntry) {
      return res.json({
        success: true,
        in_shift: false,
        requires_inspection: false,
        assigned_unit: assignment?.unidad_id
          ? {
              id: Number(assignment.unidad_id),
              nombre: String(assignment.unidad_nombre || ""),
            }
          : null,
        effective_unit: null,
        latest_inspection: null,
        interval_minutes: Number(assignment?.intervalo_inspeccion_minutos || 240),
        first_grace_minutes: Number(
          assignment?.primera_inspeccion_gracia_minutos || 30
        ),
        due_at: null,
        overdue: false,
        message: "No hay un turno abierto.",
      });
    }

    const assignedUnitId = assignment?.unidad_id ? Number(assignment.unidad_id) : null;

    const [inspectionRows]: any = await pool.query(
      `SELECT
         iu.id,
         iu.unidad_id,
         iu.unidad,
         iu.hora,
         iu.fecha,
         COALESCE(iun.intervalo_inspeccion_minutos, 240) AS unidad_intervalo_inspeccion_minutos,
         COALESCE(iun.primera_inspeccion_gracia_minutos, 30) AS unidad_primera_inspeccion_gracia_minutos
       FROM inspecciones_unidad iu
       LEFT JOIN unidades iun ON iun.id = iu.unidad_id
       WHERE iu.user_id = ?
         AND iu.fichaje_entrada_id = ?
         AND (? IS NULL OR iu.unidad_id = ?)
       ORDER BY iu.hora DESC
       LIMIT 1`,
      [userId, openEntry.id, assignedUnitId, assignedUnitId]
    );

    const latestInspection = inspectionRows?.[0] || null;
    const requiresInspection = Boolean(assignedUnitId || latestInspection);
    const intervalMinutes = assignedUnitId
      ? Number(assignment?.intervalo_inspeccion_minutos || 240)
      : Number(latestInspection?.unidad_intervalo_inspeccion_minutos || 240);

    const graceMinutes = assignedUnitId
      ? Number(assignment?.primera_inspeccion_gracia_minutos || 30)
      : Number(latestInspection?.unidad_primera_inspeccion_gracia_minutos || 30);

    let dueAt: Date | null = null;

    if (requiresInspection) {
      if (latestInspection?.hora) {
        dueAt = new Date(latestInspection.hora);
        dueAt.setMinutes(dueAt.getMinutes() + intervalMinutes);
      } else {
        dueAt = new Date(openEntry.hora);
        dueAt.setMinutes(dueAt.getMinutes() + graceMinutes);
      }
    }

    const overdue = Boolean(dueAt && Date.now() >= dueAt.getTime());
    const effectiveUnit = assignedUnitId
      ? {
          id: assignedUnitId,
          nombre: String(assignment?.unidad_nombre || ""),
          source: "assigned",
        }
      : latestInspection
        ? {
            id: latestInspection.unidad_id ? Number(latestInspection.unidad_id) : null,
            nombre: String(latestInspection.unidad || ""),
            source: "manual",
          }
        : null;

    return res.json({
      success: true,
      in_shift: true,
      open_entry: openEntry,
      requires_inspection: requiresInspection,
      assigned_unit: assignedUnitId
        ? {
            id: assignedUnitId,
            nombre: String(assignment?.unidad_nombre || ""),
          }
        : null,
      effective_unit: effectiveUnit,
      latest_inspection: latestInspection,
      interval_minutes: intervalMinutes,
      first_grace_minutes: graceMinutes,
      due_at: dueAt ? dueAt.toISOString() : null,
      overdue,
      message: !requiresInspection
        ? "No hay una unidad asignada ni una inspección manual activa en este turno."
        : overdue
          ? "La inspección de la unidad está vencida."
          : latestInspection
            ? "La inspección de la unidad está al corriente."
            : "La primera inspección de la unidad está pendiente.",
    });
  } catch (err: any) {
    console.error("[CURRENT UNIT INSPECTION STATUS ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "No se pudo consultar el estado de inspección.",
    });
  }
});

router.post(
  "/",

  (req, res, next) => {
    upload.array("fotos", 6)(
      req as any,
      res as any,
      (err: any) => {

        /*
        =========================
        CAPTURA ERRORES MULTER
        =========================
        */
        if (err) {
          console.error(
            "[MULTER ERROR]",
            err
          );

          return res.status(400).json({
            success: false,
            error:
              err.message ||
              "Error al subir imágenes"
          });
        }

        next();
      }
    );
  },

  async (req: AuthRequest, res) => {
  const uploadedFiles = ((req as any).files || []) as Express.Multer.File[];

  try {
    const userId = req.user?.id;

    if (!userId) {
      safeUnlinkMany(uploadedFiles);
      return res.status(401).json({
        success: false,
        error: "No autorizado",
      });
    }

    const {
      unidad,
      unidad_id,
      turno,
      servicio,
      client_uuid,
      golpes_estado,
      gasolina_nivel,
      aceite_estado,
      liquido_frenos_estado,
      llantas_estado,
      luces_estado,
      parabrisas_estado,
      espejos_estado,
      limpieza_estado,
      nivel_agua_estado,
      observaciones,
    } = req.body || {};

    if (
      !golpes_estado ||
      !gasolina_nivel ||
      !aceite_estado ||
      !liquido_frenos_estado ||
      !llantas_estado ||
      !luces_estado ||
      !parabrisas_estado ||
      !espejos_estado ||
      !limpieza_estado ||
      !nivel_agua_estado ||
      !observaciones
    ) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Faltan campos obligatorios",
      });
    }

    const golpesNorm = String(golpes_estado).trim();
    const gasolinaNorm = String(gasolina_nivel).trim();
    const aceiteNorm = String(aceite_estado).trim();
    const frenosNorm = String(liquido_frenos_estado).trim();
    const llantasNorm = String(llantas_estado).trim();
    const lucesNorm = String(luces_estado).trim();
    const parabrisasNorm = String(parabrisas_estado).trim();
    const espejosNorm = String(espejos_estado).trim();
    const limpiezaNorm = String(limpieza_estado).trim();
    const nivelAguaNorm = String(nivel_agua_estado).trim();
    const observacionesNorm = String(observaciones).trim();

    if (!GOLPES_VALIDOS.includes(golpesNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en golpes_estado",
      });
    }

    if (!GASOLINA_VALIDOS.includes(gasolinaNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en gasolina_nivel",
      });
    }

    if (!ACEITE_VALIDOS.includes(aceiteNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en aceite_estado",
      });
    }

    if (!FRENOS_VALIDOS.includes(frenosNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en liquido_frenos_estado",
      });
    }

    if (!LLANTAS_VALIDOS.includes(llantasNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en llantas_estado",
      });
    }

    if (!LUCES_VALIDOS.includes(lucesNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en luces_estado",
      });
    }

    if (!PARABRISAS_VALIDOS.includes(parabrisasNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en parabrisas_estado",
      });
    }

    if (!ESPEJOS_VALIDOS.includes(espejosNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en espejos_estado",
      });
    }

    if (!LIMPIEZA_VALIDOS.includes(limpiezaNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en limpieza_estado",
      });
    }

    if (!NIVEL_AGUA_VALIDOS.includes(nivelAguaNorm)) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Valor inválido en nivel_agua_estado",
      });
    }

    if (observacionesNorm.length < 3) {
      safeUnlinkMany(uploadedFiles);
      return res.status(400).json({
        success: false,
        error: "Las observaciones son demasiado cortas",
      });
    }

    const [userRows]: any = await pool.query(
      `
      SELECT
        u.id,
        u.nombre,
        u.email,
        u.numero_empleado,
        u.unidad_id AS unidad_asignada_id,
        un.nombre AS unidad_asignada,
        COALESCE(un.intervalo_inspeccion_minutos, 240) AS intervalo_inspeccion_minutos,
        t.nombre AS turno_asignado,
        s.nombre AS servicio_asignado
      FROM usuarios u
      LEFT JOIN unidades un ON un.id = u.unidad_id
      LEFT JOIN catalogo_turnos t ON t.id = u.turno_id
      LEFT JOIN servicios s ON s.id = u.servicio_id
      WHERE u.id = ?
      LIMIT 1
      `,
      [userId]
    );

    const user = userRows?.[0];

    if (!user) {
      safeUnlinkMany(uploadedFiles);
      return res.status(404).json({
        success: false,
        error: "Usuario no encontrado",
      });
    }

/*
=====================================
DATOS ASIGNADOS POR ADMIN
=====================================
*/
const unidadAsignada = String(user.unidad_asignada || "").trim();
const turnoAsignado = String(user.turno_asignado || "").trim();
const servicioAsignado = String(user.servicio_asignado || "").trim();

/*
=====================================
DATOS MANUALES DEL GUARDIA
=====================================
*/
const unidadManual = String(unidad || "").trim();
const turnoManual = String(turno || "").trim();
const servicioManual = String(servicio || "").trim();

/*
=====================================
PRIORIDAD
Si llega valor manual usarlo.
Si no existe usar asignado.
=====================================
*/

const unidadFinal =
  unidadManual.trim() !== ""
    ? unidadManual
    : unidadAsignada;

const turnoFinal =
  turnoManual.trim() !== ""
    ? turnoManual
    : turnoAsignado;

const servicioFinal =
  servicioManual.trim() !== ""
    ? servicioManual
    : servicioAsignado;


/*
========================
DEBUG TEMPORAL
========================
*/

console.log(
  "[INSPECCION DATOS]"
);

console.log({
  unidadAsignada,
  unidadManual,
  unidadFinal,

  turnoAsignado,
  turnoManual,
  turnoFinal,

  servicioAsignado,
  servicioManual,
  servicioFinal
});

/*
=====================================
VALIDACIONES
=====================================
*/
if (!unidadFinal) {
  safeUnlinkMany(uploadedFiles);

  return res.status(400).json({
    success: false,
    error: "Debes seleccionar una unidad.",
  });
}

if (!turnoFinal) {
  safeUnlinkMany(uploadedFiles);

  return res.status(400).json({
    success: false,
    error: "Debes seleccionar un turno.",
  });
}

if (!servicioFinal) {
  safeUnlinkMany(uploadedFiles);

  return res.status(400).json({
    success: false,
    error: "Debes seleccionar un servicio.",
  });
}

    const clientUuid = normalizeClientUuid(client_uuid);

    if (clientUuid) {
      const [existingRows]: any = await pool.query(
        `SELECT id, user_id, unidad_id, fichaje_entrada_id, unidad, turno, servicio, fecha, hora
         FROM inspecciones_unidad
         WHERE user_id = ? AND client_uuid = ?
         LIMIT 1`,
        [userId, clientUuid]
      );

      if (existingRows.length > 0) {
        safeUnlinkMany(uploadedFiles);
        return res.json({
          success: true,
          duplicate: true,
          item: existingRows[0],
        });
      }
    }

    const manualUnitIdRaw = Number(unidad_id);
    let unidadIdFinal = Number.isFinite(manualUnitIdRaw) && manualUnitIdRaw > 0
      ? manualUnitIdRaw
      : user.unidad_asignada_id
        ? Number(user.unidad_asignada_id)
        : null;

    if (!unidadIdFinal && unidadFinal) {
      const [unitRows]: any = await pool.query(
        `SELECT id FROM unidades WHERE nombre = ? LIMIT 1`,
        [unidadFinal]
      );
      unidadIdFinal = unitRows?.[0]?.id ? Number(unitRows[0].id) : null;
    }

    const openEntry = await getOpenEntry(Number(userId));
    const fichajeEntradaId = openEntry?.id ? Number(openEntry.id) : null;

    const hayIncidencia =
      golpesNorm === "Con detalle" ||
      gasolinaNorm === "Bajo" ||
      aceiteNorm === "Bajo" ||
      frenosNorm === "Bajo" ||
      llantasNorm === "Revisar" ||
      lucesNorm === "Revisar" ||
      parabrisasNorm === "Revisar" ||
      espejosNorm === "Revisar" ||
      limpiezaNorm === "Mala" ||
      nivelAguaNorm === "Bajo";

    if (hayIncidencia && uploadedFiles.length === 0) {
      return res.status(400).json({
        success: false,
        error: "Debes adjuntar al menos una foto cuando exista una incidencia en la unidad.",
      });
    }

    const now = new Date();
    const fecha = now.toISOString().slice(0, 10);

    const [result]: any = await pool.query(
      `INSERT INTO inspecciones_unidad (
        user_id,
        unidad_id,
        fichaje_entrada_id,
        client_uuid,
        unidad,
        turno,
        servicio,
        golpes_estado,
        gasolina_nivel,
        aceite_estado,
        liquido_frenos_estado,
        llantas_estado,
        luces_estado,
        parabrisas_estado,
        espejos_estado,
        limpieza_estado,
        nivel_agua_estado,
        observaciones,
        foto_url,
        fecha,
        hora
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        unidadIdFinal,
        fichajeEntradaId,
        clientUuid,
        unidadFinal,
        turnoFinal,
        servicioFinal,
        golpesNorm,
        gasolinaNorm,
        aceiteNorm,
        frenosNorm,
        llantasNorm,
        lucesNorm,
        parabrisasNorm,
        espejosNorm,
        limpiezaNorm,
        nivelAguaNorm,
        observacionesNorm,

        uploadedFiles[0]
            ? `/uploads/inspecciones_unidad/${uploadedFiles[0].filename}`
            : null,

        fecha,
        now
      ]
    );

    const inspeccionId = result.insertId;

    if (uploadedFiles.length > 0) {
      const values = uploadedFiles.map((file) => [
        inspeccionId,
        `/uploads/inspecciones_unidad/${file.filename}`,
      ]);

      await pool.query(
        `INSERT INTO inspecciones_unidad_fotos (inspeccion_id, foto_url)
         VALUES ?`,
        [values]
      );
    }

    const inspectionHasIncident = hayIncidencia;
    const inspectionMessage =
      `${String(user.nombre || "Guardia")} registró la inspección de ` +
      `${unidadFinal} ${inspectionHasIncident ? "con incidencias" : "sin incidencias"}`;

    /*
     * La inspección ya quedó guardada. Una falla secundaria al crear la
     * notificación no debe hacer que el teléfono repita el formulario y
     * genere otra inspección.
     */
    try {
      await pool.query(
        `INSERT INTO notificaciones (
           tipo,
           mensaje,
           referencia_id
         ) VALUES (?, ?, ?)`,
        [
          "inspeccion_unidad",
          inspectionMessage,
          inspeccionId,
        ]
      );

      io.emit("unit:inspection", {
        id: inspeccionId,
        user_id: Number(userId),
        guardia_nombre: String(user.nombre || "Guardia"),
        numero_empleado: String(user.numero_empleado || ""),
        unidad: unidadFinal,
        servicio: servicioFinal,
        turno: turnoFinal,
        con_incidencia: inspectionHasIncident,
        observaciones: observacionesNorm,
        fotos_count: uploadedFiles.length,
        hora: now.toISOString(),
      });

      console.log("✅ Notificación de inspección enviada al panel");
    } catch (notificationError) {
      console.error(
        "[UNIT INSPECTION NOTIFICATION ERROR]",
        notificationError
      );
    }

    void sendUnitInspectionNotification({
      inspeccionId: Number(inspeccionId),
      nombre: String(user.nombre || "Guardia"),
      numeroEmpleado: String(user.numero_empleado || "Sin número"),
      correo: String(user.email || "Sin correo"),
      unidad: unidadFinal,
      servicio: servicioFinal,
      turno: turnoFinal,
      conIncidencia: inspectionHasIncident,
      observaciones: observacionesNorm,
      fotosCount: uploadedFiles.length,
      fechaHora: new Intl.DateTimeFormat("es-MX", {
        dateStyle: "full",
        timeStyle: "medium",
        timeZone: "America/Mexico_City",
      }).format(now),
    }).catch((mailError) => {
      console.error(
        "[UNIT INSPECTION EMAIL ERROR]",
        mailError
      );
    });

    return res.json({
      success: true,
      item: {
        id: inspeccionId,
        user_id: userId,
        unidad_id: unidadIdFinal,
        fichaje_entrada_id: fichajeEntradaId,
        client_uuid: clientUuid,
        unidad: unidadFinal,
        turno: turnoFinal,
        servicio: servicioFinal,
        golpes_estado: golpesNorm,
        gasolina_nivel: gasolinaNorm,
        aceite_estado: aceiteNorm,
        liquido_frenos_estado: frenosNorm,
        llantas_estado: llantasNorm,
        luces_estado: lucesNorm,
        parabrisas_estado: parabrisasNorm,
        espejos_estado: espejosNorm,
        limpieza_estado: limpiezaNorm,
        nivel_agua_estado: nivelAguaNorm,
        observaciones: observacionesNorm,
        fotos: uploadedFiles.map(
          (file) => `/uploads/inspecciones_unidad/${file.filename}`
        ),
        fecha,
        hora: now,
      },
    });
  } catch (err: any) {
    safeUnlinkMany(uploadedFiles);
    console.error("[UNIT INSPECTION POST ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Error al guardar inspección de unidad",
      detail: err?.message || String(err),
    });
  }
});

router.get("/history", async (req: AuthRequest, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "No autorizado",
      });
    }

    const rawLimit = Number(req.query.limit || 3);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(rawLimit, 20))
      : 3;

    const [rows]: any = await pool.query(
      `SELECT
         id,
         unidad_id,
         fichaje_entrada_id,
         client_uuid,
         unidad,
         turno,
         servicio,
         golpes_estado,
         gasolina_nivel,
         aceite_estado,
         liquido_frenos_estado,
         llantas_estado,
         luces_estado,
         parabrisas_estado,
         espejos_estado,
         limpieza_estado,
         nivel_agua_estado,
         observaciones,
         foto_url,
         fecha,
         hora
       FROM inspecciones_unidad
       WHERE user_id = ?
       ORDER BY hora DESC
       LIMIT ?`,
      [userId, limit]
    );

    const inspeccionIds = rows.map((row: any) => row.id);

    let fotosPorInspeccion = new Map<number, string[]>();

    if (inspeccionIds.length > 0) {
      const [fotoRows]: any = await pool.query(
        `SELECT inspeccion_id, foto_url
         FROM inspecciones_unidad_fotos
         WHERE inspeccion_id IN (?)`,
        [inspeccionIds]
      );

      fotosPorInspeccion = fotoRows.reduce(
        (acc: Map<number, string[]>, row: any) => {
          const key = Number(row.inspeccion_id);
          const current = acc.get(key) || [];
          current.push(row.foto_url);
          acc.set(key, current);
          return acc;
        },
        new Map<number, string[]>()
      );
    }

    const items = rows.map((row: any) => ({
      ...row,
      fotos: fotosPorInspeccion.get(Number(row.id)) || (row.foto_url ? [row.foto_url] : []),
    }));

    return res.json({
      success: true,
      items,
    });
  } catch (err: any) {
    console.error("[UNIT INSPECTION HISTORY ERROR]", err?.message || err);
    return res.status(500).json({
      success: false,
      error: "Error al obtener historial de inspecciones",
    });
  }
});

export default router;
