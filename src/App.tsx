import React, { useEffect, useMemo, useState } from "react";
import {
  Shield,
  ArrowRight,
  ChevronRight,
  ClipboardList,
  Clock3,
  MapPinned,
  CircleAlert,
  FileText,
  Activity,
  ArrowUpRight,
  Eye,
  CalendarDays,
  Wifi,
  WifiOff,
  RefreshCw,
  Truck,
  Megaphone,
  CalendarCheck2,
  Siren,
  FolderOpen,
  ShieldCheck,
  Menu,
} from "lucide-react";
import { motion } from "framer-motion";
import { LocalNotifications } from "@capacitor/local-notifications";
import {
  consumePendingPushNavigation,
  deactivatePushDevice,
  hasRegisteredPushToken,
  installPushNotificationListeners,
  pushNotificationEvents,
  registerPushDevice,
} from "./lib/pushNotifications";
import { cn } from "./lib/utils";
import TimeClockSimple from "./components/TimeClockSimple";
import SupervisorReportSimple from "./components/SupervisorReportSimple";
import SupervisorHistorySimple from "./components/SupervisorHistorySimple";
import SupervisorGuardHistorySimple from "./components/SupervisorGuardHistorySimple";
import UnitInspectionSimple from "./components/UnitInspectionSimple";
import GuardHistorySimple from "./components/GuardHistorySimple";
import GuardAnnouncementsView, {
  type GuardAnnouncement,
} from "./components/GuardAnnouncementsView";
import GuardRestDaysView, {
  type GuardRestDay,
} from "./components/GuardRestDaysView";
import GuardEmergencyView from "./components/GuardEmergencyView";
import GuardDocumentsView, {
  type GuardDocumentsSummary,
} from "./components/GuardDocumentsView";
import { usePhotoVerificationRuntime } from "./components/PhotoVerificationRuntime";
import SupervisorScheduleSimple from "./components/SupervisorScheduleSimple";
import AdminAttendanceView from "./components/AdminAttendanceView";
import AdminDocumentsView from "./components/AdminDocumentsView";
import PrivacyInfoView from "./components/PrivacyInfoView";
import AppMenuDrawer from "./components/AppMenuDrawer";
import OperativoApp, {
  OPERATIVO_CACHE_KEYS,
  type OperativoView,
} from "./components/OperativoApp";
import SettingsView from "./components/SettingsView";
import logoJLBS from "./assets/logo-jlbs.jpeg";
import {
  getPendingNoveltyPreviews,
  getPendingPunchPreviews,
  offlineQueueEvents,
  syncPendingRequests,
  useConnectivity,
  useOfflineQueueCount,
} from "./lib/offlineSync";
import {
  acceptGuardTrackingConsent,
  flushPendingGuardTracking,
  getGuardTrackingConsent,
  getGuardTrackingState,
  reconcileGuardTracking,
  type GuardTrackingState,
} from "./lib/guardTracking";

type Shift = "Matutino" | "Nocturno" | "12x12" | "24x24" | "48x48";
type UserRole = "guard" | "supervisor" | "admin" | "operativo";
type MobileRole = "guard" | "supervisor" | "operativo";

const MOBILE_ROLES: string[] = ["guard", "supervisor", "operativo"];

function isMobileRole(role: unknown): role is MobileRole {
  return MOBILE_ROLES.includes(String(role || ""));
}
type Screen =
  | "welcome"
  | "auth"
  | "verify"
  | "dashboard"
  | "timeclock"
  | "guard-history"
  | "unit-inspection"
  | "guard-announcements"
  | "guard-rest-days"
  | "guard-documents"
  | "guard-emergency"
  | "supervisor"
  | "supervisor-history"
  | "supervisor-guards-history"
  | "supervisor-schedule"
  | "privacy"
  | "settings"
  | "admin";

type AdminUserRow = {
  id: number;
  nombre: string;
  email: string;
  turno: Shift;
  role: UserRole;
  activo: number;
  verificado: number;
  area?: string | null;
};

type SupervisorHistoryItem = {
  id: number;
  servicio_id: number;
  servicio_nombre: string;
  tipo: "IN" | "OUT";
  turno: Shift;
  novedades: string | null;
  lat: number | null;
  lng: number | null;
  foto_url: string | null;
  fecha: string;
  hora: string;
};

type SupervisorGuardPunchItem = {
  id: number;
  user_id: number;
  guardia_nombre: string;
  guardia_email: string;
  tipo: "IN" | "OUT";
  turno: Shift;
  lugar_trabajo: string;
  jornada: string;
  fecha: string;
  hora: string;
  lat: number | null;
  lng: number | null;
  foto_url: string | null;
};

type GuardHistoryItem = {
  id: number | string;
  tipo: "IN" | "OUT";
  turno?: string;
  servicio: string;
  fecha: string;
  hora: string;
  foto_url?: string | null;
  lat?: number | null;
  lng?: number | null;
};

type GuardShiftSummary = {
  in_shift: boolean;
  open_entry: null | {
    id: number | string;
    hora: string;
    turno: string;
    jornada: string;
    lugar_trabajo: string;
  };
  elapsed_seconds: number;
  novelty_count: number;
  novelties: Array<{
    id: number | string;
    novedad: string;
    creado_en: string;
    local_pending?: boolean;
  }>;
};

type GuardInspectionStatus = {
  in_shift: boolean;
  requires_inspection: boolean;
  overdue: boolean;
  due_at: string | null;
  message: string;
  interval_minutes?: number;
  first_grace_minutes?: number;
  assigned_unit?: null | {
    id: number;
    nombre: string;
  };
  effective_unit?: null | {
    id: number | null;
    nombre: string;
    source: "assigned" | "manual";
  };
  latest_inspection?: null | {
    id: number;
    unidad: string;
    hora: string;
  };
};

type ScheduledSupervisionToAttend = {
  id: number;
  fecha: string;
  hora: string;
  hora_fin?: string | null;
  observaciones?: string | null;
  estado?: string;
  servicio_id: number;
  servicio_nombre: string;
  servicio_direccion?: string | null;
};

const isAdminWebRoute =
  typeof window !== "undefined" && window.location.pathname.startsWith("/admin");

const MOBILE_SESSION_KEY = "jlbs_mobile_session_v1";

type PersistedMobileSession = {
  token: string;
  user: {
    nombre: string;
    email: string;
    turno: string;
    role: MobileRole;
  };
  savedAt: string;
};

function isJwtExpired(token: string) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return true;

    const normalized = parts[1]
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const padded =
      normalized +
      "=".repeat((4 - (normalized.length % 4)) % 4);

    const payload = JSON.parse(atob(padded));
    const exp = Number(payload?.exp || 0);

    /*
     * Los JWT nuevos de JLBS no tienen expiración automática.
     * Si el token es un JWT válido pero no contiene "exp",
     * NO debe considerarse vencido: el backend seguirá validando
     * que la cuenta exista, esté activa y verificada mediante /api/auth/me.
     */
    if (!exp) return false;

    return exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

function readPersistedMobileSession(): PersistedMobileSession | null {
  try {
    const raw = localStorage.getItem(MOBILE_SESSION_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as PersistedMobileSession;

    if (
      !parsed?.token ||
      !parsed?.user?.nombre ||
      !isMobileRole(parsed?.user?.role) ||
      isJwtExpired(parsed.token)
    ) {
      localStorage.removeItem(MOBILE_SESSION_KEY);
      return null;
    }

    return parsed;
  } catch {
    localStorage.removeItem(MOBILE_SESSION_KEY);
    return null;
  }
}

function writePersistedMobileSession(session: PersistedMobileSession) {
  localStorage.setItem(MOBILE_SESSION_KEY, JSON.stringify(session));
}

function clearPersistedMobileSession() {
  localStorage.removeItem(MOBILE_SESSION_KEY);
}

function formatDateTime(value: any) {
  const d = value ? new Date(value) : null;
  if (!d || isNaN(d.getTime())) return { date: "-", time: "-", dateKey: "" };

  const date = d.toLocaleDateString("es-MX", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "2-digit",
  });

  const time = d.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
  });

  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");

  return {
    date,
    time,
    dateKey: `${yyyy}-${mm}-${dd}`,
  };
}

function formatOnlyTime(value: Date) {
  return value.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Buen día";
  if (hour < 19) return "Buenas tardes";
  return "Buenas noches";
}

function formatElapsedTime(seconds: number) {
  const safeSeconds = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  return `${String(hours).padStart(2, "0")} h ${String(minutes).padStart(2, "0")} min`;
}

