import { Router } from "express";
import { pool } from "../db";
import { requireAuth, requireRole, AuthRequest } from "../middleware/authMiddleware";

const router = Router();

type ParsedCoordinates = {
  lat: number;
  lng: number;
};

const isValidCoordinatePair = (lat: unknown, lng: unknown): boolean => {
  if (
    lat === null ||
    lat === undefined ||
    lng === null ||
    lng === undefined ||
    String(lat).trim() === "" ||
    String(lng).trim() === ""
  ) {
    return false;
  }

  const latitude = Number(lat);
  const longitude = Number(lng);

  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
};

const normalizeGoogleMapsUrl = (rawUrl: unknown): string =>
  String(rawUrl || "").trim();

const isAllowedGoogleMapsUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    const hostname = parsed.hostname.toLowerCase();

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }

    return (
      hostname === "maps.app.goo.gl" ||
      hostname === "goo.gl" ||
      hostname === "maps.google.com" ||
      hostname === "google.com" ||
      hostname === "www.google.com" ||
      hostname.endsWith(".google.com")
    );
  } catch {
    return false;
  }
};

const parseCoordinatesFromGoogleMapsText = (value: string): ParsedCoordinates | null => {
  const candidates = [value];

  try {
    candidates.push(decodeURIComponent(value));
  } catch {
    // El enlace puede contener porcentajes incompletos; se conserva el texto original.
  }

  for (const candidate of candidates) {
    const normalized = candidate.replace(/&amp;/gi, "&");

    const patterns: RegExp[] = [
      /@(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)(?:,|\/|$)/i,
      /[?&](?:q|query|ll|center|destination)=(-?\d{1,2}(?:\.\d+)?)[,%20\s]+(-?\d{1,3}(?:\.\d+)?)(?:&|$)/i,
      /!3d(-?\d{1,2}(?:\.\d+)?)!4d(-?\d{1,3}(?:\.\d+)?)/i,
      /(?:place|search)\/[^\s"']*?\/(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/i,
    ];

    for (const pattern of patterns) {
      const match = normalized.match(pattern);

      if (!match) continue;

      const lat = Number(match[1]);
      const lng = Number(match[2]);

      if (isValidCoordinatePair(lat, lng)) {
        return { lat, lng };
      }
    }
  }

  return null;
};

const resolveGoogleMapsCoordinates = async (rawUrl: unknown): Promise<ParsedCoordinates> => {
  const mapsUrl = normalizeGoogleMapsUrl(rawUrl);

  if (!mapsUrl || !isAllowedGoogleMapsUrl(mapsUrl)) {
    throw new Error("Pega un enlace válido de Google Maps.");
  }

  const directCoordinates = parseCoordinatesFromGoogleMapsText(mapsUrl);
  if (directCoordinates) {
    return directCoordinates;
  }

  let currentUrl = mapsUrl;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (!isAllowedGoogleMapsUrl(currentUrl)) {
        throw new Error("El enlace redirigió fuera de Google Maps.");
      }

      const response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/151 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
      });

      const locationHeader = response.headers.get("location");

      if (response.status >= 300 && response.status < 400 && locationHeader) {
        const nextUrl = new URL(locationHeader, currentUrl).toString();
        const redirectedCoordinates = parseCoordinatesFromGoogleMapsText(nextUrl);

        if (redirectedCoordinates) {
          return redirectedCoordinates;
        }

        currentUrl = nextUrl;
        continue;
      }

      const responseCoordinates = parseCoordinatesFromGoogleMapsText(response.url || currentUrl);
      if (responseCoordinates) {
        return responseCoordinates;
      }

      const html = await response.text();
      const bodyCoordinates = parseCoordinatesFromGoogleMapsText(html);
      if (bodyCoordinates) {
        return bodyCoordinates;
      }

      const embeddedUrl = html.match(
        /https?:\/\/(?:www\.)?google\.com\/maps[^"'<>\s]+/i,
      )?.[0];

      if (embeddedUrl) {
        const embeddedCoordinates = parseCoordinatesFromGoogleMapsText(embeddedUrl);
        if (embeddedCoordinates) {
          return embeddedCoordinates;
        }
      }

      break;
    }
  } catch (error: any) {
    if (error?.name === "AbortError") {
      throw new Error("Google Maps tardó demasiado en responder. Intenta nuevamente.");
    }

    if (error instanceof Error) {
      throw error;
    }

    throw new Error("No se pudo consultar el enlace de Google Maps.");
  } finally {
    clearTimeout(timeout);
  }

  throw new Error(
    "No pude detectar coordenadas en ese enlace. Abre el lugar en Google Maps y copia nuevamente el enlace de Compartir.",
  );
};

