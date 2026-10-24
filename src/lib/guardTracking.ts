import {
  Capacitor,
  CapacitorHttp,
  registerPlugin,
} from "@capacitor/core";
import type { BackgroundGeolocationPlugin } from "@capacitor-community/background-geolocation";
import { LocalNotifications } from "@capacitor/local-notifications";
import { Geolocation } from "@capacitor/geolocation";

const BackgroundGeolocation =
  registerPlugin<BackgroundGeolocationPlugin>("BackgroundGeolocation");

type JlbsTrackingNativeStatus = {
  active: boolean;
  fichajeEntradaId?: number | null;
  serviceName?: string | null;
};

type JlbsTrackingNativeLocationPermissionStatus = {
  fine: boolean;
  coarse: boolean;
  background: boolean;
  sdkInt: number;
  readyForTracking: boolean;
};

type JlbsTrackingNativeStartResult = {
  started: boolean;
  fichajeEntradaId?: number | null;
  serviceName?: string | null;
};

type JlbsTrackingNativePlugin = {
  start(options: {
    apiUrl: string;
    token: string;
    fichajeEntradaId: number;
    serviceName: string;
  }): Promise<JlbsTrackingNativeStartResult>;

  stop(): Promise<{
    stopped: boolean;
    alreadyStopped?: boolean;
  }>;

  getStatus(): Promise<JlbsTrackingNativeStatus>;

  getDeviceId(): Promise<{
    deviceId?: string | null;
  }>;

  getLocationPermissionStatus():
    Promise<JlbsTrackingNativeLocationPermissionStatus>;

  openLocationSettings(): Promise<{
    opened: boolean;
    fallback?: boolean;
  }>;
};

const JlbsTracking =
  registerPlugin<JlbsTrackingNativePlugin>("JlbsTracking");

const WATCHER_ID_KEY = "jlbs_guard_tracking_watcher_id";
const SESSION_KEY = "jlbs_guard_tracking_session";
const PENDING_KEY = "jlbs_guard_tracking_pending";

const MIN_SEND_INTERVAL_MS = 60_000;
const FORCE_SEND_DISTANCE_METERS = 50;
const MAX_PENDING_POINTS = 3000;
const MAX_FLUSH_PER_PASS = 120;

type TrackingPoint = {
  fichaje_entrada_id: number;
  lat: number;
  lng: number;
  accuracy_m: number | null;
  altitude_m: number | null;
  speed_mps: number | null;
  heading_deg: number | null;
  simulated: boolean;
  recorded_at: string;
  client_uuid: string;
};

type TrackingSession = {
  fichajeEntradaId: number;
  serviceName: string;
  startedAt: string;
};

export type GuardTrackingState = {
  active: boolean;
  fichajeEntradaId: number | null;
  serviceName: string;
  pendingCount: number;
};

export type StartGuardTrackingResult = {
  started: boolean;
  alreadyRunning?: boolean;
  reason?:
    | "NOT_NATIVE"
    | "NO_ACTIVE_SHIFT"
    | "NO_TOKEN"
    | "PERMISSION_DENIED"
    | "CONSENT_REQUIRED";
  fichajeEntradaId?: number;
  serviceName?: string;
};

type StartGuardTrackingParams = {
  apiUrl: string;
  token: string;
  fichajeEntradaId?: number | null;
  serviceName?: string | null;
};

export type GuardTrackingConsentStatus = {
  accepted: boolean;
  requiredVersion: string;
  acceptedAt: string | null;
};

export type GuardLocationPermissionStatus = {
  native: boolean;
  precise: boolean;
  approximate: boolean;
  background: boolean;
  sdkInt: number | null;
  readyForTracking: boolean;
};

/*
 * runtimeWatcherId se conserva únicamente para retirar un watcher legado
 * de @capacitor-community/background-geolocation que pudiera haber quedado
 * guardado por una compilación anterior.
 */
let runtimeWatcherId: string | null = null;
let nativeServiceActive = false;

function normalizeApiUrl(apiUrl: string) {
  return String(apiUrl || "").trim().replace(/\/+$/, "");
}

function createClientUuid() {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }

  return `gps-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}-${Math.random().toString(16).slice(2)}`;
}

