import { Router } from "express";
import type { Server } from "socket.io";
import { pool } from "../db";
import type { AuthRequest } from "../middleware/authMiddleware";
import {
  sendGuardOutsideGeofenceNotification,
  sendTrackingHealthAlertNotification,
  sendTrackingHealthRestoredNotification,
  type TrackingHealthIssueCode,
} from "../mailer";

type TrackingStatus =
  | "DENTRO"
  | "FUERA"
  | "GPS_IMPRECISO"
  | "SIN_GEOCERCA";

type TrackingRole = "guard" | "supervisor";

type TrackingHealthIssue = TrackingHealthIssueCode | null;

type TrackingEntryContext = {
  id: number;
  user_id: number;
  entrada_hora: any;
  lugar_trabajo: string | null;
  tracking_device_id: string | null;
  role: TrackingRole;
  persona_nombre: string;
  persona_email: string;
  numero_empleado: string | null;
  servicio_id: number | null;
};

type TrackingRouteBundle = {
  guardRouter: Router;
  adminRouter: Router;
};

const DEFAULT_RADIUS_METERS = 150;
const STALE_AFTER_SECONDS = 180;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const TRACKING_CONSENT_VERSION = "gps_tracking_v1";
/*
 * El heartbeat normal sale cada 15 s, pero una petición HTTP puede tardar
 * hasta ~35 s por los timeouts de red. 45 s era demasiado agresivo y podía
 * marcar "sin conexión" durante una demora normal.
 *
 * 120 s evita falsos positivos. Además, el watchdog considera una posición
 * GPS recibida recientemente como prueba válida de comunicación.
 */
const HEALTH_HEARTBEAT_STALE_SECONDS = 120;
const HEALTH_WATCHDOG_INTERVAL_MS = 15_000;

/*
 * Filtros de estabilidad para el mapa en vivo.
 *
 * Android/Fused Location puede entregar de vez en cuando una lectura antigua,
 * una posición de red con poca precisión o un salto imposible. Esas lecturas
 * siguen siendo útiles para auditoría/historial, pero NO deben reemplazar la
 * última posición confiable ni mover el marcador del panel.
 */
const MAX_LIVE_ACCURACY_METERS = 100;

/*
 * Banda muerta dinámica para el mapa en vivo.
 * Una variación de pocos metros, menor que una fracción de la precisión
 * reportada, se considera ruido cuando el propio GPS indica velocidad baja.
 * Se conserva en el historial, pero no desplaza el marcador operativo.
 */
const LIVE_JITTER_MIN_METERS = 3;
const LIVE_JITTER_MAX_METERS = 8;
const LIVE_JITTER_ACCURACY_FACTOR = 0.35;
const LIVE_STATIONARY_SPEED_MPS = 1.2;
const LIVE_STATIONARY_KEEPALIVE_SECONDS = 60;

const MIN_SUSPICIOUS_JUMP_METERS = 500;
const MAX_PLAUSIBLE_JUMP_SPEED_MPS = 45; // 162 km/h: sólo descarta saltos claramente imposibles.
const LOW_REPORTED_SPEED_MPS = 3;
const MAX_STATIONARY_JUMP_SPEED_MPS = 15; // 54 km/h si el propio GPS dice que el teléfono está casi quieto.
const EXIT_HYSTERESIS_METERS = 25;

/*
 * Protección especial al volver a encender el GPS.
 * Fused Location puede entregar una primera lectura desplazada mientras
 * vuelve a fijar satélites. Durante este breve periodo conservamos la última
 * posición confiable si el nuevo punto intentaría sacar a una persona que
 * estaba DENTRO del servicio mediante un salto sospechoso.
 */
const GPS_RECOVERY_GRACE_MS = 60_000;
const GPS_RECOVERY_MIN_SUSPICIOUS_JUMP_METERS = 90;
const GPS_RECOVERY_ACCURACY_MULTIPLIER = 2;
const GPS_RECOVERY_EXTRA_MARGIN_METERS = 25;

const REVERSE_GEOCODE_CACHE_TTL_MS =
  15 * 60 * 1000;

type ReverseGeocodeResult = {
  lat: number;
  lng: number;
  formatted_address: string | null;
  neighborhood: string | null;
  locality: string | null;
  administrative_area: string | null;
  country: string | null;
  place_id: string | null;
  source: "google_geocoding";
};

const reverseGeocodeCache = new Map<
  string,
  {
    expiresAt: number;
    data: ReverseGeocodeResult;
  }
>();

function reverseGeocodeCacheKey(
  lat: number,
  lng: number,
) {
  /*
   * 4 decimales son aproximadamente 11 m.
   * Reduce llamadas repetidas mientras el guardia
   * permanece prácticamente en el mismo punto.
   */
  return `${lat.toFixed(4)},${lng.toFixed(4)}`;
}

function getGoogleAddressComponent(
  components: any[],
  acceptedTypes: string[],
) {
  const match = components.find(
    (component) =>
      Array.isArray(component?.types) &&
      acceptedTypes.some((type) =>
        component.types.includes(type),
      ),
  );

  return match?.longText
    ? String(match.longText)
    : null;
}

async function reverseGeocodeWithGoogle(
  lat: number,
  lng: number,
): Promise<ReverseGeocodeResult> {
  const apiKey = String(
    process.env.GOOGLE_MAPS_API_KEY || "",
  ).trim();

  if (!apiKey) {
    throw new Error(
      "Falta configurar GOOGLE_MAPS_API_KEY en el archivo .env del backend.",
    );
  }

  const cacheKey = reverseGeocodeCacheKey(
    lat,
    lng,
  );
  const cached =
    reverseGeocodeCache.get(cacheKey);

  if (
    cached &&
    cached.expiresAt > Date.now()
  ) {
    return cached.data;
  }

  const url = new URL(
    `https://geocode.googleapis.com/v4/geocode/location/${lat},${lng}`,
  );
  url.searchParams.set(
    "languageCode",
    "es",
  );
  url.searchParams.set(
    "regionCode",
    "MX",
  );

  const response = await fetch(url, {
    method: "GET",
    headers: {
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask":
        "results.placeId,results.formattedAddress,results.addressComponents,results.types",
    },
  });

  const body: any = await response
    .json()
    .catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      body?.error?.message ||
        `Google Geocoding respondió ${response.status}.`,
    );
  }

  const first = Array.isArray(
    body?.results,
  )
    ? body.results[0]
    : null;

  if (!first) {
    const emptyResult: ReverseGeocodeResult = {
      lat,
      lng,
      formatted_address: null,
      neighborhood: null,
      locality: null,
      administrative_area: null,
      country: null,
      place_id: null,
      source: "google_geocoding",
    };

    reverseGeocodeCache.set(cacheKey, {
      expiresAt:
        Date.now() +
        REVERSE_GEOCODE_CACHE_TTL_MS,
      data: emptyResult,
    });

    return emptyResult;
  }

  const components = Array.isArray(
    first.addressComponents,
  )
    ? first.addressComponents
    : [];

  const result: ReverseGeocodeResult = {
    lat,
    lng,
    formatted_address:
      first.formattedAddress
        ? String(first.formattedAddress)
        : null,
    neighborhood:
      getGoogleAddressComponent(
        components,
        [
          "neighborhood",
          "sublocality_level_1",
          "sublocality",
        ],
      ),
    locality:
      getGoogleAddressComponent(
        components,
        [
          "locality",
          "administrative_area_level_2",
        ],
      ),
    administrative_area:
      getGoogleAddressComponent(
        components,
        [
          "administrative_area_level_1",
        ],
      ),
    country:
      getGoogleAddressComponent(
        components,
        ["country"],
      ),
    place_id: first.placeId
      ? String(first.placeId)
      : null,
    source: "google_geocoding",
  };

  reverseGeocodeCache.set(cacheKey, {
    expiresAt:
      Date.now() +
      REVERSE_GEOCODE_CACHE_TTL_MS,
    data: result,
  });

  /*
   * Evita que un proceso de desarrollo muy largo
   * acumule miles de entradas en memoria.
   */
  if (reverseGeocodeCache.size > 1000) {
    const now = Date.now();

    for (const [
      key,
      value,
    ] of reverseGeocodeCache.entries()) {
      if (value.expiresAt <= now) {
        reverseGeocodeCache.delete(key);
      }
    }

    if (
      reverseGeocodeCache.size > 1000
    ) {
      const firstKey =
        reverseGeocodeCache.keys().next()
          .value;

      if (firstKey) {
        reverseGeocodeCache.delete(
          firstKey,
        );
      }
    }
  }

  return result;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeTrackingDeviceId(
  value: unknown,
) {
  return String(value || "")
    .trim()
    .slice(0, 80);
}

function booleanToTinyInt(value: unknown): 0 | 1 {
  if (value === true || value === 1 || value === "1" || value === "true") {
    return 1;
  }

  return 0;
}

function parseRecordedAt(value: unknown): Date | null {
  if (!value) return null;

  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) return null;

  return parsed;
}

function parseHistoryDate(value: unknown): Date | null {
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }

  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toMysqlDateTime(value: Date) {
  return value.toISOString().slice(0, 23).replace("T", " ");
}

function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
) {
  const earthRadiusMeters = 6371000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

  const deltaLat = toRadians(lat2 - lat1);
  const deltaLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(deltaLng / 2) *
      Math.sin(deltaLng / 2);

  return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function classifyGeofence(params: {
  lat: number;
  lng: number;
  accuracyM: number | null;
  serviceLat: number | null;
  serviceLng: number | null;
  radiusM: number;
}) {
  const {
    lat,
    lng,
    accuracyM,
    serviceLat,
    serviceLng,
    radiusM,
  } = params;

  if (serviceLat == null || serviceLng == null) {
    return {
      status: "SIN_GEOCERCA" as TrackingStatus,
      distanceM: null as number | null,
    };
  }

  const distanceM = haversineMeters(lat, lng, serviceLat, serviceLng);

  // Una lectura con más de 100 m de incertidumbre no debe marcar al guardia
  // automáticamente como fuera del servicio.
  if (accuracyM != null && accuracyM > 100) {
    return {
      status: "GPS_IMPRECISO" as TrackingStatus,
      distanceM,
    };
  }

  if (distanceM <= radiusM) {
    return {
      status: "DENTRO" as TrackingStatus,
      distanceM,
    };
  }

  // Si el margen de error todavía toca (o queda muy cerca de) la geocerca,
  // se considera impreciso en vez de generar un falso positivo de salida.
  // Los 25 m extra funcionan como histéresis y evitan el efecto
  // DENTRO/FUERA cuando el GPS oscila justo en el borde.
  if (
    accuracyM != null &&
    Math.max(0, distanceM - accuracyM) <= radiusM + EXIT_HYSTERESIS_METERS
  ) {
    return {
      status: "GPS_IMPRECISO" as TrackingStatus,
      distanceM,
    };
  }

  return {
    status: "FUERA" as TrackingStatus,
    distanceM,
  };
}

function normalizeTrackingRow(row: any) {
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    tracking_role: String(row.tracking_role || "guard") as TrackingRole,
    fichaje_entrada_id: Number(row.fichaje_entrada_id),
    servicio_id: row.servicio_id == null ? null : Number(row.servicio_id),
    lat: Number(row.lat),
    lng: Number(row.lng),
    accuracy_m: row.accuracy_m == null ? null : Number(row.accuracy_m),
    altitude_m: row.altitude_m == null ? null : Number(row.altitude_m),
    speed_mps: row.speed_mps == null ? null : Number(row.speed_mps),
    heading_deg: row.heading_deg == null ? null : Number(row.heading_deg),
    simulated: Number(row.simulated || 0) === 1,
    geofence_status: String(row.geofence_status || "SIN_GEOCERCA"),
    distance_m: row.distance_m == null ? null : Number(row.distance_m),
    recorded_at: row.recorded_at,
    received_at: row.received_at,
    client_uuid: row.client_uuid || null,
  };
}

