import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CalendarCheck2,
  Camera as CameraIcon,
  CheckCircle2,
  ChevronRight,
  Clock3,
  FolderOpen,
  History,
  LogIn,
  LogOut,
  MapPin,
  Menu,
  RefreshCw,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  Camera,
  CameraDirection,
  CameraResultType,
  CameraSource,
} from "@capacitor/camera";
import { Geolocation } from "@capacitor/geolocation";
import { cn } from "../lib/utils";
import AppMenuDrawer from "./AppMenuDrawer";
import GuardRestDaysView, { type GuardRestDay } from "./GuardRestDaysView";
import GuardDocumentsView, {
  type GuardDocumentsSummary,
} from "./GuardDocumentsView";

/* ===================================================== */
/* INTERFAZ OPERATIVO (RECURSOS HUMANOS)                 */
/* ===================================================== */

export type OperativoView = "home" | "attendance" | "rest-days" | "documents";

type AttendanceRecord = {
  id: number;
  tipo: "IN" | "OUT";
  fecha: string;
  hora: string;
  lat: number | null;
  lng: number | null;
  foto_url: string | null;
  notas: string | null;
};

type AttendanceStatus = {
  numero_empleado?: string | null;
  fecha: string;
  in_shift: boolean;
  open_entry: AttendanceRecord | null;
  elapsed_seconds: number;
  last_record: AttendanceRecord | null;
  today: AttendanceRecord[];
};

type Props = {
  apiUrl: string;
  token: string;
  userName: string;
  isOnline: boolean;
  logoSrc: string;
  view: OperativoView;
  onViewChange: (view: OperativoView) => void;
  onOpenPrivacy: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
};

const STATUS_CACHE_KEY = "jlbs_operativo_status";
const REST_CACHE_KEY = "jlbs_operativo_rest_days";
const DOCS_CACHE_KEY = "jlbs_operativo_docs_summary";

export const OPERATIVO_CACHE_KEYS = [
  STATUS_CACHE_KEY,
  REST_CACHE_KEY,
  DOCS_CACHE_KEY,
];

function readCache<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeCache(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Sin almacenamiento disponible: solo se pierde la caché.
  }
}

function todayKey(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatTime(value?: string | null) {
  if (!value) return "--:--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDate(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("es-MX", {
    weekday: "short",
    day: "2-digit",
    month: "short",
  });
}

function formatElapsed(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  return `${String(hours).padStart(2, "0")} h ${String(minutes).padStart(2, "0")} min`;
}

function formatRestLabel(value?: string | null) {
  if (!value) return "Sin descansos próximos";
  const [year, month, day] = String(value).slice(0, 10).split("-").map(Number);
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return "Fecha no disponible";

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((date.getTime() - today.getTime()) / 86400000);

  if (diff === 0) return "Hoy es tu descanso";
  if (diff === 1) return "Descanso mañana";

  return date.toLocaleDateString("es-MX", {
    weekday: "short",
    day: "2-digit",
    month: "short",
  });
}

function getGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Buen día";
  if (hour < 19) return "Buenas tardes";
  return "Buenas noches";
}

async function readJson(response: Response) {
  return response.json().catch(() => ({}));
}

/* ===================================================== */
/* CONTENEDOR                                            */
/* ===================================================== */