function finiteOrNull(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
) {
  const earthRadiusMeters = 6_371_000;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

  const deltaLat = toRadians(lat2 - lat1);
  const deltaLng = toRadians(lng2 - lng1);

  const a =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(deltaLng / 2) ** 2;

  return (
    earthRadiusMeters *
    2 *
    Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  );
}

function readPendingPoints(): TrackingPoint[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function writePendingPoints(points: TrackingPoint[]) {
  localStorage.setItem(
    PENDING_KEY,
    JSON.stringify(points.slice(-MAX_PENDING_POINTS)),
  );

  window.dispatchEvent(
    new CustomEvent("jlbs:guard-tracking-queue-change", {
      detail: {
        pendingCount: Math.min(points.length, MAX_PENDING_POINTS),
      },
    }),
  );
}

function enqueueTrackingPoint(point: TrackingPoint) {
  const pending = readPendingPoints();

  if (
    pending.some(
      (item) => String(item.client_uuid) === String(point.client_uuid),
    )
  ) {
    return;
  }

  pending.push(point);
  writePendingPoints(pending);
}

function readSession(): TrackingSession | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");

    if (
      !raw ||
      !Number(raw.fichajeEntradaId) ||
      typeof raw.startedAt !== "string"
    ) {
      return null;
    }

    return {
      fichajeEntradaId: Number(raw.fichajeEntradaId),
      serviceName: String(raw.serviceName || ""),
      startedAt: String(raw.startedAt),
    };
  } catch {
    return null;
  }
}

function writeSession(session: TrackingSession | null) {
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
    return;
  }

  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function emitTrackingState() {
  const session = readSession();

  window.dispatchEvent(
    new CustomEvent("jlbs:guard-tracking-state", {
      detail: {
        active: Boolean(nativeServiceActive || runtimeWatcherId || session),
        fichajeEntradaId: session?.fichajeEntradaId || null,
        serviceName: session?.serviceName || "",
        pendingCount: readPendingPoints().length,
      } satisfies GuardTrackingState,
    }),
  );
}

async function nativeRequest<T = any>(params: {
  method: "GET" | "POST";
  url: string;
  token: string;
  data?: any;
}) {
  const headers = {
    Authorization: `Bearer ${params.token}`,
    "Content-Type": "application/json",
    
  };

  const response =
    params.method === "GET"
      ? await CapacitorHttp.get({
          url: params.url,
          headers,
        })
      : await CapacitorHttp.post({
          url: params.url,
          headers,
          data: params.data,
        });

  const data = response.data || {};
  const ok =
    response.status >= 200 &&
    response.status < 300 &&
    data?.success !== false;

  return {
    ok,
    status: response.status,
    data: data as T,
  };
}

export async function getGuardTrackingConsent(params: {
  apiUrl: string;
  token: string;
}): Promise<GuardTrackingConsentStatus> {
  const response = await nativeRequest<any>({
    method: "GET",
    url: `${normalizeApiUrl(params.apiUrl)}/api/guard-tracking/consent`,
    token: params.token,
  });

  if (!response.ok) {
    throw new Error(
      response.data?.error ||
        "No se pudo consultar la aceptación del monitoreo GPS.",
    );
  }

  return {
    accepted: Boolean(response.data?.accepted),
    requiredVersion: String(
      response.data?.required_version || "gps_tracking_v1",
    ),
    acceptedAt: response.data?.accepted_at
      ? String(response.data.accepted_at)
      : null,
  };
}

export async function acceptGuardTrackingConsent(params: {
  apiUrl: string;
  token: string;
}): Promise<GuardTrackingConsentStatus> {
  const response = await nativeRequest<any>({
    method: "POST",
    url: `${normalizeApiUrl(params.apiUrl)}/api/guard-tracking/consent`,
    token: params.token,
    data: { accepted: true },
  });

  if (!response.ok) {
    throw new Error(
      response.data?.error ||
        "No se pudo registrar la aceptación del monitoreo GPS.",
    );
  }

  return {
    accepted: Boolean(response.data?.accepted),
    requiredVersion: String(
      response.data?.required_version || "gps_tracking_v1",
    ),
    acceptedAt: response.data?.accepted_at
      ? String(response.data.accepted_at)
      : null,
  };
}

export async function getOperationalTrackingDeviceId() {
  if (!Capacitor.isNativePlatform()) {
    return "";
  }

  const result = await JlbsTracking.getDeviceId();
  return String(result?.deviceId || "").trim();
}