function formatDueTime(value?: string | null) {
  if (!value) return "Sin horario";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Sin horario";
  return date.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRestDashboardLabel(value?: string | null) {
  if (!value) return "Sin descansos próximos";

  const clean = String(value).slice(0, 10);
  const [year, month, day] = clean.split("-").map(Number);
  const date = new Date(year, month - 1, day);

  if (Number.isNaN(date.getTime())) return "Fecha no disponible";

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  date.setHours(0, 0, 0, 0);
  const remaining = Math.round((date.getTime() - today.getTime()) / 86400000);

  if (remaining === 0) return "Hoy es tu descanso";
  if (remaining === 1) return "Descanso mañana";

  return date.toLocaleDateString("es-MX", {
    weekday: "short",
    day: "2-digit",
    month: "short",
  });
}

function normalizeRestDateKey(value?: string | Date | null) {
  if (!value) return "";

  if (typeof value === "string") {
    const clean = value.trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}


function supervisorSummaryTodayLabel(tipo?: string) {
  return String(tipo || "").toUpperCase() === "IN" ? "Entrada" : "Salida";
}

function supervisorSummaryTodayValue(value?: string) {
  return value || "";
}

export default function App() {
  /*
   * La sesión móvil se conserva en el dispositivo. Cerrar JLBS desde
   * aplicaciones recientes reinicia React, pero no elimina localStorage.
   *
   * No guardamos la contraseña: únicamente el JWT y los datos mínimos del
   * perfil necesarios para reconstruir la sesión.
   */
  const [initialMobileSession] = useState<PersistedMobileSession | null>(() =>
    isAdminWebRoute ? null : readPersistedMobileSession(),
  );

  const [screen, setScreen] = useState<Screen>(
    isAdminWebRoute
      ? "admin"
      : initialMobileSession
        ? "dashboard"
        : "welcome",
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [operativoView, setOperativoView] = useState<OperativoView>("home");
  const [inspectionOrigin, setInspectionOrigin] =
    useState<"dashboard" | "exit">("dashboard");
  const [resumeExitAfterInspection, setResumeExitAfterInspection] =
    useState(false);

  const [guardName, setGuardName] = useState(
    initialMobileSession?.user.nombre || "",
  );
  const [email, setEmail] = useState(
    initialMobileSession?.user.email || "",
  );
  const [password, setPassword] = useState("");
  const [shift, setShift] = useState<Shift>(
    (initialMobileSession?.user.turno as Shift) || "Matutino",
  );

  const [isRegistering, setIsRegistering] = useState(false);
  const [isLoggedIn, setIsLoggedIn] = useState(
    Boolean(initialMobileSession?.token),
  );

  /*
   * Pantalla corporativa de entrada.
   * - Si el teléfono ya tiene una sesión guardada, aparece cada vez que
   *   Android vuelve a crear la app.
   * - Después de un inicio de sesión nuevo también aparece antes del dashboard.
   */
  const [showCompanySplash, setShowCompanySplash] = useState(
    Boolean(initialMobileSession?.token),
  );

  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  const [isDemoMode, setIsDemoMode] = useState(false);
  const [userRole, setUserRole] = useState<UserRole | "">(
    initialMobileSession?.user.role || "",
  );

  const API_URL = import.meta.env.VITE_API_URL || "https://api.jlbservicios.com";
  const [authToken, setAuthToken] = useState<string>(
    initialMobileSession?.token || "",
  );
  const { isOnline } = useConnectivity(API_URL);
  const { pendingCount, refreshPendingCount } =
    useOfflineQueueCount(authToken);

  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",

  };

  /*
   * El splash dura lo suficiente para mostrar la identidad de JLBS sin
   * hacer lenta la entrada al sistema. No cierra ni altera la sesión.
   */
  useEffect(() => {
    if (
      isAdminWebRoute ||
      !isLoggedIn ||
      !showCompanySplash
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      setShowCompanySplash(false);
    }, 5000);

    return () => window.clearTimeout(timer);
  }, [isLoggedIn, showCompanySplash]);

  /*
   * Al recuperar una sesión guardada, validamos el JWT contra el backend
   * cuando hay conexión. Si el teléfono está temporalmente sin internet,
   * mantenemos la sesión local para no romper el trabajo offline.
   */
  useEffect(() => {
    if (
      isAdminWebRoute ||
      isDemoMode ||
      !isLoggedIn ||
      !authToken ||
      !isOnline ||
      !isMobileRole(userRole)
    ) {
      return;
    }

    let cancelled = false;

    const invalidateSession = async () => {
      clearPersistedMobileSession();

      if (userRole === "guard") {
        try {
          await reconcileGuardTracking({
            apiUrl: API_URL,
            token: authToken,
            shouldTrack: false,
          });
        } catch (trackingError) {
          console.warn(
            "[PERSISTED SESSION TRACKING STOP ERROR]",
            trackingError,
          );
        }
      }

      if (cancelled) return;

      setIsLoggedIn(false);
      setAuthToken("");
      setGuardName("");
      setEmail("");
      setPassword("");
      setShift("Matutino");
      setUserRole("");
      setIsDemoMode(false);
      setScreen("auth");
      setError(
        "Tu sesión terminó o ya no es válida. Inicia sesión nuevamente.",
      );
    };

    const validatePersistedSession = async () => {
      try {
        const response = await fetch(`${API_URL}/api/auth/me`, {
          headers: {
            ...baseHeaders,
            Authorization: `Bearer ${authToken}`,
          },
          cache: "no-store",
        });

        const data: any = await response.json().catch(() => ({}));

        if (!response.ok || !data?.success) {
          if ([401, 403, 404].includes(response.status)) {
            await invalidateSession();
          }
          return;
        }

        const role = String(data.user?.role || "") as UserRole;

        if (
          !isMobileRole(role) ||
          Number(data.user?.activo) !== 1 ||
          Number(data.user?.verificado) !== 1
        ) {
          await invalidateSession();
          return;
        }

        if (cancelled) return;

        const nombre = String(data.user?.nombre || guardName || "");
        const userEmail = String(data.user?.email || email || "");
        const userShift = String(
          data.user?.turno ||
            (role === "guard" ? shift : "") ||
            "",
        );

        setGuardName(nombre);
        setEmail(userEmail);
        setUserRole(role);

        if (role === "guard") {
          setShift((userShift as Shift) || "Matutino");
        }

        writePersistedMobileSession({
          token: authToken,
          user: {
            nombre,
            email: userEmail,
            turno: userShift,
            role: role as MobileRole,
          },
          savedAt: new Date().toISOString(),
        });
      } catch (sessionError) {
        /*
         * Error de red != sesión inválida. Conservamos la sesión para que el
         * guardia/supervisor pueda abrir JLBS y usar las funciones offline.
         */
        console.warn(
          "[PERSISTED SESSION VALIDATION ERROR]",
          sessionError,
        );
      }
    };

    void validatePersistedSession();

    return () => {
      cancelled = true;
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, authToken, userRole, isOnline, isDemoMode]);

  const [verifyEmail, setVerifyEmail] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [resendLoading, setResendLoading] = useState(false);

  const [supervisorItems, setSupervisorItems] = useState<SupervisorHistoryItem[]>([]);
  const [supervisorSummaryLoading, setSupervisorSummaryLoading] = useState(false);
  const [supervisorGuardPunches, setSupervisorGuardPunches] = useState<SupervisorGuardPunchItem[]>(
    []
  );
  const [supervisorGuardPunchesLoading, setSupervisorGuardPunchesLoading] = useState(false);
  const [dashboardNow, setDashboardNow] = useState(new Date());
  const [supervisorHistoryFilter, setSupervisorHistoryFilter] = useState<"all" | "today">("all");

  const [guardHistoryItems, setGuardHistoryItems] = useState<GuardHistoryItem[]>([]);
  const [guardHistoryLoading, setGuardHistoryLoading] = useState(false);
  const [guardHistoryError, setGuardHistoryError] = useState("");

  const [guardShiftSummary, setGuardShiftSummary] = useState<GuardShiftSummary | null>(() => {
    try {
      return JSON.parse(localStorage.getItem("jlbs_shift_summary") || "null");
    } catch {
      return null;
    }
  });
  const [guardInspectionStatus, setGuardInspectionStatus] =
    useState<GuardInspectionStatus | null>(() => {
      try {
        return JSON.parse(localStorage.getItem("jlbs_inspection_status") || "null");
      } catch {
        return null;
      }
    });
  const [guardOperationalLoading, setGuardOperationalLoading] = useState(false);
  const [syncingOffline, setSyncingOffline] = useState(false);

  const [guardTrackingConsentChecked, setGuardTrackingConsentChecked] = useState(false);
  const [guardTrackingConsentAccepted, setGuardTrackingConsentAccepted] = useState(false);
  const [guardTrackingConsentVersion, setGuardTrackingConsentVersion] = useState("gps_tracking_v1");
  const [guardTrackingConsentAcceptedAt, setGuardTrackingConsentAcceptedAt] = useState<string | null>(null);
  const [guardTrackingConsentLoading, setGuardTrackingConsentLoading] = useState(false);
  const [guardTrackingConsentAccepting, setGuardTrackingConsentAccepting] = useState(false);
  const [guardTrackingConsentConfirmed, setGuardTrackingConsentConfirmed] = useState(false);
  const [guardTrackingConsentError, setGuardTrackingConsentError] = useState("");
  const [guardTrackingState, setGuardTrackingState] = useState<GuardTrackingState>(() =>
    getGuardTrackingState(),
  );

  const [guardAnnouncements, setGuardAnnouncements] = useState<GuardAnnouncement[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("jlbs_guard_announcements") || "[]");
    } catch {
      return [];
    }
  });
  const [guardRestDays, setGuardRestDays] = useState<GuardRestDay[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("jlbs_guard_rest_days") || "[]");
    } catch {
      return [];
    }
  });
  const [guardDocumentsSummary, setGuardDocumentsSummary] =
    useState<GuardDocumentsSummary | null>(() => {
      try {
        return JSON.parse(
          localStorage.getItem("jlbs_guard_documents_summary") || "null",
        );
      } catch {
        return null;
      }
    });

  const saveGuardDocumentsSummary = (summary: GuardDocumentsSummary) => {
    setGuardDocumentsSummary(summary);
    try {
      localStorage.setItem(
        "jlbs_guard_documents_summary",
        JSON.stringify(summary),
      );
    } catch {
      // Sin almacenamiento disponible: solo se pierde la caché del resumen.
    }
  };
  /*
   * El descanso de HOY se calcula desde la programación vigente que devuelve
   * el servidor. Si administración mueve o elimina la fecha, guardRestDays se
   * refresca por push, al volver a primer plano y cada minuto.
   */
  const guardTodayRestDay = useMemo(() => {
    const todayKey = normalizeRestDateKey(dashboardNow);

    return (
      guardRestDays.find(
        (item) => normalizeRestDateKey(item?.fecha) === todayKey,
      ) || null
    );
  }, [guardRestDays, dashboardNow]);

  const [guardPhaseOneLoading, setGuardPhaseOneLoading] = useState(false);

  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [adminToken, setAdminToken] = useState("");
  const [adminProfile, setAdminProfile] = useState<{
    nombre: string;
    email: string;
    role: UserRole;
  } | null>(null);

  const [adminError, setAdminError] = useState("");
  const [adminSuccess, setAdminSuccess] = useState("");
  const [adminLoginLoading, setAdminLoginLoading] = useState(false);
  const [isAdminLoading, setIsAdminLoading] = useState(false);

  const [adminUsers, setAdminUsers] = useState<AdminUserRow[]>([]);
  const [dbType, setDbType] = useState<string>("Desconocido");
  const [adminAttendanceItems, setAdminAttendanceItems] = useState<any[]>([]);
  const [adminLastRegisters, setAdminLastRegisters] = useState<any[]>([]);
  const [adminAttendanceLoading, setAdminAttendanceLoading] = useState(false);
  const [adminLastRegistersLoading, setAdminLastRegistersLoading] = useState(false);
  const [adminAttendanceStartDate, setAdminAttendanceStartDate] = useState(
    () => getCurrentWeekRange().start
  );
  const [adminAttendanceEndDate, setAdminAttendanceEndDate] = useState(
    () => getCurrentWeekRange().end
  );

  const [newUserNombre, setNewUserNombre] = useState("");
  const [newUserEmail, setNewUserEmail] = useState("");
  const [newUserPassword, setNewUserPassword] = useState("");
  const [newUserTurnoId, setNewUserTurnoId] = useState("");
  const [newUserServicioId, setNewUserServicioId] = useState("");
  const [adminShiftOptions, setAdminShiftOptions] = useState<
    { id: number; nombre: string; descripcion?: string | null }[]
  >([]);
  const [adminServiceOptions, setAdminServiceOptions] = useState<
    { id: number; nombre: string; turno_id?: number | null }[]
  >([]);
  const [newUserRole, setNewUserRole] = useState<UserRole>("guard");
  const [newUserArea, setNewUserArea] = useState("");
  const [creatingAdminUser, setCreatingAdminUser] = useState(false);

  const [scheduledSupervisionToAttend, setScheduledSupervisionToAttend] =
    useState<ScheduledSupervisionToAttend | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setDashboardNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  const saveLocalUser = (user: any) => {
    const users = JSON.parse(localStorage.getItem("jlbs_users") || "[]");
    users.push(user);
    localStorage.setItem("jlbs_users", JSON.stringify(users));
  };

  const getLocalUsers = () => JSON.parse(localStorage.getItem("jlbs_users") || "[]");

  const goToAppHome = () => {
    if (typeof window !== "undefined") {
      window.location.href = "/";
    }
  };

  const parseResponse = async (res: Response) => {
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return res.json().catch(() => ({}));
    }
    const text = await res.text().catch(() => "");
    return { _raw: text };
  };

  const fetchSupervisorSummary = async () => {
    if (!authToken || userRole !== "supervisor") return;

    setSupervisorSummaryLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/supervision/history?limit=100`, {
        method: "GET",
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${authToken}`,
        },
      });

      const data: any = await parseResponse(res);

      if (!res.ok || !data.success) {
        throw new Error(data.error || "No se pudo cargar el resumen de supervisión.");
      }

      setSupervisorItems(data.items || []);
    } catch (err) {
      console.error("[SUPERVISOR SUMMARY ERROR]", err);
      setSupervisorItems([]);
    } finally {
      setSupervisorSummaryLoading(false);
    }
  };

  const fetchGuardPunchesForSupervisor = async () => {
    if (!authToken || userRole !== "supervisor") return;

    setSupervisorGuardPunchesLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/supervision/guards/history?limit=20`, {
        method: "GET",
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${authToken}`,
        },
      });

      const data: any = await parseResponse(res);

      if (!res.ok || !data.success) {
        throw new Error(data.error || "No se pudo cargar el historial de guardias.");
      }

      setSupervisorGuardPunches(data.items || []);
    } catch (err) {
      console.error("[SUPERVISOR GUARD PUNCHES ERROR]", err);
      setSupervisorGuardPunches([]);
    } finally {
      setSupervisorGuardPunchesLoading(false);
    }
  };

  useEffect(() => {
    if (isLoggedIn && screen === "dashboard" && userRole === "supervisor") {
      fetchSupervisorSummary();
      fetchGuardPunchesForSupervisor();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, screen, userRole, authToken]);

  const normalizeGuardHistoryItem = (item: any, index: number): GuardHistoryItem => {
    const rawTipo = String(item?.tipo || item?.type || "IN").toUpperCase();
    return {
      id: item?.id ?? `${rawTipo}-${item?.fecha || item?.hora || index}`,
      tipo: rawTipo === "OUT" ? "OUT" : "IN",
      turno: String(item?.turno || shift || "Matutino").trim() || "Sin turno",
      servicio:
        item?.lugar_trabajo ||
        item?.servicio_nombre ||
        item?.servicio ||
        item?.lugar ||
        "Servicio no disponible",
      fecha: item?.fecha || item?.created_at || item?.hora || new Date().toISOString(),
      hora: item?.hora || item?.fecha || item?.created_at || new Date().toISOString(),
      foto_url: item?.foto_url || null,
      lat:
        item?.lat === null || typeof item?.lat === "undefined" ? null : Number(item.lat),
      lng:
        item?.lng === null || typeof item?.lng === "undefined" ? null : Number(item.lng),
    };
  };

  const fetchGuardHistory = async () => {
    if (!authToken || userRole !== "guard") return;

    setGuardHistoryLoading(true);
    setGuardHistoryError("");

    try {
      const res = await fetch(`${API_URL}/api/timeclock/history?limit=3`, {
        method: "GET",
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${authToken}`,
        },
      });

      const data: any = await parseResponse(res);

      if (!res.ok || !data.success) {
        throw new Error(data.error || "No se pudo cargar el historial.");
      }

      const rawItems = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.history)
        ? data.history
        : Array.isArray(data.records)
        ? data.records
        : [];

      const normalized = rawItems
        .map((item: any, index: number) => normalizeGuardHistoryItem(item, index))
        .sort((a: GuardHistoryItem, b: GuardHistoryItem) => {
          const ta = new Date(b.hora || b.fecha).getTime();
          const tb = new Date(a.hora || a.fecha).getTime();
          return ta - tb;
        })
        .slice(0, 3);

      setGuardHistoryItems(normalized);
    } catch (err: any) {
      console.error("[GUARD HISTORY ERROR]", err);
      setGuardHistoryItems([]);
      setGuardHistoryError(err?.message || "No se pudo cargar el historial.");
    } finally {
      setGuardHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (
      isLoggedIn &&
      userRole === "guard" &&
      (screen === "dashboard" || screen === "guard-history")
    ) {
      fetchGuardHistory();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, screen, userRole, authToken]);

  const saveGuardPhaseOneCache = (
    announcements: GuardAnnouncement[],
    restDays: GuardRestDay[],
  ) => {
    localStorage.setItem("jlbs_guard_announcements", JSON.stringify(announcements));
    localStorage.setItem("jlbs_guard_rest_days", JSON.stringify(restDays));
  };

  const notifyNewGuardAnnouncements = async (items: GuardAnnouncement[]) => {
    // Cuando Firebase ya registró este dispositivo, evitamos duplicar el aviso
    // con una notificación local generada por la revisión periódica.
    if (hasRegisteredPushToken()) return;

    const unreadItems = items.filter((item) => Number(item.leido) !== 1);
    if (!unreadItems.length) return;

    let notifiedIds: number[] = [];
    try {
      notifiedIds = JSON.parse(
        localStorage.getItem("jlbs_notified_announcement_ids") || "[]",
      );
    } catch {
      notifiedIds = [];
    }

    const notifiedSet = new Set(notifiedIds.map(Number));
    const newItems = unreadItems.filter((item) => !notifiedSet.has(Number(item.id)));
    if (!newItems.length) return;

    try {
      const checked = await LocalNotifications.checkPermissions();
      const permission =
        checked.display === "granted"
          ? checked
          : await LocalNotifications.requestPermissions();

      if (permission.display !== "granted") return;

      await LocalNotifications.schedule({
        notifications: newItems.slice(0, 3).map((item, index) => ({
          id: 610000 + (Number(item.id) % 80000),
          title:
            item.prioridad === "urgente"
              ? "Comunicado urgente JLBS"
              : "Nuevo comunicado JLBS",
          body: `${item.titulo}: ${item.mensaje}`.slice(0, 220),
          schedule: {
            at: new Date(Date.now() + 1500 + index * 1000),
            allowWhileIdle: true,
          },
          smallIcon: "ic_stat_icon_config_sample",
        })),
      });

      newItems.forEach((item) => notifiedSet.add(Number(item.id)));
      localStorage.setItem(
        "jlbs_notified_announcement_ids",
        JSON.stringify(Array.from(notifiedSet).slice(-300)),
      );
    } catch (err) {
      console.warn("[ANNOUNCEMENT LOCAL NOTIFICATION ERROR]", err);
    }
  };

  const flushPendingAnnouncementReads = async () => {
    if (!authToken || !isOnline) return;

    let ids: number[] = [];
    try {
      ids = JSON.parse(localStorage.getItem("jlbs_pending_announcement_reads") || "[]");
    } catch {
      ids = [];
    }

    if (!ids.length) return;

    const remaining: number[] = [];

    for (const id of ids) {
      try {
        const response = await fetch(
          `${API_URL}/api/guard-operations/announcements/${id}/read`,
          {
            method: "POST",
            headers: {
              ...baseHeaders,
              Authorization: `Bearer ${authToken}`,
            },
          },
        );

        if (!response.ok) remaining.push(id);
      } catch {
        remaining.push(id);
      }
    }

    localStorage.setItem(
      "jlbs_pending_announcement_reads",
      JSON.stringify(Array.from(new Set(remaining))),
    );
  };

  const fetchGuardPhaseOne = async () => {
    if (!authToken || userRole !== "guard") return;

    setGuardPhaseOneLoading(true);

    try {
      if (!isOnline) {
        const cachedAnnouncements = JSON.parse(
          localStorage.getItem("jlbs_guard_announcements") || "[]",
        );
        const cachedRestDays = JSON.parse(
          localStorage.getItem("jlbs_guard_rest_days") || "[]",
        );
        setGuardAnnouncements(cachedAnnouncements);
        setGuardRestDays(cachedRestDays);
        return;
      }

      await flushPendingAnnouncementReads();

      const response = await fetch(`${API_URL}/api/guard-operations/dashboard`, {
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${authToken}`,
        },
        cache: "no-store",
      });
      const data: any = await parseResponse(response);

      if (!response.ok || !data.success) {
        throw new Error(data.error || "No se pudo cargar comunicados y descansos.");
      }

      const announcements = Array.isArray(data.announcements)
        ? data.announcements
        : [];
      const restDays = Array.isArray(data.rest_days) ? data.rest_days : [];

      setGuardAnnouncements(announcements);
      setGuardRestDays(restDays);
      saveGuardPhaseOneCache(announcements, restDays);
      await notifyNewGuardAnnouncements(announcements);
    } catch (err) {
      console.warn("[GUARD PHASE ONE ERROR]", err);
    } finally {
      setGuardPhaseOneLoading(false);
    }
  };

  const markGuardAnnouncementRead = async (id: number) => {
    const nextItems = guardAnnouncements.map((item) =>
      Number(item.id) === Number(id)
        ? { ...item, leido: 1, leido_en: new Date().toISOString() }
        : item,
    );

    setGuardAnnouncements(nextItems);
    saveGuardPhaseOneCache(nextItems, guardRestDays);

    const queuePendingRead = () => {
      let ids: number[] = [];
      try {
        ids = JSON.parse(
          localStorage.getItem("jlbs_pending_announcement_reads") || "[]",
        );
      } catch {
        ids = [];
      }

      localStorage.setItem(
        "jlbs_pending_announcement_reads",
        JSON.stringify(Array.from(new Set([...ids, id]))),
      );
    };

    if (!isOnline) {
      queuePendingRead();
      return;
    }

    try {
      const response = await fetch(
        `${API_URL}/api/guard-operations/announcements/${id}/read`,
        {
          method: "POST",
          headers: {
            ...baseHeaders,
            Authorization: `Bearer ${authToken}`,
          },
        },
      );

      if (!response.ok) queuePendingRead();
    } catch {
      queuePendingRead();
    }
  };

  useEffect(() => {
    let disposed = false;
    let removeListeners: (() => Promise<void>) | null = null;

    void installPushNotificationListeners({
      onOpen: (target) => {
        if (
          disposed ||
          !isLoggedIn ||
          !isMobileRole(userRole)
        ) {
          return;
        }

        if (userRole === "operativo") {
          if (target.screen === "rest-days") {
            setOperativoView("rest-days");
            setScreen("dashboard");
          }
          return;
        }

        /*
         * La verificación fotográfica no necesita navegar a otra pantalla:
         * PhotoVerificationRuntime consulta la solicitud pendiente en cuanto
         * JLBS vuelve a primer plano y muestra el aviso por encima de la vista
         * actual.
         */
        if (target.screen === "photo-verification") {
          return;
        }

        if (userRole !== "guard") return;

        if (target.screen === "announcements") {
          setScreen("guard-announcements");
          void fetchGuardPhaseOne();
          return;
        }

        if (target.screen === "rest-days") {
          void fetchGuardPhaseOne();
          setScreen("guard-rest-days");
        }
      },
    })
      .then((cleanup) => {
        if (disposed) {
          void cleanup();
        } else {
          removeListeners = cleanup;
        }
      })
      .catch((error) => {
        console.warn("[PUSH LISTENERS ERROR]", error);
      });

    return () => {
      disposed = true;
      void removeListeners?.();
    };
    // Se reinstala cuando cambia la sesión para que el callback use el estado actual.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken]);

  useEffect(() => {
    if (
      !isLoggedIn ||
      !isMobileRole(userRole) ||
      !authToken ||
      !isOnline
    ) return;

    let cancelled = false;

    void registerPushDevice({
      apiUrl: API_URL,
      authToken,
    }).then((result) => {
      if (cancelled) return;

      if (!result.registered && result.reason) {
        console.warn("[PUSH REGISTRATION]", result.reason);
      }
    }).catch((error) => {
      console.warn("[PUSH REGISTRATION ERROR]", error);
    });

    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, userRole, authToken, isOnline]);

  useEffect(() => {
    if (
      !isLoggedIn ||
      !isMobileRole(userRole) ||
      !authToken
    ) return;

    const pendingTarget = consumePendingPushNavigation();

    if (pendingTarget?.screen === "photo-verification") {
      // El runtime global detecta la solicitud pendiente al recuperar foco.
      return;
    }

    if (userRole === "operativo") {
      if (pendingTarget?.screen === "rest-days") {
        setOperativoView("rest-days");
        setScreen("dashboard");
      }
      return;
    }

    if (userRole !== "guard") return;

    if (pendingTarget?.screen === "announcements") {
      setScreen("guard-announcements");
      void fetchGuardPhaseOne();
      return;
    }

    if (pendingTarget?.screen === "rest-days") {
      void fetchGuardPhaseOne();
      setScreen("guard-rest-days");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken]);

  useEffect(() => {
    if (!isLoggedIn || userRole !== "guard" || !authToken) return;

    const refreshAfterPush = () => void fetchGuardPhaseOne();
    window.addEventListener(pushNotificationEvents.received, refreshAfterPush);

    return () => {
      window.removeEventListener(pushNotificationEvents.received, refreshAfterPush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken]);

  useEffect(() => {
    if (
      !isLoggedIn ||
      (userRole !== "guard" && userRole !== "supervisor") ||
      !authToken ||
      !isOnline ||
      screen !== "dashboard"
    ) {
      return;
    }

    let cancelled = false;

    fetch(`${API_URL}/api/guard-documents`, {
      headers: { Authorization: `Bearer ${authToken}` },
      cache: "no-store",
    })
      .then((response) => response.json())
      .then((data: any) => {
        if (!cancelled && data?.success && data.summary) {
          saveGuardDocumentsSummary(data.summary);
        }
      })
      .catch((err) => console.warn("[GUARD DOCUMENTS SUMMARY ERROR]", err));

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken, isOnline, screen]);

  const fetchGuardOperationalSummary = async () => {
    if (!authToken || userRole !== "guard") return;

    setGuardOperationalLoading(true);

    try {
      const [pendingPunches, pendingNovelties] = await Promise.all([
        getPendingPunchPreviews(authToken).catch(() => []),
        getPendingNoveltyPreviews(authToken).catch(() => []),
      ]);

      let serverSummary = guardShiftSummary;
      let serverInspection = guardInspectionStatus;

      if (isOnline) {
        const headers = {
          ...baseHeaders,
          Authorization: `Bearer ${authToken}`,
        };

        const [summaryResponse, inspectionResponse] = await Promise.all([
          fetch(`${API_URL}/api/timeclock/current-shift-summary`, {
            headers,
            cache: "no-store",
          }),
          fetch(`${API_URL}/api/unit-inspection/current-status`, {
            headers,
            cache: "no-store",
          }),
        ]);

        const summaryData: any = await parseResponse(summaryResponse);
        const inspectionData: any = await parseResponse(inspectionResponse);

        if (summaryResponse.ok && summaryData?.success) {
          serverSummary = summaryData;
        }

        if (inspectionResponse.ok && inspectionData?.success) {
          serverInspection = inspectionData;
        }
      }

      let localOpenEntry =
        serverSummary?.in_shift && serverSummary.open_entry
          ? serverSummary.open_entry
          : null;

      [...pendingPunches]
        .sort(
          (a, b) =>
            new Date(a.hora).getTime() -
            new Date(b.hora).getTime()
        )
        .forEach((punch) => {
          if (punch.tipo === "IN") {
            localOpenEntry = {
              id: punch.id,
              hora: punch.hora,
              turno: punch.turno,
              jornada: punch.jornada,
              lugar_trabajo:
                punch.lugar_trabajo ||
                punch.servicio,
            };
          } else {
            localOpenEntry = null;
          }
        });

      const pendingTurnNovelties = pendingNovelties
        .filter(
          (item) =>
            item.tipo_novedad === "turno"
        )
        .map((item) => ({
          id: item.id,
          novedad: item.novedad,
          creado_en: item.creado_en,
          local_pending: true,
        }));

      const serverNovelties =
        localOpenEntry && serverSummary?.in_shift
          ? serverSummary.novelties || []
          : [];

      const noveltyMap = new Map<
        string,
        GuardShiftSummary["novelties"][number]
      >();

      [
        ...pendingTurnNovelties,
        ...serverNovelties,
      ].forEach((item) => {
        noveltyMap.set(String(item.id), item);
      });

      const mergedNovelties = Array.from(
        noveltyMap.values()
      ).sort(
        (a, b) =>
          new Date(b.creado_en).getTime() -
          new Date(a.creado_en).getTime()
      );

      const mergedSummary: GuardShiftSummary = {
        in_shift: Boolean(localOpenEntry),
        open_entry: localOpenEntry,
        elapsed_seconds: localOpenEntry?.hora
          ? Math.max(
              0,
              Math.floor(
                (Date.now() -
                  new Date(
                    localOpenEntry.hora
                  ).getTime()) /
                  1000
              )
            )
          : 0,
        novelty_count: mergedNovelties.length,
        novelties: mergedNovelties,
      };

      let mergedInspection = serverInspection;

      if (localOpenEntry) {
        if (
          !mergedInspection?.in_shift ||
          pendingPunches.length > 0
        ) {
          const assignedUnit =
            mergedInspection?.assigned_unit ||
            null;

          if (assignedUnit) {
            const graceMinutes = Number(
              mergedInspection
                ?.first_grace_minutes || 30
            );

            const dueDate = new Date(
              localOpenEntry.hora
            );
            dueDate.setMinutes(
              dueDate.getMinutes() +
                graceMinutes
            );

            mergedInspection = {
              ...mergedInspection,
              in_shift: true,
              requires_inspection: true,
              effective_unit: {
                ...assignedUnit,
                source: "assigned",
              },
              latest_inspection: null,
              due_at: dueDate.toISOString(),
              overdue:
                Date.now() >=
                dueDate.getTime(),
              message:
                "La primera inspección de la unidad está pendiente.",
            };
          } else if (
            !mergedInspection?.in_shift
          ) {
            mergedInspection = {
              in_shift: true,
              requires_inspection: false,
              overdue: false,
              due_at: null,
              message:
                "No hay una unidad asignada ni una inspección manual activa en este turno.",
              assigned_unit: null,
              effective_unit: null,
              latest_inspection: null,
              interval_minutes: 240,
              first_grace_minutes: 30,
            };
          }
        }
      } else if (
        pendingPunches.length > 0 &&
        mergedInspection
      ) {
        mergedInspection = {
          ...mergedInspection,
          in_shift: false,
          requires_inspection: false,
          overdue: false,
          due_at: null,
          effective_unit: null,
          latest_inspection: null,
          message:
            "No hay un turno abierto.",
        };
      }

      setGuardShiftSummary(mergedSummary);
      localStorage.setItem(
        "jlbs_shift_summary",
        JSON.stringify(mergedSummary)
      );

      if (mergedInspection) {
        setGuardInspectionStatus(
          mergedInspection
        );
        localStorage.setItem(
          "jlbs_inspection_status",
          JSON.stringify(mergedInspection)
        );
      }
    } catch (err) {
      console.warn(
        "[GUARD OPERATIONAL SUMMARY ERROR]",
        err
      );
    } finally {
      setGuardOperationalLoading(false);
    }
  };

  useEffect(() => {
    if (!isLoggedIn || userRole !== "guard" || !authToken) return;

    const refreshPhaseOne = () => void fetchGuardPhaseOne();
    refreshPhaseOne();

    const interval = window.setInterval(refreshPhaseOne, 60000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshPhaseOne();
    };

    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken, isOnline]);

  useEffect(() => {
    if (!isLoggedIn || userRole !== "guard" || !authToken) return;

    const refresh = () => {
      void fetchGuardOperationalSummary();
      void refreshPendingCount();
    };

    refresh();
    const interval = window.setInterval(refresh, 30000);

    window.addEventListener("jlbs:shift-updated", refresh);
    window.addEventListener("jlbs:inspection-updated", refresh);
    window.addEventListener(offlineQueueEvents.syncComplete, refresh);

    return () => {
      clearInterval(interval);
      window.removeEventListener("jlbs:shift-updated", refresh);
      window.removeEventListener("jlbs:inspection-updated", refresh);
      window.removeEventListener(offlineQueueEvents.syncComplete, refresh);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken]);

  useEffect(() => {
    if (!isLoggedIn || userRole !== "guard" || !authToken || !isOnline || syncingOffline) {
      return;
    }

    let cancelled = false;

    const runSync = async () => {
      try {
        setSyncingOffline(true);
        const result = await syncPendingRequests({
          apiUrl: API_URL,
          token: authToken,
        });

        if (!cancelled && result.synced > 0) {
          await fetchGuardOperationalSummary();
          await fetchGuardHistory();
        }
      } catch (err) {
        console.warn("[GLOBAL OFFLINE SYNC ERROR]", err);
      } finally {
        if (!cancelled) {
          setSyncingOffline(false);
          void refreshPendingCount();
        }
      }
    };

    void runSync();
    const interval = window.setInterval(() => void runSync(), 30000);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoggedIn, userRole, authToken, isOnline]);


  /*
   * FASE 7.3.5 — Aviso y aceptación del monitoreo GPS.
   * El servidor conserva la aceptación por usuario y versión del aviso.
   */
  useEffect(() => {
    if (!isLoggedIn || userRole !== "guard" || !authToken) {
      setGuardTrackingConsentChecked(false);
      setGuardTrackingConsentAccepted(false);
      setGuardTrackingConsentAcceptedAt(null);
      setGuardTrackingConsentConfirmed(false);
      setGuardTrackingConsentError("");
      return;
    }

    let cancelled = false;

    const loadConsent = async () => {
      setGuardTrackingConsentLoading(true);
      setGuardTrackingConsentError("");

      try {
        const consent = await getGuardTrackingConsent({
          apiUrl: API_URL,
          token: authToken,
        });

        if (cancelled) return;

        setGuardTrackingConsentAccepted(consent.accepted);
        setGuardTrackingConsentVersion(consent.requiredVersion);
        setGuardTrackingConsentAcceptedAt(consent.acceptedAt);
        setGuardTrackingConsentConfirmed(consent.accepted);
      } catch (error: any) {
        if (cancelled) return;
        setGuardTrackingConsentAccepted(false);
        setGuardTrackingConsentError(
          error?.message ||
            "No se pudo verificar la aceptación del monitoreo GPS.",
        );
      } finally {
        if (!cancelled) {
          setGuardTrackingConsentChecked(true);
          setGuardTrackingConsentLoading(false);
        }
      }
    };

    void loadConsent();

    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, userRole, authToken]);

  useEffect(() => {
    const refreshTrackingState = () => {
      setGuardTrackingState(getGuardTrackingState());
    };

    refreshTrackingState();
    window.addEventListener(
      "jlbs:guard-tracking-state",
      refreshTrackingState,
    );
    window.addEventListener(
      "jlbs:guard-tracking-queue-change",
      refreshTrackingState,
    );

    return () => {
      window.removeEventListener(
        "jlbs:guard-tracking-state",
        refreshTrackingState,
      );
      window.removeEventListener(
        "jlbs:guard-tracking-queue-change",
        refreshTrackingState,
      );
    };
  }, []);

  const handleAcceptGuardTrackingConsent = async () => {
    if (!authToken || userRole !== "guard") return;

    if (!guardTrackingConsentConfirmed) {
      setGuardTrackingConsentError(
        "Marca la casilla para confirmar que leíste la información del monitoreo GPS.",
      );
      return;
    }

    setGuardTrackingConsentAccepting(true);
    setGuardTrackingConsentError("");

    try {
      const consent = await acceptGuardTrackingConsent({
        apiUrl: API_URL,
        token: authToken,
      });

      setGuardTrackingConsentAccepted(consent.accepted);
      setGuardTrackingConsentVersion(consent.requiredVersion);
      setGuardTrackingConsentAcceptedAt(consent.acceptedAt);
      setGuardTrackingConsentChecked(true);

      await fetchGuardOperationalSummary();
    } catch (error: any) {
      setGuardTrackingConsentError(
        error?.message ||
          "No se pudo registrar tu aceptación. Verifica la conexión e inténtalo de nuevo.",
      );
    } finally {
      setGuardTrackingConsentAccepting(false);
    }
  };

  /*
   * FASE 7.3 — Rastreo GPS operativo del guardia.
   *
   * La fuente de verdad sigue siendo el turno abierto:
   * - IN confirmado/sincronizado => inicia o reanuda el tracking.
   * - OUT local o confirmado      => detiene el tracking inmediatamente.
   *
   * guardTracking.ts vuelve a verificar el turno con el backend antes de
   * iniciar un watcher nuevo, evitando usar un resumen local obsoleto.
   */
  useEffect(() => {
    if (!isLoggedIn || userRole !== "guard" || !authToken) {
      return;
    }

    if (!guardTrackingConsentAccepted) {
      void reconcileGuardTracking({
        apiUrl: API_URL,
        token: authToken,
        shouldTrack: false,
      }).catch((error) => {
        console.warn("[GUARD TRACKING CONSENT STOP ERROR]", error);
      });
      return;
    }

    const openEntry =
      guardShiftSummary?.in_shift && guardShiftSummary.open_entry
        ? guardShiftSummary.open_entry
        : null;

    void reconcileGuardTracking({
      apiUrl: API_URL,
      token: authToken,
      shouldTrack: Boolean(openEntry),
      fichajeEntradaId:
        openEntry && Number.isFinite(Number(openEntry.id))
          ? Number(openEntry.id)
          : null,
      serviceName: openEntry?.lugar_trabajo || null,
    }).catch((error) => {
      console.warn("[GUARD TRACKING RECONCILE ERROR]", error);
    });

    // No detenemos el watcher en el cleanup del efecto: un simple cambio de
    // pantalla o re-render no debe apagar el monitoreo. La salida (OUT) es la
    // que cambia shouldTrack a false y ejecuta la detención.
  }, [
    isLoggedIn,
    userRole,
    authToken,
    guardTrackingConsentAccepted,
    guardShiftSummary?.in_shift,
    guardShiftSummary?.open_entry?.id,
    guardShiftSummary?.open_entry?.lugar_trabajo,
  ]);

  /*
   * Cuando vuelve Internet, intenta vaciar la cola GPS aun si el guardia
   * permanece quieto y no llega una lectura nueva inmediatamente.
   */
  useEffect(() => {
    if (
      !isLoggedIn ||
      userRole !== "guard" ||
      !authToken ||
      !guardTrackingConsentAccepted ||
      !isOnline
    ) {
      return;
    }

    void flushPendingGuardTracking({
      apiUrl: API_URL,
      token: authToken,
    }).catch((error) => {
      console.warn("[GUARD TRACKING FLUSH ERROR]", error);
    });
  }, [isLoggedIn, userRole, authToken, guardTrackingConsentAccepted, isOnline]);

  useEffect(() => {
    const scheduleInspectionReminder = async () => {
      const notificationId = 4902;

      try {
        if (
          !guardInspectionStatus?.in_shift ||
          !guardInspectionStatus.requires_inspection ||
          !guardInspectionStatus.due_at
        ) {
          await LocalNotifications.cancel({
            notifications: [{ id: notificationId }],
          });
          localStorage.removeItem("jlbs_inspection_reminder_due");
          return;
        }

        const reminderKey = guardInspectionStatus.due_at;
        const alreadyScheduled = localStorage.getItem("jlbs_inspection_reminder_due");

        if (alreadyScheduled === reminderKey) {
          return;
        }

        await LocalNotifications.cancel({
          notifications: [{ id: notificationId }],
        });

        const permission = await LocalNotifications.checkPermissions();
        const granted = permission.display === "granted"
          ? true
          : (await LocalNotifications.requestPermissions()).display === "granted";

        if (!granted) return;

        const dueDate = new Date(guardInspectionStatus.due_at);
        const scheduleAt = dueDate.getTime() <= Date.now()
          ? new Date(Date.now() + 15_000)
          : dueDate;

        await LocalNotifications.schedule({
          notifications: [
            {
              id: notificationId,
              title: "Inspección de unidad",
              body: guardInspectionStatus.overdue
                ? "La inspección está vencida. Registra una nueva revisión."
                : `Tu siguiente inspección vence a las ${formatDueTime(
                    guardInspectionStatus.due_at
                  )}.`,
              schedule: {
                at: scheduleAt,
                allowWhileIdle: true,
              },
              smallIcon: "ic_stat_icon_config_sample",
            },
          ],
        });

        localStorage.setItem("jlbs_inspection_reminder_due", reminderKey);
      } catch (err) {
        console.warn("[INSPECTION REMINDER ERROR]", err);
      }
    };

    void scheduleInspectionReminder();
  }, [guardInspectionStatus]);

  const fetchAdminUsers = async () => {
    if (!adminToken) return;

    setIsAdminLoading(true);
    setAdminError("");

    try {
      const healthRes = await fetch(`${API_URL}/api/health`, {
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${adminToken}`,
        },
      });

      const healthData = await healthRes.json().catch(() => ({}));
      setDbType(healthData.db_type || "MySQL");

      const response = await fetch(`${API_URL}/api/admin/users`, {
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${adminToken}`,
        },
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error al obtener usuarios (${response.status})`);
      }

      setAdminUsers(data.users || []);

      const [shiftsRes, servicesRes] = await Promise.all([
        fetch(`${API_URL}/api/admin/shifts`, {
          headers: { ...baseHeaders, Authorization: `Bearer ${adminToken}` },
        }),
        fetch(`${API_URL}/api/admin/services`, {
          headers: { ...baseHeaders, Authorization: `Bearer ${adminToken}` },
        }),
      ]);
      const shiftsData = await shiftsRes.json().catch(() => ({}));
      const servicesData = await servicesRes.json().catch(() => ({}));

      setAdminShiftOptions(
        (shiftsData.shifts || [])
          .filter((t: any) => Number(t.activo) === 1)
          .map((t: any) => ({
            id: Number(t.id),
            nombre: String(t.nombre || ""),
            descripcion: t.descripcion || null,
          }))
          .sort((a: any, b: any) => a.nombre.localeCompare(b.nombre))
      );
      setAdminServiceOptions(
        (servicesData.services || [])
          .filter((sv: any) => Number(sv.activo) === 1)
          .map((sv: any) => ({
            id: Number(sv.id),
            nombre: String(sv.nombre || ""),
            turno_id: sv.turno_id ? Number(sv.turno_id) : null,
          }))
          .sort((a: any, b: any) => a.nombre.localeCompare(b.nombre))
      );
    } catch (err: any) {
      setAdminError(err?.message || "No se pudo cargar la lista de usuarios.");
    } finally {
      setIsAdminLoading(false);
    }
  };

  const fetchAdminAttendance = async () => {
    if (!adminToken) return;

    setAdminAttendanceLoading(true);
    setAdminLastRegistersLoading(true);
    setAdminError("");

    try {
      const params = new URLSearchParams({
        fechaInicio: adminAttendanceStartDate,
        fechaFin: adminAttendanceEndDate,
      });

      const [attendanceResponse, lastRegistersResponse] = await Promise.all([
        fetch(`${API_URL}/api/admin/asistencias-semanales?${params.toString()}`, {
          headers: {
            ...baseHeaders,
            Authorization: `Bearer ${adminToken}`,
          },
        }),
        fetch(`${API_URL}/api/admin/dashboard/ultimo-registro`, {
          headers: {
            ...baseHeaders,
            Authorization: `Bearer ${adminToken}`,
          },
        }),
      ]);

      const attendanceData = await attendanceResponse.json().catch(() => ({}));
      const lastRegistersData = await lastRegistersResponse.json().catch(() => ({}));

      if (!attendanceResponse.ok || !attendanceData.success) {
        throw new Error(
          attendanceData.error || `Error al obtener asistencias (${attendanceResponse.status})`
        );
      }

      if (!lastRegistersResponse.ok || !lastRegistersData.success) {
        throw new Error(
          lastRegistersData.error ||
            `Error al obtener últimos registros (${lastRegistersResponse.status})`
        );
      }

      setAdminAttendanceItems(attendanceData.items || []);
      setAdminLastRegisters(lastRegistersData.items || []);
    } catch (err: any) {
      setAdminError(err?.message || "No se pudo cargar el dashboard de asistencias.");
    } finally {
      setAdminAttendanceLoading(false);
      setAdminLastRegistersLoading(false);
    }
  };

  useEffect(() => {
    if (screen === "admin" && adminToken) {
      fetchAdminUsers();
      fetchAdminAttendance();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }
  }, [adminToken, screen]);

  const handleAdminLogin = async () => {
    setAdminLoginLoading(true);
    setAdminError("");
    setAdminSuccess("");

    try {
      const response = await fetch(`${API_URL}/api/auth/login`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          email: adminEmail,
          password: adminPassword,
        }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error del servidor (${response.status})`);
      }

      const role = (data.user?.role || "guard") as UserRole;

      if (role !== "admin") {
        throw new Error("Esta cuenta no tiene permisos de administrador.");
      }

      setAdminToken(data.token || "");
      setAdminProfile({
        nombre: data.user?.nombre || "Administrador",
        email: data.user?.email || adminEmail,
        role,
      });
      setAdminSuccess("Acceso de administrador correcto.");
    } catch (err: any) {
      setAdminError(err?.message || "No se pudo iniciar sesión como administrador.");
    } finally {
      setAdminLoginLoading(false);
    }
  };

  const handleAdminLogout = () => {
    setAdminToken("");
    setAdminProfile(null);
    setAdminEmail("");
    setAdminPassword("");
    setAdminUsers([]);
    setAdminError("");
    setAdminSuccess("");
  };

  const handleCreateAdminUser = async () => {
    setCreatingAdminUser(true);
    setAdminError("");
    setAdminSuccess("");

    try {
      const response = await fetch(`${API_URL}/api/admin/users`, {
        method: "POST",
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
        nombre: newUserNombre,
        email: newUserRole === "admin" ? newUserEmail : "",
        password: newUserPassword,
        turno_id:
          (newUserRole === "guard" || newUserRole === "supervisor") && newUserTurnoId
            ? Number(newUserTurnoId)
            : null,
        servicio_id:
          newUserRole === "guard" && newUserServicioId ? Number(newUserServicioId) : null,
        role: newUserRole,
        area: newUserRole === "operativo" ? newUserArea.trim() : null,
      }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error al crear usuario (${response.status})`);
      }

      setAdminSuccess(data.message || "Usuario creado correctamente.");
      setNewUserNombre("");
      setNewUserEmail("");
      setNewUserPassword("");
      setNewUserTurnoId("");
      setNewUserServicioId("");
      setNewUserRole("guard");
      setNewUserArea("");

      await fetchAdminUsers();
    } catch (err: any) {
      setAdminError(err?.message || "No se pudo crear el usuario.");
    } finally {
      setCreatingAdminUser(false);
    }
  };

  const handleChangeUserRole = async (userId: number, role: UserRole) => {
    setAdminError("");
    setAdminSuccess("");

    try {
      const response = await fetch(`${API_URL}/api/admin/users/${userId}/role`, {
        method: "PATCH",
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ role }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error al actualizar rol (${response.status})`);
      }

      setAdminSuccess("Rol actualizado correctamente.");
      await fetchAdminUsers();
    } catch (err: any) {
      setAdminError(err?.message || "No se pudo actualizar el rol.");
    }
  };

  const handleToggleUserStatus = async (userId: number, activo: number) => {
    setAdminError("");
    setAdminSuccess("");

    try {
      const response = await fetch(`${API_URL}/api/admin/users/${userId}/status`, {
        method: "PATCH",
        headers: {
          ...baseHeaders,
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ activo: activo ? 0 : 1 }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error al actualizar estado (${response.status})`);
      }

      setAdminSuccess(activo ? "Usuario desactivado." : "Usuario activado.");
      await fetchAdminUsers();
    } catch (err: any) {
      setAdminError(err?.message || "No se pudo actualizar el estado.");
    }
  };

  const handleAuth = async () => {
    setIsLoading(true);
    setError("");

    if (isDemoMode) {
      setTimeout(() => {
        if (isRegistering) {
          saveLocalUser({
            nombre: guardName,
            email,
            password,
            turno: "Matutino",
            role: "guard",
            id: Date.now(),
          });
          setIsRegistering(false);
          setError("Registro exitoso (Modo Local). Inicia sesión.");
        } else {
          const locals = getLocalUsers();
          const user = locals.find(
            (u: any) =>
              (u.nombre === guardName || u.email === guardName) && u.password === password
          );

          if (user) {
            setGuardName(user.nombre);
            setIsLoggedIn(true);
            setAuthToken("DEMO_TOKEN");
            setUserRole((user.role as UserRole) || "guard");

            if (user.role === "guard") {
                setShift((user.turno as Shift) || "Matutino");
            }

            setShowCompanySplash(true);
            setScreen("dashboard");
        } else {
            setError("Credenciales locales no encontradas.");
          }
        }
        setIsLoading(false);
      }, 800);
      return;
    }

    try {
      if (isRegistering) {
        const response = await fetch(`${API_URL}/api/auth/register`, {
          method: "POST",
          headers: baseHeaders,
          body: JSON.stringify({
            nombre: guardName,
            email,
            password,
          }),
        });

        const data = await response.json().catch(() => ({}));

        if (!response.ok || !data.success) {
          throw new Error(data.error || `Error del servidor (${response.status})`);
        }

        setVerifyEmail((data.user?.email || email || "").toLowerCase());
        setVerifyCode("");
        setIsRegistering(false);
        setScreen("verify");
        setError("Te enviamos un código. Ingresa el código para verificar tu cuenta.");
      } else {
        const response = await fetch(`${API_URL}/api/auth/login`, {
          method: "POST",
          headers: baseHeaders,
          body: JSON.stringify({
            email: guardName,
            password,
          }),
        });

        const data = await response.json().catch(() => ({}));

        if (!response.ok || !data.success) {
          if (data?.needs_verification) {
            setVerifyEmail(String(guardName).trim().toLowerCase());
            setVerifyCode("");
            setScreen("verify");
            setError("Tu cuenta no está verificada. Ingresa el código que llegó a tu correo.");
            return;
          }
          throw new Error(data.error || `Error del servidor (${response.status})`);
        }

        const nextToken = String(data.token || "");
        const nextRole =
          ((data.user?.role as UserRole) || "guard");
        const nextName =
          String(data.user?.nombre || guardName || "");
        const nextEmail =
          String(data.user?.email || guardName || "");
        const nextShift =
          String(data.user?.turno || "");

        setGuardName(nextName);
        setEmail(nextEmail);
        setIsLoggedIn(true);
        setAuthToken(nextToken);
        setUserRole(nextRole);

        if (nextRole === "guard") {
          setShift((nextShift as Shift) || "Matutino");
        }

        if (nextToken && isMobileRole(nextRole)) {
          writePersistedMobileSession({
            token: nextToken,
            user: {
              nombre: nextName,
              email: nextEmail,
              turno: nextShift,
              role: nextRole,
            },
            savedAt: new Date().toISOString(),
          });
        }

        setPassword("");
        setOperativoView("home");
        setShowCompanySplash(true);
        setScreen("dashboard");
      }
    } catch (err: any) {
      console.error(err);
      setIsDemoMode(true);
      setError(
        err?.message || "Error de conexión. Se activó MODO DEMO para que puedas probar la interfaz."
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerify = async () => {
    setVerifyLoading(true);
    setError("");

    try {
      const response = await fetch(`${API_URL}/api/auth/verify`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          email: verifyEmail,
          code: verifyCode,
        }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error (${response.status})`);
      }

      setError("¡Cuenta verificada! Ahora inicia sesión.");
      setScreen("auth");
      setIsRegistering(false);

      setGuardName(verifyEmail);
      setPassword("");
      setShift("Matutino");
    } catch (err: any) {
      console.error(err);
      setError(err?.message || "Error al verificar el código.");
    } finally {
      setVerifyLoading(false);
    }
  };

  const handleResendCode = async () => {
    setResendLoading(true);
    setError("");

    try {
      const response = await fetch(`${API_URL}/api/auth/resend-code`, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({ email: verifyEmail }),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data.success) {
        throw new Error(data.error || `Error (${response.status})`);
      }

      setError("Código reenviado. Revisa tu correo (y spam/promociones).");
    } catch (err: any) {
      console.error(err);
      setError(err?.message || "Error al reenviar el código.");
    } finally {
      setResendLoading(false);
    }
  };

  const handleLogout = async () => {
    const tokenToDeactivate = authToken;
    const roleToDeactivate = userRole;

    /*
     * CERRAR SESIÓN sí elimina la sesión persistente.
     * Cerrar la app o quitarla de recientes no toca esta clave.
     */
    clearPersistedMobileSession();

    if (roleToDeactivate === "guard") {
      try {
        await reconcileGuardTracking({
          apiUrl: API_URL,
          token: tokenToDeactivate,
          shouldTrack: false,
        });
      } catch (error) {
        console.warn("[GUARD TRACKING LOGOUT STOP ERROR]", error);
      }
    }

    if (
      tokenToDeactivate &&
      isMobileRole(roleToDeactivate) &&
      isOnline
    ) {
      try {
        await deactivatePushDevice({
          apiUrl: API_URL,
          authToken: tokenToDeactivate,
        });
      } catch (error) {
        console.warn("[PUSH DEACTIVATE ERROR]", error);
      }
    }

    setIsLoggedIn(false);
    setAuthToken("");
    setGuardName("");
    setEmail("");
    setPassword("");
    setShift("Matutino");
    setUserRole("");
    setSupervisorItems([]);
    setSupervisorGuardPunches([]);
    setGuardHistoryItems([]);
    setGuardHistoryError("");
    setGuardAnnouncements([]);
    setGuardRestDays([]);
    setGuardTrackingConsentChecked(false);
    setGuardTrackingConsentAccepted(false);
    setGuardTrackingConsentAcceptedAt(null);
    setGuardTrackingConsentConfirmed(false);
    setGuardTrackingConsentError("");
    setGuardTrackingState(getGuardTrackingState());
    localStorage.removeItem("jlbs_guard_announcements");
    localStorage.removeItem("jlbs_guard_rest_days");
    localStorage.removeItem("jlbs_notified_announcement_ids");
    localStorage.removeItem("jlbs_pending_announcement_reads");
    OPERATIVO_CACHE_KEYS.forEach((key) => localStorage.removeItem(key));
    setOperativoView("home");
    setError("");
    setIsDemoMode(false);
    setSupervisorHistoryFilter("all");
    setScheduledSupervisionToAttend(null);
    setScreen("auth");
  };

  /*
   * Runtime global de verificaciones fotográficas. Se monta en un root
   * independiente sobre la interfaz actual para que una solicitud pueda
   * aparecer encima de dashboard, historial, inspección o supervisión sin
   * reestructurar las pantallas existentes.
   */
  usePhotoVerificationRuntime({
    enabled:
      !isAdminWebRoute &&
      !isDemoMode &&
      isLoggedIn &&
      (userRole === "guard" || userRole === "supervisor"),
    apiUrl: API_URL,
    authToken,
    role:
      userRole === "guard" || userRole === "supervisor"
        ? userRole
        : "",
    accountKey: email || guardName || "jlbs",
    isOnline,
    onLogout: () => void handleLogout(),
    onEmergency:
      userRole === "guard"
        ? () => setScreen("guard-emergency")
        : undefined,
    onShiftAction:
      userRole === "guard"
        ? () => {
            setResumeExitAfterInspection(false);
            setScreen("timeclock");
          }
        : userRole === "supervisor"
          ? () => setScreen("supervisor")
          : undefined,
  });

  const supervisorTodaySummary = useMemo(() => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const todayKey = `${yyyy}-${mm}-${dd}`;

    const todayItems = supervisorItems.filter((it) => {
      const dt = formatDateTime(it.hora || it.fecha);
      return dt.dateKey === todayKey;
    });

    const openMap = new Map<string, SupervisorHistoryItem>();

    [...todayItems]
      .sort((a, b) => {
        const ta = new Date(a.hora || a.fecha).getTime();
        const tb = new Date(b.hora || b.fecha).getTime();
        return ta - tb;
      })
      .forEach((it) => {
        const key = String(it.servicio_id);
        const tipo = String(it.tipo || "").toUpperCase();

        if (tipo === "IN") {
          openMap.set(key, it);
        } else if (tipo === "OUT") {
          openMap.delete(key);
        }
      });

    const lastItem =
      supervisorItems.length > 0
        ? [...supervisorItems].sort((a, b) => {
            const ta = new Date(a.hora || a.fecha).getTime();
            const tb = new Date(b.hora || b.fecha).getTime();
            return tb - ta;
          })[0]
        : null;

    const lastOpen = Array.from(openMap.values()).sort((a, b) => {
      const ta = new Date(a.hora || a.fecha).getTime();
      const tb = new Date(b.hora || b.fecha).getTime();
      return tb - ta;
    })[0];

    return {
      todayCount: todayItems.length,
      lastItem,
      openEntry: lastOpen || null,
      hasOpenEntry: !!lastOpen,
    };
  }, [supervisorItems]);

  if (screen === "admin" || isAdminWebRoute) {
    if (!adminToken || !adminProfile) {
      return (
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-8 font-sans">
          <div className="w-full max-w-md bg-white shadow-xl border border-slate-100 p-8">
            <div className="text-center mb-8">
              <div className="w-16 h-16 rounded-3xl bg-slate-900 text-white flex items-center justify-center mx-auto mb-4">
                <Shield className="w-8 h-8" />
              </div>
              <h1 className="text-3xl font-bold text-slate-900">Panel Admin Web</h1>
              <p className="text-slate-500 mt-2">
                Inicia sesión con una cuenta de administrador.
              </p>
            </div>

            {adminError && (
              <div className="mb-4 rounded-xl bg-red-50 border border-red-100 text-red-700 text-sm font-semibold p-3">
                {adminError}
              </div>
            )}

            {adminSuccess && (
              <div className="mb-4 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-700 text-sm font-semibold p-3">
                {adminSuccess}
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                  Correo administrador
                </label>
                <input
                  type="email"
                  value={adminEmail}
                  onChange={(e) => setAdminEmail(e.target.value)}
                  placeholder="admin@ejemplo.com"
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                  Contraseña
                </label>
                <input
                  type="password"
                  value={adminPassword}
                  onChange={(e) => setAdminPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                />
              </div>

              <button
                onClick={handleAdminLogin}
                disabled={adminLoginLoading || !adminEmail || !adminPassword}
                className={cn(
                  "w-full py-4 rounded-2xl font-bold text-sm",
                  adminLoginLoading || !adminEmail || !adminPassword
                    ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                    : "bg-slate-900 text-white"
                )}
              >
                {adminLoginLoading ? "INGRESANDO..." : "ENTRAR AL PANEL"}
              </button>

              <button
                onClick={goToAppHome}
                className="w-full py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm"
              >
                IR A LA APP
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-screen bg-slate-50 flex flex-col p-8 font-sans">
        <div className="max-w-7xl mx-auto w-full space-y-8">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h1 className="text-3xl font-bold text-slate-900">Panel de Administración</h1>
              <p className="text-slate-500">
                Bienvenido, {adminProfile.nombre}. Gestiona guardias, supervisores y
                administradores.
              </p>
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => {
                  fetchAdminUsers();
                  fetchAdminAttendance();
                }}
                disabled={isAdminLoading || adminAttendanceLoading || adminLastRegistersLoading}
                className="bg-[#0dcaf2] text-white px-5 py-3 rounded-xl font-bold text-sm"
              >
                {isAdminLoading || adminAttendanceLoading || adminLastRegistersLoading
                  ? "Cargando..."
                  : "ACTUALIZAR"}
              </button>

              <button
                onClick={handleAdminLogout}
                className="bg-slate-900 text-white px-5 py-3 rounded-xl font-bold text-sm"
              >
                CERRAR SESIÓN
              </button>

              <button
                onClick={goToAppHome}
                className="bg-white border border-slate-200 text-slate-700 px-5 py-3 rounded-xl font-bold text-sm"
              >
                IR A LA APP
              </button>
            </div>
          </div>

          {(adminError || adminSuccess) && (
            <div
              className={cn(
                "rounded-2xl border p-4 text-sm font-semibold",
                adminError
                  ? "bg-red-50 border-red-100 text-red-700"
                  : "bg-emerald-50 border-emerald-100 text-emerald-700"
              )}
            >
              {adminError || adminSuccess}
            </div>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-[420px_1fr] gap-8">
            <div className="bg-white shadow-xl p-8 border border-slate-100 h-fit">
              <div className="flex items-center gap-4 mb-6">
                <div className="w-14 h-14 rounded-2xl bg-blue-100 text-blue-700 flex items-center justify-center">
                  <ClipboardList className="w-7 h-7" />
                </div>
                <div>
                  <h2 className="text-xl font-bold text-slate-900">Crear usuario</h2>
                  <p className="text-sm text-slate-500">
                    Crea guardias, supervisores, operativos o administradores.
                  </p>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                    Rol
                  </label>
                  <select
                    value={newUserRole}
                    onChange={(e) => setNewUserRole(e.target.value as UserRole)}
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                  >
                    <option value="guard">Guardia</option>
                    <option value="supervisor">Supervisor</option>
                    <option value="operativo">Operativo</option>
                    <option value="admin">Administrador</option>
                  </select>
                </div>

                {newUserRole === "operativo" && (
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                      Área
                    </label>
                    <input
                      type="text"
                      value={newUserArea}
                      onChange={(e) => setNewUserArea(e.target.value)}
                      maxLength={120}
                      placeholder="Ej. Recursos Humanos, Monitoreo, Logística"
                      className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                    />
                    <p className="mt-2 text-[11px] text-slate-400">
                      Escribe el área a la que será asignado el operativo.
                    </p>
                  </div>
                )}

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                    Nombre
                  </label>
                  <input
                    type="text"
                    value={newUserNombre}
                    onChange={(e) => setNewUserNombre(e.target.value)}
                    placeholder="Nombre completo"
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                  />
                </div>

                {newUserRole === "admin" && (
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                    Correo
                  </label>
                  <input
                    type="email"
                    value={newUserEmail}
                    onChange={(e) => setNewUserEmail(e.target.value)}
                    placeholder="correo@ejemplo.com"
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                  />
                </div>
                )}

                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                    Contraseña
                  </label>
                  <input
                    type="password"
                    value={newUserPassword}
                    onChange={(e) => setNewUserPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                  />
                </div>

                {newUserRole === "guard" && (
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                      Servicio
                    </label>
                    <select
                      value={newUserServicioId}
                      onChange={(e) => {
                        const value = e.target.value;
                        setNewUserServicioId(value);
                        const service = adminServiceOptions.find(
                          (sv) => String(sv.id) === value
                        );
                        if (!newUserTurnoId && service?.turno_id) {
                          setNewUserTurnoId(String(service.turno_id));
                        }
                      }}
                      className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                    >
                      <option value="">Selecciona un servicio</option>
                      {adminServiceOptions.map((sv) => (
                        <option key={sv.id} value={sv.id}>
                          {sv.nombre}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {(newUserRole === "guard" || newUserRole === "supervisor") && (
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">
                      Turno
                    </label>
                    <select
                      value={newUserTurnoId}
                      onChange={(e) => setNewUserTurnoId(e.target.value)}
                      className="w-full rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-semibold outline-none"
                    >
                      <option value="">
                        {newUserRole === "guard" ? "Selecciona un turno" : "Sin turno asignado"}
                      </option>
                      {adminShiftOptions.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.descripcion ? `${t.nombre} — ${t.descripcion}` : t.nombre}
                        </option>
                      ))}
                    </select>
                    {adminShiftOptions.length === 0 && (
                      <p className="mt-2 text-[11px] text-amber-600">
                        No hay turnos activos en el catálogo.
                      </p>
                    )}
                  </div>
                )}

                <button
                  onClick={handleCreateAdminUser}
                  disabled={
                    creatingAdminUser ||
                    !newUserNombre ||
                    (newUserRole === "admin" && !newUserEmail) ||
                    !newUserPassword ||
                    (newUserRole === "guard" && (!newUserTurnoId || !newUserServicioId)) ||
                    (newUserRole === "operativo" && !newUserArea.trim()) ||
                    !newUserRole
                  }
                  className={cn(
                    "w-full py-4 rounded-2xl font-bold text-sm",
                    creatingAdminUser ||
                      !newUserNombre ||
                      (newUserRole === "admin" && !newUserEmail) ||
                      !newUserPassword ||
                      (newUserRole === "guard" && (!newUserTurnoId || !newUserServicioId)) ||
                      (newUserRole === "operativo" && !newUserArea.trim()) ||
                      !newUserRole
                      ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                      : "bg-slate-900 text-white"
                  )}
                >
                  {creatingAdminUser ? "CREANDO..." : "CREAR USUARIO"}
                </button>
              </div>
            </div>

            <div className="bg-white shadow-xl p-8 border border-slate-100">
              <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-4">
                  <h2 className="text-xl font-bold text-slate-800">Usuarios registrados</h2>
                  <span
                    className={cn(
                      "px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-widest",
                      dbType === "MySQL"
                        ? "bg-blue-100 text-blue-700"
                        : "bg-slate-100 text-slate-500"
                    )}
                  >
                    DB: {dbType}
                  </span>
                </div>

                <div className="text-xs text-slate-400">
                  Total: <span className="font-bold text-slate-700">{adminUsers.length}</span>
                </div>
              </div>

              <div className="overflow-hidden rounded-2xl border border-slate-100">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 text-slate-400 text-[10px] uppercase tracking-widest">
                      <th className="p-4 font-bold">ID</th>
                      <th className="p-4 font-bold">Nombre</th>
                      <th className="p-4 font-bold">Email</th>
                      <th className="p-4 font-bold">Turno</th>
                      <th className="p-4 font-bold">Rol</th>
                      <th className="p-4 font-bold">Área</th>
                      <th className="p-4 font-bold">Estado</th>
                      <th className="p-4 font-bold">Verificado</th>
                      <th className="p-4 font-bold">Acciones</th>
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-slate-50">
                    {adminUsers.length > 0 ? (
                      adminUsers.map((u) => (
                        <tr
                          key={u.id}
                          className="text-sm text-slate-600 hover:bg-slate-50/50 transition-colors"
                        >
                          <td className="p-4 font-mono text-xs">{u.id}</td>
                          <td className="p-4 font-bold text-slate-900">{u.nombre}</td>
                          <td className="p-4">{u.email}</td>
                          <td className="p-4">{u.turno}</td>
                          <td className="p-4">
                            <span
                              className={cn(
                                "px-2 py-1 rounded-md text-[10px] font-bold uppercase",
                                u.role === "admin"
                                  ? "bg-violet-100 text-violet-700"
                                  : u.role === "supervisor"
                                  ? "bg-blue-100 text-blue-700"
                                  : u.role === "operativo"
                                  ? "bg-amber-100 text-amber-700"
                                  : "bg-emerald-100 text-emerald-700"
                              )}
                            >
                              {u.role}
                            </span>
                          </td>
                          <td className="p-4">{u.area || "—"}</td>
                          <td className="p-4">
                            <span
                              className={cn(
                                "px-2 py-1 rounded-md text-[10px] font-bold uppercase",
                                u.activo === 1
                                  ? "bg-emerald-100 text-emerald-700"
                                  : "bg-red-100 text-red-700"
                              )}
                            >
                              {u.activo === 1 ? "Activo" : "Inactivo"}
                            </span>
                          </td>
                          <td className="p-4">
                            <span
                              className={cn(
                                "px-2 py-1 rounded-md text-[10px] font-bold uppercase",
                                u.verificado === 1
                                  ? "bg-emerald-100 text-emerald-700"
                                  : "bg-amber-100 text-amber-700"
                              )}
                            >
                              {u.verificado === 1 ? "Sí" : "No"}
                            </span>
                          </td>
                          <td className="p-4">
                            <div className="flex flex-wrap gap-2">
                              {u.role !== "guard" && (
                                <button
                                  onClick={() => handleChangeUserRole(u.id, "guard")}
                                  className="px-3 py-2 rounded-lg bg-emerald-50 text-emerald-700 text-[11px] font-bold"
                                >
                                  Hacer guardia
                                </button>
                              )}

                              {u.role !== "supervisor" && (
                                <button
                                  onClick={() => handleChangeUserRole(u.id, "supervisor")}
                                  className="px-3 py-2 rounded-lg bg-blue-50 text-blue-700 text-[11px] font-bold"
                                >
                                  Hacer supervisor
                                </button>
                              )}

                              {u.role !== "admin" && (
                                <button
                                  onClick={() => handleChangeUserRole(u.id, "admin")}
                                  className="px-3 py-2 rounded-lg bg-violet-50 text-violet-700 text-[11px] font-bold"
                                >
                                  Hacer admin
                                </button>
                              )}

                              <button
                                onClick={() => handleToggleUserStatus(u.id, u.activo)}
                                className={cn(
                                  "px-3 py-2 rounded-lg text-[11px] font-bold",
                                  u.activo === 1
                                    ? "bg-red-50 text-red-700"
                                    : "bg-slate-100 text-slate-700"
                                )}
                              >
                                {u.activo === 1 ? "Desactivar" : "Activar"}
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={9} className="p-12 text-center text-slate-400 italic">
                          No hay usuarios registrados o todavía no se cargó la lista.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="mt-6 text-xs text-slate-400">
                API actual: <span className="text-slate-700 font-mono">{API_URL}</span>
              </div>
            </div>
          </div>

          <AdminDocumentsView apiUrl={API_URL} token={adminToken} />

          <AdminAttendanceView
            apiUrl={API_URL}
            token={adminToken}
            items={adminAttendanceItems}
            loading={adminAttendanceLoading}
            ultimosRegistros={adminLastRegisters}
            loadingUltimosRegistros={adminLastRegistersLoading}
            startDate={adminAttendanceStartDate}
            endDate={adminAttendanceEndDate}
            setStartDate={setAdminAttendanceStartDate}
            setEndDate={setAdminAttendanceEndDate}
            onBuscar={fetchAdminAttendance}
          />
        </div>
      </div>
    );
  }

  if (
    !isAdminWebRoute &&
    isLoggedIn &&
    showCompanySplash
  ) {
    return (
      <div className="min-h-screen bg-[#f7fafc] flex items-center justify-center px-8 overflow-hidden relative">
        {/* Brillos suaves de fondo */}
        <motion.div
          aria-hidden="true"
          className="absolute w-72 h-72 rounded-full bg-cyan-200/35 blur-3xl"
          initial={{ scale: 0.65, opacity: 0 }}
          animate={{ scale: [0.65, 1.12, 0.95], opacity: [0, 0.8, 0.45] }}
          transition={{ duration: 2.4, ease: "easeInOut" }}
        />
        <motion.div
          aria-hidden="true"
          className="absolute -bottom-24 -right-20 w-64 h-64 rounded-full bg-indigo-200/25 blur-3xl"
          initial={{ opacity: 0 }}
          animate={{ opacity: [0, 0.55, 0.25] }}
          transition={{ duration: 2.6, delay: 0.15 }}
        />

        <div className="relative z-10 w-full max-w-sm text-center">
          <motion.div
            initial={{ opacity: 0, scale: 0.68, y: 18 }}
            animate={{
              opacity: 1,
              scale: [0.68, 1.07, 1],
              y: [18, -3, 0],
            }}
            transition={{
              duration: 0.9,
              times: [0, 0.72, 1],
              ease: "easeOut",
            }}
            className="relative mx-auto w-36 h-36"
          >
            <motion.div
              aria-hidden="true"
              className="absolute rounded-[2.4rem] border border-cyan-300/45"
              initial={{ opacity: 0, scale: 0.82 }}
              animate={{ opacity: [0, 0.8, 0], scale: [0.82, 1.18, 1.28] }}
              transition={{
                duration: 1.8,
                delay: 0.35,
                repeat: 1,
                repeatType: "loop",
              }}
            />

            <div className="w-full h-full bg-white border border-slate-100 shadow-2xl shadow-cyan-900/10 p-5 flex items-center justify-center">
              <img
                src={logoJLBS}
                alt="JLBS Servicios"
                className="w-full h-full object-contain"
              />
            </div>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.55, delay: 0.72 }}
            className="mt-8"
          >
            <div className="text-[10px] font-extrabold tracking-[0.42em] uppercase text-cyan-600 mb-2">
              Bienvenido
            </div>

            <h1 className="text-3xl font-black tracking-tight text-slate-900">
              JLBS SERVICIOS
            </h1>

            <motion.div
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 64, opacity: 1 }}
              transition={{ duration: 0.55, delay: 1.05 }}
              className="h-1 rounded-full bg-cyan-400 mx-auto mt-4"
            />
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 1.35 }}
            className="mt-10"
          >
            <div className="text-[10px] uppercase tracking-[0.22em] font-bold text-slate-400">
              Ing. en Tecnologías de la Información
            </div>
            <div className="mt-2 text-sm font-extrabold text-slate-700">
              Jonathan Ivan Colin Vieyra
            </div>
            <div className="mt-1 text-xs font-semibold text-slate-500">
              ivancolin2002@gmail.com
            </div>
          </motion.div>

          <motion.div
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: [0, 1, 0] }}
            transition={{ duration: 1.1, delay: 1.65 }}
            className="mt-8 text-[10px] font-bold tracking-[0.2em] uppercase text-slate-300"
          >
            Cargando plataforma
          </motion.div>
        </div>
      </div>
    );
  }

  if (screen === "welcome") {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex flex-col items-center justify-center p-8 font-sans max-w-md mx-auto relative overflow-hidden">
        <div
          className="absolute inset-0 z-0"
          style={{
            backgroundImage:
              'url("https://i.pinimg.com/736x/4d/4a/bf/4d4abf59ac807862f99ea81f37799b08.jpg")',
            backgroundSize: "cover",
            backgroundPosition: "center",
          }}
        >
          <div className="absolute inset-0 bg-slate-900/70 backdrop-blur-[2px]" />
        </div>

        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6 }}
          className="flex flex-col items-center text-center space-y-12 z-10"
        >
          <div className="relative">
            <div className="w-48 h-48 bg-white rounded-[2.5rem] flex items-center justify-center shadow-2xl p-4 border border-white/20">
              <img
                src="/logo.png"
                alt="JLBS Logo"
                className="w-full h-full object-contain"
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                  e.currentTarget.parentElement!.innerHTML =
                    '<div class="text-slate-900 font-bold text-4xl">JLBS</div>';
                }}
              />
            </div>
          </div>

          <div className="space-y-4">
            <h1 className="text-3xl font-bold tracking-tight text-white">
              JLBS SERVICIOS <br />
              <span className="text-white font-medium text-xl uppercase tracking-widest">
                SA DE CV
              </span>
            </h1>
            <p className="text-slate-300 text-sm mx-auto leading-relaxed font-medium">
              Plataforma de gestión de seguridad y servicios de campo.
            </p>
          </div>

          <div className="flex flex-col items-center gap-5">
            <motion.button
              whileTap={{ scale: 0.95 }}
              onClick={() => setScreen("auth")}
              className="group relative flex items-center gap-3 bg-white text-slate-900 px-10 py-5 rounded-full font-bold text-lg shadow-2xl hover:bg-[#0dcaf2]/10 transition-all"
            >
              EMPEZAR
              <ArrowRight className="w-5 h-5 group-hover:translate-x-1 transition-transform" />
            </motion.button>

            <div className="text-center space-y-1">
              <p className="text-[9px] font-semibold uppercase tracking-[0.18em] text-white/45">
                Desarrollado por
              </p>
              <p className="text-[11px] font-semibold leading-snug text-white/75">
                Ing. en Tecnologías de la Información
              </p>
              <p className="text-[11px] font-bold leading-snug text-white">
                Jonathan Ivan Colin Vieyra
              </p>
              <a
                href="mailto:ivancolin2002@gmail.com"
                className="inline-block text-[10px] font-medium text-[#0dcaf2]/90 hover:underline"
              >
                ivancolin2002@gmail.com
              </a>
            </div>
          </div>
        </motion.div>
      </div>
    );
  }

  if (screen === "auth" && !isLoggedIn) {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex flex-col p-8 font-sans max-w-md mx-auto relative overflow-hidden">
        <div
          className="absolute inset-0 z-0"
          style={{
            backgroundImage:
              'url("https://images.unsplash.com/photo-1551836022-d5d88e9218df?auto=format&fit=crop&q=80&w=1080")',
            backgroundSize: "cover",
            backgroundPosition: "center",
          }}
        >
          <div className="absolute inset-0 bg-slate-900/80 backdrop-blur-[3px]" />
        </div>

        <motion.div
          initial={{ opacity: 0, x: 20 }}
          animate={{ opacity: 1, x: 0 }}
          className="mt-8 space-y-6 z-10"
        >
          <div className="space-y-4">
            {isDemoMode && (
              <div className="bg-amber-500/20 text-amber-400 p-2 rounded-lg text-[10px] font-bold text-center uppercase tracking-widest border border-amber-500/30">
                ⚠️ Modo Demo (Sin Conexión)
              </div>
            )}

            <h2 className="text-4xl font-bold text-white tracking-tight">
              {isRegistering ? "Registro" : "Acceso"}
            </h2>

            <p className="text-[#0dcaf2] font-medium tracking-wide">
              {isRegistering
                ? "Crea tu cuenta para empezar."
                : "Identifícate para iniciar tu turno."}
            </p>

            {error && (
              <motion.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                className={cn(
                  "p-3 rounded-xl text-xs font-bold text-center",
                  error.includes("exitoso") ||
                    error.includes("verificada") ||
                    error.includes("reenviado")
                    ? "bg-emerald-500/20 text-emerald-400"
                    : "bg-red-500/20 text-red-400"
                )}
              >
                {error}
              </motion.div>
            )}
          </div>

          <div className="space-y-4">
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-white/40 uppercase tracking-[0.2em] ml-1">
                {isRegistering ? "Nombre Completo" : "Usuario (ID) o correo"}
              </label>
              <input
                type="text"
                value={guardName}
                onChange={(e) => setGuardName(e.target.value)}
                placeholder={isRegistering ? "Ej. Juan Pérez" : "Ej. Guard01 / Oper01"}
                className="w-full bg-white/10 border border-white/10 rounded-2xl p-4 text-lg text-white shadow-xl backdrop-blur-md focus:ring-2 focus:ring-[#0dcaf2] transition-all outline-none placeholder:text-white/20"
              />
            </div>

            {isRegistering && (
              <div className="space-y-1">
                <label className="text-[10px] font-bold text-white/40 uppercase tracking-[0.2em] ml-1">
                  Correo Electrónico
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="correo@ejemplo.com"
                  className="w-full bg-white/10 border border-white/10 rounded-2xl p-4 text-lg text-white shadow-xl backdrop-blur-md focus:ring-2 focus:ring-[#0dcaf2] transition-all outline-none placeholder:text-white/20"
                />
              </div>
            )}

            <div className="space-y-1">
              <label className="text-[10px] font-bold text-white/40 uppercase tracking-[0.2em] ml-1">
                Contraseña
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full bg-white/10 border border-white/10 rounded-2xl p-4 text-lg text-white shadow-xl backdrop-blur-md focus:ring-2 focus:ring-[#0dcaf2] transition-all outline-none placeholder:text-white/20"
              />
            </div>
          </div>

          <motion.button
            whileTap={{ scale: 0.98 }}
            disabled={isLoading || !guardName || !password || (isRegistering && !email)}
            onClick={handleAuth}
            className={cn(
              "w-full py-5 rounded-2xl font-bold text-lg shadow-2xl transition-all flex items-center justify-center gap-2 mt-2",
              !isLoading && guardName && password && (!isRegistering || email)
                ? "bg-[#0dcaf2] text-white shadow-[#0dcaf2]/20"
                : "bg-white/10 text-white/20 cursor-not-allowed shadow-none"
            )}
          >
            {isLoading ? (
              <div className="w-6 h-6 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <>
                {isRegistering ? "REGISTRARSE" : "ENTRAR AL TURNO"}
                <ChevronRight className="w-5 h-5" />
              </>
            )}
          </motion.button>

          <div className="flex flex-col items-center gap-4 pt-2">
            <button
              onClick={() => {
                setIsRegistering(!isRegistering);
                setError("");
                setIsDemoMode(false);
              }}
              className="text-[#0dcaf2] text-sm font-bold uppercase tracking-widest hover:underline"
            >
              {isRegistering ? "¿Ya tienes cuenta? Inicia Sesión" : "¿No tienes cuenta? Regístrate"}
            </button>

            <button
              onClick={() => setScreen("welcome")}
              className="text-white/40 text-[10px] font-bold uppercase tracking-widest"
            >
              Volver al inicio
            </button>
          </div>
        </motion.div>
      </div>
    );
  }

  if (screen === "verify") {
    return (
      <div className="min-h-screen bg-slate-900 text-white flex flex-col p-8 font-sans max-w-md mx-auto relative overflow-hidden">
        <div
          className="absolute inset-0 z-0"
          style={{
            backgroundImage:
              'url("https://images.unsplash.com/photo-1551836022-d5d88e9218df?auto=format&fit=crop&q=80&w=1080")',
            backgroundSize: "cover",
            backgroundPosition: "center",
          }}
        >
          <div className="absolute inset-0 bg-slate-900/80 backdrop-blur-[3px]" />
        </div>

        <motion.div
          initial={{ opacity: 0, x: 20 }}
          animate={{ opacity: 1, x: 0 }}
          className="mt-8 space-y-6 z-10"
        >
          <div className="space-y-3">
            <h2 className="text-3xl font-bold text-white tracking-tight">Verificar cuenta</h2>
            <p className="text-[#0dcaf2] font-medium tracking-wide text-sm">
              Te enviamos un código de 6 dígitos a tu correo.
            </p>

            {error && (
              <motion.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                className={cn(
                  "p-3 rounded-xl text-xs font-bold text-center",
                  error.includes("verificada") || error.includes("reenviado")
                    ? "bg-emerald-500/20 text-emerald-400"
                    : "bg-red-500/20 text-red-400"
                )}
              >
                {error}
              </motion.div>
            )}

            <div className="text-[10px] text-white/40">
              Correo: <span className="text-white/60">{verifyEmail || "(sin correo)"}</span>
            </div>
          </div>

          <div className="space-y-4">
            <div className="space-y-1">
              <label className="text-[10px] font-bold text-white/40 uppercase tracking-[0.2em] ml-1">
                Código (6 dígitos)
              </label>
              <input
                type="text"
                inputMode="numeric"
                value={verifyCode}
                onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="123456"
                className="w-full bg-white/10 border border-white/10 rounded-2xl p-4 text-lg text-white shadow-xl backdrop-blur-md focus:ring-2 focus:ring-[#0dcaf2] transition-all outline-none placeholder:text-white/20 tracking-[0.4em] text-center"
              />
            </div>

            <motion.button
              whileTap={{ scale: 0.98 }}
              disabled={verifyLoading || verifyCode.length !== 6 || !verifyEmail}
              onClick={handleVerify}
              className={cn(
                "w-full py-5 rounded-2xl font-bold text-lg shadow-2xl transition-all flex items-center justify-center gap-2 mt-2",
                !verifyLoading && verifyCode.length === 6 && verifyEmail
                  ? "bg-[#0dcaf2] text-white shadow-[#0dcaf2]/20"
                  : "bg-white/10 text-white/20 cursor-not-allowed shadow-none"
              )}
            >
              {verifyLoading ? (
                <div className="w-6 h-6 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  VERIFICAR
                  <ChevronRight className="w-5 h-5" />
                </>
              )}
            </motion.button>

            <button
              onClick={handleResendCode}
              disabled={resendLoading || !verifyEmail}
              className={cn(
                "w-full py-4 rounded-2xl font-bold text-sm border transition",
                resendLoading || !verifyEmail
                  ? "bg-white/10 text-white/20 border-white/10 cursor-not-allowed"
                  : "bg-white/5 text-white/70 border-white/15 hover:border-white/30"
              )}
            >
              {resendLoading ? "Reenviando..." : "REENVIAR CÓDIGO"}
            </button>

            <button
              onClick={() => {
                setScreen("auth");
                setError("");
              }}
              className="text-white/50 text-[10px] font-bold uppercase tracking-widest mt-2"
            >
              Volver al login
            </button>
          </div>
        </motion.div>
      </div>
    );
  }

  if (
    isLoggedIn &&
    userRole === "guard" &&
    guardTrackingConsentChecked &&
    !guardTrackingConsentAccepted
  ) {
    return (
      <div className="min-h-screen bg-slate-950 text-white flex flex-col p-6 font-sans max-w-md mx-auto relative overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_right,rgba(13,202,242,0.16),transparent_38%),radial-gradient(circle_at_bottom_left,rgba(59,130,246,0.10),transparent_35%)]" />

        <div className="relative z-10 flex-1 flex flex-col">
          <div className="flex items-center justify-between pt-4">
            <div className="w-14 h-14 rounded-2xl bg-cyan-400/10 border border-cyan-300/20 flex items-center justify-center">
              <MapPinned className="w-7 h-7 text-[#0dcaf2]" />
            </div>
            <img
              src={logoJLBS}
              alt="JLBS"
              className="w-14 h-14 rounded-2xl object-contain bg-white p-1"
            />
          </div>

          <div className="mt-8">
            <div className="text-[10px] font-extrabold uppercase tracking-[0.24em] text-[#0dcaf2]">
              Aviso operativo
            </div>
            <h1 className="text-3xl font-extrabold leading-tight mt-3">
              Monitoreo GPS durante tu turno
            </h1>
            <p className="text-sm text-slate-300 leading-relaxed mt-4">
              JLBS Seguridad utilizará la ubicación de este dispositivo mientras tengas un turno activo para verificar la presencia en el servicio asignado y apoyar la supervisión operativa.
            </p>
          </div>

          <div className="mt-6 space-y-3">
            <div className="rounded-2xl bg-white/5 border border-white/10 p-4 flex gap-3">
              <Clock3 className="w-5 h-5 text-cyan-300 shrink-0 mt-0.5" />
              <div>
                <div className="text-sm font-extrabold">Solo durante tu jornada</div>
                <div className="text-xs text-slate-400 mt-1 leading-relaxed">
                  El seguimiento comienza cuando registras tu entrada y termina al registrar tu salida.
                </div>
              </div>
            </div>

            <div className="rounded-2xl bg-white/5 border border-white/10 p-4 flex gap-3">
              <MapPinned className="w-5 h-5 text-cyan-300 shrink-0 mt-0.5" />
              <div>
                <div className="text-sm font-extrabold">Puede continuar en segundo plano</div>
                <div className="text-xs text-slate-400 mt-1 leading-relaxed">
                  La ubicación puede seguir actualizándose si minimizas la app o bloqueas la pantalla mientras el turno siga activo.
                </div>
              </div>
            </div>

            <div className="rounded-2xl bg-white/5 border border-white/10 p-4 flex gap-3">
              <Shield className="w-5 h-5 text-cyan-300 shrink-0 mt-0.5" />
              <div>
                <div className="text-sm font-extrabold">Registro de aceptación</div>
                <div className="text-xs text-slate-400 mt-1 leading-relaxed">
                  Tu aceptación se registra asociada a tu cuenta y a la versión vigente de este aviso.
                </div>
              </div>
            </div>
          </div>

          <label className="mt-6 rounded-2xl bg-white/[0.07] border border-white/10 p-4 flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={guardTrackingConsentConfirmed}
              onChange={(event) => {
                setGuardTrackingConsentConfirmed(event.target.checked);
                if (event.target.checked) setGuardTrackingConsentError("");
              }}
              className="mt-0.5 w-5 h-5 accent-[#0dcaf2]"
            />
            <span className="text-sm text-slate-200 leading-relaxed">
              He leído la información anterior y acepto el monitoreo de ubicación durante mis turnos activos.
            </span>
          </label>

          {guardTrackingConsentError && (
            <div className="mt-4 rounded-2xl bg-red-500/10 border border-red-400/20 px-4 py-3 text-xs text-red-200 leading-relaxed">
              {guardTrackingConsentError}
            </div>
          )}

          <div className="mt-auto pt-6 space-y-3 pb-3">
            <button
              type="button"
              onClick={() => void handleAcceptGuardTrackingConsent()}
              disabled={
                guardTrackingConsentAccepting ||
                guardTrackingConsentLoading ||
                !guardTrackingConsentConfirmed
              }
              className={cn(
                "w-full py-4 rounded-2xl font-extrabold text-sm transition inline-flex items-center justify-center gap-2",
                !guardTrackingConsentAccepting && guardTrackingConsentConfirmed
                  ? "bg-[#0dcaf2] text-white shadow-xl shadow-cyan-500/20"
                  : "bg-white/10 text-white/30 cursor-not-allowed",
              )}
            >
              {guardTrackingConsentAccepting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  REGISTRANDO ACEPTACIÓN...
                </>
              ) : (
                <>
                  ACEPTAR Y CONTINUAR
                  <ChevronRight className="w-4 h-4" />
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleLogout()}
              disabled={guardTrackingConsentAccepting}
              className="w-full py-3.5 rounded-2xl border border-white/10 text-slate-400 text-xs font-bold"
            >
              NO ACEPTAR · CERRAR SESIÓN
            </button>

            <div className="text-center text-[9px] text-slate-600 uppercase tracking-widest">
              Versión del aviso: {guardTrackingConsentVersion}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isLoggedIn && screen === "guard-announcements") {
    return (
      <GuardAnnouncementsView
        items={guardAnnouncements}
        loading={guardPhaseOneLoading}
        isOnline={isOnline}
        onBack={() => setScreen("dashboard")}
        onRefresh={fetchGuardPhaseOne}
        onRead={markGuardAnnouncementRead}
      />
    );
  }

  if (isLoggedIn && screen === "guard-rest-days") {
    return (
      <GuardRestDaysView
        items={guardRestDays}
        loading={guardPhaseOneLoading}
        isOnline={isOnline}
        onBack={() => setScreen("dashboard")}
        onRefresh={fetchGuardPhaseOne}
      />
    );
  }

  if (isLoggedIn && screen === "guard-documents") {
    return (
      <GuardDocumentsView
        apiUrl={API_URL}
        token={authToken}
        isOnline={isOnline}
        onBack={() => setScreen("dashboard")}
        onSummaryChange={saveGuardDocumentsSummary}
      />
    );
  }

  if (isLoggedIn && screen === "guard-emergency") {
    return (
      <GuardEmergencyView
        apiUrl={API_URL}
        token={authToken}
        servicio={guardShiftSummary?.open_entry?.lugar_trabajo || null}
        jornada={guardShiftSummary?.open_entry?.jornada || shift || null}
        onBack={() => setScreen("dashboard")}
      />
    );
  }

  if (isLoggedIn && screen === "timeclock") {
    return (
      <TimeClockSimple
        apiUrl={API_URL}
        token={authToken}
        shift={(shift || "12x12") as Shift}
        restDayToday={Boolean(guardTodayRestDay)}
        onBack={() => {
          setResumeExitAfterInspection(false);
          setScreen("dashboard");
          void fetchGuardOperationalSummary();
        }}
        onOperationalChange={() => void fetchGuardOperationalSummary()}
        onOpenInspection={() => {
          setInspectionOrigin("exit");
          setResumeExitAfterInspection(false);
          setScreen("unit-inspection");
        }}
        resumeExitAfterInspection={resumeExitAfterInspection}
        onExitFlowResumed={() => setResumeExitAfterInspection(false)}
      />
    );
  }

  if (isLoggedIn && screen === "guard-history") {
    return (
      <GuardHistorySimple
        items={guardHistoryItems}
        loading={guardHistoryLoading}
        error={guardHistoryError}
        onRefresh={fetchGuardHistory}
        onBack={() => {
          setScreen("dashboard");
          fetchGuardHistory();
        }}
      />
    );
  }

  if (isLoggedIn && screen === "unit-inspection") {
    return (
      <UnitInspectionSimple
        apiBase={API_URL}
        token={authToken}
        onBack={() => {
          setResumeExitAfterInspection(false);
          setScreen(inspectionOrigin === "exit" ? "timeclock" : "dashboard");
          setInspectionOrigin("dashboard");
          void fetchGuardOperationalSummary();
        }}
        onCompleted={() => {
          void fetchGuardOperationalSummary();

          if (inspectionOrigin === "exit") {
            setResumeExitAfterInspection(true);
            setScreen("timeclock");
            setInspectionOrigin("dashboard");
          }
        }}
      />
    );
  }

  if (isLoggedIn && screen === "supervisor") {
    return (
      <SupervisorReportSimple
        apiUrl={API_URL}
        token={authToken}
        scheduledSupervision={scheduledSupervisionToAttend}
        onBack={() => {
          const shouldReturnToSchedule = !!scheduledSupervisionToAttend;
          setScheduledSupervisionToAttend(null);
          setScreen(shouldReturnToSchedule ? "supervisor-schedule" : "dashboard");
          fetchSupervisorSummary();
          fetchGuardPunchesForSupervisor();
        }}
      />
    );
  }

  if (isLoggedIn && screen === "supervisor-history") {
    return (
      <SupervisorHistorySimple
        apiUrl={API_URL}
        token={authToken}
        initialFilter={supervisorHistoryFilter}
        onBack={() => {
          setSupervisorHistoryFilter("all");
          setScreen("dashboard");
          fetchSupervisorSummary();
          fetchGuardPunchesForSupervisor();
        }}
      />
    );
  }

  if (isLoggedIn && screen === "supervisor-guards-history") {
    return (
      <SupervisorGuardHistorySimple
        apiUrl={API_URL}
        token={authToken}
        onBack={() => {
          setScreen("dashboard");
          fetchGuardPunchesForSupervisor();
        }}
      />
    );
  }

  if (
    isLoggedIn &&
    screen === "settings" &&
    isMobileRole(userRole)
  ) {
    return (
      <SettingsView
        userName={guardName}
        email={email}
        roleLabel={
          userRole === "supervisor"
            ? "Supervisor"
            : userRole === "operativo"
              ? "Operativo · Recursos Humanos"
              : "Guardia"
        }
        shift={userRole === "guard" ? shift : null}
        isOnline={isOnline}
        gpsConsentAccepted={userRole === "guard" ? guardTrackingConsentAccepted : null}
        onBack={() => setScreen("dashboard")}
        onOpenPrivacy={() => setScreen("privacy")}
        onLogout={() => void handleLogout()}
      />
    );
  }

  if (
    isLoggedIn &&
    screen === "privacy" &&
    isMobileRole(userRole)
  ) {
    return (
      <PrivacyInfoView
        role={userRole}
        onBack={() => setScreen("dashboard")}
        gpsConsent={
          userRole === "guard"
            ? {
                accepted: guardTrackingConsentAccepted,
                version: guardTrackingConsentVersion,
                acceptedAt: guardTrackingConsentAcceptedAt,
              }
            : null
        }
      />
    );
  }

  if (isLoggedIn && screen === "supervisor-schedule") {
    return (
      <SupervisorScheduleSimple
        apiUrl={API_URL}
        token={authToken}
        onBack={() => setScreen("dashboard")}
        onAttend={(item) => {
          setScheduledSupervisionToAttend(item);
          setScreen("supervisor");
        }}
      />
    );
  }

  if (isLoggedIn && screen === "dashboard" && userRole === "operativo") {
    return (
      <OperativoApp
        apiUrl={API_URL}
        token={authToken}
        userName={guardName}
        isOnline={isOnline}
        logoSrc={logoJLBS}
        view={operativoView}
        onViewChange={setOperativoView}
        onOpenPrivacy={() => setScreen("privacy")}
        onOpenSettings={() => setScreen("settings")}
        onLogout={() => void handleLogout()}
      />
    );
  }

  if (isLoggedIn && screen === "dashboard") {
    const isSupervisor = userRole === "supervisor";
    const isGuard = userRole === "guard";
    const greeting = getGreeting();

    return (
      <div
        className={cn(
          "min-h-screen bg-slate-50 flex flex-col p-6 font-sans max-w-md mx-auto relative",
          isSupervisor && supervisorTodaySummary.hasOpenEntry ? "pb-36" : "pb-6"
        )}
      >
        {(isGuard || isSupervisor) && (
          <AppMenuDrawer
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            userName={guardName}
            roleLabel={isSupervisor ? "Supervisor" : "Guardia"}
            logoSrc={logoJLBS}
            showDocuments={isGuard || isSupervisor}
            documentsPending={guardDocumentsSummary?.por_atender || 0}
            documentsCaption={
              guardDocumentsSummary
                ? `${guardDocumentsSummary.aprobados} de ${guardDocumentsSummary.total} aprobados`
                : undefined
            }
            onOpenPrivacy={() => setScreen("privacy")}
            onOpenDocuments={() => setScreen("guard-documents")}
            onOpenSettings={() => setScreen("settings")}
            onLogout={() => void handleLogout()}
          />
        )}

        <div className="flex items-start justify-between mb-8">
          <div className="space-y-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-[0.22em]">
              {greeting} {isDemoMode && <span className="text-amber-500">(Modo Demo)</span>}
            </p>

            <div>
              <h2 className="text-2xl font-extrabold text-slate-900 leading-tight">
                {guardName}
              </h2>
              <p className="text-xs text-slate-500 mt-1">
                {isSupervisor
                  ? "Panel de supervisión y seguimiento operativo"
                  : userRole === "admin"
                  ? "Acceso administrativo"
                  : "Control operativo de turno"}
              </p>
            </div>

            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-cyan-50 border border-cyan-100">
              <div className="w-2 h-2 rounded-full bg-[#0dcaf2]" />
              <span className="text-[10px] font-extrabold uppercase tracking-widest text-[#0dcaf2]">
                {userRole === "supervisor"
                  ? "Supervisor"
                  : userRole === "admin"
                  ? "Administrador"
                  : "Guardia"}
              </span>
            </div>
          </div>

          <div className="flex flex-col items-end gap-3 shrink-0">
            <div className="w-16 h-16 rounded-3xl bg-white shadow-md flex items-center justify-center overflow-hidden border border-slate-100">
              <img src={logoJLBS} alt="JLBS" className="w-12 h-12 object-contain scale-110" />
            </div>

            {(isGuard || isSupervisor) && (
              <button
                type="button"
                onClick={() => setMenuOpen(true)}
                aria-label="Abrir menú"
                className="relative w-12 h-12 rounded-2xl bg-white shadow-sm border border-slate-100 flex items-center justify-center text-slate-800 active:scale-95 transition"
              >
                <Menu className="w-6 h-6" />
                {isGuard &&
                  guardDocumentsSummary &&
                  guardDocumentsSummary.por_atender > 0 && (
                    <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1.5 rounded-full bg-red-500 text-white text-[10px] font-extrabold inline-flex items-center justify-center border-2 border-slate-50">
                      {guardDocumentsSummary.por_atender}
                    </span>
                  )}
              </button>
            )}
          </div>
        </div>

        {isGuard && (
          <div className="mb-5">
            <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
              Turno
            </div>
            <div className="text-xl font-extrabold text-slate-900 mt-1">
              {shift}
            </div>
          </div>
        )}

        {isGuard && (
          <button
            type="button"
            onClick={() => {
              setResumeExitAfterInspection(false);

              /*
               * Si ya existe una jornada abierta, FINALIZAR TURNO conserva
               * prioridad aunque administración asigne descanso hoy.
               * Sin jornada abierta, un descanso vigente lleva a "Mis
               * descansos" y no abre el registro de entrada.
               */
              if (!guardShiftSummary?.in_shift && guardTodayRestDay) {
                setScreen("guard-rest-days");
                void fetchGuardPhaseOne();
                return;
              }

              setScreen("timeclock");
            }}
            className={cn(
              "w-full mb-5 overflow-hidden rounded-3xl border p-5 text-left shadow-lg transition active:scale-[0.99]",
              guardShiftSummary?.in_shift
                ? "border-slate-800 bg-slate-900 text-white shadow-slate-200/70"
                : guardTodayRestDay
                  ? "border-indigo-300 bg-indigo-600 text-white shadow-indigo-200/70"
                  : "border-cyan-400 bg-[#0dcaf2] text-white shadow-cyan-200/70",
            )}
          >
            <div className="flex items-center gap-4">
              <div
                className={cn(
                  "w-14 h-14 rounded-2xl flex items-center justify-center shrink-0",
                  guardShiftSummary?.in_shift
                    ? "bg-white/10"
                    : "bg-white/20",
                )}
              >
                {!guardShiftSummary?.in_shift && guardTodayRestDay ? (
                  <CalendarCheck2 className="w-7 h-7" />
                ) : (
                  <Clock3 className="w-7 h-7" />
                )}
              </div>

              <div className="flex-1 min-w-0">
                <div className="text-[10px] font-extrabold uppercase tracking-[0.2em] text-white/75">
                  Acción principal
                </div>
                <div className="text-xl font-black mt-1">
                  {guardShiftSummary?.in_shift
                    ? "FINALIZAR TURNO"
                    : guardTodayRestDay
                      ? "DESCANSO PROGRAMADO"
                      : "INICIAR TURNO"}
                </div>
                <div className="text-xs mt-1 text-white/85 leading-relaxed">
                  {guardShiftSummary?.in_shift
                    ? "Revisa novedades, inspección y registra tu salida."
                    : guardTodayRestDay
                      ? "Hoy tienes un día de descanso asignado. No es necesario registrar entrada."
                      : "Registra tu entrada con fotografía y ubicación GPS."}
                </div>
              </div>

              <ArrowRight className="w-6 h-6 shrink-0" />
            </div>
          </button>
        )}

        {isGuard && (
          <div className="bg-white rounded-3xl p-5 shadow-sm border border-slate-100 mb-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Resumen del turno
                </div>
                <div className="text-lg font-extrabold text-slate-900 mt-1">
                  {guardShiftSummary?.in_shift ? "En servicio" : "Fuera de turno"}
                </div>
              </div>

              <div
                className={cn(
                  "inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-widest border",
                  isOnline
                    ? "bg-emerald-50 text-emerald-700 border-emerald-100"
                    : "bg-red-50 text-red-700 border-red-100"
                )}
              >
                {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
                {isOnline ? "En línea" : "Sin conexión"}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 mt-4">
              <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Servicio
                </div>
                <div className="text-xs font-bold text-slate-900 mt-1 line-clamp-2">
                  {guardShiftSummary?.open_entry?.lugar_trabajo || "Sin servicio abierto"}
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Tiempo en servicio
                </div>
                <div className="text-xs font-bold text-slate-900 mt-1">
                  {guardShiftSummary?.in_shift
                    ? formatElapsedTime(
                        guardShiftSummary.open_entry?.hora
                          ? Math.max(
                              0,
                              Math.floor(
                                (dashboardNow.getTime() -
                                  new Date(guardShiftSummary.open_entry.hora).getTime()) /
                                  1000
                              )
                            )
                          : guardShiftSummary.elapsed_seconds
                      )
                    : "00 h 00 min"}
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Novedades
                </div>
                <div className="text-xs font-bold text-slate-900 mt-1">
                  {guardShiftSummary?.novelty_count || 0} registradas
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Sincronización
                </div>
                <div className="text-xs font-bold text-slate-900 mt-1 inline-flex items-center gap-1.5">
                  {syncingOffline && <RefreshCw className="w-3 h-3 animate-spin" />}
                  {pendingCount > 0 ? `${pendingCount} pendiente(s)` : "Al día"}
                </div>
              </div>
            </div>

            <div
              className={cn(
                "mt-4 rounded-2xl border px-4 py-3 flex items-center gap-3",
                guardShiftSummary?.in_shift && guardTrackingState.active
                  ? "bg-emerald-50 border-emerald-100"
                  : guardShiftSummary?.in_shift
                  ? "bg-amber-50 border-amber-100"
                  : "bg-slate-50 border-slate-100",
              )}
            >
              <div
                className={cn(
                  "w-10 h-10 rounded-2xl flex items-center justify-center shrink-0",
                  guardShiftSummary?.in_shift && guardTrackingState.active
                    ? "bg-emerald-100 text-emerald-700"
                    : guardShiftSummary?.in_shift
                    ? "bg-amber-100 text-amber-700"
                    : "bg-slate-200 text-slate-500",
                )}
              >
                <MapPinned className="w-5 h-5" />
              </div>

              <div className="flex-1 min-w-0">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Monitoreo GPS
                </div>
                <div
                  className={cn(
                    "text-xs font-extrabold mt-1",
                    guardShiftSummary?.in_shift && guardTrackingState.active
                      ? "text-emerald-700"
                      : guardShiftSummary?.in_shift
                      ? "text-amber-700"
                      : "text-slate-600",
                  )}
                >
                  {guardShiftSummary?.in_shift
                    ? guardTrackingState.active
                      ? "Activo durante este turno"
                      : "Iniciando monitoreo..."
                    : "Se activará al registrar entrada"}
                </div>
                {guardTrackingState.pendingCount > 0 && (
                  <div className="text-[10px] text-amber-700 mt-1">
                    {guardTrackingState.pendingCount} ubicación(es) pendiente(s) de sincronizar
                  </div>
                )}
                {guardTrackingConsentAcceptedAt && (
                  <div className="text-[9px] text-slate-400 mt-1">
                    Aviso GPS aceptado
                  </div>
                )}
              </div>
            </div>

            {guardInspectionStatus?.in_shift && guardInspectionStatus.requires_inspection && (
              <button
                type="button"
                onClick={() => {
                  setInspectionOrigin("dashboard");
                  setResumeExitAfterInspection(false);
                  setScreen("unit-inspection");
                }}
                className={cn(
                  "w-full mt-4 rounded-2xl border px-4 py-3 text-left flex items-center gap-3",
                  guardInspectionStatus.overdue
                    ? "bg-red-50 border-red-200 text-red-800"
                    : "bg-amber-50 border-amber-200 text-amber-800"
                )}
              >
                <Truck className="w-5 h-5 shrink-0" />
                <div className="flex-1">
                  <div className="text-xs font-extrabold">
                    {guardInspectionStatus.overdue
                      ? "Inspección pendiente o vencida"
                      : "Inspección de unidad al corriente"}
                  </div>
                  <div className="text-[10px] mt-1">
                    {guardInspectionStatus.message}
                    {guardInspectionStatus.due_at
                      ? ` Próxima revisión: ${formatDueTime(guardInspectionStatus.due_at)}.`
                      : ""}
                  </div>
                </div>
                <ChevronRight className="w-4 h-4" />
              </button>
            )}

            {guardOperationalLoading && (
              <div className="text-[10px] text-slate-400 mt-3">Actualizando resumen...</div>
            )}
          </div>
        )}


        {isGuard && (
          <div className="grid grid-cols-2 gap-3 mb-5">
            <button
              type="button"
              onClick={() => {
                setScreen("guard-announcements");
                void fetchGuardPhaseOne();
              }}
              className="rounded-3xl bg-white border border-slate-100 shadow-sm p-4 text-left active:scale-[0.99] transition"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="w-10 h-10 rounded-2xl bg-cyan-50 text-cyan-700 flex items-center justify-center">
                  <Megaphone className="w-5 h-5" />
                </div>
                {guardAnnouncements.filter((item) => Number(item.leido) !== 1).length > 0 && (
                  <span className="min-w-6 h-6 px-2 rounded-full bg-red-500 text-white text-[10px] font-extrabold inline-flex items-center justify-center">
                    {guardAnnouncements.filter((item) => Number(item.leido) !== 1).length}
                  </span>
                )}
              </div>

              <div className="text-[9px] uppercase tracking-widest text-slate-400 font-bold mt-4">
                Información
              </div>
              <div className="text-sm font-extrabold text-slate-900 mt-1">
                Comunicados
              </div>
              <div className="text-[10px] text-slate-500 mt-1">
                {guardAnnouncements.filter((item) => Number(item.leido) !== 1).length > 0
                  ? `${guardAnnouncements.filter((item) => Number(item.leido) !== 1).length} pendiente(s)`
                  : "Todo leído"}
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                setScreen("guard-rest-days");
                void fetchGuardPhaseOne();
              }}
              className="rounded-3xl bg-white border border-slate-100 shadow-sm p-4 text-left active:scale-[0.99] transition"
            >
              <div className="w-10 h-10 rounded-2xl bg-indigo-50 text-indigo-700 flex items-center justify-center">
                <CalendarCheck2 className="w-5 h-5" />
              </div>

              <div className="text-[9px] uppercase tracking-widest text-slate-400 font-bold mt-4">
                Calendario
              </div>
              <div className="text-sm font-extrabold text-slate-900 mt-1">
                Mis descansos
              </div>
              <div className="text-[10px] text-slate-500 mt-1 capitalize">
                {formatRestDashboardLabel(guardRestDays[0]?.fecha)}
              </div>
            </button>
          </div>
        )}

        {isSupervisor && (
          <>
            <div className="grid grid-cols-2 gap-4 mb-5">
              <button
                onClick={() => {
                  setSupervisorHistoryFilter("today");
                  setScreen("supervisor-history");
                }}
                className="bg-white rounded-3xl p-4 shadow-sm border border-slate-100 text-left transition active:scale-[0.99] hover:shadow-md"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-slate-400">
                    <Activity className="w-4 h-4" />
                    <span className="text-[10px] font-bold uppercase tracking-widest">
                      Hoy
                    </span>
                  </div>

                  <div className="w-8 h-8 rounded-xl bg-slate-50 flex items-center justify-center">
                    <Activity className="w-4 h-4 text-slate-600" />
                  </div>
                </div>

                <div className="mt-4 text-3xl font-extrabold text-slate-900 leading-none">
                  {supervisorSummaryLoading ? "..." : supervisorTodaySummary.todayCount}
                </div>

                <div className="text-xs text-slate-500 mt-2">
                  Toca para ver registros del día
                </div>
              </button>

              <div className="bg-white rounded-3xl p-4 shadow-sm border border-slate-100">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-slate-400">
                    <Clock3 className="w-4 h-4" />
                    <span className="text-[10px] font-bold uppercase tracking-widest">
                      Estado
                    </span>
                  </div>

                  <div
                    className={cn(
                      "w-8 h-8 rounded-xl flex items-center justify-center",
                      supervisorTodaySummary.hasOpenEntry
                        ? "bg-amber-50 text-amber-700"
                        : "bg-emerald-50 text-emerald-700"
                    )}
                  >
                    <CircleAlert className="w-4 h-4" />
                  </div>
                </div>

                <div
                  className={cn(
                    "mt-4 text-sm font-extrabold leading-tight",
                    supervisorTodaySummary.hasOpenEntry
                      ? "text-amber-700"
                      : "text-emerald-700"
                  )}
                >
                  {supervisorSummaryLoading
                    ? "Cargando..."
                    : supervisorTodaySummary.hasOpenEntry
                    ? "Pendiente de salida"
                    : "Sin pendientes"}
                </div>

                <div className="text-xs text-slate-500 mt-2">
                  {supervisorTodaySummary.hasOpenEntry
                    ? "Hay una supervisión abierta"
                    : "Todo al corriente"}
                </div>
              </div>
            </div>

            {supervisorTodaySummary.hasOpenEntry && supervisorTodaySummary.openEntry && (
              <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 mb-5 shadow-sm">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                    <CircleAlert className="w-5 h-5" />
                  </div>

                  <div className="flex-1">
                    <div className="text-sm font-extrabold text-amber-900">
                      Supervisión abierta
                    </div>
                    <div className="text-xs text-amber-800 mt-1">
                      Servicio:{" "}
                      <span className="font-bold">
                        {supervisorTodaySummary.openEntry.servicio_nombre}
                      </span>
                    </div>
                    <div className="text-xs text-amber-800 mt-1">
                      Entrada:{" "}
                      <span className="font-bold">
                        {formatDateTime(supervisorTodaySummary.openEntry.hora).time}
                      </span>
                    </div>

                    <button
                      onClick={() => {
                        setScheduledSupervisionToAttend(null);
                        setScreen("supervisor");
                      }}
                      className="mt-3 px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold inline-flex items-center gap-2"
                    >
                      REGISTRAR SALIDA AHORA
                      <ArrowUpRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="bg-white p-4 shadow-sm border border-slate-100 mb-5">
              <div className="flex items-center gap-2 text-slate-400 mb-2">
                <MapPinned className="w-4 h-4" />
                <span className="text-[10px] font-bold uppercase tracking-widest">
                  Última actividad
                </span>
              </div>

              <div className="text-base font-extrabold text-slate-900 leading-tight">
                {supervisorSummaryLoading
                  ? "Cargando..."
                  : supervisorTodaySummary.lastItem?.servicio_nombre || "Sin actividad registrada"}
              </div>

              <div className="text-xs text-slate-500 mt-1">
                {supervisorSummaryLoading
                  ? "Obteniendo último movimiento..."
                  : supervisorTodaySummary.lastItem
                  ? `${String(
                      supervisorSummaryTodayLabel(supervisorTodaySummary.lastItem.tipo)
                    )} • ${
                      formatDateTime(
                        supervisorSummaryTodayValue(supervisorTodaySummary.lastItem?.hora)
                      ).time
                    }`
                  : "Todavía no hay supervisiones registradas"}
              </div>
            </div>
          </>
        )}

        <div className="relative mb-5">
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none overflow-hidden">
            <img
              src={logoJLBS}
              alt="Marca de agua JLBS"
              className="max-w-[78%] opacity-[0.16] object-contain"
            />
          </div>

          <div className="relative grid grid-cols-2 gap-4">
            {isGuard && (
              <>
                <button
                  onClick={() => setScreen("guard-history")}
                  className="col-span-2 bg-white rounded-2xl p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition"
                >
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                        Consulta
                      </div>
                      <div className="text-lg font-bold text-slate-900 mt-1">
                        Historial de entradas y salidas
                      </div>
                      <div className="text-xs text-slate-500 mt-1">
                        Revisa tus últimos registros de turno.
                      </div>
                    </div>
                    <ChevronRight className="w-5 h-5 text-slate-400 shrink-0" />
                  </div>
                </button>

                <button
                  onClick={() => {
                    setInspectionOrigin("dashboard");
                    setResumeExitAfterInspection(false);
                    setScreen("unit-inspection");
                  }}
                  className="bg-white p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition col-span-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center">
                      <ClipboardList className="w-5 h-5" />
                    </div>

                    <div className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-700 text-[10px] font-extrabold uppercase tracking-widest border border-amber-100">
                      Unidad
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      Módulo
                    </div>
                    <div className="text-xl font-extrabold text-slate-900 mt-1">
                      Inspección de unidad
                    </div>
                    <div className="text-xs text-slate-500 mt-2 leading-relaxed">
                      Revisión vehicular, incidencias, niveles y observaciones.
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setScreen("guard-emergency")}
                  className="col-span-2 overflow-hidden rounded-3xl border border-red-200 bg-red-600 p-5 text-left text-white shadow-lg shadow-red-200/60 transition active:scale-[0.99]"
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white/15">
                      <Siren className="h-6 w-6" />
                    </div>

                    <div className="rounded-full border border-white/20 bg-white/10 px-3 py-1 text-[9px] font-black uppercase tracking-[0.16em]">
                      Urgente
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="text-[10px] font-black uppercase tracking-[0.16em] text-red-100">
                      Seguridad operativa
                    </div>
                    <div className="mt-1 text-xl font-black">
                      Reportar emergencia
                    </div>
                    <div className="mt-2 text-xs leading-relaxed text-red-50">
                      Envía una alerta inmediata con tu ubicación al panel administrativo.
                    </div>
                  </div>
                </button>
              </>
            )}

            {isSupervisor && (
              <>
                <button
                  onClick={() => {
                    setScheduledSupervisionToAttend(null);
                    setScreen("supervisor");
                  }}
                  className="bg-white p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition group hover:shadow-md"
                >
                  <div className="flex items-center justify-between">
                    <div className="w-12 h-12 rounded-2xl bg-[#0dcaf2]/10 text-[#0dcaf2] flex items-center justify-center">
                      <ClipboardList className="w-5 h-5" />
                    </div>

                    <div className="px-2.5 py-1 rounded-full bg-cyan-50 text-[#0dcaf2] text-[10px] font-extrabold uppercase tracking-widest border border-cyan-100">
                      Acción
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      Módulo
                    </div>
                    <div className="text-xl font-extrabold text-slate-900 mt-1">
                      Supervisión
                    </div>
                    <div className="text-xs text-slate-500 mt-2 leading-relaxed">
                      Registrar entrada, salida, novedades y evidencia del servicio.
                    </div>
                  </div>
                </button>

                <button
                  onClick={() => setScreen("supervisor-schedule")}
                  className="bg-white p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition group hover:shadow-md"
                >
                  <div className="flex items-center justify-between">
                    <div className="w-12 h-12 rounded-2xl bg-indigo-100 text-indigo-700 flex items-center justify-center">
                      <CalendarDays className="w-5 h-5" />
                    </div>

                    <div className="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 text-[10px] font-extrabold uppercase tracking-widest border border-indigo-100">
                      Agenda
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      Calendario
                    </div>
                    <div className="text-xl font-extrabold text-slate-900 mt-1">Mi agenda</div>
                    <div className="text-xs text-slate-500 mt-2 leading-relaxed">
                      Consulta supervisiones programadas por el administrador.
                    </div>
                  </div>
                </button>

                <button
                  onClick={() => setScreen("supervisor-guards-history")}
                  className="bg-white p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition group hover:shadow-md"
                >
                  <div className="flex items-center justify-between">
                    <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center">
                      <Eye className="w-5 h-5" />
                    </div>

                    <div className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 text-[10px] font-extrabold uppercase tracking-widest border border-emerald-100">
                      Consulta
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      Consulta
                    </div>
                    <div className="text-xl font-extrabold text-slate-900 mt-1">Guardias</div>
                    <div className="text-xs text-slate-500 mt-2 leading-relaxed">
                      Revisa entradas, salidas, evidencias y ubicaciones del personal.
                    </div>
                  </div>
                </button>

                <button
                  onClick={() => {
                    setSupervisorHistoryFilter("all");
                    setScreen("supervisor-history");
                  }}
                  className="bg-white p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition group hover:shadow-md col-span-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="w-12 h-12 rounded-2xl bg-slate-100 text-slate-700 flex items-center justify-center">
                      <FileText className="w-5 h-5" />
                    </div>

                    <div className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-600 text-[10px] font-extrabold uppercase tracking-widest border border-slate-200">
                      Consulta
                    </div>
                  </div>

                  <div className="mt-5">
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      Módulo
                    </div>
                    <div className="text-xl font-extrabold text-slate-900 mt-1">Historial</div>
                    <div className="text-xs text-slate-500 mt-2 leading-relaxed">
                      Revisa supervisiones, evidencias y movimientos recientes.
                    </div>
                  </div>
                </button>
              </>
            )}

            {!isGuard && !isSupervisor && (
              <button
                onClick={() => alert("Rol sin menú asignado todavía")}
                className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 text-left active:scale-[0.99] transition col-span-2"
              >
                <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                  Opción
                </div>
                <div className="text-lg font-bold text-slate-900 mt-1">
                  Panel disponible pronto
                </div>
                <div className="text-xs text-slate-500 mt-1">
                  Estamos preparando el acceso para este rol
                </div>
              </button>
            )}
          </div>
        </div>

        <div
          className={cn(
            "mt-auto",
            isSupervisor && supervisorTodaySummary.hasOpenEntry ? "pt-8" : "pt-6"
          )}
        >
          <div className="bg-white border border-slate-100 shadow-sm p-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Sesión activa
                </div>
                <div className="text-sm font-bold text-slate-900 mt-1">{guardName}</div>
                <div className="text-xs text-slate-500 mt-1">
                  {userRole === "supervisor"
                    ? "Supervisor en turno"
                    : userRole === "admin"
                    ? "Administrador en turno"
                    : "Guardia en turno"}
                </div>
              </div>

              <button
                onClick={() => void handleLogout()}
                className="px-4 py-3 rounded-2xl bg-red-50 text-red-600 font-extrabold text-xs border border-red-100 active:scale-[0.99] transition"
              >
                SALIR
              </button>
            </div>
          </div>
        </div>

        {isSupervisor &&
          supervisorTodaySummary.hasOpenEntry &&
          supervisorTodaySummary.openEntry && (
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 w-[calc(100%-2rem)] max-w-md z-50">
              <div className="rounded-[1.75rem] bg-slate-900 text-white shadow-[0_18px_50px_rgba(15,23,42,0.35)] border border-slate-800 px-4 py-4 backdrop-blur-sm">
                <div className="flex items-start gap-3">
                  <div className="w-11 h-11 rounded-2xl bg-amber-400/15 text-amber-300 flex items-center justify-center shrink-0">
                    <CircleAlert className="w-5 h-5" />
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="text-[10px] uppercase tracking-widest text-slate-400 font-bold">
                      Acción pendiente
                    </div>

                    <div className="text-sm font-extrabold text-white mt-1 truncate">
                      Cerrar supervisión en {supervisorTodaySummary.openEntry.servicio_nombre}
                    </div>

                    <div className="text-xs text-slate-300 mt-1">
                      Entrada registrada a las{" "}
                      <span className="font-bold text-white">
                        {formatDateTime(supervisorTodaySummary.openEntry.hora).time}
                      </span>
                    </div>

                    <button
                      onClick={() => setScreen("supervisor")}
                      className="mt-3 w-full py-3.5 rounded-2xl bg-[#0dcaf2] text-white font-extrabold text-xs inline-flex items-center justify-center gap-2 shadow-lg shadow-cyan-500/20"
                    >
                      IR A REGISTRAR SALIDA
                      <ArrowUpRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
      </div>
    );
  }

  return <div className="min-h-screen bg-slate-50" />;
}

function toDateInputValue(value: Date) {
  const yyyy = value.getFullYear();
  const mm = String(value.getMonth() + 1).padStart(2, "0");
  const dd = String(value.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function getCurrentWeekRange() {
  const today = new Date();
  const day = today.getDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  const monday = new Date(today);
  monday.setDate(today.getDate() + mondayOffset);

  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  return {
    start: toDateInputValue(monday),
    end: toDateInputValue(sunday),
  };
}