function getTrackingRoleFromRequest(req: AuthRequest): TrackingRole | null {
  const role = String(req.user?.role || "").trim().toLowerCase();

  if (role === "guard" || role === "supervisor") {
    return role;
  }

  return null;
}

function trackingRoleLabel(role: TrackingRole) {
  return role === "supervisor" ? "Supervisor" : "Guardia";
}

function resolveTrackingHealthIssue(payload: any): TrackingHealthIssue {
  const gpsEnabled = booleanToTinyInt(payload?.gps_enabled) === 1;
  const finePermission = booleanToTinyInt(payload?.fine_permission) === 1;
  const coarsePermission = booleanToTinyInt(payload?.coarse_permission) === 1;
  const backgroundPermission = booleanToTinyInt(payload?.background_permission) === 1;
  const sdkInt = Number(payload?.sdk_int || 0);

  if (!gpsEnabled) return "GPS_DISABLED";

  if (!finePermission && !coarsePermission) {
    return "LOCATION_PERMISSION_DENIED";
  }

  if (sdkInt >= 29 && !backgroundPermission) {
    return "BACKGROUND_PERMISSION_DENIED";
  }

  return null;
}

function trackingHealthStatus(issueCode: TrackingHealthIssue) {
  switch (issueCode) {
    case "GPS_DISABLED":
      return "GPS_DESACTIVADO";
    case "LOCATION_PERMISSION_DENIED":
    case "BACKGROUND_PERMISSION_DENIED":
      return "PERMISO_GPS_RETIRADO";
    case "NO_HEARTBEAT":
      return "MONITOREO_INTERRUMPIDO";
    default:
      return null;
  }
}

function trackingHealthNotificationType(issueCode: TrackingHealthIssueCode) {
  switch (issueCode) {
    case "GPS_DISABLED":
      return "gps_desactivado";
    case "LOCATION_PERMISSION_DENIED":
    case "BACKGROUND_PERMISSION_DENIED":
      return "gps_permiso_retirado";
    case "NO_HEARTBEAT":
      return "gps_monitoreo_interrumpido";
  }
}

function trackingHealthIssueText(issueCode: TrackingHealthIssueCode) {
  switch (issueCode) {
    case "GPS_DISABLED":
      return "desactivó la ubicación GPS";
    case "LOCATION_PERMISSION_DENIED":
      return "retiró el permiso de ubicación";
    case "BACKGROUND_PERMISSION_DENIED":
      return "retiró el permiso de ubicación en segundo plano";
    case "NO_HEARTBEAT":
      return "dejó de enviar señal GPS; posible teléfono apagado, sin Internet o app detenida";
  }
}

function formatMexicoDateTime(value: Date) {
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "full",
    timeStyle: "medium",
    timeZone: "America/Mexico_City",
  }).format(value);
}

async function loadTrackingEntryContext(
  userId: number,
  role: TrackingRole,
  entryId: number,
): Promise<TrackingEntryContext | null> {
  if (role === "guard") {
    const [rows]: any = await pool.query(
      `SELECT
         f.id,
         f.user_id,
         f.hora AS entrada_hora,
         f.lugar_trabajo,
         f.tracking_device_id,
         'guard' AS role,
         u.nombre AS persona_nombre,
         u.email AS persona_email,
         u.numero_empleado,
         COALESCE(
           (
             SELECT s2.id
             FROM servicios s2
             WHERE s2.nombre = f.lugar_trabajo
             ORDER BY s2.id ASC
             LIMIT 1
           ),
           u.servicio_id
         ) AS servicio_id
       FROM fichajes f
       INNER JOIN usuarios u ON u.id = f.user_id
       WHERE f.id = ?
         AND f.user_id = ?
         AND f.tipo = 'IN'
         AND u.role = 'guard'
       LIMIT 1`,
      [entryId, userId],
    );

    return rows[0] || null;
  }

  const [rows]: any = await pool.query(
    `SELECT
       sp.id,
       sp.user_id,
       sp.hora AS entrada_hora,
       sp.servicio_nombre AS lugar_trabajo,
       sp.tracking_device_id,
       'supervisor' AS role,
       u.nombre AS persona_nombre,
       u.email AS persona_email,
       u.numero_empleado,
       sp.servicio_id
     FROM supervisiones sp
     INNER JOIN usuarios u ON u.id = sp.user_id
     WHERE sp.id = ?
       AND sp.user_id = ?
       AND sp.tipo = 'IN'
       AND u.role = 'supervisor'
     LIMIT 1`,
    [entryId, userId],
  );

  return rows[0] || null;
}

async function loadTrackingExit(
  userId: number,
  role: TrackingRole,
  entry: TrackingEntryContext,
) {
  if (role === "guard") {
    const [rows]: any = await pool.query(
      `SELECT id, hora
       FROM fichajes
       WHERE user_id = ?
         AND tipo = 'OUT'
         AND id > ?
       ORDER BY id ASC
       LIMIT 1`,
      [userId, entry.id],
    );

    return rows[0] || null;
  }

  const [rows]: any = await pool.query(
    `SELECT id, hora
     FROM supervisiones
     WHERE user_id = ?
       AND servicio_id = ?
       AND tipo = 'OUT'
       AND id > ?
     ORDER BY id ASC
     LIMIT 1`,
    [userId, entry.servicio_id, entry.id],
  );

  return rows[0] || null;
}

async function loadCurrentTrackingMovement(
  userId: number,
  role: TrackingRole,
) {
  if (role === "guard") {
    const [rows]: any = await pool.query(
      `SELECT
         f.id,
         f.tipo,
         f.hora,
         f.lugar_trabajo,
         s.id AS servicio_id,
         s.nombre AS servicio_nombre,
         s.direccion AS servicio_direccion,
         s.gps_lat,
         s.gps_lng,
         COALESCE(s.gps_radio_m, ?) AS gps_radio_m
       FROM usuarios u
       LEFT JOIN fichajes f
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
       LIMIT 1`,
      [DEFAULT_RADIUS_METERS, userId],
    );

    return rows[0] || null;
  }

  const [rows]: any = await pool.query(
    `SELECT
       sp.id,
       sp.tipo,
       sp.hora,
       sp.servicio_nombre AS lugar_trabajo,
       s.id AS servicio_id,
       s.nombre AS servicio_nombre,
       s.direccion AS servicio_direccion,
       s.gps_lat,
       s.gps_lng,
       COALESCE(s.gps_radio_m, ?) AS gps_radio_m
     FROM usuarios u
     LEFT JOIN supervisiones sp
       ON sp.id = (
         SELECT sp2.id
         FROM supervisiones sp2
         WHERE sp2.user_id = u.id
         ORDER BY sp2.hora DESC, sp2.id DESC
         LIMIT 1
       )
     LEFT JOIN servicios s
       ON s.id = sp.servicio_id
     WHERE u.id = ?
       AND u.role = 'supervisor'
     LIMIT 1`,
    [DEFAULT_RADIUS_METERS, userId],
  );

  return rows[0] || null;
}