export async function getGuardLocationPermissionStatus():
  Promise<GuardLocationPermissionStatus> {
  if (!Capacitor.isNativePlatform()) {
    return {
      native: false,
      precise: true,
      approximate: true,
      background: true,
      sdkInt: null,
      readyForTracking: true,
    };
  }

  const status = await JlbsTracking.getLocationPermissionStatus();

  return {
    native: true,
    precise: Boolean(status.fine),
    approximate: Boolean(status.coarse),
    background: Boolean(status.background),
    sdkInt: Number.isFinite(Number(status.sdkInt))
      ? Number(status.sdkInt)
      : null,
    readyForTracking: Boolean(status.readyForTracking),
  };
}

export async function openGuardLocationSettings() {
  if (!Capacitor.isNativePlatform()) {
    return { opened: false };
  }

  return JlbsTracking.openLocationSettings();
}

function shouldQueueStatus(status: number) {
  return (
    status === 0 ||
    status === 401 ||
    status === 403 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  );
}

async function sendTrackingPoint(
  apiUrl: string,
  token: string,
  point: TrackingPoint,
) {
  try {
    const response = await nativeRequest({
      method: "POST",
      url: `${normalizeApiUrl(apiUrl)}/api/guard-tracking/location`,
      token,
      data: point,
    });

    if (response.ok) {
      return {
        sent: true,
        permanentFailure: false,
      };
    }

    return {
      sent: false,
      permanentFailure: !shouldQueueStatus(response.status),
    };
  } catch (error) {
    console.warn("[GUARD TRACKING SEND ERROR]", error);

    return {
      sent: false,
      permanentFailure: false,
    };
  }
}

export async function flushPendingGuardTracking(params: {
  apiUrl: string;
  token: string;
}) {
  if (!params.token) {
    return {
      synced: 0,
      remaining: readPendingPoints().length,
    };
  }

  const original = readPendingPoints();

  if (!original.length) {
    return {
      synced: 0,
      remaining: 0,
    };
  }

  const current = [...original];
  let synced = 0;
  let processed = 0;

  while (current.length && processed < MAX_FLUSH_PER_PASS) {
    const point = current[0];

    const result = await sendTrackingPoint(
      params.apiUrl,
      params.token,
      point,
    );

    processed += 1;

    if (result.sent || result.permanentFailure) {
      current.shift();

      if (result.sent) {
        synced += 1;
      }

      continue;
    }

    // Error temporal: conservamos este punto y el resto para el siguiente intento.
    break;
  }

  if (current.length !== original.length) {
    writePendingPoints(current);
  }

  return {
    synced,
    remaining: current.length,
  };
}

async function requestTrackingPermissions() {
  /*
   * La notificación visible es parte del diseño del Foreground Service.
   * En Android 13+ pedimos permiso para que el guardia pueda verla.
   */
  try {
    const currentNotifications =
      await LocalNotifications.checkPermissions();

    if (currentNotifications.display !== "granted") {
      const requestedNotifications =
        await LocalNotifications.requestPermissions();

      if (requestedNotifications.display !== "granted") {
        return false;
      }
    }
  } catch (error) {
    /*
     * En versiones antiguas de Android POST_NOTIFICATIONS no existe.
     * No bloqueamos el GPS únicamente por ese caso.
     */
    console.warn(
      "[GUARD TRACKING NOTIFICATION PERMISSION]",
      error,
    );
  }

  /*
   * Comprobamos primero el permiso normal de ubicación. TimeClockSimple
   * realiza la configuración obligatoria antes del IN, pero esta segunda
   * validación protege el servicio nativo si otra pantalla intenta iniciarlo.
   */
  try {
    const currentLocation =
      await Geolocation.checkPermissions();

    if (
      currentLocation.location !== "granted" &&
      currentLocation.coarseLocation !== "granted"
    ) {
      const requestedLocation =
        await Geolocation.requestPermissions();

      if (
        requestedLocation.location !== "granted" &&
        requestedLocation.coarseLocation !== "granted"
      ) {
        return false;
      }
    }

    /*
     * Para el monitoreo que debe sobrevivir al cierre de la interfaz exigimos
     * ACCESS_FINE_LOCATION + ACCESS_BACKGROUND_LOCATION. En Android 9 o menor
     * el plugin nativo considera background satisfecho automáticamente.
     */
    const nativePermission =
      await getGuardLocationPermissionStatus();

    if (
      nativePermission.native &&
      !nativePermission.readyForTracking
    ) {
      return false;
    }

    return true;
  } catch (error) {
    console.warn(
      "[GUARD TRACKING LOCATION PERMISSION]",
      error,
    );

    return false;
  }
}