export default function OperativoApp({
  apiUrl,
  token,
  userName,
  isOnline,
  logoSrc,
  view,
  onViewChange,
  onOpenPrivacy,
  onOpenSettings,
  onLogout,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [status, setStatus] = useState<AttendanceStatus | null>(() =>
    readCache<AttendanceStatus | null>(STATUS_CACHE_KEY, null),
  );
  const [restDays, setRestDays] = useState<GuardRestDay[]>(() =>
    readCache<GuardRestDay[]>(REST_CACHE_KEY, []),
  );
  const [docsSummary, setDocsSummary] = useState<GuardDocumentsSummary | null>(
    () => readCache<GuardDocumentsSummary | null>(DOCS_CACHE_KEY, null),
  );
  const [loading, setLoading] = useState(false);
  const [restLoading, setRestLoading] = useState(false);
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  const authHeaders = useMemo(
    () => ({ Authorization: `Bearer ${token}` }),
    [token],
  );

  const saveStatus = useCallback((next: AttendanceStatus) => {
    setStatus(next);
    writeCache(STATUS_CACHE_KEY, next);
  }, []);

  const saveDocsSummary = useCallback((summary: GuardDocumentsSummary) => {
    setDocsSummary(summary);
    writeCache(DOCS_CACHE_KEY, summary);
  }, []);

  const fetchStatus = useCallback(async () => {
    const response = await fetch(`${apiUrl}/api/operativo/status`, {
      headers: authHeaders,
      cache: "no-store",
    });
    const data: any = await readJson(response);
    if (!response.ok || !data.success) {
      throw new Error(data.error || "No se pudo cargar tu asistencia.");
    }
    saveStatus(data as AttendanceStatus);
  }, [apiUrl, authHeaders, saveStatus]);

  const fetchRestDays = useCallback(async () => {
    setRestLoading(true);
    try {
      const response = await fetch(
        `${apiUrl}/api/guard-operations/rest-days?days=180`,
        { headers: authHeaders, cache: "no-store" },
      );
      const data: any = await readJson(response);
      if (!response.ok || !data.success) {
        throw new Error(data.error || "No se pudieron cargar tus descansos.");
      }
      const items = Array.isArray(data.items) ? data.items : [];
      setRestDays(items);
      writeCache(REST_CACHE_KEY, items);
    } finally {
      setRestLoading(false);
    }
  }, [apiUrl, authHeaders]);

  const fetchDocsSummary = useCallback(async () => {
    const response = await fetch(`${apiUrl}/api/guard-documents`, {
      headers: authHeaders,
      cache: "no-store",
    });
    const data: any = await readJson(response);
    if (response.ok && data.success && data.summary) {
      saveDocsSummary(data.summary);
    }
  }, [apiUrl, authHeaders, saveDocsSummary]);

  const refreshAll = useCallback(async () => {
    if (!isOnline) return;
    setLoading(true);
    try {
      await Promise.allSettled([
        fetchStatus(),
        fetchRestDays(),
        fetchDocsSummary(),
      ]).then((results) => {
        results.forEach((result) => {
          if (result.status === "rejected") {
            console.warn("[OPERATIVO REFRESH]", result.reason);
          }
        });
      });
    } finally {
      setLoading(false);
    }
  }, [isOnline, fetchStatus, fetchRestDays, fetchDocsSummary]);

  useEffect(() => {
    if (view === "home") void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, isOnline, token]);

  const restToday = useMemo(() => {
    const key = todayKey(now);
    return (
      restDays.find((item) => String(item.fecha).slice(0, 10) === key) || null
    );
  }, [restDays, now]);

  if (view === "rest-days") {
    return (
      <GuardRestDaysView
        items={restDays}
        loading={restLoading}
        isOnline={isOnline}
        onBack={() => onViewChange("home")}
        onRefresh={() =>
          fetchRestDays().catch((error) =>
            console.warn("[OPERATIVO REST DAYS]", error),
          )
        }
      />
    );
  }

  if (view === "documents") {
    return (
      <GuardDocumentsView
        apiUrl={apiUrl}
        token={token}
        isOnline={isOnline}
        onBack={() => onViewChange("home")}
        onSummaryChange={saveDocsSummary}
      />
    );
  }

  if (view === "attendance") {
    return (
      <OperativoAttendanceView
        apiUrl={apiUrl}
        token={token}
        userName={userName}
        isOnline={isOnline}
        status={status}
        restToday={Boolean(restToday)}
        onStatusChange={saveStatus}
        onRefreshStatus={fetchStatus}
        onBack={() => onViewChange("home")}
      />
    );
  }

  const inShift = Boolean(status?.in_shift);
  const elapsedSeconds =
    inShift && status?.open_entry?.hora
      ? Math.floor(
          (now.getTime() - new Date(status.open_entry.hora).getTime()) / 1000,
        )
      : 0;
  const todayRecords =
    status?.fecha === todayKey(now) ? status?.today || [] : [];
  const nextRest = restDays[0] || null;
  const docsPending = docsSummary?.por_atender || 0;

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col p-6 font-sans max-w-md mx-auto relative">
      <AppMenuDrawer
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        userName={userName}
        roleLabel="Operativo · Recursos Humanos"
        logoSrc={logoSrc}
        showDocuments
        documentsPending={docsPending}
        documentsCaption={
          docsSummary
            ? `${docsSummary.aprobados} de ${docsSummary.total} aprobados`
            : undefined
        }
        onOpenPrivacy={onOpenPrivacy}
        onOpenDocuments={() => onViewChange("documents")}
        onOpenSettings={onOpenSettings}
        onLogout={onLogout}
      />

      {/* Encabezado */}
      <div className="flex items-start justify-between mb-8">
        <div className="space-y-2">
          <p className="text-[10px] font-bold text-slate-400 uppercase tracking-[0.22em]">
            {getGreeting()}
          </p>

          <div>
            <h2 className="text-2xl font-extrabold text-slate-900 leading-tight">
              {userName}
            </h2>
            <p className="text-xs text-slate-500 mt-1">
              Recursos Humanos · Control de asistencia
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-violet-50 border border-violet-100">
              <div className="w-2 h-2 rounded-full bg-violet-500" />
              <span className="text-[10px] font-extrabold uppercase tracking-widest text-violet-600">
                Operativo
              </span>
            </div>
            {status?.numero_empleado && (
              <div className="inline-flex items-center px-3 py-1.5 rounded-full bg-white border border-slate-200">
                <span className="text-[10px] font-extrabold uppercase tracking-widest text-slate-600">
                  ID {status.numero_empleado}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-col items-end gap-3 shrink-0">
          <div className="w-16 h-16 rounded-3xl bg-white shadow-md flex items-center justify-center overflow-hidden border border-slate-100">
            <img src={logoSrc} alt="JLBS" className="w-12 h-12 object-contain scale-110" />
          </div>

          <button
            type="button"
            onClick={() => setMenuOpen(true)}
            aria-label="Abrir menú"
            className="relative w-12 h-12 rounded-2xl bg-white shadow-sm border border-slate-100 flex items-center justify-center text-slate-800 active:scale-95 transition"
          >
            <Menu className="w-6 h-6" />
            {docsPending > 0 && (
              <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1.5 rounded-full bg-red-500 text-white text-[10px] font-extrabold inline-flex items-center justify-center border-2 border-slate-50">
                {docsPending}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Acción principal: entrada / salida */}
      <button
        type="button"
        onClick={() => onViewChange("attendance")}
        className={cn(
          "w-full mb-5 overflow-hidden rounded-3xl border p-5 text-left shadow-lg transition active:scale-[0.99]",
          inShift
            ? "border-slate-800 bg-slate-900 text-white shadow-slate-200/70"
            : restToday
              ? "border-indigo-300 bg-indigo-600 text-white shadow-indigo-200/70"
              : "border-cyan-400 bg-[#0dcaf2] text-white shadow-cyan-200/70",
        )}
      >
        <div className="flex items-center gap-4">
          <div
            className={cn(
              "w-14 h-14 rounded-2xl flex items-center justify-center shrink-0",
              inShift ? "bg-white/10" : "bg-white/20",
            )}
          >
            {!inShift && restToday ? (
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
              {inShift
                ? "REGISTRAR SALIDA"
                : restToday
                  ? "DESCANSO PROGRAMADO"
                  : "REGISTRAR ENTRADA"}
            </div>
            <div className="text-xs mt-1 text-white/85 leading-relaxed">
              {inShift
                ? "Cierra tu jornada con fotografía y ubicación GPS."
                : restToday
                  ? "Hoy tienes descanso. Si aun así laboras, registra tu entrada aquí."
                  : "Registra tu entrada con fotografía y ubicación GPS."}
            </div>
          </div>

          <ArrowRight className="w-6 h-6 shrink-0" />
        </div>
      </button>

      {/* Resumen de jornada */}
      <div className="bg-white rounded-3xl p-5 shadow-sm border border-slate-100 mb-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
              Resumen de hoy
            </div>
            <div className="text-lg font-extrabold text-slate-900 mt-1">
              {inShift ? "En jornada" : "Fuera de jornada"}
            </div>
          </div>

          <div
            className={cn(
              "inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-widest border",
              isOnline
                ? "bg-emerald-50 text-emerald-700 border-emerald-100"
                : "bg-red-50 text-red-700 border-red-100",
            )}
          >
            {isOnline ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            {isOnline ? "En línea" : "Sin conexión"}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 mt-4">
          <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
            <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
              Entrada
            </div>
            <div className="text-sm font-extrabold text-slate-900 mt-1">
              {inShift ? formatTime(status?.open_entry?.hora) : "--:--"}
            </div>
          </div>

          <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
            <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
              Tiempo en jornada
            </div>
            <div className="text-sm font-extrabold text-slate-900 mt-1">
              {inShift ? formatElapsed(elapsedSeconds) : "00 h 00 min"}
            </div>
          </div>
        </div>

        <div className="mt-3 text-[11px] text-slate-500">
          {todayRecords.length === 0
            ? "Sin registros hoy."
            : `${todayRecords.length} registro(s) hoy · último: ${
                todayRecords[todayRecords.length - 1].tipo === "IN"
                  ? "Entrada"
                  : "Salida"
              } ${formatTime(todayRecords[todayRecords.length - 1].hora)}`}
        </div>
      </div>

      {/* Accesos */}
      <div className="space-y-3">
        <ShortcutCard
          icon={CalendarCheck2}
          iconClass="bg-indigo-50 text-indigo-600"
          title="Calendario de descansos"
          caption={formatRestLabel(nextRest?.fecha)}
          onClick={() => onViewChange("rest-days")}
        />

        <ShortcutCard
          icon={FolderOpen}
          iconClass="bg-cyan-50 text-cyan-700"
          title="Documentos de requisitos"
          caption={
            docsSummary
              ? `${docsSummary.aprobados} de ${docsSummary.total} aprobados${
                  docsPending > 0 ? ` · ${docsPending} por atender` : ""
                }`
              : "Sube y consulta tu expediente"
          }
          badge={docsPending}
          onClick={() => onViewChange("documents")}
        />

        <ShortcutCard
          icon={History}
          iconClass="bg-slate-100 text-slate-700"
          title="Historial de entradas y salidas"
          caption="Consulta tus registros con evidencia"
          onClick={() => onViewChange("attendance")}
        />
      </div>

      <button
        type="button"
        onClick={() => void refreshAll()}
        disabled={loading || !isOnline}
        className="mt-6 mx-auto inline-flex items-center gap-2 text-xs font-extrabold text-slate-500 disabled:opacity-50"
      >
        <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
        ACTUALIZAR
      </button>
    </div>
  );
}

function ShortcutCard({
  icon: Icon,
  iconClass,
  title,
  caption,
  badge = 0,
  onClick,
}: {
  icon: typeof Clock3;
  iconClass: string;
  title: string;
  caption: string;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full bg-white rounded-3xl p-4 shadow-sm border border-slate-100 flex items-center gap-4 text-left active:scale-[0.99] transition"
    >
      <div className={cn("w-12 h-12 rounded-2xl flex items-center justify-center shrink-0", iconClass)}>
        <Icon className="w-6 h-6" />
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-extrabold text-slate-900">{title}</div>
        <div className="text-xs text-slate-500 mt-0.5 truncate">{caption}</div>
      </div>
      {badge > 0 && (
        <span className="min-w-6 h-6 px-2 rounded-full bg-red-500 text-white text-[11px] font-extrabold inline-flex items-center justify-center">
          {badge}
        </span>
      )}
      <ChevronRight className="w-5 h-5 text-slate-300 shrink-0" />
    </button>
  );
}

/* ===================================================== */
/* ENTRADA / SALIDA CON EVIDENCIA                        */
/* ===================================================== */

type Evidence = {
  blob: Blob;
  previewUrl: string;
  lat: number | null;
  lng: number | null;
};

async function getLocation(): Promise<{ lat: number; lng: number } | null> {
  try {
    let permissions = await Geolocation.checkPermissions();

    if (
      permissions.location !== "granted" &&
      permissions.coarseLocation !== "granted"
    ) {
      permissions = await Geolocation.requestPermissions();
    }

    if (
      permissions.location !== "granted" &&
      permissions.coarseLocation !== "granted"
    ) {
      return null;
    }

    const position = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 15000,
      maximumAge: 0,
    });

    return {
      lat: position.coords.latitude,
      lng: position.coords.longitude,
    };
  } catch (error) {
    console.warn("[OPERATIVO GPS]", error);
    return null;
  }
}

async function stampEvidence(
  source: Blob,
  lines: string[],
): Promise<Blob> {
  const sourceUrl = URL.createObjectURL(source);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("No se pudo leer la foto."));
      image.src = sourceUrl;
    });

    // Reducimos a 1600 px de ancho como máximo para que la subida sea ligera.
    const scale = Math.min(1, 1600 / img.width);
    const width = Math.round(img.width * scale);
    const height = Math.round(img.height * scale);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("No se pudo preparar la imagen.");

    ctx.drawImage(img, 0, 0, width, height);

    const fontSize = Math.max(18, Math.round(width * 0.03));
    const lineHeight = Math.round(fontSize * 1.35);
    const padding = Math.round(fontSize * 0.9);
    const boxHeight = padding * 2 + lineHeight * lines.length;

    ctx.fillStyle = "rgba(0, 0, 0, 0.62)";
    ctx.fillRect(0, height - boxHeight, width, boxHeight);

    ctx.fillStyle = "#ffffff";
    lines.forEach((line, index) => {
      ctx.font = `${index === 0 ? "bold " : ""}${fontSize}px Arial`;
      ctx.fillText(
        line,
        padding,
        height - boxHeight + padding + lineHeight * (index + 1) - lineHeight * 0.3,
        width - padding * 2,
      );
    });

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) =>
          blob ? resolve(blob) : reject(new Error("No se pudo generar la imagen.")),
        "image/jpeg",
        0.88,
      );
    });
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}