// Lugares públicos OSM: caché acotada, consultas compartidas y tiempo límite.
type NearbyPlace = {
  id: string; name: string; category: string; lat: number; lng: number; address: string;
};
type NearbyResult = { places: NearbyPlace[]; truncated: boolean };
const nearbyCache = new Map<string, { expires: number; data: NearbyResult }>();
const nearbyPending = new Map<string, Promise<NearbyResult>>();
let nearbyCooldownUntil = 0;
let nearbyNextRequestAt = 0;
const nearbyFilters: Record<string, string[]> = {
  all: ['[shop]', '[amenity~"^(pharmacy|hospital|clinic|doctors|bank|atm|fuel|restaurant|cafe|fast_food|school|university|parking|police|fire_station)$"]', '[leisure=park]'],
  shops: ['[shop]'], health: ['[amenity~"^(pharmacy|hospital|clinic|doctors)$"]'],
  food: ['[amenity~"^(restaurant|cafe|fast_food)$"]'],
  finance: ['[amenity~"^(bank|atm)$"]'], fuel: ['[amenity=fuel]'],
  services: ['[amenity~"^(school|university|parking|police|fire_station)$"]', '[leisure=park]'],
};
function nearbyCategory(tags: Record<string, string>): string {
  if (tags.shop) return 'Comercio';
  const names: Record<string, string> = { pharmacy: 'Farmacia', hospital: 'Hospital', clinic: 'Clínica', doctors: 'Consultorio', bank: 'Banco', atm: 'Cajero', fuel: 'Gasolinera', restaurant: 'Restaurante', cafe: 'Cafetería', fast_food: 'Comida rápida', school: 'Escuela', university: 'Universidad', parking: 'Estacionamiento', police: 'Policía', fire_station: 'Bomberos' };
  return names[tags.amenity] || (tags.leisure === 'park' ? 'Parque' : 'Lugar');
}
async function loadNearbyPlaces(bbox: number[], category: string): Promise<NearbyResult> {
  const key = `${bbox.join(',')}:${category}`;
  const now = Date.now();
  for (const [k, entry] of nearbyCache) if (entry.expires <= now) nearbyCache.delete(k);
  const cached = nearbyCache.get(key);
  if (cached) return cached.data;
  const pending = nearbyPending.get(key);
  if (pending) return pending;
  if (now < nearbyCooldownUntil || now < nearbyNextRequestAt || nearbyPending.size >= 2) {
    throw new Error('NEARBY_BUSY');
  }
  nearbyNextRequestAt = now + 1500;
  const task = (async (): Promise<NearbyResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 22000);
    try {
      const query = `[out:json][timeout:18][maxsize:16777216];(${nearbyFilters[category].map(filter => `nwr${filter}(${bbox.join(',')});`).join('')});out center tags 501;`;
      const response = await fetch('https://overpass-api.de/api/interpreter', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'JLBS-GPS/1.0 (admin.jlbservicios.com)' },
        body: new URLSearchParams({ data: query }).toString(), signal: controller.signal,
      });
      if (!response.ok) throw new Error(`OVERPASS_${response.status}`);
      const data = await response.json() as { elements?: Array<{ type: string; id: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }>; remark?: string };
      if (!Array.isArray(data.elements) || data.remark) throw new Error('OVERPASS_INCOMPLETE');
      const seen = new Set<string>();
      const places: NearbyPlace[] = [];
      for (const element of data.elements) {
        const lat = element.lat ?? element.center?.lat;
        const lng = element.lon ?? element.center?.lon;
        if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        if (lat < bbox[0] || lat > bbox[2] || lng < bbox[1] || lng > bbox[3]) continue;
        const tags = element.tags || {};
        const categoryName = nearbyCategory(tags);
        const name = (tags['name:es'] || tags.name || tags.brand || categoryName).slice(0, 180);
        const dedupe = `${name.toLowerCase()}:${lat.toFixed(4)}:${lng.toFixed(4)}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        places.push({ id: `${element.type}/${element.id}`, name, category: categoryName, lat, lng,
          address: [tags['addr:street'], tags['addr:housenumber'], tags['addr:suburb'], tags['addr:city']].filter(Boolean).join(' ').slice(0, 300) });
      }
      const result = { places: places.slice(0, 250), truncated: data.elements.length >= 501 || places.length > 250 };
      while (nearbyCache.size >= 100) nearbyCache.delete(nearbyCache.keys().next().value!);
      nearbyCache.set(key, { expires: Date.now() + 15 * 60 * 1000, data: result });
      return result;
    } catch (error) {
      nearbyCooldownUntil = Date.now() + 30000;
      throw error;
    } finally { clearTimeout(timer); }
  })();
  nearbyPending.set(key, task);
  try { return await task; } finally { nearbyPending.delete(key); }
}

export default function createGuardTrackingRoutes(
  io: Server,
): TrackingRouteBundle {
  const guardRouter = Router();
  const adminRouter = Router();

  const publishTrackingHealthIssue = async (params: {
    entry: TrackingEntryContext;
    issueCode: TrackingHealthIssueCode;
    lastHeartbeatAt?: Date | string | null;
  }) => {
    const { entry, issueCode, lastHeartbeatAt } = params;
    const roleLabel = trackingRoleLabel(entry.role);
    const serviceName = String(entry.lugar_trabajo || "Sin servicio");
    const message = `${roleLabel} ${entry.persona_nombre} ${trackingHealthIssueText(issueCode)} durante el monitoreo activo en ${serviceName}.`;

    try {
      await pool.query(
        `INSERT INTO notificaciones (
           tipo, mensaje, referencia_id, leida, vista
         ) VALUES (?, ?, ?, 0, 0)`,
        [trackingHealthNotificationType(issueCode), message, entry.id],
      );
    } catch (notificationError) {
      console.error("[TRACKING HEALTH NOTIFICATION ERROR]", notificationError);
    }

    io.emit("tracking:health", {
      user_id: entry.user_id,
      tracking_role: entry.role,
      persona_nombre: entry.persona_nombre,
      fichaje_entrada_id: entry.id,
      servicio_id: entry.servicio_id,
      servicio_nombre: serviceName,
      issue_code: issueCode,
      tracking_status: trackingHealthStatus(issueCode),
      message,
      alert_created_at: new Date().toISOString(),
    });

    void sendTrackingHealthAlertNotification({
      nombre: entry.persona_nombre,
      role: entry.role,
      correo: String(entry.persona_email || "Sin correo"),
      numeroEmpleado: String(entry.numero_empleado || "Sin número"),
      servicio: serviceName,
      issueCode,
      fechaHora: formatMexicoDateTime(new Date()),
      ultimaComunicacion: lastHeartbeatAt
        ? formatMexicoDateTime(new Date(lastHeartbeatAt))
        : null,
      trackingDeviceId: entry.tracking_device_id || null,
    }).catch((mailError) => {
      console.error("[TRACKING HEALTH EMAIL ERROR]", mailError);
    });
  };

  const publishTrackingHealthRestored = async (entry: TrackingEntryContext) => {
    const roleLabel = trackingRoleLabel(entry.role);
    const serviceName = String(entry.lugar_trabajo || "Sin servicio");
    const message = `${roleLabel} ${entry.persona_nombre} restableció el monitoreo GPS en ${serviceName}.`;

    try {
      await pool.query(
        `INSERT INTO notificaciones (
           tipo, mensaje, referencia_id, leida, vista
         ) VALUES ('gps_restaurado', ?, ?, 0, 0)`,
        [message, entry.id],
      );
    } catch (notificationError) {
      console.error("[TRACKING HEALTH RESTORED NOTIFICATION ERROR]", notificationError);
    }

    io.emit("tracking:health", {
      user_id: entry.user_id,
      tracking_role: entry.role,
      persona_nombre: entry.persona_nombre,
      fichaje_entrada_id: entry.id,
      servicio_id: entry.servicio_id,
      servicio_nombre: serviceName,
      issue_code: null,
      tracking_status: null,
      restored: true,
      message,
      alert_created_at: new Date().toISOString(),
    });

    void sendTrackingHealthRestoredNotification({
      nombre: entry.persona_nombre,
      role: entry.role,
      correo: String(entry.persona_email || "Sin correo"),
      numeroEmpleado: String(entry.numero_empleado || "Sin número"),
      servicio: serviceName,
      fechaHora: formatMexicoDateTime(new Date()),
      trackingDeviceId: entry.tracking_device_id || null,
    }).catch((mailError) => {
      console.error("[TRACKING HEALTH RESTORED EMAIL ERROR]", mailError);
    });
  };

  // Hereda la misma autenticación administrativa que /active y /history.
  adminRouter.get('/nearby-places', async (req: AuthRequest, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, error: 'No autorizado' });
    const raw = req.query.bbox;
    const category = typeof req.query.category === 'string' ? req.query.category : 'all';
    if (typeof raw !== 'string' || !Object.prototype.hasOwnProperty.call(nearbyFilters, category)) {
      return res.status(400).json({ success: false, error: 'Zona o categoría inválida.' });
    }
    const parts = raw.split(',');
    const bbox = parts.map(Number);
    const [south, west, north, east] = bbox;
    if (parts.length !== 4 || parts.some(p => !p.trim()) || !bbox.every(Number.isFinite) || south < -85 || north > 85 || west < -180 || east > 180 || south >= north || west >= east || north - south > 0.035 || east - west > 0.05) {
      return res.status(400).json({ success: false, error: 'Acerca el mapa para consultar una zona más pequeña.' });
    }
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const result = await loadNearbyPlaces(bbox, category);
      return res.json({ success: true, ...result, source: 'OpenStreetMap', attribution: '© OpenStreetMap contributors' });
    } catch (error) {
      res.setHeader('Retry-After', '30');
      return res.status(error instanceof Error && error.message === 'NEARBY_BUSY' ? 429 : 503).json({ success: false, error: 'Los lugares cercanos no están disponibles por el momento. Intenta de nuevo en 30 segundos.' });
    }
  });


  /* ===================================================== */
  /* GUARDIA: CONSENTIMIENTO DE MONITOREO GPS             */
  /* ===================================================== */

  guardRouter.get("/consent", async (req: AuthRequest, res) => {
    const userId = Number(req.user?.id || 0);

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    try {
      const [rows]: any = await pool.query(
        `SELECT consent_version, accepted_at
         FROM guard_tracking_consents
         WHERE user_id = ?
           AND consent_version = ?
         LIMIT 1`,
        [userId, TRACKING_CONSENT_VERSION],
      );

      const consent = rows[0] || null;

      return res.json({
        success: true,
        accepted: Boolean(consent),
        required_version: TRACKING_CONSENT_VERSION,
        accepted_at: consent?.accepted_at || null,
      });
    } catch (error: any) {
      console.error("[GUARD TRACKING CONSENT STATUS ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo consultar la aceptación del monitoreo GPS.",
      });
    }
  });

  guardRouter.post("/consent", async (req: AuthRequest, res) => {
    const userId = Number(req.user?.id || 0);

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    if (req.body?.accepted !== true) {
      return res.status(400).json({
        success: false,
        error: "Debes confirmar que leíste y aceptas el aviso de monitoreo GPS.",
      });
    }

    try {
      await pool.query(
        `INSERT IGNORE INTO guard_tracking_consents (
           user_id,
           consent_version,
           accepted_at,
           user_agent,
           ip_address
         ) VALUES (?, ?, NOW(3), ?, ?)`,
        [
          userId,
          TRACKING_CONSENT_VERSION,
          String(req.get("user-agent") || "").slice(0, 500) || null,
          String(req.ip || "").slice(0, 64) || null,
        ],
      );

      const [rows]: any = await pool.query(
        `SELECT consent_version, accepted_at
         FROM guard_tracking_consents
         WHERE user_id = ?
           AND consent_version = ?
         LIMIT 1`,
        [userId, TRACKING_CONSENT_VERSION],
      );

      const consent = rows[0] || null;

      if (!consent) {
        throw new Error("No se pudo confirmar el registro de aceptación.");
      }

      return res.json({
        success: true,
        accepted: true,
        required_version: TRACKING_CONSENT_VERSION,
        accepted_at: consent.accepted_at,
      });
    } catch (error: any) {
      console.error("[GUARD TRACKING CONSENT ACCEPT ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo registrar la aceptación del monitoreo GPS.",
      });
    }
  });

  /* ===================================================== */
  /* PERSONAL: HEARTBEAT / SALUD DEL MONITOREO GPS        */
  /* ===================================================== */

  guardRouter.post("/health", async (req: AuthRequest, res) => {
    const userId = Number(req.user?.id || 0);
    const trackingRole = getTrackingRoleFromRequest(req);
    const entryId = Number(req.body?.fichaje_entrada_id || 0);
    const trackingDeviceId = normalizeTrackingDeviceId(
      req.body?.tracking_device_id,
    );

    if (!userId) {
      return res.status(401).json({ success: false, error: "No autorizado" });
    }

    if (!trackingRole) {
      return res.status(403).json({
        success: false,
        error: "El monitoreo GPS sólo está disponible para guardias y supervisores.",
      });
    }

    if (!entryId || !Number.isFinite(entryId)) {
      return res.status(400).json({
        success: false,
        error: "Falta la entrada asociada al monitoreo GPS.",
      });
    }

    try {
      const entry = await loadTrackingEntryContext(userId, trackingRole, entryId);

      if (!entry) {
        return res.status(404).json({
          success: false,
          error: "La actividad asociada al monitoreo no existe o no pertenece al usuario.",
        });
      }

      const exitMovement = await loadTrackingExit(userId, trackingRole, entry);

      if (exitMovement) {
        return res.status(409).json({
          success: false,
          in_shift: false,
          error: "La actividad de monitoreo ya terminó.",
        });
      }

      const boundDeviceId = normalizeTrackingDeviceId(entry.tracking_device_id);

      if (boundDeviceId && trackingDeviceId !== boundDeviceId) {
        return res.status(409).json({
          success: false,
          code: "TRACKING_DEVICE_MISMATCH",
          error: "Este teléfono no es el dispositivo autorizado para esta actividad.",
        });
      }

      const currentIssue = resolveTrackingHealthIssue(req.body || {});
      const connection = await pool.getConnection();
      let previousIssue: TrackingHealthIssue = null;
      let changedToIssue = false;
      let restored = false;

      try {
        await connection.beginTransaction();

        const [existingRows]: any = await connection.query(
          `SELECT *
           FROM guard_tracking_health
           WHERE user_id = ?
             AND tracking_role = ?
             AND fichaje_entrada_id = ?
           LIMIT 1
           FOR UPDATE`,
          [userId, trackingRole, entryId],
        );

        const existing = existingRows[0] || null;
        previousIssue = existing?.issue_code
          ? (String(existing.issue_code) as TrackingHealthIssueCode)
          : null;

        changedToIssue = Boolean(
          currentIssue && currentIssue !== previousIssue,
        );
        restored = Boolean(!currentIssue && previousIssue);

        const now = new Date();
        const issueStartedAt = currentIssue
          ? currentIssue === previousIssue && existing?.issue_started_at
            ? existing.issue_started_at
            : now
          : null;
        const alertSentAt = changedToIssue
          ? now
          : existing?.alert_sent_at || null;
        const restoredAt = restored
          ? now
          : existing?.restored_at || null;

        await connection.query(
          `INSERT INTO guard_tracking_health (
             user_id, tracking_role, fichaje_entrada_id, servicio_id,
             tracking_device_id, gps_enabled, fine_permission, coarse_permission,
             background_permission, tracking_service_active, issue_code,
             issue_started_at, alert_sent_at, restored_at, last_heartbeat_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))
           ON DUPLICATE KEY UPDATE
             servicio_id = VALUES(servicio_id),
             tracking_device_id = VALUES(tracking_device_id),
             gps_enabled = VALUES(gps_enabled),
             fine_permission = VALUES(fine_permission),
             coarse_permission = VALUES(coarse_permission),
             background_permission = VALUES(background_permission),
             tracking_service_active = VALUES(tracking_service_active),
             issue_code = VALUES(issue_code),
             issue_started_at = VALUES(issue_started_at),
             alert_sent_at = VALUES(alert_sent_at),
             restored_at = VALUES(restored_at),
             last_heartbeat_at = NOW(3)`,
          [
            userId, trackingRole, entryId, entry.servicio_id || null,
            trackingDeviceId || boundDeviceId || null,
            booleanToTinyInt(req.body?.gps_enabled),
            booleanToTinyInt(req.body?.fine_permission),
            booleanToTinyInt(req.body?.coarse_permission),
            booleanToTinyInt(req.body?.background_permission),
            booleanToTinyInt(req.body?.tracking_service_active),
            currentIssue, issueStartedAt, alertSentAt, restoredAt,
          ],
        );

        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }

      if (changedToIssue && currentIssue) {
        await publishTrackingHealthIssue({ entry, issueCode: currentIssue });
      } else if (restored) {
        await publishTrackingHealthRestored(entry);
      }

      return res.json({
        success: true,
        in_shift: true,
        tracking_role: trackingRole,
        fichaje_entrada_id: entryId,
        issue_code: currentIssue,
        tracking_status: trackingHealthStatus(currentIssue),
      });
    } catch (error: any) {
      console.error("[TRACKING HEALTH HEARTBEAT ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo registrar el estado del monitoreo GPS.",
      });
    }
  });

  /* ===================================================== */
  /* GUARDIA: REGISTRAR POSICIÓN                          */
  /* ===================================================== */

  guardRouter.post("/location", async (req: AuthRequest, res) => {
    const userId = Number(req.user?.id || 0);

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "No autorizado",
      });
    }

    try {
      const [consentRows]: any = await pool.query(
        `SELECT id
         FROM guard_tracking_consents
         WHERE user_id = ?
           AND consent_version = ?
         LIMIT 1`,
        [userId, TRACKING_CONSENT_VERSION],
      );

      if (consentRows.length === 0) {
        return res.status(403).json({
          success: false,
          code: "TRACKING_CONSENT_REQUIRED",
          error: "Debes aceptar el aviso de monitoreo GPS antes de enviar ubicaciones.",
          required_version: TRACKING_CONSENT_VERSION,
        });
      }
    } catch (error: any) {
      console.error("[GUARD TRACKING CONSENT CHECK ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo validar la aceptación del monitoreo GPS.",
      });
    }

    const {
      fichaje_entrada_id,
      lat,
      lng,
      accuracy_m,
      altitude_m,
      speed_mps,
      heading_deg,
      simulated,
      tracking_device_id,
      recorded_at,
      client_uuid,
    } = req.body || {};

    const entryId = Number(fichaje_entrada_id);
    const latFinal = finiteNumber(lat);
    const lngFinal = finiteNumber(lng);
    const accuracyFinal = finiteNumber(accuracy_m);
    const altitudeFinal = finiteNumber(altitude_m);
    const speedFinal = finiteNumber(speed_mps);
    const headingFinal = finiteNumber(heading_deg);
    const trackingDeviceId =
      normalizeTrackingDeviceId(
        tracking_device_id,
      );
    const recordedAt = parseRecordedAt(recorded_at);
    const clientUuid = String(client_uuid || "").trim().slice(0, 80);

    if (!entryId || !Number.isFinite(entryId)) {
      return res.status(400).json({
        success: false,
        error: "Falta el fichaje de entrada asociado al seguimiento.",
      });
    }

    if (latFinal == null || latFinal < -90 || latFinal > 90) {
      return res.status(400).json({
        success: false,
        error: "Latitud inválida.",
      });
    }

    if (lngFinal == null || lngFinal < -180 || lngFinal > 180) {
      return res.status(400).json({
        success: false,
        error: "Longitud inválida.",
      });
    }

    if (!recordedAt) {
      return res.status(400).json({
        success: false,
        error: "La fecha real de la ubicación es obligatoria.",
      });
    }

    if (!clientUuid) {
      return res.status(400).json({
        success: false,
        error: "client_uuid es obligatorio para evitar ubicaciones duplicadas.",
      });
    }

    if (accuracyFinal != null && (accuracyFinal < 0 || accuracyFinal > 10000)) {
      return res.status(400).json({
        success: false,
        error: "Precisión GPS inválida.",
      });
    }

    if (speedFinal != null && (speedFinal < 0 || speedFinal > 500)) {
      return res.status(400).json({
        success: false,
        error: "Velocidad GPS inválida.",
      });
    }

    if (headingFinal != null && (headingFinal < 0 || headingFinal > 360)) {
      return res.status(400).json({
        success: false,
        error: "Dirección GPS inválida.",
      });
    }

    if (booleanToTinyInt(simulated) === 1) {
      return res.status(422).json({
        success: false,
        code: "MOCK_LOCATION_REJECTED",
        error:
          "La ubicación simulada no puede utilizarse para el monitoreo operativo.",
      });
    }

    if (recordedAt.getTime() > Date.now() + MAX_CLOCK_SKEW_MS) {
      return res.status(400).json({
        success: false,
        error: "La ubicación tiene una fecha futura inválida.",
      });
    }

    try {
      const trackingRole = getTrackingRoleFromRequest(req);

      if (!trackingRole) {
        return res.status(403).json({
          success: false,
          error:
            "El monitoreo GPS operativo sólo está disponible para guardias y supervisores.",
        });
      }

      const entry = await loadTrackingEntryContext(
        userId,
        trackingRole,
        entryId,
      );

      if (!entry) {
        return res.status(400).json({
          success: false,
          error:
            trackingRole === "supervisor"
              ? "La entrada de supervisión no pertenece al supervisor o no existe."
              : "La entrada asociada no pertenece al guardia o no existe.",
        });
      }

      /*
       * La jornada/supervisión queda ligada al teléfono que registró la entrada.
       * En supervisiones el identificador se guarda al crear el registro IN.
       */
      const boundDeviceId = normalizeTrackingDeviceId(
        entry.tracking_device_id,
      );

      if (boundDeviceId) {
        if (!trackingDeviceId) {
          return res.status(409).json({
            success: false,
            code: "TRACKING_DEVICE_REQUIRED",
            error:
              "Esta jornada está vinculada a un teléfono específico.",
          });
        }

        if (trackingDeviceId !== boundDeviceId) {
          return res.status(409).json({
            success: false,
            code: "TRACKING_DEVICE_MISMATCH",
            error:
              "Este teléfono no es el dispositivo autorizado para monitorear esta jornada.",
          });
        }
      }

      const entryTime = new Date(entry.entrada_hora).getTime();

      if (
        Number.isFinite(entryTime) &&
        recordedAt.getTime() < entryTime - MAX_CLOCK_SKEW_MS
      ) {
        return res.status(400).json({
          success: false,
          error:
            trackingRole === "supervisor"
              ? "La ubicación es anterior al inicio de la supervisión."
              : "La ubicación es anterior al inicio del turno.",
        });
      }

      const exitMovement = await loadTrackingExit(
        userId,
        trackingRole,
        entry,
      );

      if (exitMovement) {
        const exitTime = new Date(exitMovement.hora).getTime();

        if (
          Number.isFinite(exitTime) &&
          recordedAt.getTime() > exitTime + MAX_CLOCK_SKEW_MS
        ) {
          return res.status(400).json({
            success: false,
            error:
              trackingRole === "supervisor"
                ? "La ubicación es posterior al cierre de esa supervisión."
                : "La ubicación es posterior al cierre de ese turno.",
          });
        }
      }

      let service: any = null;
      const serviceId = Number(entry.servicio_id || 0);

      if (serviceId) {
        const [serviceRows]: any = await pool.query(
          `SELECT
             id,
             nombre,
             direccion,
             gps_lat,
             gps_lng,
             COALESCE(gps_radio_m, ?) AS gps_radio_m
           FROM servicios
           WHERE id = ?
           LIMIT 1`,
          [DEFAULT_RADIUS_METERS, serviceId],
        );

        service = serviceRows[0] || null;
      }

      const serviceLat = finiteNumber(service?.gps_lat);
      const serviceLng = finiteNumber(service?.gps_lng);
      const radiusM = Math.max(
        25,
        Math.min(
          finiteNumber(service?.gps_radio_m) || DEFAULT_RADIUS_METERS,
          5000,
        ),
      );

      const geofence = classifyGeofence({
        lat: latFinal,
        lng: lngFinal,
        accuracyM: accuracyFinal,
        serviceLat,
        serviceLng,
        radiusM,
      });

      const connection = await pool.getConnection();
      let healthRestoredByLivePosition = false;

      try {
        await connection.beginTransaction();

        /*
         * Serializa las posiciones del mismo turno para que dos lecturas GPS
         * simultáneas no creen dos alertas de salida de geocerca.
         */
        if (trackingRole === "guard") {
          await connection.query(
            `SELECT id
             FROM fichajes
             WHERE id = ?
             FOR UPDATE`,
            [entryId],
          );
        } else {
          await connection.query(
            `SELECT id
             FROM supervisiones
             WHERE id = ?
             FOR UPDATE`,
            [entryId],
          );
        }

        /*
         * Leemos la posición que realmente está publicada como "última".
         * Esto es distinto al historial: una cola offline puede enviar después
         * puntos viejos y nunca deben regresar el marcador hacia atrás.
         */
        const [currentLatestRows]: any = await connection.query(
          `SELECT
             last_position_id,
             lat,
             lng,
             accuracy_m,
             geofence_status,
             recorded_at
           FROM guard_tracking_latest
           WHERE user_id = ?
             AND tracking_role = ?
             AND fichaje_entrada_id = ?
           LIMIT 1`,
          [userId, trackingRole, entryId],
        );

        const currentLatest = currentLatestRows[0] || null;
        const currentLatestRecordedAt = currentLatest?.recorded_at
          ? new Date(currentLatest.recorded_at).getTime()
          : null;

        const isNewestLivePosition =
          currentLatestRecordedAt == null ||
          !Number.isFinite(currentLatestRecordedAt) ||
          recordedAt.getTime() > currentLatestRecordedAt;

        let publishAsLatest = isNewestLivePosition;
        let liveDiscardReason: string | null = null;

        if (!isNewestLivePosition) {
          publishAsLatest = false;
          liveDiscardReason = "OUT_OF_ORDER";
        }

        /*
         * Si ya existe una posición confiable, una lectura imprecisa no mueve
         * el mapa. Se conserva en guard_tracking_positions para historial,
         * pero el panel mantiene el último punto bueno.
         */
        if (
          publishAsLatest &&
          currentLatest &&
          (accuracyFinal == null || accuracyFinal > MAX_LIVE_ACCURACY_METERS)
        ) {
          publishAsLatest = false;
          liveDiscardReason = "LOW_ACCURACY";
        }

        /*
         * Si la jornada ya tenía una geocerca válida, una lectura aislada que
         * resulte SIN_GEOCERCA tampoco debe borrar ese estado del mapa en vivo.
         * La configuración real del servicio se seguirá mostrando mediante /active.
         */
        if (
          publishAsLatest &&
          currentLatest &&
          geofence.status === "SIN_GEOCERCA"
        ) {
          publishAsLatest = false;
          liveDiscardReason = "TRANSIENT_NO_GEOFENCE";
        }

        /*
         * Filtro anti-deriva de pocos metros.
         *
         * Con precisión típica de ±10-20 m, un teléfono inmóvil puede oscilar
         * varios metros. Si el desplazamiento es menor que una banda dinámica
         * derivada de la precisión y la velocidad reportada es baja, guardamos
         * el punto en historial pero no movemos el marcador.
         *
         * Cada 60 s dejamos actualizar la posición para mantener fresca la
         * antigüedad del punto aun cuando la persona permanezca quieta.
         */
        if (publishAsLatest && currentLatest) {
          const previousLat = finiteNumber(currentLatest.lat);
          const previousLng = finiteNumber(currentLatest.lng);
          const previousAccuracy = finiteNumber(currentLatest.accuracy_m);

          if (previousLat != null && previousLng != null) {
            const elapsedSeconds = Math.max(
              0.001,
              (recordedAt.getTime() - Number(currentLatestRecordedAt || 0)) / 1000,
            );
            const displacementMeters = haversineMeters(
              previousLat,
              previousLng,
              latFinal,
              lngFinal,
            );
            const referenceAccuracy = Math.max(
              accuracyFinal == null ? 0 : accuracyFinal,
              previousAccuracy == null ? 0 : previousAccuracy,
            );
            const dynamicDeadbandMeters = Math.max(
              LIVE_JITTER_MIN_METERS,
              Math.min(
                LIVE_JITTER_MAX_METERS,
                referenceAccuracy * LIVE_JITTER_ACCURACY_FACTOR,
              ),
            );
            const reportedSpeedMps =
              speedFinal == null ? 0 : Math.max(0, speedFinal);

            if (
              elapsedSeconds < LIVE_STATIONARY_KEEPALIVE_SECONDS &&
              displacementMeters < dynamicDeadbandMeters &&
              reportedSpeedMps <= LIVE_STATIONARY_SPEED_MPS
            ) {
              publishAsLatest = false;
              liveDiscardReason = "GPS_JITTER";

              console.debug(
                `[GUARD TRACKING FILTER] Micro-deriva ignorada: ` +
                  `${displacementMeters.toFixed(1)} m (banda ${dynamicDeadbandMeters.toFixed(1)} m) ` +
                  `para ${trackingRole} ${userId}.`,
              );
            }
          }
        }

        /*
         * Filtro anti-teletransporte.
         * Compara la nueva lectura con la última posición publicada y descarta
         * únicamente saltos que físicamente no son razonables para el tiempo
         * transcurrido. Un desplazamiento normal caminando o en vehículo sigue
         * pasando sin problema.
         */
        if (publishAsLatest && currentLatest) {
          const previousLat = finiteNumber(currentLatest.lat);
          const previousLng = finiteNumber(currentLatest.lng);

          if (previousLat != null && previousLng != null) {
            const elapsedSeconds = Math.max(
              0.001,
              (recordedAt.getTime() - Number(currentLatestRecordedAt || 0)) / 1000,
            );
            const jumpMeters = haversineMeters(
              previousLat,
              previousLng,
              latFinal,
              lngFinal,
            );
            const impliedSpeedMps = jumpMeters / elapsedSeconds;
            const reportedSpeedMps = speedFinal == null ? null : Math.max(0, speedFinal);

            const impossibleJump =
              jumpMeters >= MIN_SUSPICIOUS_JUMP_METERS &&
              impliedSpeedMps > MAX_PLAUSIBLE_JUMP_SPEED_MPS;

            const stationaryTeleport =
              jumpMeters >= MIN_SUSPICIOUS_JUMP_METERS &&
              reportedSpeedMps != null &&
              reportedSpeedMps <= LOW_REPORTED_SPEED_MPS &&
              impliedSpeedMps > MAX_STATIONARY_JUMP_SPEED_MPS;

            if (impossibleJump || stationaryTeleport) {
              publishAsLatest = false;
              liveDiscardReason = "IMPLAUSIBLE_JUMP";

              console.warn(
                `[GUARD TRACKING FILTER] Se ignoró un salto GPS de ${Math.round(jumpMeters)} m ` +
                  `en ${Math.round(elapsedSeconds)} s para el guardia ${userId}.`,
              );
            }
          }
        }

        /*
         * Protección de estabilización después de reactivar el GPS.
         *
         * Al encender nuevamente "Ubicación", Android/Fused Location puede
         * entregar durante unos segundos una lectura de red o una fijación GPS
         * todavía inestable. Aunque reporte una precisión aparentemente buena,
         * ese primer punto puede estar desplazado lo suficiente para sacar al
         * usuario de una geocerca de 150 m.
         *
         * Si el último punto publicado estaba DENTRO y el GPS acaba de ser
         * restablecido, no permitimos que una lectura aislada lo cambie a FUERA
         * mediante un salto sospechoso. La lectura sí queda en el historial para
         * auditoría, pero el mapa conserva la última ubicación confiable.
         */
        if (publishAsLatest && currentLatest) {
          const [healthRows]: any = await connection.query(
            `SELECT restored_at
             FROM guard_tracking_health
             WHERE user_id = ?
               AND tracking_role = ?
               AND fichaje_entrada_id = ?
             LIMIT 1`,
            [userId, trackingRole, entryId],
          );

          const restoredAtMs = healthRows[0]?.restored_at
            ? new Date(healthRows[0].restored_at).getTime()
            : null;
          const recoveryAgeMs =
            restoredAtMs != null && Number.isFinite(restoredAtMs)
              ? Date.now() - restoredAtMs
              : null;
          const recentlyRestored =
            recoveryAgeMs != null &&
            recoveryAgeMs >= 0 &&
            recoveryAgeMs <= GPS_RECOVERY_GRACE_MS;

          const previousLat = finiteNumber(currentLatest.lat);
          const previousLng = finiteNumber(currentLatest.lng);
          const previousStatus = String(currentLatest.geofence_status || "");

          if (
            recentlyRestored &&
            previousLat != null &&
            previousLng != null &&
            previousStatus === "DENTRO" &&
            geofence.status !== "DENTRO"
          ) {
            const recoveryJumpMeters = haversineMeters(
              previousLat,
              previousLng,
              latFinal,
              lngFinal,
            );
            const recoveryAllowedJump = Math.max(
              GPS_RECOVERY_MIN_SUSPICIOUS_JUMP_METERS,
              (accuracyFinal == null ? 0 : accuracyFinal) *
                GPS_RECOVERY_ACCURACY_MULTIPLIER +
                GPS_RECOVERY_EXTRA_MARGIN_METERS,
            );

            if (recoveryJumpMeters > recoveryAllowedJump) {
              publishAsLatest = false;
              liveDiscardReason = "GPS_RECOVERY_SPIKE";

              console.warn(
                `[GUARD TRACKING FILTER] Se ignoró una lectura inestable al ` +
                  `reactivar GPS: salto de ${Math.round(recoveryJumpMeters)} m ` +
                  `para ${trackingRole} ${userId}.`,
              );
            }
          }
        }

        /*
         * Para el control de alertas sólo se consideran estados concluyentes y
         * únicamente una posición que realmente vaya a publicarse como la más
         * reciente. Así un punto viejo de la cola offline jamás dispara una
         * alerta nueva ni cambia el estado en vivo.
         */
        const [previousConfirmedRows]: any = await connection.query(
          `SELECT geofence_status, recorded_at
           FROM guard_tracking_positions
           WHERE user_id = ?
             AND tracking_role = ?
             AND fichaje_entrada_id = ?
             AND geofence_status IN ('DENTRO', 'FUERA')
           ORDER BY recorded_at DESC, id DESC
           LIMIT 1`,
          [userId, trackingRole, entryId],
        );

        const previousConfirmed = previousConfirmedRows[0] || null;
        const previousRecordedAt = previousConfirmed?.recorded_at
          ? new Date(previousConfirmed.recorded_at).getTime()
          : null;
        const isNewestConfirmedPosition =
          previousRecordedAt == null ||
          !Number.isFinite(previousRecordedAt) ||
          recordedAt.getTime() >= previousRecordedAt;
        const previousConfirmedStatus = String(
          previousConfirmed?.geofence_status || "",
        );

        const shouldNotifyOutsideRange =
          publishAsLatest &&
          geofence.status === "FUERA" &&
          isNewestConfirmedPosition &&
          previousConfirmedStatus !== "FUERA";

        /*
         * Conserva la notificación que ya existe en producción:
         * - avisa la primera confirmación DENTRO del turno;
         * - vuelve a avisar cuando el guardia regresa a DENTRO después de FUERA;
         * - no genera una notificación en cada lectura GPS;
         * - nunca usa una posición vieja/descartada para cambiar el estado.
         */
        const shouldNotifyInsideRange =
          publishAsLatest &&
          geofence.status === "DENTRO" &&
          isNewestConfirmedPosition &&
          previousConfirmedStatus !== "DENTRO";

        const [insertResult]: any = await connection.query(
          `INSERT INTO guard_tracking_positions (
             user_id,
             tracking_role,
             fichaje_entrada_id,
             servicio_id,
             lat,
             lng,
             accuracy_m,
             altitude_m,
             speed_mps,
             heading_deg,
             simulated,
             geofence_status,
             distance_m,
             recorded_at,
             client_uuid
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            trackingRole,
            entryId,
            serviceId || null,
            latFinal,
            lngFinal,
            accuracyFinal,
            altitudeFinal,
            speedFinal,
            headingFinal,
            booleanToTinyInt(simulated),
            geofence.status,
            geofence.distanceM == null ? null : Math.round(geofence.distanceM * 100) / 100,
            recordedAt,
            clientUuid,
          ],
        );

        const positionId = Number(insertResult.insertId);

        if (publishAsLatest) {
          await connection.query(
            `INSERT INTO guard_tracking_latest (
               user_id,
               tracking_role,
               last_position_id,
               fichaje_entrada_id,
               servicio_id,
               lat,
               lng,
               accuracy_m,
               simulated,
               geofence_status,
               distance_m,
               recorded_at,
               received_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))
             ON DUPLICATE KEY UPDATE
               tracking_role = IF(VALUES(recorded_at) > recorded_at, VALUES(tracking_role), tracking_role),
               last_position_id = IF(VALUES(recorded_at) > recorded_at, VALUES(last_position_id), last_position_id),
               fichaje_entrada_id = IF(VALUES(recorded_at) > recorded_at, VALUES(fichaje_entrada_id), fichaje_entrada_id),
               servicio_id = IF(VALUES(recorded_at) > recorded_at, VALUES(servicio_id), servicio_id),
               lat = IF(VALUES(recorded_at) > recorded_at, VALUES(lat), lat),
               lng = IF(VALUES(recorded_at) > recorded_at, VALUES(lng), lng),
               accuracy_m = IF(VALUES(recorded_at) > recorded_at, VALUES(accuracy_m), accuracy_m),
               simulated = IF(VALUES(recorded_at) > recorded_at, VALUES(simulated), simulated),
               geofence_status = IF(VALUES(recorded_at) > recorded_at, VALUES(geofence_status), geofence_status),
               distance_m = IF(VALUES(recorded_at) > recorded_at, VALUES(distance_m), distance_m),
               received_at = IF(VALUES(recorded_at) > recorded_at, VALUES(received_at), received_at),
               recorded_at = GREATEST(recorded_at, VALUES(recorded_at))`,
            [
              userId,
              trackingRole,
              positionId,
              entryId,
              serviceId || null,
              latFinal,
              lngFinal,
              accuracyFinal,
              booleanToTinyInt(simulated),
              geofence.status,
              geofence.distanceM == null
                ? null
                : Math.round(geofence.distanceM * 100) / 100,
              recordedAt,
            ],
          );
        }

        /*
         * Una posición GPS nueva y válida demuestra que el teléfono volvió a
         * comunicarse y que la ubicación está funcionando. Por eso también
         * usamos /location como mecanismo de recuperación del estado de salud.
         *
         * Esto evita que el panel se quede en "Monitoreo interrumpido" si el
         * heartbeat se retrasó o Android no entregó a tiempo el broadcast de
         * reactivación del GPS.
         */
        const [healthRestoreResult]: any = await connection.query(
          `UPDATE guard_tracking_health
           SET gps_enabled = 1,
               tracking_service_active = 1,
               issue_code = NULL,
               issue_started_at = NULL,
               restored_at = NOW(3),
               last_heartbeat_at = NOW(3)
           WHERE user_id = ?
             AND tracking_role = ?
             AND fichaje_entrada_id = ?
             AND issue_code IS NOT NULL`,
          [userId, trackingRole, entryId],
        );

        healthRestoredByLivePosition =
          Number(healthRestoreResult?.affectedRows || 0) > 0;

        if (!healthRestoredByLivePosition) {
          await connection.query(
            `UPDATE guard_tracking_health
             SET gps_enabled = 1,
                 tracking_service_active = 1,
                 last_heartbeat_at = NOW(3)
             WHERE user_id = ?
               AND tracking_role = ?
               AND fichaje_entrada_id = ?`,
            [userId, trackingRole, entryId],
          );
        }

        await connection.commit();

        const distanceRounded =
          geofence.distanceM == null
            ? null
            : Math.round(geofence.distanceM * 100) / 100;

        if (healthRestoredByLivePosition) {
          await publishTrackingHealthRestored(entry);
        }

        const payload = {
          id: positionId,
          user_id: userId,
          tracking_role: trackingRole,
          persona_tipo: trackingRole,
          persona_nombre: String(entry.persona_nombre || trackingRoleLabel(trackingRole)),
          fichaje_entrada_id: entryId,
          servicio_id: serviceId || null,
          servicio_nombre: service?.nombre || entry.lugar_trabajo || null,
          lat: latFinal,
          lng: lngFinal,
          accuracy_m: accuracyFinal,
          simulated: booleanToTinyInt(simulated) === 1,
          geofence_status: geofence.status,
          distance_m: distanceRounded,
          recorded_at: recordedAt.toISOString(),
        };

        /*
         * MUY IMPORTANTE: sólo se emite Socket.IO si este punto se convirtió
         * realmente en la última posición confiable. Antes se emitían también
         * puntos viejos de la cola offline y el mapa podía "saltar" hacia
         * atrás aunque guard_tracking_latest estuviera correcto.
         */
        if (publishAsLatest) {
          io.emit("guard:tracking", payload);
        }

        if (shouldNotifyInsideRange) {
          const guardName = String(
            entry.persona_nombre || trackingRoleLabel(trackingRole),
          );
          const serviceName = String(
            service?.nombre || entry.lugar_trabajo || "Sin servicio",
          );

          const insideMessage =
            previousConfirmedStatus === "FUERA"
              ? `${guardName} regresó dentro del rango GPS de ${serviceName}.`
              : `${guardName} está dentro del rango GPS de ${serviceName}.`;

          try {
            await connection.query(
              `INSERT INTO notificaciones (
                 tipo,
                 mensaje,
                 referencia_id,
                 leida,
                 vista
               ) VALUES (?, ?, ?, 0, 0)`,
              [
                "gps_dentro_rango",
                insideMessage,
                positionId,
              ],
            );

            io.emit("guard:geofence-notification", {
              ...payload,
              guardia_nombre: guardName,
              servicio_nombre: serviceName,
              notification_type: "gps_dentro_rango",
              message: insideMessage,
              alert_created_at: new Date().toISOString(),
            });

            console.log(
              `✅ Confirmación dentro de geocerca guardada para el guardia ${userId}`,
            );
          } catch (notificationError) {
            console.error(
              "[GUARD GEOFENCE INSIDE NOTIFICATION ERROR]",
              notificationError,
            );
          }
        }

        if (shouldNotifyOutsideRange) {
          const guardName = String(
            entry.persona_nombre || trackingRoleLabel(trackingRole),
          );
          const serviceName = String(
            service?.nombre || entry.lugar_trabajo || "Sin servicio",
          );
          const alertMessage =
            `${guardName} salió del rango GPS de ${serviceName}. ` +
            `Distancia: ${distanceRounded?.toFixed(2) || "N/D"} m; ` +
            `radio permitido: ${radiusM} m.`;

          try {
            await connection.query(
              `INSERT INTO notificaciones (
                 tipo,
                 mensaje,
                 referencia_id
               ) VALUES (?, ?, ?)`,
              [
                "gps_fuera_rango",
                alertMessage,
                positionId,
              ],
            );

            console.log(
              `✅ Alerta de geocerca guardada para el guardia ${userId}`,
            );
          } catch (notificationError) {
            console.error(
              "[GUARD GEOFENCE NOTIFICATION ERROR]",
              notificationError,
            );
          }

          const alertPayload = {
            ...payload,
            guardia_nombre: guardName,
            numero_empleado: String(entry.numero_empleado || ""),
            guardia_email: String(entry.persona_email || ""),
            tracking_role: trackingRole,
            persona_tipo: trackingRole,
            servicio_nombre: serviceName,
            servicio_direccion: service?.direccion || null,
            radio_m: radiusM,
            alert_created_at: new Date().toISOString(),
          };

          io.emit(
            "guard:geofence-alert",
            alertPayload,
          );

          void sendGuardOutsideGeofenceNotification({
            nombre: guardName,
            numeroEmpleado: String(entry.numero_empleado || "Sin número"),
            correo: String(entry.persona_email || "Sin correo"),
            servicio: serviceName,
            direccionServicio: String(service?.direccion || "Sin dirección"),
            lat: latFinal,
            lng: lngFinal,
            precisionMetros: accuracyFinal,
            distanciaMetros: distanceRounded,
            radioPermitidoMetros: radiusM,
            fechaHora: new Intl.DateTimeFormat("es-MX", {
              dateStyle: "full",
              timeStyle: "medium",
              timeZone: "America/Mexico_City",
            }).format(recordedAt),
          }).catch((mailError) => {
            console.error(
              "[GUARD GEOFENCE EMAIL ERROR]",
              mailError,
            );
          });
        }

        return res.json({
          success: true,
          item: payload,
          published_live: publishAsLatest,
          live_discard_reason: liveDiscardReason,
          service: service
            ? {
                id: Number(service.id),
                nombre: service.nombre,
                direccion: service.direccion || null,
                gps_lat: serviceLat,
                gps_lng: serviceLng,
                gps_radio_m: radiusM,
              }
            : null,
        });
      } catch (error: any) {
        await connection.rollback();

        if (error?.code === "ER_DUP_ENTRY") {
          const [duplicateRows]: any = await pool.query(
            `SELECT *
             FROM guard_tracking_positions
             WHERE user_id = ?
               AND client_uuid = ?
             LIMIT 1`,
            [userId, clientUuid],
          );

          if (duplicateRows.length > 0) {
            return res.json({
              success: true,
              duplicate: true,
              item: normalizeTrackingRow(duplicateRows[0]),
            });
          }
        }

        throw error;
      } finally {
        connection.release();
      }
    } catch (error: any) {
      console.error("[GUARD TRACKING LOCATION ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo guardar la ubicación del usuario monitoreado.",
      });
    }
  });

  /* ===================================================== */
  /* GUARDIA: ESTADO DE SU SEGUIMIENTO                    */
  /* ===================================================== */

  guardRouter.get("/status", async (req: AuthRequest, res) => {
    const userId = Number(req.user?.id || 0);
    const trackingRole = getTrackingRoleFromRequest(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "No autorizado",
      });
    }

    if (!trackingRole) {
      return res.status(403).json({
        success: false,
        error:
          "El monitoreo GPS operativo sólo está disponible para guardias y supervisores.",
      });
    }

    try {
      const movement = await loadCurrentTrackingMovement(
        userId,
        trackingRole,
      );
      const inShift = movement?.tipo === "IN";

      let latest: any = null;

      if (inShift) {
        const [latestRows]: any = await pool.query(
          `SELECT *
           FROM guard_tracking_latest
           WHERE user_id = ?
             AND tracking_role = ?
             AND fichaje_entrada_id = ?
           LIMIT 1`,
          [
            userId,
            trackingRole,
            Number(movement.id),
          ],
        );

        latest = latestRows[0]
          ? normalizeTrackingRow({
              ...latestRows[0],
              id: latestRows[0].last_position_id,
            })
          : null;
      }

      return res.json({
        success: true,
        in_shift: inShift,
        tracking_role: trackingRole,
        fichaje_entrada_id: inShift
          ? Number(movement.id)
          : null,
        entrada_hora: inShift
          ? movement.hora
          : null,
        service: movement?.servicio_id
          ? {
              id: Number(movement.servicio_id),
              nombre:
                movement.servicio_nombre ||
                movement.lugar_trabajo ||
                null,
              direccion:
                movement.servicio_direccion ||
                null,
              gps_lat: finiteNumber(
                movement.gps_lat,
              ),
              gps_lng: finiteNumber(
                movement.gps_lng,
              ),
              gps_radio_m:
                finiteNumber(
                  movement.gps_radio_m,
                ) || DEFAULT_RADIUS_METERS,
            }
          : null,
        latest,
      });
    } catch (error: any) {
      console.error(
        "[OPERATIONAL TRACKING STATUS ERROR]",
        error?.message || error,
      );

      return res.status(500).json({
        success: false,
        error:
          "No se pudo consultar el estado del seguimiento.",
      });
    }
  });

  /* ===================================================== */
  /* ADMIN: NOTIFICACIONES CON TIMESTAMP ABSOLUTO         */
  /* ===================================================== */

  adminRouter.get("/notifications", async (_req: AuthRequest, res) => {
    try {
      const [rows]: any = await pool.query(
        `SELECT
           id,
           tipo,
           mensaje,
           referencia_id,
           leida,
           vista,
           created_at,
           ROUND(UNIX_TIMESTAMP(created_at) * 1000) AS created_at_ms
         FROM notificaciones
         ORDER BY created_at DESC
         LIMIT 200`,
      );

      return res.json({
        success: true,
        notifications: rows.map((row: any) => ({
          ...row,
          created_at_ms:
            row.created_at_ms == null
              ? null
              : Number(row.created_at_ms),
        })),
      });
    } catch (error: any) {
      console.error(
        "[ADMIN TRACKING NOTIFICATIONS ERROR]",
        error?.message || error,
      );

      return res.status(500).json({
        success: false,
        error: "No se pudieron consultar las notificaciones.",
      });
    }
  });

  /* ===================================================== */
  /* ADMIN: GUARDIAS CON TURNO ACTIVO                     */
  /* ===================================================== */

  adminRouter.get("/active", async (_req: AuthRequest, res) => {
    try {
      const [guardRows]: any = await pool.query(
        `SELECT
           u.id AS user_id,
           u.nombre AS persona_nombre,
           u.numero_empleado,
           'guard' AS tracking_role,
           u.servicio_id,
           s.nombre AS servicio_nombre,
           s.direccion AS servicio_direccion,
           s.gps_lat AS servicio_gps_lat,
           s.gps_lng AS servicio_gps_lng,
           COALESCE(s.gps_radio_m, ?) AS servicio_gps_radio_m,
           f.id AS fichaje_entrada_id,
           f.hora AS entrada_hora,
           gl.last_position_id,
           gl.lat,
           gl.lng,
           gl.accuracy_m,
           gl.simulated,
           gl.geofence_status,
           gl.distance_m,
           gl.recorded_at,
           gl.received_at,
           gh.issue_code AS tracking_issue_code,
           gh.last_heartbeat_at,
           gh.gps_enabled,
           gh.fine_permission,
           gh.coarse_permission,
           gh.background_permission,
           gh.tracking_service_active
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
         LEFT JOIN guard_tracking_latest gl
           ON gl.user_id = u.id
          AND gl.tracking_role = 'guard'
          AND gl.fichaje_entrada_id = f.id
         LEFT JOIN guard_tracking_health gh
           ON gh.user_id = u.id
          AND gh.tracking_role = 'guard'
          AND gh.fichaje_entrada_id = f.id
         WHERE u.role = 'guard'
           AND u.activo = 1
           AND f.tipo = 'IN'`,
        [DEFAULT_RADIUS_METERS],
      );

      const [supervisorRows]: any = await pool.query(
        `SELECT
           u.id AS user_id,
           u.nombre AS persona_nombre,
           u.numero_empleado,
           'supervisor' AS tracking_role,
           sp.servicio_id,
           s.nombre AS servicio_nombre,
           s.direccion AS servicio_direccion,
           s.gps_lat AS servicio_gps_lat,
           s.gps_lng AS servicio_gps_lng,
           COALESCE(s.gps_radio_m, ?) AS servicio_gps_radio_m,
           sp.id AS fichaje_entrada_id,
           sp.hora AS entrada_hora,
           gl.last_position_id,
           gl.lat,
           gl.lng,
           gl.accuracy_m,
           gl.simulated,
           gl.geofence_status,
           gl.distance_m,
           gl.recorded_at,
           gl.received_at,
           gh.issue_code AS tracking_issue_code,
           gh.last_heartbeat_at,
           gh.gps_enabled,
           gh.fine_permission,
           gh.coarse_permission,
           gh.background_permission,
           gh.tracking_service_active
         FROM usuarios u
         INNER JOIN supervisiones sp
           ON sp.id = (
             SELECT sp2.id
             FROM supervisiones sp2
             WHERE sp2.user_id = u.id
             ORDER BY sp2.hora DESC, sp2.id DESC
             LIMIT 1
           )
         LEFT JOIN servicios s
           ON s.id = sp.servicio_id
         LEFT JOIN guard_tracking_latest gl
           ON gl.user_id = u.id
          AND gl.tracking_role = 'supervisor'
          AND gl.fichaje_entrada_id = sp.id
         LEFT JOIN guard_tracking_health gh
           ON gh.user_id = u.id
          AND gh.tracking_role = 'supervisor'
          AND gh.fichaje_entrada_id = sp.id
         WHERE u.role = 'supervisor'
           AND u.activo = 1
           AND sp.tipo = 'IN'`,
        [DEFAULT_RADIUS_METERS],
      );

      const now = Date.now();
      const rows = [...guardRows, ...supervisorRows].sort(
        (a: any, b: any) =>
          String(a.persona_nombre || "").localeCompare(
            String(b.persona_nombre || ""),
            "es",
          ),
      );

      const items = rows.map((row: any) => {
        const recordedAtMs = row.recorded_at
          ? new Date(row.recorded_at).getTime()
          : NaN;
        const ageSeconds = Number.isFinite(recordedAtMs)
          ? Math.max(
              0,
              Math.floor(
                (now - recordedAtMs) / 1000,
              ),
            )
          : null;

        const trackingIssueCode = row.tracking_issue_code
          ? String(row.tracking_issue_code)
          : null;
        const healthStatus = trackingHealthStatus(
          trackingIssueCode as TrackingHealthIssue,
        );

        let trackingStatus = healthStatus || "SIN_UBICACION";

        if (!healthStatus && row.last_position_id) {
          trackingStatus =
            ageSeconds != null &&
            ageSeconds > STALE_AFTER_SECONDS
              ? "SIN_ACTUALIZACION"
              : String(
                  row.geofence_status ||
                    "SIN_GEOCERCA",
                );
        }

        const trackingRole = String(
          row.tracking_role || "guard",
        ) as TrackingRole;
        const personName = String(
          row.persona_nombre ||
            trackingRoleLabel(trackingRole),
        );

        return {
          user_id: Number(row.user_id),
          tracking_role: trackingRole,
          persona_tipo: trackingRole,
          persona_nombre: personName,

          // Alias conservado para no romper clientes antiguos.
          guardia_nombre: personName,

          numero_empleado:
            row.numero_empleado || null,
          fichaje_entrada_id: Number(
            row.fichaje_entrada_id,
          ),
          entrada_hora: row.entrada_hora,
          service: row.servicio_id
            ? {
                id: Number(row.servicio_id),
                nombre:
                  row.servicio_nombre ||
                  null,
                direccion:
                  row.servicio_direccion ||
                  null,
                gps_lat: finiteNumber(
                  row.servicio_gps_lat,
                ),
                gps_lng: finiteNumber(
                  row.servicio_gps_lng,
                ),
                gps_radio_m:
                  finiteNumber(
                    row.servicio_gps_radio_m,
                  ) ||
                  DEFAULT_RADIUS_METERS,
              }
            : null,
          tracking_status: trackingStatus,
          tracking_issue_code: trackingIssueCode,
          last_heartbeat_at: row.last_heartbeat_at || null,
          gps_enabled:
            row.gps_enabled == null ? null : Number(row.gps_enabled) === 1,
          fine_permission:
            row.fine_permission == null ? null : Number(row.fine_permission) === 1,
          coarse_permission:
            row.coarse_permission == null ? null : Number(row.coarse_permission) === 1,
          background_permission:
            row.background_permission == null
              ? null
              : Number(row.background_permission) === 1,
          tracking_service_active:
            row.tracking_service_active == null
              ? null
              : Number(row.tracking_service_active) === 1,
          seconds_since_last_location:
            ageSeconds,
          latest: row.last_position_id
            ? {
                id: Number(
                  row.last_position_id,
                ),
                lat: Number(row.lat),
                lng: Number(row.lng),
                accuracy_m:
                  row.accuracy_m == null
                    ? null
                    : Number(
                        row.accuracy_m,
                      ),
                simulated:
                  Number(
                    row.simulated || 0,
                  ) === 1,
                geofence_status:
                  row.geofence_status ||
                  "SIN_GEOCERCA",
                distance_m:
                  row.distance_m == null
                    ? null
                    : Number(
                        row.distance_m,
                      ),
                recorded_at:
                  row.recorded_at,
                received_at:
                  row.received_at,
              }
            : null,
        };
      });

      return res.json({
        success: true,
        stale_after_seconds:
          STALE_AFTER_SECONDS,
        items,
      });
    } catch (error: any) {
      console.error(
        "[ADMIN TRACKING ACTIVE ERROR]",
        error?.message || error,
      );

      return res.status(500).json({
        success: false,
        error:
          "No se pudo consultar el monitoreo GPS.",
      });
    }
  });

  /* ===================================================== */
  /* ADMIN: DIRECCIÓN REAL DE UNA POSICIÓN GPS            */
  /* ===================================================== */

  adminRouter.get(
    "/reverse-geocode",
    async (req: AuthRequest, res) => {
      const lat = finiteNumber(
        req.query.lat,
      );
      const lng = finiteNumber(
        req.query.lng,
      );

      if (
        lat == null ||
        lat < -90 ||
        lat > 90
      ) {
        return res.status(400).json({
          success: false,
          error: "Latitud inválida.",
        });
      }

      if (
        lng == null ||
        lng < -180 ||
        lng > 180
      ) {
        return res.status(400).json({
          success: false,
          error: "Longitud inválida.",
        });
      }

      try {
        const item =
          await reverseGeocodeWithGoogle(
            lat,
            lng,
          );

        return res.json({
          success: true,
          item,
        });
      } catch (error: any) {
        console.error(
          "[ADMIN TRACKING REVERSE GEOCODE ERROR]",
          error?.message || error,
        );

        return res.status(502).json({
          success: false,
          error:
            error?.message ||
            "No se pudo identificar la dirección de la ubicación actual.",
        });
      }
    },
  );

  /* ===================================================== */
  /* ADMIN: GUARDIAS DISPONIBLES EN EL HISTORIAL GPS      */
  /* ===================================================== */

  adminRouter.get("/history-guards", async (_req: AuthRequest, res) => {
    try {
      const [rows]: any = await pool.query(
        `SELECT
           u.id AS user_id,
           u.nombre AS persona_nombre,
           u.numero_empleado,
           u.role AS tracking_role,
           u.activo,
           COUNT(p.id) AS total_posiciones,
           MIN(p.recorded_at) AS primera_ubicacion,
           MAX(p.recorded_at) AS ultima_ubicacion
         FROM usuarios u
         LEFT JOIN guard_tracking_positions p
           ON p.user_id = u.id
          AND p.tracking_role = u.role
         WHERE u.role IN ('guard', 'supervisor')
         GROUP BY
           u.id,
           u.nombre,
           u.numero_empleado,
           u.role,
           u.activo
         ORDER BY
           u.activo DESC,
           u.role ASC,
           u.nombre ASC`,
      );

      return res.json({
        success: true,
        items: rows.map((row: any) => {
          const trackingRole = String(
            row.tracking_role || "guard",
          ) as TrackingRole;
          const personName = String(
            row.persona_nombre ||
              trackingRoleLabel(trackingRole),
          );

          return {
            user_id: Number(row.user_id),
            tracking_role: trackingRole,
            persona_tipo: trackingRole,
            persona_nombre: personName,
            guardia_nombre: personName,
            numero_empleado:
              row.numero_empleado || null,
            activo: Number(
              row.activo || 0,
            ),
            total_posiciones: Number(
              row.total_posiciones || 0,
            ),
            primera_ubicacion:
              row.primera_ubicacion ||
              null,
            ultima_ubicacion:
              row.ultima_ubicacion ||
              null,
          };
        }),
      });
    } catch (error: any) {
      console.error(
        "[ADMIN TRACKING HISTORY USERS ERROR]",
        error?.message || error,
      );

      return res.status(500).json({
        success: false,
        error:
          "No se pudo consultar la lista de personal del historial GPS.",
      });
    }
  });

  /* ===================================================== */
  /* ADMIN: HISTORIAL DE UN GUARDIA                       */
  /* ===================================================== */

  adminRouter.get("/history/:userId", async (req: AuthRequest, res) => {
    const userId = Number(req.params.userId);
    const entryId = Number(req.query.fichaje_entrada_id || 0);
    const trackingRoleQuery = String(
      req.query.tracking_role || "",
    )
      .trim()
      .toLowerCase();
    const trackingRoleFilter: TrackingRole | null =
      trackingRoleQuery === "guard" ||
      trackingRoleQuery === "supervisor"
        ? (trackingRoleQuery as TrackingRole)
        : null;
    const rawMaxPoints = Number(req.query.max_points || req.query.limit || 1500);
    const maxPoints = Number.isFinite(rawMaxPoints)
      ? Math.max(100, Math.min(Math.floor(rawMaxPoints), 5000))
      : 1500;

    const hasFrom =
      req.query.desde !== null &&
      typeof req.query.desde !== "undefined" &&
      String(req.query.desde).trim() !== "";
    const hasTo =
      req.query.hasta !== null &&
      typeof req.query.hasta !== "undefined" &&
      String(req.query.hasta).trim() !== "";
    const fromDate = parseHistoryDate(req.query.desde);
    const toDate = parseHistoryDate(req.query.hasta);

    if (!userId || Number.isNaN(userId)) {
      return res.status(400).json({
        success: false,
        error: "ID de usuario inválido.",
      });
    }

    if ((hasFrom && !fromDate) || (hasTo && !toDate)) {
      return res.status(400).json({
        success: false,
        error: "El rango de fechas del historial GPS no es válido.",
      });
    }

    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      return res.status(400).json({
        success: false,
        error: "La fecha inicial no puede ser posterior a la fecha final.",
      });
    }

    if (
      fromDate &&
      toDate &&
      toDate.getTime() - fromDate.getTime() > 366 * 24 * 60 * 60 * 1000
    ) {
      return res.status(400).json({
        success: false,
        error: "El historial GPS permite consultar hasta un año por búsqueda.",
      });
    }

    try {
      const filters = ["p.user_id = ?"];
      const filterParams: any[] = [userId];

      if (trackingRoleFilter) {
        filters.push("p.tracking_role = ?");
        filterParams.push(trackingRoleFilter);
      }

      if (entryId) {
        filters.push("p.fichaje_entrada_id = ?");
        filterParams.push(entryId);
      }

      if (fromDate) {
        filters.push("p.recorded_at >= ?");
        filterParams.push(toMysqlDateTime(fromDate));
      }

      if (toDate) {
        filters.push("p.recorded_at <= ?");
        filterParams.push(toMysqlDateTime(toDate));
      }

      const whereSql = filters.join(" AND ");

      const [countRows]: any = await pool.query(
        `SELECT COUNT(*) AS total
         FROM guard_tracking_positions p
         WHERE ${whereSql}`,
        filterParams,
      );

      const total = Number(countRows?.[0]?.total || 0);

      if (total === 0) {
        return res.json({
          success: true,
          items: [],
          meta: {
            total: 0,
            returned: 0,
            sampled: false,
            sample_stride: 1,
            desde: fromDate?.toISOString() || null,
            hasta: toDate?.toISOString() || null,
          },
        });
      }

      /*
       * Un mes puede contener decenas de miles de posiciones. Se conserva la
       * trayectoria completa en la base de datos y se entrega una muestra
       * uniforme para que el mapa siga siendo fluido, incluyendo siempre el
       * primer y el último punto del periodo solicitado.
       */
      const sampleStride = Math.max(1, Math.ceil(total / maxPoints));
      const queryParams = [
        ...filterParams,
        sampleStride,
        total,
        maxPoints + 1,
      ];

      const [rows]: any = await pool.query(
        `SELECT
           ranked.*,
           s.nombre AS servicio_nombre,
           s.direccion AS servicio_direccion
         FROM (
           SELECT
             p.*,
             ROW_NUMBER() OVER (
               ORDER BY p.recorded_at ASC, p.id ASC
             ) AS history_row_number
           FROM guard_tracking_positions p
           WHERE ${whereSql}
         ) ranked
         LEFT JOIN servicios s ON s.id = ranked.servicio_id
         WHERE MOD(ranked.history_row_number - 1, ?) = 0
            OR ranked.history_row_number = ?
         ORDER BY ranked.recorded_at ASC, ranked.id ASC
         LIMIT ?`,
        queryParams,
      );

      return res.json({
        success: true,
        items: rows.map((row: any) => ({
          ...normalizeTrackingRow(row),
          servicio_nombre: row.servicio_nombre || null,
          servicio_direccion: row.servicio_direccion || null,
        })),
        meta: {
          total,
          returned: rows.length,
          sampled: sampleStride > 1,
          sample_stride: sampleStride,
          desde: fromDate?.toISOString() || null,
          hasta: toDate?.toISOString() || null,
        },
      });
    } catch (error: any) {
      console.error("[ADMIN TRACKING HISTORY ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo consultar el historial GPS.",
      });
    }
  });

  /* ===================================================== */
  /* ADMIN: GEOCERCAS DE SERVICIOS                        */
  /* ===================================================== */

  adminRouter.get("/services", async (_req: AuthRequest, res) => {
    try {
      const [rows]: any = await pool.query(
        `SELECT
           id,
           nombre,
           direccion,
           gps_lat,
           gps_lng,
           COALESCE(gps_radio_m, ?) AS gps_radio_m,
           activo
         FROM servicios
         ORDER BY nombre ASC`,
        [DEFAULT_RADIUS_METERS],
      );

      return res.json({
        success: true,
        items: rows.map((row: any) => ({
          id: Number(row.id),
          nombre: row.nombre,
          direccion: row.direccion || null,
          gps_lat: finiteNumber(row.gps_lat),
          gps_lng: finiteNumber(row.gps_lng),
          gps_radio_m: finiteNumber(row.gps_radio_m) || DEFAULT_RADIUS_METERS,
          activo: Number(row.activo || 0),
        })),
      });
    } catch (error: any) {
      console.error("[ADMIN TRACKING SERVICES ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudieron consultar las geocercas de servicios.",
      });
    }
  });

  adminRouter.patch("/services/:id/geofence", async (req: AuthRequest, res) => {
    const serviceId = Number(req.params.id);
    const lat = finiteNumber(req.body?.gps_lat);
    const lng = finiteNumber(req.body?.gps_lng);
    const radius = finiteNumber(req.body?.gps_radio_m);

    if (!serviceId || Number.isNaN(serviceId)) {
      return res.status(400).json({
        success: false,
        error: "ID de servicio inválido.",
      });
    }

    if (lat == null || lat < -90 || lat > 90) {
      return res.status(400).json({
        success: false,
        error: "Latitud de servicio inválida.",
      });
    }

    if (lng == null || lng < -180 || lng > 180) {
      return res.status(400).json({
        success: false,
        error: "Longitud de servicio inválida.",
      });
    }

    const radiusFinal = radius == null ? DEFAULT_RADIUS_METERS : Math.round(radius);

    if (radiusFinal < 25 || radiusFinal > 5000) {
      return res.status(400).json({
        success: false,
        error: "El radio permitido debe estar entre 25 y 5000 metros.",
      });
    }

    try {
      const [serviceRows]: any = await pool.query(
        "SELECT id, nombre FROM servicios WHERE id = ? LIMIT 1",
        [serviceId],
      );

      if (serviceRows.length === 0) {
        return res.status(404).json({
          success: false,
          error: "Servicio no encontrado.",
        });
      }

      await pool.query(
        `UPDATE servicios
         SET gps_lat = ?, gps_lng = ?, gps_radio_m = ?
         WHERE id = ?`,
        [lat, lng, radiusFinal, serviceId],
      );

      return res.json({
        success: true,
        item: {
          id: serviceId,
          nombre: serviceRows[0].nombre,
          gps_lat: lat,
          gps_lng: lng,
          gps_radio_m: radiusFinal,
        },
      });
    } catch (error: any) {
      console.error("[ADMIN TRACKING GEOFENCE ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo guardar la geocerca del servicio.",
      });
    }
  });

  adminRouter.delete("/services/:id/geofence", async (req: AuthRequest, res) => {
    const serviceId = Number(req.params.id);

    if (!serviceId || Number.isNaN(serviceId)) {
      return res.status(400).json({
        success: false,
        error: "ID de servicio inválido.",
      });
    }

    try {
      await pool.query(
        `UPDATE servicios
         SET gps_lat = NULL, gps_lng = NULL, gps_radio_m = ?
         WHERE id = ?`,
        [DEFAULT_RADIUS_METERS, serviceId],
      );

      return res.json({ success: true });
    } catch (error: any) {
      console.error("[ADMIN TRACKING GEOFENCE DELETE ERROR]", error?.message || error);
      return res.status(500).json({
        success: false,
        error: "No se pudo eliminar la geocerca del servicio.",
      });
    }
  });

  const runTrackingHealthWatchdog = async () => {
    try {
      const [rows]: any = await pool.query(
        `SELECT
           gh.id,
           gh.user_id,
           gh.tracking_role,
           gh.fichaje_entrada_id,
           gh.last_heartbeat_at,
           gl.received_at AS last_position_received_at,
           GREATEST(
             gh.last_heartbeat_at,
             COALESCE(gl.received_at, gh.last_heartbeat_at)
           ) AS last_contact_at
         FROM guard_tracking_health gh
         LEFT JOIN guard_tracking_latest gl
           ON gl.user_id = gh.user_id
          AND gl.tracking_role = gh.tracking_role
          AND gl.fichaje_entrada_id = gh.fichaje_entrada_id
         WHERE gh.issue_code IS NULL
           AND TIMESTAMPDIFF(
             SECOND,
             GREATEST(
               gh.last_heartbeat_at,
               COALESCE(gl.received_at, gh.last_heartbeat_at)
             ),
             NOW(3)
           ) > ?
         ORDER BY last_contact_at ASC
         LIMIT 200`,
        [HEALTH_HEARTBEAT_STALE_SECONDS],
      );

      for (const row of rows) {
        const role = String(row.tracking_role || "") as TrackingRole;
        if (role !== "guard" && role !== "supervisor") continue;

        const userId = Number(row.user_id || 0);
        const entryId = Number(row.fichaje_entrada_id || 0);
        if (!userId || !entryId) continue;

        const entry = await loadTrackingEntryContext(userId, role, entryId);
        if (!entry) continue;

        const exitMovement = await loadTrackingExit(userId, role, entry);
        if (exitMovement) continue;

        const [updateResult]: any = await pool.query(
          `UPDATE guard_tracking_health gh
           LEFT JOIN guard_tracking_latest gl
             ON gl.user_id = gh.user_id
            AND gl.tracking_role = gh.tracking_role
            AND gl.fichaje_entrada_id = gh.fichaje_entrada_id
           SET gh.issue_code = 'NO_HEARTBEAT',
               gh.issue_started_at = NOW(3),
               gh.alert_sent_at = NOW(3)
           WHERE gh.id = ?
             AND gh.issue_code IS NULL
             AND TIMESTAMPDIFF(
               SECOND,
               GREATEST(
                 gh.last_heartbeat_at,
                 COALESCE(gl.received_at, gh.last_heartbeat_at)
               ),
               NOW(3)
             ) > ?`,
          [Number(row.id), HEALTH_HEARTBEAT_STALE_SECONDS],
        );

        if (Number(updateResult?.affectedRows || 0) > 0) {
          await publishTrackingHealthIssue({
            entry,
            issueCode: "NO_HEARTBEAT",
            lastHeartbeatAt: row.last_contact_at || row.last_heartbeat_at || null,
          });
        }
      }
    } catch (error: any) {
      console.error("[TRACKING HEALTH WATCHDOG ERROR]", error?.message || error);
    }
  };

  const trackingHealthWatchdog = setInterval(
    () => void runTrackingHealthWatchdog(),
    HEALTH_WATCHDOG_INTERVAL_MS,
  );

  (trackingHealthWatchdog as any)?.unref?.();

  return {
    guardRouter,
    adminRouter,
  };
}