async function resolveActiveShift(params: {
  apiUrl: string;
  token: string;
  fichajeEntradaId?: number | null;
  serviceName?: string | null;
}) {
  /*
   * Siempre verificamos el turno con el backend antes de arrancar un watcher.
   * Así un resumen viejo de localStorage o un cambio de usuario en el mismo
   * teléfono nunca puede iniciar tracking para un fichaje que no le pertenece.
   */
  const response = await nativeRequest<any>({
    method: "GET",
    url: `${normalizeApiUrl(params.apiUrl)}/api/guard-tracking/status`,
    token: params.token,
  });

  if (!response.ok || !response.data?.in_shift) {
    return {
      inShift: false,
      fichajeEntradaId: null,
      serviceName: "",
    };
  }

  const serverEntryId = Number(
    response.data?.fichaje_entrada_id || 0,
  );

  if (!serverEntryId) {
    return {
      inShift: false,
      fichajeEntradaId: null,
      serviceName: "",
    };
  }

  const expectedEntryId = Number(
    params.fichajeEntradaId || 0,
  );

  if (
    expectedEntryId > 0 &&
    expectedEntryId !== serverEntryId
  ) {
    console.warn(
      "[GUARD TRACKING ENTRY MISMATCH]",
      {
        expectedEntryId,
        serverEntryId,
      },
    );
  }

  return {
    inShift: true,
    fichajeEntradaId: serverEntryId,
    serviceName: String(
      response.data?.service?.nombre ||
        params.serviceName ||
        "",
    ),
  };
}

async function removeKnownWatcher() {
  const storedWatcherId =
    runtimeWatcherId ||
    localStorage.getItem(WATCHER_ID_KEY) ||
    "";

  if (storedWatcherId) {
    try {
      await BackgroundGeolocation.removeWatcher({
        id: storedWatcherId,
      });
    } catch (error) {
      // Si el WebView se reinició, el id guardado puede ya no existir.
      console.warn(
        "[GUARD TRACKING REMOVE OLD WATCHER]",
        error,
      );
    }
  }

  runtimeWatcherId = null;
  localStorage.removeItem(WATCHER_ID_KEY);
}