function OperativoAttendanceView({
  apiUrl,
  token,
  userName,
  isOnline,
  status,
  restToday,
  onStatusChange,
  onRefreshStatus,
  onBack,
}: {
  apiUrl: string;
  token: string;
  userName: string;
  isOnline: boolean;
  status: AttendanceStatus | null;
  restToday: boolean;
  onStatusChange: (status: AttendanceStatus) => void;
  onRefreshStatus: () => Promise<void>;
  onBack: () => void;
}) {
  const [notas, setNotas] = useState("");
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [step, setStep] = useState<"idle" | "locating" | "camera" | "sending">(
    "idle",
  );
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [history, setHistory] = useState<AttendanceRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [photoOpen, setPhotoOpen] = useState<string | null>(null);

  const inShift = Boolean(status?.in_shift);
  const tipo: "IN" | "OUT" = inShift ? "OUT" : "IN";
  const busy = step !== "idle";

  const fetchHistory = useCallback(async () => {
    if (!isOnline) return;
    setHistoryLoading(true);
    try {
      const response = await fetch(`${apiUrl}/api/operativo/history?limit=40`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data: any = await readJson(response);
      if (response.ok && data.success) {
        setHistory(Array.isArray(data.items) ? data.items : []);
      }
    } catch (err) {
      console.warn("[OPERATIVO HISTORY]", err);
    } finally {
      setHistoryLoading(false);
    }
  }, [apiUrl, token, isOnline]);

  useEffect(() => {
    void fetchHistory();
    if (isOnline) {
      onRefreshStatus().catch((err) => console.warn("[OPERATIVO STATUS]", err));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline]);

  useEffect(() => {
    return () => {
      if (evidence?.previewUrl) URL.revokeObjectURL(evidence.previewUrl);
    };
  }, [evidence]);

  const discardEvidence = () => {
    if (evidence?.previewUrl) URL.revokeObjectURL(evidence.previewUrl);
    setEvidence(null);
  };

  const captureEvidence = async () => {
    setError("");
    setSuccess("");

    try {
      setStep("locating");
      const location = await getLocation();

      setStep("camera");
      const permissions = await Camera.requestPermissions({
        permissions: ["camera"],
      }).catch(() => null);

      if (permissions?.camera === "denied") {
        throw new Error("Debes permitir la cámara para tomar la evidencia.");
      }

      const photo = await Camera.getPhoto({
        quality: 85,
        allowEditing: false,
        resultType: CameraResultType.Uri,
        source: CameraSource.Camera,
        direction: CameraDirection.Front,
      });

      if (!photo.webPath) throw new Error("No se pudo obtener la foto.");

      const original = await (await fetch(photo.webPath)).blob();
      const stamp = new Date().toLocaleString("es-MX", {
        dateStyle: "short",
        timeStyle: "medium",
      });

      const blob = await stampEvidence(original, [
        `${tipo === "IN" ? "ENTRADA" : "SALIDA"} · OPERATIVO RH · ${stamp}`,
        `${userName}${status?.numero_empleado ? ` (${status.numero_empleado})` : ""}`,
        location
          ? `GPS: ${location.lat.toFixed(6)}, ${location.lng.toFixed(6)}`
          : "GPS: no disponible",
      ]);

      discardEvidence();
      setEvidence({
        blob,
        previewUrl: URL.createObjectURL(blob),
        lat: location?.lat ?? null,
        lng: location?.lng ?? null,
      });
    } catch (err: any) {
      const message = String(err?.message || "");
      if (!/cancel/i.test(message)) {
        setError(message || "No se pudo tomar la fotografía.");
      }
    } finally {
      setStep("idle");
    }
  };

  const submit = async () => {
    if (!evidence) return;

    if (!isOnline) {
      setError("Necesitas conexión a internet para registrar tu asistencia.");
      return;
    }

    setError("");
    setStep("sending");

    try {
      const form = new FormData();
      form.append("tipo", tipo);
      form.append("foto", evidence.blob, `evidencia-${tipo.toLowerCase()}.jpg`);
      if (evidence.lat !== null) form.append("lat", String(evidence.lat));
      if (evidence.lng !== null) form.append("lng", String(evidence.lng));
      if (notas.trim()) form.append("notas", notas.trim());

      const response = await fetch(`${apiUrl}/api/operativo/punch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const data: any = await readJson(response);

      if (!response.ok || !data.success) {
        throw new Error(data.error || "No se pudo registrar tu asistencia.");
      }

      onStatusChange(data as AttendanceStatus);
      discardEvidence();
      setNotas("");
      setSuccess(data.message || "Registro guardado.");
      void fetchHistory();
    } catch (err: any) {
      setError(err?.message || "No se pudo registrar tu asistencia.");
    } finally {
      setStep("idle");
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 p-5 font-sans max-w-md mx-auto">
      <div className="flex items-center justify-between gap-3 mb-6">
        <button
          type="button"
          onClick={onBack}
          className="w-12 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center justify-center text-slate-800"
          aria-label="Volver"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => {
            void fetchHistory();
            onRefreshStatus().catch((err) => console.warn(err));
          }}
          disabled={historyLoading || !isOnline}
          className="px-4 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm inline-flex items-center gap-2 text-xs font-extrabold text-slate-700 disabled:opacity-60"
        >
          <RefreshCw className={cn("w-4 h-4", historyLoading && "animate-spin")} />
          ACTUALIZAR
        </button>
      </div>

      <div className="mb-5">
        <div className="text-[10px] font-bold uppercase tracking-[0.22em] text-slate-400">
          Operativo · Recursos Humanos
        </div>
        <h1 className="text-2xl font-extrabold text-slate-900 mt-1">
          Entrada y salida
        </h1>
        <p className="text-xs text-slate-500 mt-1">
          Cada registro requiere una fotografía de evidencia con tu rostro visible.
          Se agregan la fecha, hora y ubicación GPS.
        </p>
      </div>

      {/* Estado actual */}
      <div
        className={cn(
          "rounded-3xl p-5 mb-4 border",
          inShift
            ? "bg-slate-900 border-slate-800 text-white"
            : "bg-white border-slate-100 text-slate-900 shadow-sm",
        )}
      >
        <div className={cn("text-[10px] font-bold uppercase tracking-widest", inShift ? "text-white/60" : "text-slate-400")}>
          Estado actual
        </div>
        <div className="text-lg font-extrabold mt-1">
          {inShift
            ? `En jornada desde las ${formatTime(status?.open_entry?.hora)}`
            : "Fuera de jornada"}
        </div>
        {!inShift && restToday && (
          <div className="mt-2 text-xs font-bold text-indigo-600">
            Hoy tienes un descanso programado.
          </div>
        )}
      </div>

      {!isOnline && (
        <div className="mb-4 rounded-2xl bg-red-50 border border-red-100 text-red-700 text-xs font-bold p-3 flex items-center gap-2">
          <WifiOff className="w-4 h-4 shrink-0" />
          Sin conexión. Conéctate a internet para registrar tu asistencia.
        </div>
      )}

      {/* Captura */}
      <div className="bg-white rounded-3xl p-5 shadow-sm border border-slate-100 mb-5">
        <div className="text-sm font-extrabold text-slate-900 mb-3">
          {tipo === "IN" ? "Registrar entrada" : "Registrar salida"}
        </div>

        {evidence ? (
          <div className="rounded-2xl overflow-hidden border border-slate-200 bg-slate-100 mb-3">
            <img src={evidence.previewUrl} alt="Evidencia" className="w-full object-cover" />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void captureEvidence()}
            disabled={busy}
            className="w-full rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50 p-6 flex flex-col items-center gap-2 text-slate-600 disabled:opacity-60 mb-3"
          >
            <CameraIcon className="w-8 h-8 text-[#0dcaf2]" />
            <span className="text-sm font-extrabold">
              {step === "locating"
                ? "Obteniendo ubicación..."
                : step === "camera"
                  ? "Abriendo cámara..."
                  : "Tomar foto de evidencia"}
            </span>
            <span className="text-[11px] text-slate-400">Rostro visible · GPS activado</span>
          </button>
        )}

        {evidence && (
          <div className="flex items-center gap-2 text-[11px] text-slate-500 mb-3">
            <MapPin className="w-3.5 h-3.5 shrink-0" />
            {evidence.lat !== null && evidence.lng !== null
              ? `${evidence.lat.toFixed(6)}, ${evidence.lng.toFixed(6)}`
              : "Ubicación no disponible (activa el GPS si es posible)"}
          </div>
        )}

        <label className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
          Notas (opcional)
        </label>
        <textarea
          value={notas}
          onChange={(event) => setNotas(event.target.value.slice(0, 500))}
          rows={2}
          placeholder="Ej. Entrada en oficina central"
          className="w-full mt-1 rounded-2xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-800 outline-none focus:ring-2 focus:ring-[#0dcaf2]"
        />

        {error && (
          <div className="mt-3 rounded-xl bg-red-50 border border-red-100 text-red-700 text-xs font-bold p-3">
            {error}
          </div>
        )}

        {success && (
          <div className="mt-3 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-700 text-xs font-bold p-3 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {success}
          </div>
        )}

        {evidence && (
          <div className="grid grid-cols-2 gap-3 mt-4">
            <button
              type="button"
              onClick={() => {
                discardEvidence();
                void captureEvidence();
              }}
              disabled={busy}
              className="py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm disabled:opacity-60"
            >
              REPETIR FOTO
            </button>
            <button
              type="button"
              onClick={() => void submit()}
              disabled={busy || !isOnline}
              className={cn(
                "py-3 rounded-2xl text-white font-bold text-sm inline-flex items-center justify-center gap-2 disabled:opacity-60",
                tipo === "IN" ? "bg-[#0dcaf2]" : "bg-slate-900",
              )}
            >
              {tipo === "IN" ? <LogIn className="w-4 h-4" /> : <LogOut className="w-4 h-4" />}
              {step === "sending"
                ? "ENVIANDO..."
                : tipo === "IN"
                  ? "REGISTRAR ENTRADA"
                  : "REGISTRAR SALIDA"}
            </button>
          </div>
        )}
      </div>

      {/* Historial */}
      <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-3">
        Historial reciente
      </div>

      {history.length === 0 ? (
        <div className="bg-white rounded-3xl p-5 border border-slate-100 text-xs text-slate-500 text-center">
          {historyLoading ? "Cargando..." : "Aún no tienes registros."}
        </div>
      ) : (
        <div className="space-y-2">
          {history.map((item) => (
            <div
              key={item.id}
              className="bg-white rounded-2xl p-3 border border-slate-100 shadow-sm flex items-center gap-3"
            >
              <div
                className={cn(
                  "w-10 h-10 rounded-xl flex items-center justify-center shrink-0",
                  item.tipo === "IN"
                    ? "bg-cyan-50 text-cyan-700"
                    : "bg-slate-100 text-slate-700",
                )}
              >
                {item.tipo === "IN" ? <LogIn className="w-5 h-5" /> : <LogOut className="w-5 h-5" />}
              </div>
              <div className="flex-1 min-w-0">
                <div className="text-sm font-extrabold text-slate-900">
                  {item.tipo === "IN" ? "Entrada" : "Salida"} · {formatTime(item.hora)}
                </div>
                <div className="text-[11px] text-slate-500 truncate">
                  {formatDate(item.hora)}
                  {item.notas ? ` · ${item.notas}` : ""}
                </div>
              </div>
              {item.foto_url && (
                <button
                  type="button"
                  onClick={() => setPhotoOpen(`${apiUrl}${item.foto_url}`)}
                  className="w-12 h-12 rounded-xl overflow-hidden border border-slate-200 shrink-0"
                  aria-label="Ver evidencia"
                >
                  <img
                    src={`${apiUrl}${item.foto_url}`}
                    alt="Evidencia"
                    className="w-full h-full object-cover"
                    loading="lazy"
                  />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {photoOpen && (
        <button
          type="button"
          onClick={() => setPhotoOpen(null)}
          className="fixed inset-0 z-50 bg-slate-950/85 flex items-center justify-center p-4"
          aria-label="Cerrar evidencia"
        >
          <img src={photoOpen} alt="Evidencia" className="max-w-full max-h-full rounded-2xl" />
        </button>
      )}
    </div>
  );
}