const normalizeOptionalServiceGps = async (body: any) => {
  let lat = body?.gps_lat;
  let lng = body?.gps_lng;
  const mapsUrl = normalizeGoogleMapsUrl(body?.google_maps_url);

  const latProvided = lat !== null && lat !== undefined && String(lat).trim() !== "";
  const lngProvided = lng !== null && lng !== undefined && String(lng).trim() !== "";

  if (latProvided !== lngProvided) {
    throw new Error("Captura latitud y longitud juntas, o deja ambas vacías.");
  }

  if (latProvided && lngProvided && !isValidCoordinatePair(lat, lng)) {
    throw new Error("Las coordenadas del servicio no son válidas.");
  }

  if (!latProvided && !lngProvided && mapsUrl) {
    const resolved = await resolveGoogleMapsCoordinates(mapsUrl);
    lat = resolved.lat;
    lng = resolved.lng;
  }

  const hasCoordinates = isValidCoordinatePair(lat, lng);
  const radiusCandidate = Number(body?.gps_radio_m);
  const radius = Number.isFinite(radiusCandidate)
    ? Math.round(radiusCandidate)
    : 150;

  if (hasCoordinates && (radius < 25 || radius > 5000)) {
    throw new Error("El radio autorizado debe estar entre 25 y 5000 metros.");
  }

  return {
    gpsLat: hasCoordinates ? Number(lat) : null,
    gpsLng: hasCoordinates ? Number(lng) : null,
    gpsRadioM: hasCoordinates ? radius : 150,
  };
};


/**
 * ============================
 * RUTAS ADMIN (solo admin)
 * ============================
 */

// Listar todos los servicios
router.get("/admin/services", requireAuth, requireRole("admin"), async (_req, res) => {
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
        s.gps_lat,
        s.gps_lng,
        s.gps_radio_m,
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

// Resolver un enlace de Google Maps sin exigir latitud/longitud manual
router.post(
  "/admin/services/resolve-google-maps",
  requireAuth,
  requireRole("admin"),
  async (req, res) => {
    try {
      const coordinates = await resolveGoogleMapsCoordinates(req.body?.url);

      return res.json({
        success: true,
        lat: coordinates.lat,
        lng: coordinates.lng,
      });
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        error: error?.message || "No se pudo interpretar el enlace de Google Maps.",
      });
    }
  },
);

// Crear servicio
router.post("/admin/services", requireAuth, requireRole("admin"), async (req: AuthRequest, res) => {
  try {
    const {
      nombre,
      direccion,
      responsable_cliente,
      telefono_contacto,
      guardias_requeridos,
      turno_id,
      google_maps_url,
      gps_lat,
      gps_lng,
      gps_radio_m,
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

    let serviceGps;
    try {
      serviceGps = await normalizeOptionalServiceGps({
        google_maps_url,
        gps_lat,
        gps_lng,
        gps_radio_m,
      });
    } catch (gpsError: any) {
      return res.status(400).json({
        success: false,
        error: gpsError?.message || "No se pudo interpretar la ubicación GPS del servicio.",
      });
    }

    const [result]: any = await pool.query(
      `INSERT INTO servicios (
        nombre,
        direccion,
        responsable_cliente,
        telefono_contacto,
        guardias_requeridos,
        turno_id,
        gps_lat,
        gps_lng,
        gps_radio_m,
        activo
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        nombreNorm,
        direccionNorm,
        responsableNorm,
        telefonoNorm,
        guardiasFinal,
        turnoIdNorm,
        serviceGps.gpsLat,
        serviceGps.gpsLng,
        serviceGps.gpsRadioM,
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
        turno_id: turnoIdNorm,
        turno: String(shiftRows[0].nombre),
        gps_lat: serviceGps.gpsLat,
        gps_lng: serviceGps.gpsLng,
        gps_radio_m: serviceGps.gpsRadioM,
        activo: 1,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al crear servicio" });
  }
});

// Editar servicio
router.put("/admin/services/:id", requireAuth, requireRole("admin"), async (req, res) => {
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

    const fechaAltaNorm =
      created_at && String(created_at).trim() ? `${String(created_at).trim()} 00:00:00` : null;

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
        fechaAltaNorm,
        serviceId,
      ]
    );

    return res.json({ success: true, message: "Servicio actualizado correctamente" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al actualizar servicio" });
  }
});

// Activar / desactivar servicio
router.patch("/admin/services/:id/status", requireAuth, requireRole("admin"), async (req, res) => {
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
    return res.status(500).json({ success: false, error: "Error al actualizar estado del servicio" });
  }
});

// Eliminar servicio
router.delete("/admin/services/:id", requireAuth, requireRole("admin"), async (req, res) => {
  try {
    const serviceId = Number(req.params.id);

    if (!serviceId || Number.isNaN(serviceId)) {
      return res.status(400).json({ success: false, error: "ID inválido" });
    }

    const [rows]: any = await pool.query(
      "SELECT id, nombre FROM servicios WHERE id = ? LIMIT 1",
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
 * RUTA PÚBLICA / APP
 * ============================
 */

// Listar servicios activos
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
        ct.nombre AS turno
       FROM servicios s
       LEFT JOIN catalogo_turnos ct ON ct.id = s.turno_id
       WHERE s.activo = 1
       ORDER BY s.nombre ASC`
    );

    return res.json({ success: true, services: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, error: "Error al obtener servicios activos" });
  }
});

export default router;