export async function startGuardTracking(
  params: StartGuardTrackingParams,
): Promise<StartGuardTrackingResult> {
  const apiUrl = normalizeApiUrl(params.apiUrl);
  const token = String(params.token || "").trim();

  if (!token) {
    return {
      started: false,
      reason: "NO_TOKEN",
    };
  }

  if (!Capacitor.isNativePlatform()) {
    return {
      started: false,
      reason: "NOT_NATIVE",
    };
  }

  try {
    const consent = await getGuardTrackingConsent({
      apiUrl,
      token,
    });

    if (!consent.accepted) {
      await stopGuardTracking();

      return {
        started: false,
        reason: "CONSENT_REQUIRED",
      };
    }
  } catch (error) {
    console.warn(
      "[GUARD TRACKING CONSENT VERIFY ERROR]",
      error,
    );
    throw error;
  }

  /*
   * La fuente de verdad continúa siendo el backend.
   * Nunca arrancamos el servicio nativo sólo porque localStorage diga
   * que había una jornada anterior.
   */
  const activeShift = await resolveActiveShift({
    apiUrl,
    token,
    fichajeEntradaId: params.fichajeEntradaId,
    serviceName: params.serviceName,
  });

  if (
    !activeShift.inShift ||
    !activeShift.fichajeEntradaId
  ) {
    await stopGuardTracking();

    return {
      started: false,
      reason: "NO_ACTIVE_SHIFT",
    };
  }

  const permissionsGranted =
    await requestTrackingPermissions();

  if (!permissionsGranted) {
    window.dispatchEvent(
      new CustomEvent(
        "jlbs:guard-tracking-permission-error",
      ),
    );

    return {
      started: false,
      reason: "PERMISSION_DENIED",
    };
  }

  /*
   * Elimina únicamente un watcher legado que pudiera existir después
   * de actualizar desde una APK anterior. El nuevo seguimiento NO usa
   * callbacks JavaScript de BackgroundGeolocation.
   */
  await removeKnownWatcher();

  const session: TrackingSession = {
    fichajeEntradaId: activeShift.fichajeEntradaId,
    serviceName: activeShift.serviceName,
    startedAt: new Date().toISOString(),
  };

  /*
   * Antes de iniciar el nuevo servicio intentamos vaciar la cola antigua
   * de JavaScript. JlbsTrackingService mantiene después su propia cola
   * nativa en SharedPreferences si se pierde Internet.
   */
  void flushPendingGuardTracking({
    apiUrl,
    token,
  }).catch((error) => {
    console.warn(
      "[GUARD TRACKING LEGACY QUEUE FLUSH ERROR]",
      error,
    );
  });

  try {
    const currentNativeStatus =
      await JlbsTracking.getStatus().catch(() => null);

    const alreadyRunning =
      Boolean(currentNativeStatus?.active) &&
      Number(
        currentNativeStatus?.fichajeEntradaId || 0,
      ) === session.fichajeEntradaId;

    /*
     * Incluso si ya estaba activo volvemos a llamar start().
     * Así el servicio recibe el token/API vigentes después de que el
     * usuario vuelva a abrir JLBS o renueve su sesión.
     */
    const nativeResult = await JlbsTracking.start({
      apiUrl,
      token,
      fichajeEntradaId: session.fichajeEntradaId,
      serviceName: session.serviceName,
    });

    if (nativeResult?.started === false) {
      throw new Error(
        "Android no pudo iniciar el servicio GPS nativo.",
      );
    }

    nativeServiceActive = true;
    writeSession(session);
    emitTrackingState();

    return {
      started: true,
      alreadyRunning,
      fichajeEntradaId: session.fichajeEntradaId,
      serviceName: session.serviceName,
    };
  } catch (error: any) {
    nativeServiceActive = false;
    writeSession(null);
    emitTrackingState();

    console.error(
      "[GUARD TRACKING NATIVE START ERROR]",
      error,
    );

    const message = String(
      error?.message || error || "",
    ).toLowerCase();

    if (
      error?.code === "NOT_AUTHORIZED" ||
      message.includes("permission") ||
      message.includes("permiso")
    ) {
      return {
        started: false,
        reason: "PERMISSION_DENIED",
      };
    }

    throw error;
  }
}

export async function stopGuardTracking() {
  let nativeStopError: unknown = null;

  if (Capacitor.isNativePlatform()) {
    try {
      await JlbsTracking.stop();
    } catch (error) {
      nativeStopError = error;

      console.warn(
        "[GUARD TRACKING NATIVE STOP ERROR]",
        error,
      );
    }
  }

  /*
   * También limpia cualquier watcher legado de la versión anterior.
   */
  await removeKnownWatcher();

  nativeServiceActive = false;
  writeSession(null);
  emitTrackingState();

  /*
   * No dejamos una excepción de UI impedir que App.tsx continúe con el
   * OUT. JlbsTrackingService además verifica periódicamente /status y,
   * si el backend ya muestra OUT, se apaga de forma autónoma.
   */
  if (nativeStopError) {
    console.warn(
      "[GUARD TRACKING STOP FALLBACK]",
      "El servicio verificará el cierre del turno con el backend.",
    );
  }
}

export async function reconcileGuardTracking(params: {
  apiUrl: string;
  token: string;
  shouldTrack: boolean;
  fichajeEntradaId?: number | null;
  serviceName?: string | null;
}) {
  if (!params.shouldTrack) {
    await stopGuardTracking();

    return {
      started: false,
      reason: "NO_ACTIVE_SHIFT" as const,
    };
  }

  return startGuardTracking({
    apiUrl: params.apiUrl,
    token: params.token,
    fichajeEntradaId: params.fichajeEntradaId,
    serviceName: params.serviceName,
  });
}

export function getGuardTrackingState(): GuardTrackingState {
  const session = readSession();

  return {
    active: Boolean(nativeServiceActive || runtimeWatcherId || session),
    fichajeEntradaId:
      session?.fichajeEntradaId || null,
    serviceName: session?.serviceName || "",
    pendingCount: readPendingPoints().length,
  };
}

export function getPendingGuardTrackingCount() {
  return readPendingPoints().length;
}
