import React, { useEffect, useMemo, useRef, useState } from "react";
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Geolocation } from "@capacitor/geolocation";
import { LocalNotifications } from "@capacitor/local-notifications";
import {
  getGuardLocationPermissionStatus,
  openGuardLocationSettings,
} from "../lib/guardTracking";
import { canvasToOptimizedJpegBlob, cn, getFriendlyGuardError } from "../lib/utils";
import {
  calculateShiftExitStatus,
  cancelShiftExitReminders,
  ensureShiftExitReminders,
  formatShiftExitClock,
  formatShiftExitDuration,
} from "../lib/shiftExitReminder";
import CameraPunchModal from "./CameraPunchModal";
import {
  createClientUuid,
  enqueueFormDataRequest,
  getPendingNoveltyPreviews,
  getPendingPunchPreviews,
  isLikelyNetworkError,
  offlineQueueEvents,
  uploadFormDataWithProgress,
  useConnectivity,
  useOfflineQueueCount,
} from "../lib/offlineSync";

type JlbsTrackingDeviceBridge = {
  getDeviceId: () => Promise<{
    deviceId?: string | null;
  }>;
};

const JlbsTrackingDevice =
  registerPlugin<JlbsTrackingDeviceBridge>(
    "JlbsTracking"
  );

async function getTrackingDeviceIdForPunch() {
  if (!Capacitor.isNativePlatform()) {
    return "";
  }

  const result =
    await JlbsTrackingDevice.getDeviceId();

  const deviceId = String(
    result?.deviceId || ""
  ).trim();

  if (!deviceId) {
    throw new Error(
      "No se pudo identificar este teléfono para el monitoreo GPS."
    );
  }

  return deviceId.slice(0, 80);
}

type Shift = "Matutino" | "Nocturno" | "12x12" | "24x24" | "48x48";
type PunchType = "IN" | "OUT";
type TipoNovedad = "entrada" | "turno" | "salida";

type PunchPhotoPayload = {
  blob: Blob;
  lat: number | null;
  lng: number | null;
};

type MandatoryNoveltyRef = {
  id: number | null;
  clientUuid: string | null;
};

type UploadProgressState = {
  active: boolean;
  title: string;
  detail: string;
  step: string;
  percent: number;
  loadedBytes: number;
  totalBytes: number;
};

type MapRecord = {
  tipo: "IN" | "OUT";
  lat: number;
  lng: number;
  fechaTexto: string;
  horaTexto: string;
  servicio: string;
};

type AssignedService = {
  id: number;
  nombre: string;
  activo?: number;
} | null;

type AssignedShift = {
  id: number;
  nombre: string;
  activo?: number;
} | null;

type CurrentTurnNovelty = {
  id: number | string;
  novedad: string;
  creado_en: string;
  lat: number | null;
  lng: number | null;
  fotos_count?: number;
  local_pending?: boolean;
};

type ShiftSummary = {
  in_shift: boolean;
  open_entry: any | null;
  elapsed_seconds: number;
  novelty_count: number;
  novelties: CurrentTurnNovelty[];
};

type InspectionStatus = {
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

const SHIFT_OPTIONS: Shift[] = [
  "Matutino",
  "Nocturno",
  "12x12",
  "24x24",
  "48x48",
];

function normalizeShift(value: unknown): Shift {
  const normalized = String(value || "").trim();

  return SHIFT_OPTIONS.includes(normalized as Shift)
    ? (normalized as Shift)
    : "12x12";
}

const LEGACY_NOVEDAD_REMINDER_ID = 4801;
const NOVEDAD_REMINDER_BASE_ID = 5200;
const NOVEDAD_REMINDER_INTERVAL_HOURS = 3;
const NOVEDAD_REMINDER_MAX_COUNT = 16;

function getShiftDurationHours(value: unknown) {
  const match = String(value || "").trim().match(/^(\d+)x\d+$/i);
  const hours = match ? Number(match[1]) : 0;

  return Number.isFinite(hours) && hours > 0
    ? Math.min(hours, 48)
    : 12;
}

function getNovedadReminderIds() {
  return [
    { id: LEGACY_NOVEDAD_REMINDER_ID },
    ...Array.from(
      { length: NOVEDAD_REMINDER_MAX_COUNT },
      (_, index) => ({ id: NOVEDAD_REMINDER_BASE_ID + index })
    ),
  ];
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
  const dateKey = `${yyyy}-${mm}-${dd}`;

  return { date, time, dateKey };
}

function formatOnlyTime(value: Date) {
  return value.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function itHasMap(it: any) {
  return it?.lat != null && it?.lng != null;
}

function formatElapsedTime(seconds: number) {
  const safeSeconds = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  return `${String(hours).padStart(2, "0")} h ${String(minutes).padStart(2, "0")} min`;
}

function formatUploadBytes(bytes: number) {
  const safeBytes = Math.max(0, Number(bytes) || 0);

  if (safeBytes < 1024) {
    return `${Math.round(safeBytes)} B`;
  }

  if (safeBytes < 1024 * 1024) {
    return `${(safeBytes / 1024).toFixed(1)} KB`;
  }

  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCompactDateTime(value: string | Date) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("es-MX", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}


function formatOverlayNow(date: Date) {
  const fecha = date.toLocaleDateString("es-MX", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const hora = date.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  return `${fecha} ${hora.toLowerCase()}`;
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number
) {
  const words = String(text || "").split(" ");
  let line = "";
  let currentY = y;

  for (let n = 0; n < words.length; n++) {
    const testLine = line + words[n] + " ";
    const metrics = ctx.measureText(testLine);
    const testWidth = metrics.width;

    if (testWidth > maxWidth && n > 0) {
      ctx.fillText(line.trim(), x, currentY);
      line = words[n] + " ";
      currentY += lineHeight;
    } else {
      line = testLine;
    }
  }

  if (line.trim()) {
    ctx.fillText(line.trim(), x, currentY);
  }

  return currentY;
}

type NovedadOverlayData = {
  tipo: TipoNovedad;
  servicio: string;
  turno: string;
  lat: number | null;
  lng: number | null;
  novedad: string;
};

async function buildNovedadAnnotatedImage(file: File, data: NovedadOverlayData) {
  const imageUrl = URL.createObjectURL(file);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = imageUrl;
    });

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");

    if (!ctx) {
      throw new Error("No se pudo procesar la imagen de la novedad.");
    }

    /*
     * Las fotos de cámara suelen llegar con más de 3000 px.
     * Reducirlas antes de agregar el texto acelera el procesamiento,
     * la vista previa y la carga al servidor sin perder legibilidad.
     */
    const sourceWidth = img.naturalWidth || img.width;
    const sourceHeight = img.naturalHeight || img.height;
    const maxDimension = 1280;
    const scale = Math.min(
      1,
      maxDimension / Math.max(sourceWidth, sourceHeight)
    );

    canvas.width = Math.max(
      1,
      Math.round(sourceWidth * scale)
    );
    canvas.height = Math.max(
      1,
      Math.round(sourceHeight * scale)
    );

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      img,
      0,
      0,
      canvas.width,
      canvas.height
    );

    const hasDetail = !!data.novedad.trim();
    const overlayHeight = Math.max(
      canvas.height * (hasDetail ? 0.32 : 0.26),
      hasDetail ? 250 : 210
    );
    const overlayY = canvas.height - overlayHeight;

    ctx.fillStyle = "rgba(0,0,0,0.58)";
    ctx.fillRect(0, overlayY, canvas.width, overlayHeight);

    const paddingX = Math.max(canvas.width * 0.03, 20);
    let currentY = overlayY + Math.max(canvas.height * 0.04, 34);
    const lineHeight = Math.max(canvas.height * 0.032, 24);
    const maxTextWidth = canvas.width - paddingX * 2;

    ctx.fillStyle = "#ffffff";
    ctx.font = `bold ${Math.max(canvas.width * 0.04, 26)}px sans-serif`;
    ctx.fillText(`NOVEDAD • ${formatOverlayNow(new Date())}`, paddingX, currentY);

    currentY += lineHeight * 1.05;

    const tipoLabel =
      data.tipo === "entrada"
        ? "Novedad de entrada"
        : data.tipo === "salida"
          ? "Novedad de salida"
          : "Novedad durante el turno";

    ctx.font = `${Math.max(canvas.width * 0.03, 20)}px sans-serif`;
    ctx.fillText(`Tipo: ${tipoLabel}`, paddingX, currentY);

    currentY += lineHeight;
    ctx.fillText(`Turno/Jornada: ${data.turno || "No disponible"}`, paddingX, currentY);

    currentY += lineHeight;
    currentY = drawWrappedText(
      ctx,
      `Servicio: ${data.servicio || "No disponible"}`,
      paddingX,
      currentY,
      maxTextWidth,
      lineHeight
    );

    currentY += lineHeight;
    const ubicacionTexto =
      data.lat != null && data.lng != null
        ? `Ubicación: ${data.lat.toFixed(6)}, ${data.lng.toFixed(6)}`
        : "Ubicación: no disponible";

    currentY = drawWrappedText(ctx, ubicacionTexto, paddingX, currentY, maxTextWidth, lineHeight);

    if (hasDetail) {
      currentY += lineHeight;
      const detail =
        data.novedad.trim().length > 95
          ? `${data.novedad.trim().slice(0, 95)}...`
          : data.novedad.trim();

      drawWrappedText(ctx, `Detalle: ${detail}`, paddingX, currentY, maxTextWidth, lineHeight);
    }

    /*
     * Optimización para datos móviles:
     * - mantiene una resolución máxima útil para evidencia;
     * - comprime de forma adaptativa buscando quedar alrededor de 600 KB;
     * - conserva suficiente calidad para leer el texto superpuesto.
     */
    const finalBlob = await canvasToOptimizedJpegBlob(canvas, {
      targetBytes: 600 * 1024,
      startQuality: 0.8,
      minQuality: 0.64,
      qualityStep: 0.04,
    });

    const cleanName = file.name?.replace(/\.[^/.]+$/, "") || `novedad-${Date.now()}`;
    return new File([finalBlob], `${cleanName}-con-datos.jpg`, {
      type: "image/jpeg",
      lastModified: Date.now(),
    });
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
}

export default function TimeClockSimple({
  apiUrl,
  token,
  shift,
  restDayToday = false,
  onBack,
  onOperationalChange,
  onOpenInspection,
  resumeExitAfterInspection = false,
  onExitFlowResumed,
}: {
  apiUrl: string;
  token: string;
  shift: string;
  restDayToday?: boolean;
  onBack: () => void;
  onOperationalChange?: () => void;
  onOpenInspection?: () => void;
  resumeExitAfterInspection?: boolean;
  onExitFlowResumed?: () => void;
}) {
  const { isOnline } = useConnectivity(apiUrl);
  const { pendingCount, refreshPendingCount } = useOfflineQueueCount(token);

  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState<string>("");
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState>({
    active: false,
    title: "",
    detail: "",
    step: "",
    percent: 0,
    loadedBytes: 0,
    totalBytes: 0,
  });
  const [items, setItems] = useState<any[]>([]);
  const [, setLoadingList] = useState(false);

  const [assignedService, setAssignedService] =
    useState<AssignedService>(null);
  const [assignedShift, setAssignedShift] =
    useState<AssignedShift>(null);
  const [loadingAssignedService, setLoadingAssignedService] =
    useState(false);
  const [loadingAssignedShift, setLoadingAssignedShift] =
    useState(false);
  const [assignedServiceError, setAssignedServiceError] = useState("");
  const [assignedShiftError, setAssignedShiftError] = useState("");

  const [selectedShift, setSelectedShift] = useState<Shift>(() => normalizeShift(shift));
  const [selectedService, setSelectedService] = useState("");
  const [initialNovelty, setInitialNovelty] = useState("");
  const [finalNovelty, setFinalNovelty] = useState("");

  const [now, setNow] = useState(new Date());

  const [showSuccessModal, setShowSuccessModal] = useState(false);
  const [successTitle, setSuccessTitle] = useState("");
  const [successText, setSuccessText] = useState("");

  const [showTrackingPermissionModal, setShowTrackingPermissionModal] =
    useState(false);
  const [trackingPermissionChecking, setTrackingPermissionChecking] =
    useState(false);
  const [trackingPermissionError, setTrackingPermissionError] =
    useState("");

  const [showWarningModal, setShowWarningModal] = useState(false);
  const [warningTitle, setWarningTitle] = useState("");
  const [warningText, setWarningText] = useState("");

  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [showFinishSummaryModal, setShowFinishSummaryModal] = useState(false);
  const [showExitClosureModal, setShowExitClosureModal] = useState(false);
  const [openExitAfterTurnNovelty, setOpenExitAfterTurnNovelty] = useState(false);
  const [showSignatureModal, setShowSignatureModal] = useState(false);
  const [showCameraModal, setShowCameraModal] = useState(false);

  const [signatureConfirmed, setSignatureConfirmed] = useState(false);
  const [signatureHasInk, setSignatureHasInk] = useState(false);
  const [signatureError, setSignatureError] = useState("");
  const [pendingSignatureBlob, setPendingSignatureBlob] = useState<Blob | null>(null);
  const signatureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const signatureDrawingRef = useRef(false);
  const signatureLastPointRef = useRef<{ x: number; y: number } | null>(null);

  // Candados síncronos contra doble toque antes de que React alcance a
  // repintar los botones como deshabilitados.
  const registrationSubmitLockRef = useRef(false);
  const noveltySubmitLockRef = useRef(false);

  /*
   * Controlan el regreso desde Ajustes de Android. El segundo candado evita
   * ejecutar dos comprobaciones a la vez si Android dispara tanto "focus"
   * como "visibilitychange" al volver a JLBS.
   */
  const trackingSettingsOpenedRef = useRef(false);
  const trackingPermissionCheckRef = useRef(false);

  const [shiftSummary, setShiftSummary] = useState<ShiftSummary | null>(() => {
    try {
      return JSON.parse(localStorage.getItem("jlbs_shift_summary") || "null");
    } catch {
      return null;
    }
  });
  const [inspectionStatus, setInspectionStatus] = useState<InspectionStatus | null>(() => {
    try {
      return JSON.parse(localStorage.getItem("jlbs_inspection_status") || "null");
    } catch {
      return null;
    }
  });
  const [operationalLoading, setOperationalLoading] = useState(false);
  const [currentTurnNovelties, setCurrentTurnNovelties] = useState<CurrentTurnNovelty[]>([]);

  const [showMapModal, setShowMapModal] = useState(false);
  const [selectedMapRecord, setSelectedMapRecord] = useState<MapRecord | null>(null);

  const [showNovedadModal, setShowNovedadModal] = useState(false);
  const [novedadText, setNovedadText] = useState("");
  const [novedadPhotos, setNovedadPhotos] = useState<File[]>([]);
  const [novedadPhotoProcessing, setNovedadPhotoProcessing] = useState(false);
  const [novedadPhotoProgress, setNovedadPhotoProgress] = useState({
    processed: 0,
    total: 0,
  });
  const [novedadLoading, setNovedadLoading] = useState(false);
  const [novedadError, setNovedadError] = useState("");
  const [hasNovedadRegistrada, setHasNovedadRegistrada] = useState(false);
  const [novedadLat, setNovedadLat] = useState<number | null>(null);
  const [novedadLng, setNovedadLng] = useState<number | null>(null);

  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const [pendingTipo, setPendingTipo] = useState<PunchType | null>(null);
  const [pendingFlowTipo, setPendingFlowTipo] = useState<PunchType | null>(null);
  const [pendingMandatoryNovedadId, setPendingMandatoryNovedadId] =
    useState<number | null>(null);
  const [pendingMandatoryNovedadClientUuid, setPendingMandatoryNovedadClientUuid] =
    useState<string | null>(null);
  const [isMandatoryNovedad, setIsMandatoryNovedad] = useState(false);
  const [pendingServicio, setPendingServicio] = useState<string>("");
  const [pendingTurno, setPendingTurno] = useState<string>("");
  const [pendingNovedades, setPendingNovedades] = useState<string>("");
  const [pendingNovedadPhotos, setPendingNovedadPhotos] = useState<File[]>([]);
  const [pendingPunchPhoto, setPendingPunchPhoto] =
    useState<PunchPhotoPayload | null>(null);

  const novedadPhotoPreviews = useMemo(
    () => novedadPhotos.map((file) => URL.createObjectURL(file)),
    [novedadPhotos]
  );

  const pendingNovedadPhotoPreviews = useMemo(
    () => pendingNovedadPhotos.map((file) => URL.createObjectURL(file)),
    [pendingNovedadPhotos]
  );

  const pendingPunchPhotoPreviewUrl = useMemo(
    () =>
      pendingPunchPhoto
        ? URL.createObjectURL(pendingPunchPhoto.blob)
        : "",
    [pendingPunchPhoto]
  );

  const pendingSignaturePreviewUrl = useMemo(
    () =>
      pendingSignatureBlob
        ? URL.createObjectURL(pendingSignatureBlob)
        : "",
    [pendingSignatureBlob]
  );

  useEffect(() => {
    return () => {
      novedadPhotoPreviews.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [novedadPhotoPreviews]);

  useEffect(() => {
    return () => {
      pendingNovedadPhotoPreviews.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [pendingNovedadPhotoPreviews]);

  useEffect(() => {
    return () => {
      if (pendingPunchPhotoPreviewUrl) {
        URL.revokeObjectURL(pendingPunchPhotoPreviewUrl);
      }
    };
  }, [pendingPunchPhotoPreviewUrl]);

  useEffect(() => {
    return () => {
      if (pendingSignaturePreviewUrl) {
        URL.revokeObjectURL(pendingSignaturePreviewUrl);
      }
    };
  }, [pendingSignaturePreviewUrl]);

  const [currentLat, setCurrentLat] = useState<number | null>(null);
  const [currentLng, setCurrentLng] = useState<number | null>(null);

  const [remindersEnabled, setRemindersEnabled] = useState(false);
  const [reminderLoading, setReminderLoading] = useState(false);

  const [lastReportUrl, setLastReportUrl] = useState("");
  const [lastReportReady, setLastReportReady] = useState(false);

  const baseHeaders = useMemo(
    () => ({
      "Content-Type": "application/json",
      
    }),
    []
  );

  const authHeaders = useMemo(
    () => ({
      ...baseHeaders,
      Authorization: `Bearer ${token}`,
    }),
    [baseHeaders, token]
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!showSignatureModal && !showExitClosureModal) return;

    const frame = window.requestAnimationFrame(() => {
      const canvas = signatureCanvasRef.current;
      if (!canvas) return;

      const rect = canvas.getBoundingClientRect();
      const ratio = Math.max(window.devicePixelRatio || 1, 1);

      canvas.width = Math.max(1, Math.round(rect.width * ratio));
      canvas.height = Math.max(1, Math.round(rect.height * ratio));

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, rect.width, rect.height);
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = 2.6;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
    });

    return () => window.cancelAnimationFrame(frame);
  }, [showSignatureModal, showExitClosureModal]);

  const parseResponse = async (res: Response) => {
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      return res.json().catch(() => ({}));
    }
    const text = await res.text().catch(() => "");
    return { _raw: text };
  };

  const closeUploadProgress = () => {
    setUploadProgress((previous) => ({
      ...previous,
      active: false,
    }));
  };

  const uploadTrackedFormData = async ({
    endpoint,
    formData,
    title,
    detail,
    step,
    rangeStart = 0,
    rangeEnd = 100,
    uploadedDetail,
    defaultError,
  }: {
    endpoint: string;
    formData: FormData;
    title: string;
    detail: string;
    step: string;
    rangeStart?: number;
    rangeEnd?: number;
    uploadedDetail: string;
    defaultError: string;
  }) => {
    const start = Math.max(0, Math.min(100, rangeStart));
    const end = Math.max(start, Math.min(100, rangeEnd));

    setUploadProgress((previous) => ({
      ...previous,
      active: true,
      title,
      detail,
      step,
      percent: start,
      loadedBytes: 0,
      totalBytes: 0,
    }));

    try {
      const response = await uploadFormDataWithProgress({
        url: `${apiUrl}${endpoint}`,
        formData,
        token,
        onProgress: ({ loaded, total, percent }) => {
          const normalizedPercent =
            percent == null
              ? start
              : start + ((end - start) * percent) / 100;

          setUploadProgress((previous) => ({
            ...previous,
            active: true,
            title,
            detail,
            step,
            percent: Math.max(start, Math.min(end, normalizedPercent)),
            loadedBytes: loaded,
            totalBytes: total,
          }));
        },
        onUploadComplete: () => {
          setUploadProgress((previous) => ({
            ...previous,
            active: true,
            title,
            detail: uploadedDetail,
            step,
            percent: end,
          }));
        },
      });

      if (!response.ok || response.data?.success === false) {
        throw Object.assign(
          new Error(
            response.data?.error ||
              `${defaultError} (${response.status})`
          ),
          { responseStatus: response.status }
        );
      }

      return response.data;
    } catch (error) {
      closeUploadProgress();
      throw error;
    }
  };


  const requestNotificationPermission = async () => {
    const current = await LocalNotifications.checkPermissions();

    if (current.display === "granted") {
      return true;
    }

    const requested = await LocalNotifications.requestPermissions();
    return requested.display === "granted";
  };

  const cancelNovedadReminder = async () => {
    try {
      await LocalNotifications.cancel({
        notifications: getNovedadReminderIds(),
      });
      setRemindersEnabled(false);
    } catch (err) {
      console.warn("[CANCEL REMINDER ERROR]", err);
    }
  };

  const scheduleNovedadReminder = async (options?: {
    entryAt?: string | Date | null;
    shift?: string | null;
    service?: string | null;
  }) => {
    try {
      setReminderLoading(true);

      const granted = await requestNotificationPermission();

      if (!granted) {
        setRemindersEnabled(false);
        setMsg("No se activaron los recordatorios porque no se concedió permiso de notificaciones.");
        return;
      }

      await cancelNovedadReminder();

      const parsedEntryAt = options?.entryAt
        ? new Date(options.entryAt)
        : new Date();
      const entryAt = Number.isNaN(parsedEntryAt.getTime())
        ? new Date()
        : parsedEntryAt;
      const shiftHours = getShiftDurationHours(
        options?.shift || selectedShift
      );
      const serviceName = String(
        options?.service || selectedService || "el servicio asignado"
      ).trim();
      const nowMs = Date.now();
      const notifications = [];

      for (
        let elapsedHours = NOVEDAD_REMINDER_INTERVAL_HOURS;
        elapsedHours < shiftHours;
        elapsedHours += NOVEDAD_REMINDER_INTERVAL_HOURS
      ) {
        const at = new Date(
          entryAt.getTime() + elapsedHours * 60 * 60 * 1000
        );

        /*
         * Al restaurar la app sólo se programan los avisos futuros del turno;
         * así no aparecen de golpe recordatorios que ya vencieron.
         */
        if (at.getTime() <= nowMs + 5000) continue;

        const sequence =
          elapsedHours / NOVEDAD_REMINDER_INTERVAL_HOURS - 1;

        notifications.push({
          id: NOVEDAD_REMINDER_BASE_ID + sequence,
          title: "Registro de novedad pendiente",
          body:
            `Han transcurrido ${elapsedHours} horas de tu turno en ` +
            `${serviceName}. Registra la novedad correspondiente.`,
          schedule: {
            at,
            allowWhileIdle: true,
          },
          smallIcon: "ic_stat_icon_config_sample",
          extra: {
            screen: "timeclock",
            type: "shift-novelty-reminder",
            elapsedHours,
          },
        });
      }

      if (notifications.length === 0) {
        setRemindersEnabled(false);
        return;
      }

      await LocalNotifications.schedule({
        notifications,
      });

      setRemindersEnabled(true);
    } catch (err) {
      console.warn("[SCHEDULE REMINDER ERROR]", err);
      setRemindersEnabled(false);
    } finally {
      setReminderLoading(false);
    }
  };

  const loadAssignedService = async () => {
    setLoadingAssignedService(true);
    setAssignedServiceError("");

    try {
      const res = await fetch(
        `${apiUrl}/api/timeclock/my-assigned-service`,
        {
          method: "GET",
          headers: authHeaders,
          cache: "no-store",
        }
      );

      const data: any = await parseResponse(res);

      if (!res.ok || !data.success) {
        throw new Error(
          data.error || "No se pudo obtener el servicio asignado."
        );
      }

      setAssignedService(data.service || null);
    } catch (error: any) {
      console.error("[ASSIGNED SERVICE ERROR]", error);
      setAssignedService(null);
      setAssignedServiceError(
        getFriendlyGuardError(error, "services")
      );
    } finally {
      setLoadingAssignedService(false);
    }
  };

  const loadAssignedShift = async () => {
    setLoadingAssignedShift(true);
    setAssignedShiftError("");

    try {
      const res = await fetch(
        `${apiUrl}/api/timeclock/my-assigned-shift`,
        {
          method: "GET",
          headers: authHeaders,
          cache: "no-store",
        }
      );

      const data: any = await parseResponse(res);

      if (!res.ok || !data.success) {
        throw new Error(
          data.error || "No se pudo obtener el turno asignado."
        );
      }

      setAssignedShift(data.shift || null);
    } catch (error: any) {
      console.error("[ASSIGNED SHIFT ERROR]", error);
      setAssignedShift(null);
      setAssignedShiftError(
        error?.message || "No se pudo obtener el turno asignado."
      );
    } finally {
      setLoadingAssignedShift(false);
    }
  };

  const loadHistory = async () => {
    setLoadingList(true);

    try {
      const pendingPunches = await getPendingPunchPreviews(token);
      let serverItems: any[] = [];

      if (isOnline) {
        const res = await fetch(`${apiUrl}/api/timeclock/history?limit=30`, {
          method: "GET",
          headers: authHeaders,
          cache: "no-store",
        });

        const data: any = await parseResponse(res);

        if (!res.ok || !data.success) {
          throw new Error(data?.error || `No se pudo obtener historial (${res.status})`);
        }

        serverItems = Array.isArray(data.items) ? data.items : [];
      }

      const merged = [...pendingPunches, ...serverItems].sort((a, b) => {
        return new Date(b.hora || b.created_at).getTime() -
          new Date(a.hora || a.created_at).getTime();
      });

      setItems(merged);
    } catch (e: any) {
      const pendingPunches = await getPendingPunchPreviews(token).catch(() => []);
      setItems(pendingPunches);
      if (isOnline) {
        setMsg(getFriendlyGuardError(e, "history"));
      }
    } finally {
      setLoadingList(false);
    }
  };


  const loadOperationalStatus = async () => {
    setOperationalLoading(true);

    try {
      const [
        pendingPunches,
        pendingNovelties,
      ] = await Promise.all([
        getPendingPunchPreviews(token).catch(
          () => []
        ),
        getPendingNoveltyPreviews(token).catch(
          () => []
        ),
      ]);

      const pendingTurnNovelties: CurrentTurnNovelty[] =
        pendingNovelties
          .filter(
            (item) =>
              item.tipo_novedad === "turno"
          )
          .map((item) => ({
            id: item.id,
            novedad: item.novedad,
            creado_en: item.creado_en,
            lat: item.lat,
            lng: item.lng,
            fotos_count: item.fotos_count,
            local_pending: true,
          }));

      let serverSummary = shiftSummary;
      let serverInspection = inspectionStatus;

      if (isOnline) {
        const [
          summaryResponse,
          inspectionResponse,
        ] = await Promise.all([
          fetch(
            `${apiUrl}/api/timeclock/current-shift-summary`,
            {
              headers: authHeaders,
              cache: "no-store",
            }
          ),
          fetch(
            `${apiUrl}/api/unit-inspection/current-status`,
            {
              headers: authHeaders,
              cache: "no-store",
            }
          ),
        ]);

        const summaryData: any =
          await parseResponse(summaryResponse);
        const inspectionData: any =
          await parseResponse(
            inspectionResponse
          );

        if (
          summaryResponse.ok &&
          summaryData?.success
        ) {
          serverSummary = summaryData;
        }

        if (
          inspectionResponse.ok &&
          inspectionData?.success
        ) {
          serverInspection = inspectionData;
        }
      }

      let localOpenEntry =
        serverSummary?.in_shift &&
        serverSummary.open_entry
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
              tipo: "IN",
              turno: punch.turno,
              jornada: punch.jornada,
              lugar_trabajo:
                punch.lugar_trabajo ||
                punch.servicio,
              servicio:
                punch.servicio ||
                punch.lugar_trabajo,
              fecha: punch.fecha,
              hora: punch.hora,
              lat: punch.lat,
              lng: punch.lng,
              novedades: punch.novedades,
              local_pending: true,
            };
          } else {
            localOpenEntry = null;
          }
        });

      const serverNovelties =
        localOpenEntry &&
        serverSummary?.in_shift &&
        Array.isArray(
          serverSummary.novelties
        )
          ? serverSummary.novelties
          : [];

      const noveltyMap = new Map<
        string,
        CurrentTurnNovelty
      >();

      [
        ...pendingTurnNovelties,
        ...serverNovelties,
      ].forEach((item) => {
        noveltyMap.set(
          String(item.id),
          item
        );
      });

      const mergedNovelties = Array.from(
        noveltyMap.values()
      ).sort(
        (a, b) =>
          new Date(b.creado_en).getTime() -
          new Date(a.creado_en).getTime()
      );

      const mergedSummary: ShiftSummary = {
        in_shift: Boolean(localOpenEntry),
        open_entry: localOpenEntry,
        elapsed_seconds:
          localOpenEntry?.hora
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
        novelty_count:
          mergedNovelties.length,
        novelties: mergedNovelties,
      };

      let mergedInspection =
        serverInspection;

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

      setShiftSummary(mergedSummary);
      setCurrentTurnNovelties(
        mergedNovelties
      );
      localStorage.setItem(
        "jlbs_shift_summary",
        JSON.stringify(mergedSummary)
      );

      if (mergedInspection) {
        setInspectionStatus(
          mergedInspection
        );
        localStorage.setItem(
          "jlbs_inspection_status",
          JSON.stringify(mergedInspection)
        );
      }
    } catch (err) {
      console.warn(
        "[TIMECLOCK OPERATIONAL STATUS ERROR]",
        err
      );
    } finally {
      setOperationalLoading(false);
    }
  };

  const notifyOperationalChange = () => {
    window.dispatchEvent(new CustomEvent("jlbs:shift-updated"));
    onOperationalChange?.();
  };

  useEffect(() => {
    loadAssignedService();
    loadAssignedShift();
    loadHistory();
    loadOperationalStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!resumeExitAfterInspection) return;

    let cancelled = false;

    const resumeExitFlow = async () => {
      await Promise.all([
        loadHistory(),
        loadOperationalStatus(),
      ]);

      if (cancelled) return;

      setShowFinishSummaryModal(true);
      onExitFlowResumed?.();
    };

    void resumeExitFlow();

    return () => {
      cancelled = true;
    };
    // El indicador se consume una sola vez al volver desde la inspección.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeExitAfterInspection]);

  useEffect(() => {
    const refresh = () => {
      void loadHistory();
      void loadOperationalStatus();
      void refreshPendingCount();
    };

    const interval = window.setInterval(refresh, 30000);
    window.addEventListener(offlineQueueEvents.queueChange, refresh);
    window.addEventListener(offlineQueueEvents.syncComplete, refresh);
    window.addEventListener("jlbs:inspection-updated", refresh);

    return () => {
      clearInterval(interval);
      window.removeEventListener(offlineQueueEvents.queueChange, refresh);
      window.removeEventListener(offlineQueueEvents.syncComplete, refresh);
      window.removeEventListener("jlbs:inspection-updated", refresh);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline]);

  const lastItem = items.length ? items[0] : null;
  const lastType = lastItem ? (String(lastItem?.tipo || "").toUpperCase() as PunchType) : null;
  const resolvedAssignedShift =
    assignedShift?.nombre?.trim() || String(shift || "").trim();
  const resolvedAssignedService = assignedService?.nombre?.trim() || "";

  useEffect(() => {
    if (lastType === "IN") {
      scheduleNovedadReminder({
        entryAt:
          lastItem?.hora ||
          lastItem?.datetime ||
          lastItem?.created_at ||
          null,
        shift:
          lastItem?.turno ||
          lastItem?.jornada ||
          resolvedAssignedShift ||
          selectedShift,
        service:
          lastItem?.lugar_trabajo ||
          lastItem?.servicio ||
          resolvedAssignedService ||
          selectedService,
      });
    }

    if (lastType === "OUT" || !lastType) {
      cancelNovedadReminder();
    }

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    lastType,
    lastItem?.id,
    resolvedAssignedShift,
    resolvedAssignedService,
  ]);

  const openEntryRecord = useMemo(() => {
    if (!items.length) return null;

    const sorted = [...items].sort((a, b) => {
      const ta = new Date(a.hora || a.datetime || a.created_at).getTime();
      const tb = new Date(b.hora || b.datetime || b.created_at).getTime();
      return ta - tb;
    });

    let currentOpen: any = null;

    for (const it of sorted) {
      const tipo = String(it.tipo || "").toUpperCase();
      if (tipo === "IN") currentOpen = it;
      else if (tipo === "OUT") currentOpen = null;
    }

    return currentOpen;
  }, [items]);

  /*
   * Se mantienen estos estados internos porque forman parte del flujo de
   * novedades/fichajes, pero el guardia ya no puede escoger valores distintos
   * a los que el administrador le asignó.
   */
  useEffect(() => {
    if (resolvedAssignedShift) {
      setSelectedShift(normalizeShift(resolvedAssignedShift));
    }
  }, [resolvedAssignedShift]);

  useEffect(() => {
    setSelectedService(resolvedAssignedService);
  }, [resolvedAssignedService]);

  const currentOpenShift =
    String(openEntryRecord?.turno || "").trim() ||
    resolvedAssignedShift ||
    String(selectedShift || "").trim();

  const currentOpenService =
    String(openEntryRecord?.lugar_trabajo || openEntryRecord?.servicio || "").trim() ||
    resolvedAssignedService ||
    String(selectedService || "").trim();

  const shiftExitStatus = useMemo(
    () =>
      calculateShiftExitStatus({
        entryAt: openEntryRecord?.hora,
        shift:
          String(openEntryRecord?.jornada || "").trim() ||
          currentOpenShift,
        now,
      }),
    [
      openEntryRecord?.hora,
      openEntryRecord?.jornada,
      currentOpenShift,
      now,
    ]
  );

  useEffect(() => {
    if (lastType === "IN" && openEntryRecord?.hora) {
      void ensureShiftExitReminders({
        entryId: openEntryRecord.id,
        entryAt: openEntryRecord.hora,
        shift:
          String(openEntryRecord?.jornada || "").trim() ||
          currentOpenShift,
        service: currentOpenService,
      });
      return;
    }

    if (lastType === "OUT" || !lastType) {
      void cancelShiftExitReminders();
    }
  }, [
    lastType,
    openEntryRecord?.id,
    openEntryRecord?.hora,
    openEntryRecord?.jornada,
    currentOpenShift,
    currentOpenService,
  ]);

  const shiftIsOpen =
    Boolean(shiftSummary?.in_shift) ||
    Boolean(openEntryRecord);

  const canIN =
    !loading &&
    !operationalLoading &&
    !shiftIsOpen &&
    !restDayToday &&
    lastType !== "IN" &&
    !!resolvedAssignedShift &&
    !!resolvedAssignedService &&
    !loadingAssignedService &&
    !loadingAssignedShift;

  const canOUT =
    !loading &&
    !operationalLoading &&
    shiftIsOpen;

  const lastMovementData = useMemo(() => {
    if (!lastItem) return null;

    const dt = formatDateTime(lastItem.hora || lastItem.datetime || lastItem.created_at);

    const lastTurnoRaw = String(lastItem.turno || "").trim();
    const lastTurnoResolved =
      lastTurnoRaw || resolvedAssignedShift || selectedShift || "Sin turno";

    return {
      tipoTexto: String(lastItem.tipo || "").toUpperCase() === "IN" ? "Entrada" : "Salida",
      hora: dt.time,
      fecha: dt.date,
      servicio:
        lastItem.lugar_trabajo ||
        lastItem.servicio ||
        resolvedAssignedService ||
        selectedService ||
        "Sin servicio",
      turno: lastTurnoResolved,
    };
  }, [
    lastItem,
    resolvedAssignedShift,
    resolvedAssignedService,
    selectedShift,
    selectedService,
  ]);

  /*
   * La autorización de ubicación en segundo plano se configura una sola vez
   * por teléfono. Antes de cada ENTRADA hacemos una comprobación silenciosa:
   * si Android conserva "Permitir todo el tiempo" y ubicación precisa, el
   * guardia continúa sin ver ninguna pantalla adicional.
   */
  const beginEntryFlow = () => {
    trackingSettingsOpenedRef.current = false;
    setPendingPunchPhoto(null);
    setPendingMandatoryNovedadId(null);
    setPendingMandatoryNovedadClientUuid(null);
    setPendingFlowTipo("IN");
    void openNovedadModal(true);
  };

  const prepareEntryLocationPermission = async () => {
    if (!canIN || trackingPermissionCheckRef.current) return;

    setMsg("");
    setTrackingPermissionError("");
    setTrackingPermissionChecking(true);
    trackingPermissionCheckRef.current = true;

    try {
      /*
       * Primero pedimos la ubicación normal. En Android 11+ el cuadro del
       * sistema suele ofrecer "Mientras la app está en uso"; después JLBS
       * comprobará por separado ACCESS_BACKGROUND_LOCATION.
       */
      const current = await Geolocation.checkPermissions();

      if (
        current.location !== "granted" &&
        current.coarseLocation !== "granted"
      ) {
        await Geolocation.requestPermissions();
      }

      const status = await getGuardLocationPermissionStatus();

      /* En navegador no existe ACCESS_BACKGROUND_LOCATION. */
      if (!status.native || status.readyForTracking) {
        setShowTrackingPermissionModal(false);
        beginEntryFlow();
        return;
      }

      /*
       * No mostramos esto como un error: es el paso normal de configuración
       * inicial en Android 11+.
       */
      trackingSettingsOpenedRef.current = false;
      setTrackingPermissionError("");
      setShowTrackingPermissionModal(true);
    } catch (error: any) {
      console.warn("[ENTRY BACKGROUND LOCATION PERMISSION]", error);
      trackingSettingsOpenedRef.current = false;
      setShowTrackingPermissionModal(true);
      setTrackingPermissionError(
        "No pudimos comprobar el permiso. Abre la configuración de JLBS y revisa Ubicación."
      );
    } finally {
      trackingPermissionCheckRef.current = false;
      setTrackingPermissionChecking(false);
    }
  };

  const openTrackingPermissionSettings = async () => {
    if (trackingPermissionChecking) return;

    setTrackingPermissionError("");

    try {
      const result = await openGuardLocationSettings();

      if (!result?.opened) {
        throw new Error("Android no confirmó la apertura de Ajustes.");
      }

      /*
       * Cuando el guardia vuelva a JLBS, los listeners de focus/visibility
       * comprobarán automáticamente el permiso. Ya no hace falta un botón
       * "Ya lo configuré".
       */
      trackingSettingsOpenedRef.current = true;
    } catch (error) {
      console.warn("[OPEN LOCATION SETTINGS ERROR]", error);
      trackingSettingsOpenedRef.current = false;
      setTrackingPermissionError(
        "No se pudo abrir Ajustes automáticamente. Ve a Ajustes > Aplicaciones > JLBS Seguridad > Permisos > Ubicación."
      );
    }
  };

  const verifyTrackingPermissionAndContinue = async () => {
    if (
      !showTrackingPermissionModal ||
      !trackingSettingsOpenedRef.current ||
      trackingPermissionCheckRef.current
    ) {
      return;
    }

    trackingPermissionCheckRef.current = true;
    setTrackingPermissionChecking(true);
    setTrackingPermissionError("");

    try {
      const status = await getGuardLocationPermissionStatus();

      if (!status.native || status.readyForTracking) {
        trackingSettingsOpenedRef.current = false;
        setShowTrackingPermissionModal(false);
        beginEntryFlow();
        return;
      }

      /*
       * Se mantiene el modal abierto. El guardia puede volver a pulsar
       * "Abrir configuración" y corregir lo que falte.
       */
      trackingSettingsOpenedRef.current = false;
      setTrackingPermissionError(
        !status.precise
          ? "Aún falta activar Ubicación precisa y seleccionar Permitir todo el tiempo."
          : "Aún falta seleccionar Permitir todo el tiempo en Permisos > Ubicación."
      );
    } catch (error) {
      console.warn("[VERIFY LOCATION SETTINGS ERROR]", error);
      trackingSettingsOpenedRef.current = false;
      setTrackingPermissionError(
        "No pudimos confirmar el permiso. Revisa Permisos > Ubicación e inténtalo nuevamente."
      );
    } finally {
      trackingPermissionCheckRef.current = false;
      setTrackingPermissionChecking(false);
    }
  };

  /*
   * Android deja la WebView en segundo plano mientras Ajustes está abierto.
   * Al volver, según el fabricante, puede dispararse "visibilitychange",
   * "focus" o ambos. Escuchamos los dos y el candado anterior evita duplicados.
   */
  useEffect(() => {
    if (!showTrackingPermissionModal) return;

    let verificationTimer: number | null = null;

    const scheduleVerification = () => {
      if (
        !trackingSettingsOpenedRef.current ||
        document.visibilityState !== "visible"
      ) {
        return;
      }

      if (verificationTimer != null) {
        window.clearTimeout(verificationTimer);
      }

      verificationTimer = window.setTimeout(() => {
        void verifyTrackingPermissionAndContinue();
      }, 350);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        scheduleVerification();
      }
    };

    const handleFocus = () => {
      scheduleVerification();
    };

    document.addEventListener(
      "visibilitychange",
      handleVisibilityChange
    );
    window.addEventListener("focus", handleFocus);

    return () => {
      document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange
      );
      window.removeEventListener("focus", handleFocus);

      if (verificationTimer != null) {
        window.clearTimeout(verificationTimer);
      }
    };
  }, [showTrackingPermissionModal]);

  const requestNativeLocation = async () => {
    try {
      const permissions = await Geolocation.requestPermissions();

      const granted =
        permissions.location === "granted" || permissions.coarseLocation === "granted";

      if (!granted) {
        throw new Error("Debes permitir la ubicación para continuar.");
      }

      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 20000,
        maximumAge: 0,
      });

      setCurrentLat(pos.coords.latitude);
      setCurrentLng(pos.coords.longitude);

      return {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
      };
    } catch (err: any) {
      throw new Error(getFriendlyGuardError(err, "location"));
    }
  };

  const openConfirmModal = async (
    tipo: PunchType,
    novedadOverride?: string,
    fotosOverride?: File[],
    locationOverride?: {
      lat: number | null;
      lng: number | null;
    }
  ) => {
    setMsg("");

    let servicioToSend = resolvedAssignedService || selectedService;
    let turnoToSend: string = resolvedAssignedShift || selectedShift;
    const novedadesToSend =
      novedadOverride !== undefined
        ? novedadOverride
        : tipo === "IN"
          ? initialNovelty
          : finalNovelty;

    if (tipo === "OUT" && openEntryRecord) {
      servicioToSend = currentOpenService;
      turnoToSend = currentOpenShift;
    }

    if (!servicioToSend) {
      setMsg("Debes seleccionar un servicio para continuar.");
      return;
    }

    if (!turnoToSend) {
      setMsg("Debes seleccionar un turno para continuar.");
      return;
    }

    /*
     * La ubicación ya fue obtenida al abrir/guardar la novedad.
     * Solo se vuelve a solicitar si todavía no está disponible.
     */
    if (
      locationOverride?.lat != null &&
      locationOverride?.lng != null
    ) {
      setCurrentLat(locationOverride.lat);
      setCurrentLng(locationOverride.lng);
    } else if (currentLat == null || currentLng == null) {
      try {
        await requestNativeLocation();
      } catch (err: any) {
        setMsg(getFriendlyGuardError(err, "location"));
        return;
      }
    }

    setPendingTipo(tipo);
    setPendingServicio(servicioToSend);
    setPendingTurno(turnoToSend);
    setPendingNovedades(novedadesToSend.trim());
    setPendingNovedadPhotos(
      fotosOverride ? [...fotosOverride] : []
    );
    setShowConfirmModal(true);
  };

  const clearSignaturePad = () => {
    const canvas = signatureCanvasRef.current;
    const ctx = canvas?.getContext("2d");

    if (canvas && ctx) {
      const rect = canvas.getBoundingClientRect();
      const ratio = Math.max(window.devicePixelRatio || 1, 1);

      canvas.width = Math.max(1, Math.round(rect.width * ratio));
      canvas.height = Math.max(1, Math.round(rect.height * ratio));

      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, rect.width, rect.height);
      ctx.strokeStyle = "#0f172a";
      ctx.lineWidth = 2.6;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
    }

    signatureDrawingRef.current = false;
    signatureLastPointRef.current = null;
    setSignatureHasInk(false);
    setSignatureError("");
    setPendingSignatureBlob(null);
  };

  const getSignaturePoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  };

  const startSignatureStroke = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.preventDefault();

    const canvas = signatureCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Algunos WebView no exponen pointer capture; la firma sigue funcionando.
    }

    const point = getSignaturePoint(event);
    signatureDrawingRef.current = true;
    signatureLastPointRef.current = point;
    ctx.beginPath();
    ctx.moveTo(point.x, point.y);
  };

  const moveSignatureStroke = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!signatureDrawingRef.current) return;
    event.preventDefault();

    const canvas = signatureCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const point = getSignaturePoint(event);
    const previous = signatureLastPointRef.current;

    if (previous) {
      ctx.beginPath();
      ctx.moveTo(previous.x, previous.y);
      ctx.lineTo(point.x, point.y);
      ctx.stroke();
      setSignatureHasInk(true);
      setSignatureError("");
    }

    signatureLastPointRef.current = point;
  };

  const endSignatureStroke = (event?: React.PointerEvent<HTMLCanvasElement>) => {
    event?.preventDefault();
    signatureDrawingRef.current = false;
    signatureLastPointRef.current = null;
  };

  const openSignatureStep = () => {
    setShowConfirmModal(false);
    setPendingSignatureBlob(null);
    setSignatureConfirmed(false);
    setSignatureHasInk(false);
    setSignatureError("");
    setShowSignatureModal(true);
  };

  const confirmSignatureAndOpenCamera = async () => {
    if (!signatureHasInk) {
      setSignatureError("Debes firmar dentro del recuadro para continuar.");
      return;
    }

    if (!signatureConfirmed) {
      setSignatureError("Debes confirmar que la información del turno es correcta.");
      return;
    }

    const canvas = signatureCanvasRef.current;
    if (!canvas) {
      setSignatureError("No se pudo obtener la firma. Intenta nuevamente.");
      return;
    }

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((result) => resolve(result), "image/png", 1);
    });

    if (!blob) {
      setSignatureError("No se pudo generar la imagen de la firma. Intenta nuevamente.");
      return;
    }

    setPendingSignatureBlob(blob);
    setSignatureError("");
    setShowSignatureModal(false);
    setShowCameraModal(true);
  };

  const persistPendingEntryNovelty = async (): Promise<MandatoryNoveltyRef> => {
    if (pendingMandatoryNovedadId != null) {
      return {
        id: pendingMandatoryNovedadId,
        clientUuid: null,
      };
    }

    if (pendingMandatoryNovedadClientUuid) {
      return {
        id: null,
        clientUuid: pendingMandatoryNovedadClientUuid,
      };
    }

    const submittedText = pendingNovedades.trim();
    const submittedPhotos = [...pendingNovedadPhotos];
    const clientUuid = createClientUuid("novelty");
    const createdAt = new Date();

    let latToSend = currentLat;
    let lngToSend = currentLng;

    if (latToSend == null || lngToSend == null) {
      const pos = await requestNativeLocation();
      latToSend = pos.lat;
      lngToSend = pos.lng;
    }

    const formData = new FormData();
    formData.append("novedad", submittedText);
    formData.append("servicio", pendingServicio);
    formData.append("turno", pendingTurno);
    formData.append("tipo_novedad", "entrada");
    formData.append("client_uuid", clientUuid);
    formData.append("client_created_at", createdAt.toISOString());

    if (latToSend != null) formData.append("lat", String(latToSend));
    if (lngToSend != null) formData.append("lng", String(lngToSend));

    submittedPhotos.forEach((file) => {
      formData.append(
        "fotos",
        file,
        file.name || `novedad-${Date.now()}.jpg`
      );
    });

    let queued = false;
    let data: any = null;

    if (!isOnline) {
      await enqueueFormDataRequest({
        kind: "novedad",
        endpoint: "/api/timeclock/novedades",
        formData,
        clientUuid,
        token,
      });
      queued = true;
    } else {
      try {
        data = await uploadTrackedFormData({
          endpoint: "/api/timeclock/novedades",
          formData,
          title: "Registrando entrada",
          detail: "Subiendo novedad y evidencias de entrada...",
          step: "Paso 1 de 2 · Novedad y evidencias",
          rangeStart: 0,
          rangeEnd: 45,
          uploadedDetail:
            "Evidencias enviadas. Guardando la novedad de entrada...",
          defaultError: "No se pudo registrar la novedad de entrada",
        });
      } catch (error: any) {
        if (!isLikelyNetworkError(error)) throw error;

        await enqueueFormDataRequest({
          kind: "novedad",
          endpoint: "/api/timeclock/novedades",
          formData,
          clientUuid,
          token,
        });
        closeUploadProgress();
        queued = true;
      }
    }

    const savedId =
      !queued && Number.isFinite(Number(data?.item?.id))
        ? Number(data.item.id)
        : null;

    const reference: MandatoryNoveltyRef = {
      id: savedId,
      clientUuid: savedId == null ? clientUuid : null,
    };

    setPendingMandatoryNovedadId(reference.id);
    setPendingMandatoryNovedadClientUuid(reference.clientUuid);
    setInitialNovelty(submittedText);
    setHasNovedadRegistrada(true);
    await refreshPendingCount();

    return reference;
  };


  const persistPendingExitNovelty = async (): Promise<MandatoryNoveltyRef> => {
    if (pendingMandatoryNovedadId != null) {
      return {
        id: pendingMandatoryNovedadId,
        clientUuid: null,
      };
    }

    if (pendingMandatoryNovedadClientUuid) {
      return {
        id: null,
        clientUuid: pendingMandatoryNovedadClientUuid,
      };
    }

    const submittedText = pendingNovedades.trim();
    const submittedPhotos = [...pendingNovedadPhotos];

    if (!submittedText) {
      throw new Error("Debes escribir la novedad de salida.");
    }

    const clientUuid = createClientUuid("novelty");
    const createdAt = new Date();

    let latToSend =
      pendingPunchPhoto?.lat ??
      currentLat ??
      novedadLat;
    let lngToSend =
      pendingPunchPhoto?.lng ??
      currentLng ??
      novedadLng;

    if (latToSend == null || lngToSend == null) {
      const pos = await requestNativeLocation();
      latToSend = pos.lat;
      lngToSend = pos.lng;
    }

    const formData = new FormData();
    formData.append("novedad", submittedText);
    formData.append("servicio", pendingServicio || currentOpenService);
    formData.append("turno", pendingTurno || currentOpenShift);
    formData.append("tipo_novedad", "salida");
    formData.append("client_uuid", clientUuid);
    formData.append("client_created_at", createdAt.toISOString());

    if (latToSend != null) formData.append("lat", String(latToSend));
    if (lngToSend != null) formData.append("lng", String(lngToSend));

    submittedPhotos.forEach((file) => {
      formData.append(
        "fotos",
        file,
        file.name || `novedad-salida-${Date.now()}.jpg`
      );
    });

    let queued = false;
    let data: any = null;

    if (!isOnline) {
      await enqueueFormDataRequest({
        kind: "novedad",
        endpoint: "/api/timeclock/novedades",
        formData,
        clientUuid,
        token,
      });
      queued = true;
    } else {
      try {
        data = await uploadTrackedFormData({
          endpoint: "/api/timeclock/novedades",
          formData,
          title: "Finalizando turno",
          detail: "Subiendo novedad y evidencias de salida...",
          step: "Paso 1 de 2 · Novedad y evidencias",
          rangeStart: 0,
          rangeEnd: 45,
          uploadedDetail:
            "Evidencias enviadas. Guardando la novedad de salida...",
          defaultError: "No se pudo registrar la novedad de salida",
        });
      } catch (error: any) {
        if (!isLikelyNetworkError(error)) throw error;

        await enqueueFormDataRequest({
          kind: "novedad",
          endpoint: "/api/timeclock/novedades",
          formData,
          clientUuid,
          token,
        });
        closeUploadProgress();
        queued = true;
      }
    }

    const savedId =
      !queued && Number.isFinite(Number(data?.item?.id))
        ? Number(data.item.id)
        : null;

    const reference: MandatoryNoveltyRef = {
      id: savedId,
      clientUuid: savedId == null ? clientUuid : null,
    };

    setPendingMandatoryNovedadId(reference.id);
    setPendingMandatoryNovedadClientUuid(reference.clientUuid);
    setFinalNovelty(submittedText);
    setHasNovedadRegistrada(true);
    await refreshPendingCount();

    return reference;
  };

  const resetExitClosureDraft = () => {
    setPendingTipo(null);
    setPendingFlowTipo(null);
    setIsMandatoryNovedad(false);
    setPendingMandatoryNovedadId(null);
    setPendingMandatoryNovedadClientUuid(null);
    setPendingServicio("");
    setPendingTurno("");
    setPendingNovedades("");
    setPendingNovedadPhotos([]);
    setPendingPunchPhoto(null);
    setNovedadText("");
    setNovedadPhotos([]);
    setNovedadError("");
    setNovedadLat(null);
    setNovedadLng(null);
    setFinalNovelty("");
    setPendingSignatureBlob(null);
    setSignatureConfirmed(false);
    setSignatureHasInk(false);
    setSignatureError("");
    setCurrentLat(null);
    setCurrentLng(null);
  };

  const openExitClosure = async () => {
    setMsg("");
    setNovedadError("");
    setSignatureError("");
    setShowFinishSummaryModal(false);
    setShowConfirmModal(false);
    setShowSignatureModal(false);
    setShowCameraModal(false);

    setPendingTipo("OUT");
    setPendingFlowTipo("OUT");
    setIsMandatoryNovedad(true);
    setPendingMandatoryNovedadId(null);
    setPendingMandatoryNovedadClientUuid(null);
    setPendingServicio(currentOpenService);
    setPendingTurno(currentOpenShift);
    setPendingNovedades("");
    setPendingNovedadPhotos([]);
    setPendingPunchPhoto(null);

    setNovedadText("");
    setNovedadPhotos([]);
    setFinalNovelty("");
    setPendingSignatureBlob(null);
    setSignatureConfirmed(false);
    setSignatureHasInk(false);
    setSignatureError("");

    try {
      const pos = await requestNativeLocation();
      setNovedadLat(pos.lat);
      setNovedadLng(pos.lng);
      setCurrentLat(pos.lat);
      setCurrentLng(pos.lng);
      setShowExitClosureModal(true);
    } catch (err: any) {
      setMsg(getFriendlyGuardError(err, "location"));
    }
  };

  const closeExitClosureToSummary = () => {
    if (novedadPhotoProcessing || loading) return;

    setShowExitClosureModal(false);
    resetExitClosureDraft();
    setShowFinishSummaryModal(true);
  };

  const prepareExitReview = async () => {
    setNovedadError("");
    setSignatureError("");

    const exitNovelty = novedadText.trim();

    if (!exitNovelty) {
      setNovedadError("Debes escribir la novedad de salida.");
      return;
    }

    if (novedadPhotoProcessing) {
      setNovedadError(
        "Espera a que termine el procesamiento de las fotografías."
      );
      return;
    }

    if (!pendingPunchPhoto) {
      setNovedadError(
        "Debes tomar la foto obligatoria de salida para continuar."
      );
      return;
    }

    if (!pendingSignatureBlob && !signatureHasInk) {
      setSignatureError("Debes firmar dentro del recuadro para continuar.");
      return;
    }

    if (!signatureConfirmed) {
      setSignatureError(
        "Debes confirmar que la información registrada durante el turno es correcta."
      );
      return;
    }

    let signatureBlob = pendingSignatureBlob;

    if (!signatureBlob) {
      const canvas = signatureCanvasRef.current;

      if (!canvas) {
        setSignatureError("No se pudo obtener la firma. Intenta nuevamente.");
        return;
      }

      signatureBlob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((result) => resolve(result), "image/png", 1);
      });

      if (!signatureBlob) {
        setSignatureError(
          "No se pudo generar la imagen de la firma. Intenta nuevamente."
        );
        return;
      }

      setPendingSignatureBlob(signatureBlob);
    }

    const latToUse =
      pendingPunchPhoto.lat ??
      novedadLat ??
      currentLat;
    const lngToUse =
      pendingPunchPhoto.lng ??
      novedadLng ??
      currentLng;

    setFinalNovelty(exitNovelty);
    setPendingNovedades(exitNovelty);
    setPendingNovedadPhotos([...novedadPhotos]);
    setPendingServicio(currentOpenService);
    setPendingTurno(currentOpenShift);
    setCurrentLat(latToUse ?? null);
    setCurrentLng(lngToUse ?? null);
    setShowExitClosureModal(false);
    setShowConfirmModal(true);
  };

  const finalizeExitRegistration = async () => {
    setNovedadError("");

    if (!pendingPunchPhoto) {
      setShowConfirmModal(false);
      setNovedadError(
        "Debes tomar la foto obligatoria de salida antes de finalizar."
      );
      setShowExitClosureModal(true);
      return;
    }

    if (!pendingSignatureBlob) {
      setShowConfirmModal(false);
      setSignatureError(
        "La firma de cierre es obligatoria antes de finalizar el turno."
      );
      setShowExitClosureModal(true);
      return;
    }

    if (registrationSubmitLockRef.current) return;
    registrationSubmitLockRef.current = true;

    try {
      setLoading(true);
      const noveltyRef = await persistPendingExitNovelty();
      await confirmPunchWithPhoto(pendingPunchPhoto, noveltyRef);
    } catch (error: any) {
      setLoading(false);
      setNovedadError(
        getFriendlyGuardError(error, "exit")
      );
      setShowConfirmModal(false);
      setShowExitClosureModal(true);
    } finally {
      registrationSubmitLockRef.current = false;
    }
  };

  const proceedToCamera = async () => {
    if (pendingTipo === "IN") {
      if (!pendingPunchPhoto) {
        setShowConfirmModal(false);
        setPendingFlowTipo("IN");
        setNovedadError(
          "Debes tomar la foto obligatoria de entrada antes de continuar."
        );
        setShowNovedadModal(true);
        return;
      }

      if (registrationSubmitLockRef.current) return;
      registrationSubmitLockRef.current = true;

      try {
        setLoading(true);
        setMsg("");
        const noveltyRef = await persistPendingEntryNovelty();
        await confirmPunchWithPhoto(pendingPunchPhoto, noveltyRef);
      } catch (error: any) {
        setLoading(false);
        setMsg(
          getFriendlyGuardError(error, "entry")
        );
      } finally {
        registrationSubmitLockRef.current = false;
      }
      return;
    }

    if (pendingTipo === "OUT") {
      openSignatureStep();
      return;
    }
  };

  const confirmPunchWithPhoto = async (
    payload: PunchPhotoPayload,
    mandatoryNoveltyRef?: MandatoryNoveltyRef
  ) => {
    if (!pendingTipo) return;

    const movementType = pendingTipo;

    /*
     * IMPORTANTE:
     * La ventana de confirmación debe cerrarse antes de registrar el fichaje.
     * En el flujo integrado de entrada ya tenemos la foto obligatoria capturada,
     * por lo que confirmPunchWithPhoto() se ejecuta sin abrir CameraPunchModal.
     * Si dejamos showConfirmModal=true, al finalizar se limpia pendingTipo y
     * React termina mostrando el mismo modal como si fuera una "salida".
     */
    setShowConfirmModal(false);

    if (movementType === "OUT" && !pendingSignatureBlob) {
      setShowCameraModal(false);
      setSignatureConfirmed(false);
      setSignatureHasInk(false);
      setSignatureError("La firma de cierre es obligatoria antes de registrar la salida.");
      setShowSignatureModal(true);
      return;
    }

    const ownsRegistrationLock =
      !registrationSubmitLockRef.current;

    if (ownsRegistrationLock) {
      registrationSubmitLockRef.current = true;
    }

    const clientUuid = createClientUuid("punch");
    const createdAt = new Date();

    let trackingDeviceId = "";

    setShowCameraModal(false);
    setLoading(true);
    setMsg("");

    const formData = new FormData();
    formData.append("tipo", movementType);
    formData.append("turno", pendingTurno);
    formData.append("lugar_trabajo", pendingServicio);
    formData.append("servicio", pendingServicio);
    formData.append("jornada", pendingTurno);
    formData.append("novedades", pendingNovedades);
    formData.append("client_uuid", clientUuid);
    formData.append("client_created_at", createdAt.toISOString());

    const noveltyIdToSend =
      mandatoryNoveltyRef?.id ?? pendingMandatoryNovedadId;
    const noveltyClientUuidToSend =
      mandatoryNoveltyRef?.clientUuid ?? pendingMandatoryNovedadClientUuid;

    if (noveltyIdToSend != null) {
      formData.append("novedad_id", String(noveltyIdToSend));
    } else if (noveltyClientUuidToSend) {
      formData.append("novedad_client_uuid", noveltyClientUuidToSend);
    }

    formData.append("foto", payload.blob, `fichaje-${movementType}-${Date.now()}.jpg`);

    if (movementType === "OUT" && pendingSignatureBlob) {
      formData.append(
        "firma",
        pendingSignatureBlob,
        `firma-turno-${Date.now()}.png`
      );
    }

    if (payload.lat != null) formData.append("lat", String(payload.lat));
    if (payload.lng != null) formData.append("lng", String(payload.lng));

    let queued = false;
    let data: any = null;

    try {
      /*
       * La jornada queda ligada al teléfono que registra la entrada.
       * Se obtiene dentro del try para que cualquier fallo libere correctamente
       * el bloqueo de registro y muestre un mensaje al guardia.
       */
      if (movementType === "IN") {
        trackingDeviceId =
          await getTrackingDeviceIdForPunch();

        if (trackingDeviceId) {
          formData.append(
            "tracking_device_id",
            trackingDeviceId
          );
        }
      }

      if (!isOnline) {
        await enqueueFormDataRequest({
          kind: "punch",
          endpoint: "/api/timeclock/punch",
          formData,
          clientUuid,
          token,
        });
        queued = true;
      } else {
        try {
          const isExit = movementType === "OUT";

          data = await uploadTrackedFormData({
            endpoint: "/api/timeclock/punch",
            formData,
            title: isExit ? "Finalizando turno" : "Registrando entrada",
            detail: isExit
              ? "Subiendo foto de salida y firma..."
              : "Subiendo foto obligatoria de entrada...",
            step: isExit
              ? "Paso 2 de 2 · Foto de salida y firma"
              : "Paso 2 de 2 · Foto obligatoria",
            rangeStart: 45,
            rangeEnd: 100,
            uploadedDetail: isExit
              ? "Archivos enviados. Cerrando turno y generando bitácora..."
              : "Foto enviada. Confirmando tu entrada...",
            defaultError: isExit
              ? "No se pudo finalizar el turno"
              : "No se pudo registrar la entrada",
          });
        } catch (error: any) {
          if (!isLikelyNetworkError(error)) {
            throw error;
          }

          await enqueueFormDataRequest({
            kind: "punch",
            endpoint: "/api/timeclock/punch",
            formData,
            clientUuid,
            token,
          });
          closeUploadProgress();
          queued = true;
        }
      }

      if (movementType === "IN") {
        setLastReportUrl("");
        setLastReportReady(false);
      }

      if (!queued && movementType === "OUT" && data?.reporte_turno?.pdf_url) {
        setLastReportUrl(String(data.reporte_turno.pdf_url));
        setLastReportReady(true);
      } else if (movementType === "OUT") {
        setLastReportUrl("");
        setLastReportReady(false);
      }

      const optimisticItem = {
        id: queued ? clientUuid : data?.item?.id,
        tipo: movementType,
        turno: pendingTurno,
        jornada: pendingTurno,
        lugar_trabajo: pendingServicio,
        servicio: pendingServicio,
        hora: createdAt.toISOString(),
        fecha: createdAt.toISOString().slice(0, 10),
        lat: payload.lat,
        lng: payload.lng,
        novedades: pendingNovedades || null,
        local_pending: queued,
      };

      setItems((previous) => [
        optimisticItem,
        ...previous.filter((item) => item.id !== optimisticItem.id),
      ]);

      setMsg(
        queued
          ? movementType === "IN"
            ? "✅ Entrada guardada en el dispositivo"
            : "✅ Salida guardada en el dispositivo"
          : movementType === "IN"
            ? "✅ Entrada registrada"
            : "✅ Salida registrada"
      );

      setSuccessTitle(
        queued
          ? "Registro pendiente de sincronización"
          : movementType === "IN"
            ? "Entrada registrada"
            : "Jornada finalizada"
      );

      setSuccessText(
        queued
          ? movementType === "OUT"
            ? `Tu salida se guardó en este teléfono a las ${formatOnlyTime(
                createdAt
              )} y se enviará automáticamente cuando vuelva la conexión. Tu monitoreo de ubicación ha sido desactivado con éxito.`
            : `El registro se guardó en este teléfono a las ${formatOnlyTime(
                createdAt
              )} y se enviará automáticamente cuando vuelva la conexión.`
          : movementType === "IN"
            ? `Tu entrada fue registrada correctamente a las ${formatOnlyTime(createdAt)}.`
            : data?.reporte_turno?.pdf_url
              ? "Tu salida fue registrada correctamente y el PDF de bitácora ya está disponible. Tu monitoreo de ubicación ha sido desactivado con éxito."
              : "Tu salida fue registrada correctamente. Tu monitoreo de ubicación ha sido desactivado con éxito."
      );
      closeUploadProgress();
      setShowSuccessModal(true);

      if (movementType === "IN") {
        setInitialNovelty("");
        setHasNovedadRegistrada(false);
        await scheduleNovedadReminder({
          entryAt: optimisticItem.hora,
          shift: pendingTurno,
          service: pendingServicio,
        });
        await ensureShiftExitReminders({
          entryId: optimisticItem.id || clientUuid,
          entryAt: optimisticItem.hora,
          shift: pendingTurno,
          service: pendingServicio,
        });
      } else {
        setFinalNovelty("");
        await cancelNovedadReminder();
        await cancelShiftExitReminders();
      }

      setPendingTipo(null);
      setPendingMandatoryNovedadId(null);
      setPendingMandatoryNovedadClientUuid(null);
      setPendingServicio("");
      setPendingTurno("");
      setPendingNovedades("");
      setPendingNovedadPhotos([]);
      setPendingPunchPhoto(null);
      setPendingFlowTipo(null);
      setIsMandatoryNovedad(false);
      setNovedadText("");
      setNovedadPhotos([]);
      setNovedadLat(null);
      setNovedadLng(null);
      setPendingSignatureBlob(null);
      setSignatureConfirmed(false);
      setSignatureHasInk(false);
      setSignatureError("");
      setShowSignatureModal(false);
      setShowExitClosureModal(false);
      setOpenExitAfterTurnNovelty(false);
      setCurrentLat(null);
      setCurrentLng(null);
      setShowFinishSummaryModal(false);

      await refreshPendingCount();
      await loadHistory();
      await loadOperationalStatus();
      notifyOperationalChange();
    } catch (e: any) {
      closeUploadProgress();
      setMsg(
        getFriendlyGuardError(
          e,
          movementType === "OUT" ? "exit" : "entry"
        )
      );
    } finally {
      setLoading(false);

      if (ownsRegistrationLock) {
        registrationSubmitLockRef.current = false;
      }
    }
  };

  const getTipoNovedadActual = (): TipoNovedad => {
    if (!isMandatoryNovedad) {
      return "turno";
    }

    if (pendingFlowTipo === "OUT") {
      return "salida";
    }

    return "entrada";
  };

  const openNovedadModal = async (mandatory = false) => {
    setMsg("");
    setNovedadError("");
    setNovedadText("");

    if (mandatory) {
      setPendingMandatoryNovedadId(null);
      setPendingMandatoryNovedadClientUuid(null);
    }
    setNovedadPhotos([]);
    setNovedadLat(null);
    setNovedadLng(null);
    setIsMandatoryNovedad(mandatory);

    try {
      const pos = await requestNativeLocation();
      setNovedadLat(pos.lat);
      setNovedadLng(pos.lng);
      setShowNovedadModal(true);
    } catch (err: any) {
      setMsg(getFriendlyGuardError(err, "location"));
    }
  };

  const closeNovedadModal = () => {
    if (novedadLoading || novedadPhotoProcessing) return;

    const cancellingEntryFlow =
      isMandatoryNovedad && pendingFlowTipo === "IN";
    const returnToFinishSummary = openExitAfterTurnNovelty;

    setShowNovedadModal(false);
    setNovedadError("");
    setNovedadText("");
    setNovedadPhotos([]);
    setNovedadPhotoProgress({
      processed: 0,
      total: 0,
    });
    setNovedadLat(null);
    setNovedadLng(null);

    if (cancellingEntryFlow) {
      setPendingFlowTipo(null);
      setPendingTipo(null);
      setPendingServicio("");
      setPendingTurno("");
      setPendingNovedades("");
      setPendingNovedadPhotos([]);
      setPendingPunchPhoto(null);
      setPendingMandatoryNovedadId(null);
      setPendingMandatoryNovedadClientUuid(null);
      setIsMandatoryNovedad(false);
      setCurrentLat(null);
      setCurrentLng(null);
    }

    if (returnToFinishSummary) {
      setOpenExitAfterTurnNovelty(false);
      setPendingFlowTipo(null);
      setIsMandatoryNovedad(false);
      setShowFinishSummaryModal(true);
    }
  };

  const addNovedadPhotos = async (files: FileList | null) => {
    if (!files?.length) return;

    const incoming = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (!incoming.length) return;

    setNovedadPhotoProcessing(true);
    setNovedadError("");

    try {
      let latToUse = novedadLat;
      let lngToUse = novedadLng;

      if (latToUse == null || lngToUse == null) {
        const pos = await requestNativeLocation();
        latToUse = pos.lat;
        lngToUse = pos.lng;
        setNovedadLat(pos.lat);
        setNovedadLng(pos.lng);
      }

      const overlayData: NovedadOverlayData = {
        tipo: getTipoNovedadActual(),
        servicio: currentOpenService || selectedService || "Sin servicio",
        turno: currentOpenShift || selectedShift || "Sin turno",
        lat: latToUse,
        lng: lngToUse,
        novedad: novedadText.trim(),
      };

      const availableSlots = Math.max(6 - novedadPhotos.length, 0);
      const filesToProcess = incoming.slice(0, availableSlots);

      if (!filesToProcess.length) {
        setNovedadError("Solo puedes agregar hasta 6 fotos.");
        return;
      }

      setNovedadPhotoProgress({
        processed: 0,
        total: filesToProcess.length,
      });

      /*
       * Procesar como máximo dos imágenes al mismo tiempo evita saturar
       * la memoria del teléfono y mantiene rápida la interfaz.
       */
      const processedPhotos: File[] = [];

      for (
        let index = 0;
        index < filesToProcess.length;
        index += 2
      ) {
        const batch = filesToProcess.slice(index, index + 2);
        const batchResult = await Promise.all(
          batch.map((file) =>
            buildNovedadAnnotatedImage(file, overlayData)
          )
        );

        processedPhotos.push(...batchResult);

        setNovedadPhotoProgress({
          processed: processedPhotos.length,
          total: filesToProcess.length,
        });
      }

      setNovedadPhotos((prev) =>
        [...prev, ...processedPhotos].slice(0, 6)
      );
    } catch (err: any) {
      setNovedadError(
        getFriendlyGuardError(err, "camera")
      );
    } finally {
      setNovedadPhotoProcessing(false);
      setNovedadPhotoProgress({
        processed: 0,
        total: 0,
      });
      if (galleryInputRef.current) galleryInputRef.current.value = "";
      if (cameraInputRef.current) cameraInputRef.current.value = "";
    }
  };

  const removeNovedadPhoto = (index: number) => {
    setNovedadPhotos((prev) => prev.filter((_, i) => i !== index));
  };

  const submitNovedad = async () => {
    setNovedadError("");

    if (!novedadText.trim()) {
      setNovedadError(
        "Debes escribir la novedad antes de continuar."
      );
      return;
    }

    if (novedadPhotoProcessing) {
      setNovedadError(
        "Espera a que termine el procesamiento de las fotografías."
      );
      return;
    }

    const flowTipo = pendingFlowTipo;

    if (flowTipo === "IN" && !pendingPunchPhoto) {
      setNovedadError(
        "Debes tomar la foto obligatoria de entrada antes de revisar el registro."
      );
      return;
    }

    if (noveltySubmitLockRef.current) return;
    noveltySubmitLockRef.current = true;
    setNovedadLoading(true);

    const submittedText = novedadText.trim();
    const submittedPhotos = [...novedadPhotos];
    const tipoNovedad = getTipoNovedadActual();
    const createdAt = new Date();

    try {
      let latToSend = novedadLat;
      let lngToSend = novedadLng;

      if (latToSend == null || lngToSend == null) {
        const pos = await requestNativeLocation();
        latToSend = pos.lat;
        lngToSend = pos.lng;
        setNovedadLat(pos.lat);
        setNovedadLng(pos.lng);
      }

      /*
       * NUEVO FLUJO DE ENTRADA:
       * aquí todavía no se escribe nada en el servidor. Primero se conserva
       * la novedad, sus evidencias y la foto obligatoria; después se abre
       * la ventana de revisión. La novedad se persiste justo antes del
       * fichaje final para evitar registros huérfanos si el guardia regresa.
       */
      if (flowTipo === "IN") {
        setInitialNovelty(submittedText);
        setPendingNovedades(submittedText);
        setPendingNovedadPhotos(submittedPhotos);
        setCurrentLat(
          pendingPunchPhoto?.lat ?? latToSend
        );
        setCurrentLng(
          pendingPunchPhoto?.lng ?? lngToSend
        );
        setShowNovedadModal(false);
        setPendingFlowTipo(null);

        await openConfirmModal(
          "IN",
          submittedText,
          submittedPhotos,
          {
            lat: pendingPunchPhoto?.lat ?? latToSend,
            lng: pendingPunchPhoto?.lng ?? lngToSend,
          }
        );
        return;
      }

      const clientUuid = createClientUuid("novelty");
      const formData = new FormData();
      formData.append("novedad", submittedText);
      formData.append("servicio", currentOpenService || selectedService);
      formData.append("turno", currentOpenShift || selectedShift);
      formData.append("tipo_novedad", tipoNovedad);
      formData.append("client_uuid", clientUuid);
      formData.append("client_created_at", createdAt.toISOString());

      if (latToSend != null) formData.append("lat", String(latToSend));
      if (lngToSend != null) formData.append("lng", String(lngToSend));

      submittedPhotos.forEach((file) => {
        formData.append(
          "fotos",
          file,
          file.name || `novedad-${Date.now()}.jpg`
        );
      });

      let queued = false;
      let data: any = null;

      if (!isOnline) {
        await enqueueFormDataRequest({
          kind: "novedad",
          endpoint: "/api/timeclock/novedades",
          formData,
          clientUuid,
          token,
        });
        queued = true;
      } else {
        try {
          data = await uploadTrackedFormData({
            endpoint: "/api/timeclock/novedades",
            formData,
            title: "Registrando novedad",
            detail:
              submittedPhotos.length > 0
                ? "Subiendo evidencias de la novedad..."
                : "Enviando datos de la novedad...",
            step:
              submittedPhotos.length > 0
                ? `${submittedPhotos.length} evidencia(s) preparada(s)`
                : "Sin fotografías adjuntas",
            rangeStart: 0,
            rangeEnd: 100,
            uploadedDetail:
              "Envío completado. Guardando la novedad en el servidor...",
            defaultError: "No se pudo registrar la novedad",
          });
        } catch (error: any) {
          if (!isLikelyNetworkError(error)) throw error;

          await enqueueFormDataRequest({
            kind: "novedad",
            endpoint: "/api/timeclock/novedades",
            formData,
            clientUuid,
            token,
          });
          closeUploadProgress();
          queued = true;
        }
      }

      if (isMandatoryNovedad) {
        if (!queued && Number.isFinite(Number(data?.item?.id))) {
          setPendingMandatoryNovedadId(Number(data.item.id));
          setPendingMandatoryNovedadClientUuid(null);
        } else {
          setPendingMandatoryNovedadId(null);
          setPendingMandatoryNovedadClientUuid(clientUuid);
        }
      }

      if (flowTipo === "OUT") {
        setFinalNovelty(submittedText);
      }

      if (tipoNovedad === "turno") {
        const localNovelty: CurrentTurnNovelty = {
          id: queued ? clientUuid : data?.item?.id,
          novedad: submittedText,
          creado_en: createdAt.toISOString(),
          lat: latToSend,
          lng: lngToSend,
          fotos_count: submittedPhotos.length,
          local_pending: queued,
        };

        setCurrentTurnNovelties((previous) => [
          localNovelty,
          ...previous.filter((item) => item.id !== localNovelty.id),
        ]);
      }

      /*
       * La novedad ya terminó de guardarse. Cerramos el progreso antes de
       * refrescar el estado o abrir la interfaz de salida; de lo contrario,
       * este overlay puede quedarse encima aun cuando la salida ya se abrió.
       */
      closeUploadProgress();
      setShowNovedadModal(false);
      setNovedadText("");
      setNovedadPhotos([]);
      setHasNovedadRegistrada(true);
      setNovedadLat(null);
      setNovedadLng(null);
      await refreshPendingCount();

      if (openExitAfterTurnNovelty && tipoNovedad === "turno") {
        setOpenExitAfterTurnNovelty(false);
        setPendingFlowTipo(null);
        setIsMandatoryNovedad(false);
        await loadOperationalStatus();
        await openExitClosure();
        return;
      }

      if (flowTipo === "OUT") {
        setPendingFlowTipo(null);
        await openConfirmModal(
          "OUT",
          submittedText,
          submittedPhotos,
          { lat: latToSend, lng: lngToSend }
        );
        return;
      }

      setMsg(
        queued
          ? "✅ Novedad guardada en el dispositivo"
          : "✅ Novedad registrada correctamente"
      );
      setSuccessTitle(
        queued
          ? "Novedad pendiente de sincronización"
          : "Novedad registrada"
      );
      setSuccessText(
        queued
          ? "La novedad se enviará automáticamente cuando vuelva la conexión."
          : `La novedad fue guardada correctamente a las ${formatOnlyTime(
              createdAt
            )}.`
      );
      closeUploadProgress();
      setShowSuccessModal(true);

      await loadOperationalStatus();
      notifyOperationalChange();
    } catch (err: any) {
      closeUploadProgress();
      setNovedadError(
        getFriendlyGuardError(err, "novelty")
      );
    } finally {
      setNovedadLoading(false);
      noveltySubmitLockRef.current = false;
    }
  };

  const openLastReport = () => {
    if (!lastReportUrl) return;

    const fullUrl = lastReportUrl.startsWith("http")
      ? lastReportUrl
      : `${apiUrl}${lastReportUrl}`;

    window.open(fullUrl, "_blank");
  };

  const statusLabel = shiftIsOpen ? "EN SERVICIO" : "FUERA DE TURNO";

  const buildOsmEmbedUrl = (lat: number, lng: number) => {
    const delta = 0.0035;
    const left = lng - delta;
    const right = lng + delta;
    const top = lat + delta;
    const bottom = lat - delta;

    return `https://www.openstreetmap.org/export/embed.html?bbox=${left}%2C${bottom}%2C${right}%2C${top}&layer=mapnik&marker=${lat}%2C${lng}`;
  };

  const openMapModal = (record: MapRecord) => {
    setSelectedMapRecord(record);
    setShowMapModal(true);
  };

  const openInGoogleMaps = (lat: number, lng: number) => {
    const url = `https://www.google.com/maps?q=${lat},${lng}`;
    window.open(url, "_blank");
  };

  const handleFinishShift = async () => {
    setMsg("");
    await loadOperationalStatus();
    await refreshPendingCount();
    setShowFinishSummaryModal(true);
  };

  const showSingleOpenEntryMessage = canOUT && !!openEntryRecord;
  const inspectionBlocksExit = Boolean(
    inspectionStatus?.in_shift &&
      inspectionStatus.requires_inspection &&
      (!inspectionStatus.latest_inspection || inspectionStatus.overdue)
  );
  const elapsedSeconds = openEntryRecord?.hora
    ? Math.max(
        0,
        Math.floor(
          (now.getTime() - new Date(openEntryRecord.hora).getTime()) / 1000
        )
      )
    : shiftSummary?.elapsed_seconds || 0;

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col p-6 font-sans max-w-md mx-auto relative">
      <CameraPunchModal
        open={showCameraModal}
        tipo={pendingTipo}
        servicio={pendingServicio}
        shift={pendingTurno}
        initialLat={currentLat}
        initialLng={currentLng}
        onClose={() => {
          setShowCameraModal(false);

          if (pendingTipo === "OUT") {
            setPendingSignatureBlob(null);
            setSignatureConfirmed(false);
            setSignatureHasInk(false);
            setSignatureError("");
            setShowSignatureModal(true);
          }
        }}
        onConfirm={confirmPunchWithPhoto}
      />

      {showFinishSummaryModal && (
        <div
          className="fixed inset-0 bg-slate-900/55 flex items-center justify-center px-5 py-5 overflow-y-auto"
          style={{ zIndex: 9999 }}
        >
          <div className="relative isolate w-full max-w-sm bg-white rounded-3xl shadow-2xl border border-slate-100 p-6 max-h-[88vh] overflow-y-auto my-auto">
            <div className="w-14 h-14 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-2xl font-black mx-auto">
              !
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center mt-4">
              Resumen antes de finalizar
            </h3>
            <p className="text-sm text-slate-600 text-center mt-2">
              Revisa que la información del turno esté completa.
            </p>

            <div className="mt-5 rounded-2xl bg-slate-50 border border-slate-100 p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Entrada
                </span>
                <strong className="text-sm text-slate-900">
                  {openEntryRecord?.hora
                    ? formatDateTime(openEntryRecord.hora).time
                    : "Sin registro"}
                </strong>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Tiempo en servicio
                </span>
                <strong className="text-sm text-slate-900">
                  {formatElapsedTime(elapsedSeconds)}
                </strong>
              </div>

              <div className="flex items-start justify-between gap-3">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Servicio
                </span>
                <strong className="text-sm text-slate-900 text-right">
                  {currentOpenService || "Sin servicio"}
                </strong>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Jornada
                </span>
                <strong className="text-sm text-slate-900">
                  {currentOpenShift || "-"}
                </strong>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Novedades del turno
                </span>
                <strong className="text-sm text-slate-900">
                  {currentTurnNovelties.length}
                </strong>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Sincronización
                </span>
                <strong className={pendingCount > 0 ? "text-sm text-amber-700" : "text-sm text-emerald-700"}>
                  {pendingCount > 0 ? `${pendingCount} pendiente(s)` : "Al día"}
                </strong>
              </div>
            </div>

            {inspectionStatus?.requires_inspection ? (
              <div
                className={cn(
                  "mt-4 rounded-2xl border p-4",
                  inspectionBlocksExit
                    ? "bg-red-50 border-red-200 text-red-800"
                    : "bg-emerald-50 border-emerald-200 text-emerald-800"
                )}
              >
                <div className="text-xs font-extrabold">
                  {inspectionBlocksExit
                    ? "Inspección de unidad pendiente"
                    : "Inspección de unidad verificada"}
                </div>
                <div className="text-[11px] mt-1 leading-relaxed">
                  {inspectionStatus.message}
                </div>
              </div>
            ) : (
              <div className="mt-4 rounded-2xl bg-slate-50 border border-slate-200 p-4 text-xs text-slate-600">
                No hay unidad asignada ni una inspección manual activa en este turno.
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 mt-5">
              {inspectionBlocksExit && (
                <button
                  type="button"
                  onClick={() => {
                    setShowFinishSummaryModal(false);
                    onOpenInspection?.();
                  }}
                  className="w-full py-3 rounded-2xl bg-red-600 text-white font-bold text-sm"
                >
                  IR A INSPECCIÓN DE UNIDAD
                </button>
              )}

              {!inspectionBlocksExit && (
                <button
                  type="button"
                  onClick={() => {
                    if (currentTurnNovelties.length === 0) {
                      setShowFinishSummaryModal(false);
                      setOpenExitAfterTurnNovelty(true);
                      setPendingFlowTipo(null);
                      setIsMandatoryNovedad(false);
                      void openNovedadModal(false);
                      return;
                    }

                    void openExitClosure();
                  }}
                  className="w-full py-3 rounded-2xl bg-slate-900 text-white font-bold text-sm"
                >
                  {currentTurnNovelties.length === 0
                    ? "REGISTRAR NOVEDAD DEL TURNO"
                    : "CONTINUAR AL CIERRE"}
                </button>
              )}

              <button
                type="button"
                onClick={() => setShowFinishSummaryModal(false)}
                className="w-full py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm"
              >
                CANCELAR
              </button>
            </div>
          </div>
        </div>
      )}

      {showNovedadModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-[2px] flex items-center justify-center px-4 py-4 overflow-y-auto">
          <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl border border-slate-100 max-h-[94vh] overflow-y-auto my-auto">
            <div className="p-5 border-b border-slate-100">
              <h3 className="text-xl font-extrabold text-slate-900 text-center">
                {getTipoNovedadActual() === "entrada"
                  ? "Registrar entrada"
                  : getTipoNovedadActual() === "salida"
                    ? "Registrar novedad de salida"
                    : "Registrar novedad durante el turno"}
              </h3>
              <p className="text-sm text-slate-600 text-center mt-2 leading-relaxed">
                {getTipoNovedadActual() === "entrada"
                  ? "Completa la novedad, agrega evidencia y toma la foto obligatoria de entrada sin salir de esta ventana."
                  : getTipoNovedadActual() === "salida"
                    ? "Describe la novedad de cierre antes de finalizar tu turno."
                    : "Describe lo ocurrido durante el turno y agrega evidencia fotográfica si aplica."}
              </p>
            </div>

            <div className="p-5 space-y-5">
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Servicio
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {currentOpenService || selectedService || "Sin servicio"}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Jornada
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {currentOpenShift || selectedShift}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Ubicación
                  </div>
                  <div className="text-xs font-bold text-slate-900 mt-1">
                    {novedadLat != null && novedadLng != null
                      ? `${novedadLat.toFixed(6)}, ${novedadLng.toFixed(6)}`
                      : "Obteniendo GPS..."}
                  </div>
                </div>
              </div>

              {novedadError && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700">
                  {novedadError}
                </div>
              )}

              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">
                  {getTipoNovedadActual() === "entrada"
                    ? "Novedad de entrada"
                    : getTipoNovedadActual() === "salida"
                      ? "Novedad de salida"
                      : "Novedad"}
                </label>
                <textarea
                  value={novedadText}
                  onChange={(e) => setNovedadText(e.target.value)}
                  placeholder="Ej. Se realizó recorrido en área principal, sin novedad..."
                  rows={4}
                  maxLength={800}
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 text-slate-900 px-4 py-3 text-sm font-semibold outline-none resize-none focus:border-cyan-400"
                />
                <div className="text-[10px] text-slate-400 text-right mt-1">
                  {novedadText.length}/800
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-3 mb-2">
                  <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                    Evidencia de la novedad
                  </label>
                  <span className="text-[10px] font-extrabold text-slate-500">
                    {novedadPhotos.length}/6 fotos
                  </span>
                </div>

                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => void addNovedadPhotos(e.target.files)}
                />

                <input
                  ref={galleryInputRef}
                  type="file"
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => void addNovedadPhotos(e.target.files)}
                />

                <div
                  className={cn(
                    "gap-3",
                    isMandatoryNovedad
                      ? "grid grid-cols-1"
                      : "grid grid-cols-2"
                  )}
                >
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    disabled={novedadPhotoProcessing || novedadLoading}
                    className={cn(
                      "py-3 rounded-2xl font-bold text-xs",
                      novedadPhotoProcessing || novedadLoading
                        ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                        : "bg-[#0dcaf2] text-white"
                    )}
                  >
                    {novedadPhotoProcessing
                      ? novedadPhotoProgress.total > 0
                        ? `PROCESANDO ${novedadPhotoProgress.processed}/${novedadPhotoProgress.total}`
                        : "PROCESANDO..."
                      : "TOMAR FOTO DE EVIDENCIA"}
                  </button>

                  {!isMandatoryNovedad && (
                    <button
                      type="button"
                      onClick={() => galleryInputRef.current?.click()}
                      disabled={novedadPhotoProcessing || novedadLoading}
                      className={cn(
                        "py-3 rounded-2xl font-bold text-xs",
                        novedadPhotoProcessing || novedadLoading
                          ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                          : "bg-slate-900 text-white"
                      )}
                    >
                      GALERÍA
                    </button>
                  )}
                </div>

                <p className="text-[11px] text-slate-400 mt-2 leading-relaxed">
                  Puedes agregar hasta 6 fotos. La app agrega servicio, jornada, ubicación y hora, y optimiza cada imagen automáticamente para ahorrar datos móviles.
                </p>

                {novedadPhotos.length > 0 && (
                  <div className="grid grid-cols-3 gap-2 mt-3">
                    {novedadPhotos.map((file, index) => (
                      <div
                        key={`${file.name}-${index}`}
                        className="relative rounded-2xl overflow-hidden border border-slate-200 bg-slate-100 aspect-square"
                      >
                        <img
                          src={novedadPhotoPreviews[index]}
                          alt={`Evidencia ${index + 1}`}
                          className="w-full h-full object-cover"
                        />

                        <button
                          type="button"
                          onClick={() => removeNovedadPhoto(index)}
                          className="absolute top-1 right-1 w-6 h-6 rounded-full bg-slate-900/80 text-white text-xs font-bold"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {getTipoNovedadActual() === "entrada" && (
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="flex items-start justify-between gap-3 mb-3">
                    <div>
                      <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                        Foto obligatoria de entrada
                      </div>
                      <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                        Debe verse claramente tu rostro. La cámara se abre directamente y después regresarás a esta misma ventana.
                      </p>
                    </div>
                    {pendingPunchPhoto && (
                      <span className="shrink-0 rounded-full bg-emerald-100 text-emerald-700 px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wide">
                        Capturada
                      </span>
                    )}
                  </div>

                  {pendingPunchPhoto && pendingPunchPhotoPreviewUrl ? (
                    <div>
                      <div className="rounded-2xl overflow-hidden border border-emerald-200 bg-slate-100">
                        <img
                          src={pendingPunchPhotoPreviewUrl}
                          alt="Foto obligatoria de entrada"
                          className="w-full max-h-72 object-cover"
                        />
                      </div>

                      <div className="mt-2 text-[11px] font-bold text-emerald-700">
                        ✓ Foto de entrada lista para registrarse
                      </div>

                      <button
                        type="button"
                        onClick={() => setPendingPunchPhoto(null)}
                        disabled={novedadLoading}
                        className="w-full mt-3 py-3 rounded-2xl border border-slate-300 bg-white text-slate-700 font-bold text-xs"
                      >
                        VOLVER A TOMAR FOTO
                      </button>
                    </div>
                  ) : (
                    <CameraPunchModal
                      open={true}
                      embedded
                      autoConfirmOnCapture
                      tipo="IN"
                      servicio={resolvedAssignedService || "Sin servicio"}
                      shift={resolvedAssignedShift || String(selectedShift)}
                      initialLat={novedadLat}
                      initialLng={novedadLng}
                      captureButtonLabel="TOMAR FOTO DE ENTRADA"
                      onClose={() => setPendingPunchPhoto(null)}
                      onConfirm={async (payload) => {
                        setPendingPunchPhoto(payload);
                        if (payload.lat != null) setCurrentLat(payload.lat);
                        if (payload.lng != null) setCurrentLng(payload.lng);
                      }}
                    />
                  )}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 pt-1 sticky bottom-0 bg-white pb-1">
                <button
                  type="button"
                  onClick={closeNovedadModal}
                  disabled={novedadLoading || novedadPhotoProcessing}
                  className={cn(
                    "py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm",
                    (novedadLoading || novedadPhotoProcessing) &&
                      "opacity-60 cursor-not-allowed"
                  )}
                >
                  CANCELAR
                </button>

                <button
                  type="button"
                  onClick={submitNovedad}
                  disabled={
                    novedadLoading ||
                    novedadPhotoProcessing ||
                    !novedadText.trim() ||
                    (getTipoNovedadActual() === "entrada" && !pendingPunchPhoto)
                  }
                  className={cn(
                    "py-3 rounded-2xl font-bold text-sm",
                    novedadLoading ||
                    novedadPhotoProcessing ||
                    !novedadText.trim() ||
                    (getTipoNovedadActual() === "entrada" && !pendingPunchPhoto)
                      ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                      : "bg-slate-900 text-white"
                  )}
                >
                  {novedadLoading
                    ? "PREPARANDO..."
                    : novedadPhotoProcessing
                      ? "PROCESANDO..."
                      : getTipoNovedadActual() === "entrada"
                        ? "REVISAR ENTRADA"
                        : "GUARDAR"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showExitClosureModal && pendingTipo === "OUT" && (
        <div
          className="fixed inset-0 bg-slate-900/55 flex items-center justify-center px-4 py-4 overflow-y-auto"
          style={{ zIndex: 10010 }}
        >
          <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl border border-slate-100 max-h-[94vh] overflow-y-auto my-auto">
            <div className="p-5 border-b border-slate-100">
              <div className="w-14 h-14 rounded-2xl bg-cyan-50 text-cyan-700 flex items-center justify-center text-2xl font-black mx-auto mb-4">
                ✓
              </div>

              <h3 className="text-xl font-extrabold text-slate-900 text-center">
                Registrar salida
              </h3>

              <p className="text-sm text-slate-600 text-center mt-2 leading-relaxed">
                Completa la novedad de salida, evidencia, fotografía obligatoria y firma sin salir de esta ventana.
              </p>
            </div>

            <div className="p-5 space-y-5">
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 grid grid-cols-2 gap-3">
                <div className="col-span-2">
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Servicio
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {currentOpenService || pendingServicio || "Sin servicio"}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Jornada
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {currentOpenShift || pendingTurno || "-"}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Ubicación
                  </div>
                  <div className="text-xs font-bold text-slate-900 mt-1">
                    {novedadLat != null && novedadLng != null
                      ? `${novedadLat.toFixed(6)}, ${novedadLng.toFixed(6)}`
                      : "Obteniendo GPS..."}
                  </div>
                </div>
              </div>

              {novedadError && (
                <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700">
                  {novedadError}
                </div>
              )}

              <div>
                <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">
                  Novedad de salida
                </label>
                <textarea
                  value={novedadText}
                  onChange={(e) => {
                    setNovedadText(e.target.value);
                    if (novedadError) setNovedadError("");
                  }}
                  placeholder="Ej. Se entrega el servicio sin novedades pendientes..."
                  rows={4}
                  maxLength={800}
                  className="w-full rounded-2xl border border-slate-200 bg-slate-50 text-slate-900 px-4 py-3 text-sm font-semibold outline-none resize-none focus:border-cyan-400"
                />
                <div className="text-[10px] text-slate-400 text-right mt-1">
                  {novedadText.length}/800
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-3 mb-2">
                  <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                    Evidencia de salida
                  </label>
                  <span className="text-[10px] font-extrabold text-slate-500">
                    {novedadPhotos.length}/6 fotos
                  </span>
                </div>

                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => void addNovedadPhotos(e.target.files)}
                />

                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  disabled={novedadPhotoProcessing || loading}
                  className={cn(
                    "w-full py-3 rounded-2xl font-bold text-xs",
                    novedadPhotoProcessing || loading
                      ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                      : "bg-[#0dcaf2] text-white"
                  )}
                >
                  {novedadPhotoProcessing
                    ? novedadPhotoProgress.total > 0
                      ? `PROCESANDO ${novedadPhotoProgress.processed}/${novedadPhotoProgress.total}`
                      : "PROCESANDO..."
                    : "TOMAR FOTO DE EVIDENCIA"}
                </button>

                <p className="text-[11px] text-slate-400 mt-2 leading-relaxed">
                  Puedes agregar hasta 6 fotos. La app agrega servicio, jornada, ubicación y hora, y optimiza cada imagen automáticamente para ahorrar datos móviles.
                </p>

                {novedadPhotos.length > 0 && (
                  <div className="grid grid-cols-3 gap-2 mt-3">
                    {novedadPhotos.map((file, index) => (
                      <div
                        key={`salida-${file.name}-${index}`}
                        className="relative rounded-2xl overflow-hidden border border-slate-200 bg-slate-100 aspect-square"
                      >
                        <img
                          src={novedadPhotoPreviews[index]}
                          alt={`Evidencia de salida ${index + 1}`}
                          className="w-full h-full object-cover"
                        />

                        <button
                          type="button"
                          onClick={() => removeNovedadPhoto(index)}
                          className="absolute top-1 right-1 w-6 h-6 rounded-full bg-slate-900/80 text-white text-xs font-bold"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-slate-200 bg-white p-4">
                <div className="flex items-start justify-between gap-3 mb-3">
                  <div>
                    <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                      Foto obligatoria de salida
                    </div>
                    <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                      Debe verse claramente tu rostro. La cámara se abre directamente y después regresarás a esta misma ventana.
                    </p>
                  </div>

                  {pendingPunchPhoto && (
                    <span className="shrink-0 rounded-full bg-emerald-100 text-emerald-700 px-2.5 py-1 text-[9px] font-extrabold uppercase tracking-wide">
                      Capturada
                    </span>
                  )}
                </div>

                {pendingPunchPhoto && pendingPunchPhotoPreviewUrl ? (
                  <div>
                    <div className="rounded-2xl overflow-hidden border border-emerald-200 bg-slate-100">
                      <img
                        src={pendingPunchPhotoPreviewUrl}
                        alt="Foto obligatoria de salida"
                        className="w-full max-h-72 object-cover"
                      />
                    </div>

                    <div className="mt-2 text-[11px] font-bold text-emerald-700">
                      ✓ Foto de salida lista para registrarse
                    </div>

                    <button
                      type="button"
                      onClick={() => setPendingPunchPhoto(null)}
                      disabled={loading}
                      className="w-full mt-3 py-3 rounded-2xl border border-slate-300 bg-white text-slate-700 font-bold text-xs"
                    >
                      VOLVER A TOMAR FOTO
                    </button>
                  </div>
                ) : (
                  <CameraPunchModal
                    open={true}
                    embedded
                    autoConfirmOnCapture
                    tipo="OUT"
                    servicio={currentOpenService || pendingServicio || "Sin servicio"}
                    shift={String(currentOpenShift || pendingTurno)}
                    initialLat={novedadLat}
                    initialLng={novedadLng}
                    captureButtonLabel="TOMAR FOTO DE SALIDA"
                    onClose={() => setPendingPunchPhoto(null)}
                    onConfirm={async (payload) => {
                      setPendingPunchPhoto(payload);
                      if (payload.lat != null) {
                        setCurrentLat(payload.lat);
                        setNovedadLat(payload.lat);
                      }
                      if (payload.lng != null) {
                        setCurrentLng(payload.lng);
                        setNovedadLng(payload.lng);
                      }
                    }}
                  />
                )}
              </div>

              <div className="rounded-2xl border border-slate-200 bg-white p-4">
                <div className="flex items-center justify-between gap-3 mb-2">
                  <label className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Firma del guardia
                  </label>
                  <span
                    className={cn(
                      "text-[10px] font-extrabold",
                      pendingSignatureBlob || signatureHasInk
                        ? "text-emerald-600"
                        : "text-slate-400"
                    )}
                  >
                    {pendingSignatureBlob || signatureHasInk
                      ? "FIRMA CAPTURADA"
                      : "PENDIENTE"}
                  </span>
                </div>

                {signatureError && (
                  <div className="mb-3 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700">
                    {signatureError}
                  </div>
                )}

                {pendingSignatureBlob && pendingSignaturePreviewUrl ? (
                  <div>
                    <div className="rounded-2xl border-2 border-dashed border-emerald-200 bg-white overflow-hidden p-2">
                      <img
                        src={pendingSignaturePreviewUrl}
                        alt="Firma capturada"
                        className="w-full h-44 object-contain bg-white"
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setPendingSignatureBlob(null);
                        setSignatureHasInk(false);
                        setSignatureConfirmed(false);
                        setSignatureError("");
                        window.setTimeout(() => clearSignaturePad(), 30);
                      }}
                      className="w-full mt-2 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-700 font-bold text-xs"
                    >
                      VOLVER A FIRMAR
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="relative rounded-2xl border-2 border-dashed border-slate-300 bg-white overflow-hidden">
                      <canvas
                        ref={signatureCanvasRef}
                        className="block w-full h-44 bg-white"
                        style={{ touchAction: "none" }}
                        onPointerDown={startSignatureStroke}
                        onPointerMove={moveSignatureStroke}
                        onPointerUp={endSignatureStroke}
                        onPointerCancel={endSignatureStroke}
                        onPointerLeave={(event) => {
                          if (signatureDrawingRef.current) {
                            endSignatureStroke(event);
                          }
                        }}
                        aria-label="Área para firma del guardia"
                      />

                      {!signatureHasInk && (
                        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                          <div className="text-center text-slate-300">
                            <div className="text-3xl">✍</div>
                            <div className="text-xs font-bold mt-1">
                              Firma aquí con tu dedo
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={clearSignaturePad}
                      className="w-full mt-2 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-700 font-bold text-xs"
                    >
                      LIMPIAR FIRMA
                    </button>
                  </>
                )}

                <label className="mt-4 flex items-start gap-3 rounded-2xl bg-slate-50 border border-slate-200 p-4 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={signatureConfirmed}
                    onChange={(event) => {
                      setSignatureConfirmed(event.target.checked);
                      setSignatureError("");
                    }}
                    className="mt-0.5 h-5 w-5 accent-slate-900"
                  />
                  <span className="text-xs font-semibold text-slate-700 leading-relaxed">
                    Confirmo que la información registrada durante mi turno es correcta y autorizo el cierre de la jornada.
                  </span>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1 sticky bottom-0 bg-white pb-1">
                <button
                  type="button"
                  onClick={closeExitClosureToSummary}
                  disabled={loading || novedadPhotoProcessing}
                  className={cn(
                    "py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm",
                    (loading || novedadPhotoProcessing) &&
                      "opacity-60 cursor-not-allowed"
                  )}
                >
                  REGRESAR
                </button>

                <button
                  type="button"
                  onClick={() => void prepareExitReview()}
                  disabled={
                    loading ||
                    novedadPhotoProcessing ||
                    !novedadText.trim() ||
                    !pendingPunchPhoto ||
                    (!pendingSignatureBlob && !signatureHasInk) ||
                    !signatureConfirmed
                  }
                  className={cn(
                    "py-3 rounded-2xl font-bold text-sm",
                    loading ||
                    novedadPhotoProcessing ||
                    !novedadText.trim() ||
                    !pendingPunchPhoto ||
                    (!pendingSignatureBlob && !signatureHasInk) ||
                    !signatureConfirmed
                      ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                      : "bg-slate-900 text-white"
                  )}
                >
                  {loading ? "PREPARANDO..." : "REVISAR SALIDA"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showConfirmModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-[2px] flex items-center justify-center px-5 py-4 overflow-y-auto">
          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl p-6 border border-slate-100 max-h-[92vh] overflow-y-auto my-auto">
            <div className="w-14 h-14 rounded-2xl bg-blue-100 text-blue-700 flex items-center justify-center text-xl font-bold mx-auto mb-4">
              ✓
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center">
              {pendingTipo === "IN"
                ? "Confirmar entrada"
                : "Confirmar cierre de turno"}
            </h3>

            <p className="text-sm text-slate-600 text-center mt-2 leading-relaxed">
              {pendingTipo === "IN"
                ? "Revisa los datos antes de registrar definitivamente tu entrada."
                : "Revisa por última vez la novedad, evidencia, foto de salida y firma antes de finalizar el turno."}
            </p>

            {pendingTipo === "OUT" && (novedadError || signatureError) && (
              <div className="mt-4 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700">
                {novedadError || signatureError}
              </div>
            )}

            <div className="mt-5 bg-slate-50 rounded-2xl border border-slate-100 p-4 space-y-3">
              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Movimiento
                </div>
                <div className="text-sm font-bold text-slate-900 mt-1">
                  {pendingTipo === "IN" ? "Registrar entrada" : "Registrar salida"}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Jornada
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {pendingTurno}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Servicio
                  </div>
                  <div className="text-xs font-bold text-slate-900 mt-1 leading-relaxed">
                    {pendingServicio}
                  </div>
                </div>
              </div>

              <div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  {pendingTipo === "IN"
                    ? "Novedad de entrada"
                    : "Novedad de salida"}
                </div>
                <div className="text-sm font-semibold text-slate-700 mt-1 whitespace-pre-wrap">
                  {pendingNovedades || "Sin novedades"}
                </div>
              </div>

              {pendingNovedadPhotoPreviews.length > 0 && (
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Evidencias ({pendingNovedadPhotoPreviews.length})
                  </div>

                  <div className="grid grid-cols-3 gap-2 mt-2">
                    {pendingNovedadPhotoPreviews.map(
                      (previewUrl, index) => (
                        <div
                          key={`${previewUrl}-${index}`}
                          className="aspect-square rounded-xl overflow-hidden border border-slate-200 bg-white"
                        >
                          <img
                            src={previewUrl}
                            alt={`Evidencia de novedad ${index + 1}`}
                            className="w-full h-full object-cover"
                          />
                        </div>
                      )
                    )}
                  </div>
                </div>
              )}

              {pendingTipo === "IN" &&
                pendingPunchPhoto &&
                pendingPunchPhotoPreviewUrl && (
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Foto obligatoria de entrada
                    </div>
                    <div className="mt-2 rounded-xl overflow-hidden border border-emerald-200 bg-white">
                      <img
                        src={pendingPunchPhotoPreviewUrl}
                        alt="Foto de entrada"
                        className="w-full max-h-52 object-cover"
                      />
                    </div>
                  </div>
                )}

              {pendingTipo === "OUT" &&
                pendingPunchPhoto &&
                pendingPunchPhotoPreviewUrl && (
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Foto obligatoria de salida
                    </div>
                    <div className="mt-2 rounded-xl overflow-hidden border border-emerald-200 bg-white">
                      <img
                        src={pendingPunchPhotoPreviewUrl}
                        alt="Foto de salida"
                        className="w-full max-h-52 object-cover"
                      />
                    </div>
                  </div>
                )}

              {pendingTipo === "OUT" &&
                pendingSignatureBlob &&
                pendingSignaturePreviewUrl && (
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Firma de cierre
                    </div>
                    <div className="mt-2 rounded-xl overflow-hidden border border-emerald-200 bg-white p-2">
                      <img
                        src={pendingSignaturePreviewUrl}
                        alt="Firma de cierre"
                        className="w-full h-28 object-contain bg-white"
                      />
                    </div>
                  </div>
                )}

              {currentLat != null && currentLng != null && (
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Ubicación
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {currentLat.toFixed(6)}, {currentLng.toFixed(6)}
                  </div>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 mt-5">
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  if (pendingTipo === "IN") {
                    setShowConfirmModal(false);
                    setPendingFlowTipo("IN");
                    setShowNovedadModal(true);
                    return;
                  }

                  setShowConfirmModal(false);

                  if (pendingTipo === "OUT") {
                    setNovedadError("");
                    setSignatureError("");
                    setShowExitClosureModal(true);
                    return;
                  }

                  setPendingTipo(null);
                  setPendingNovedades("");
                  setPendingNovedadPhotos([]);
                  setPendingSignatureBlob(null);
                  setSignatureConfirmed(false);
                  setSignatureHasInk(false);
                  setSignatureError("");
                }}
                className={cn(
                  "py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm",
                  loading && "opacity-60 cursor-not-allowed"
                )}
              >
                REGRESAR
              </button>

              <button
                type="button"
                onClick={() => {
                  if (pendingTipo === "IN") {
                    void proceedToCamera();
                    return;
                  }

                  void finalizeExitRegistration();
                }}
                disabled={
                  loading ||
                  (pendingTipo === "IN" && !pendingPunchPhoto) ||
                  (pendingTipo === "OUT" &&
                    (!pendingPunchPhoto || !pendingSignatureBlob))
                }
                className={cn(
                  "py-3 rounded-2xl font-bold text-sm",
                  loading ||
                  (pendingTipo === "IN" && !pendingPunchPhoto) ||
                  (pendingTipo === "OUT" &&
                    (!pendingPunchPhoto || !pendingSignatureBlob))
                    ? "bg-slate-200 text-slate-400 cursor-not-allowed"
                    : "bg-slate-900 text-white"
                )}
              >
                {loading
                  ? pendingTipo === "OUT"
                    ? "FINALIZANDO..."
                    : "REGISTRANDO..."
                  : pendingTipo === "IN"
                    ? "REGISTRAR ENTRADA"
                    : "FINALIZAR TURNO"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showSignatureModal && pendingTipo === "OUT" && (
        <div
          className="fixed inset-0 bg-slate-900/55 flex items-center justify-center px-5 py-5 overflow-y-auto"
          style={{ zIndex: 10020 }}
        >
          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl border border-slate-100 p-6 max-h-[92vh] overflow-y-auto my-auto">
            <div className="w-14 h-14 rounded-2xl bg-cyan-50 text-cyan-700 flex items-center justify-center text-2xl font-black mx-auto mb-4">
              ✍
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center">
              Firma de cierre de turno
            </h3>

            <p className="text-sm text-slate-600 text-center mt-2 leading-relaxed">
              Firma con tu dedo para confirmar el cierre de la jornada. La firma quedará asociada a la bitácora del turno.
            </p>

            <div className="mt-5 grid grid-cols-2 gap-2">
              <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Servicio
                </div>
                <div className="text-xs font-extrabold text-slate-900 mt-1">
                  {pendingServicio || currentOpenService || "Sin servicio"}
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 border border-slate-100 p-3">
                <div className="text-[9px] font-bold uppercase tracking-widest text-slate-400">
                  Jornada
                </div>
                <div className="text-xs font-extrabold text-slate-900 mt-1">
                  {pendingTurno || currentOpenShift || "-"}
                </div>
              </div>
            </div>

            {signatureError && (
              <div className="mt-4 rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700">
                {signatureError}
              </div>
            )}

            <div className="mt-4">
              <div className="flex items-center justify-between gap-3 mb-2">
                <label className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                  Firma del guardia
                </label>
                <span className={cn(
                  "text-[10px] font-extrabold",
                  signatureHasInk ? "text-emerald-600" : "text-slate-400"
                )}>
                  {signatureHasInk ? "FIRMA CAPTURADA" : "PENDIENTE"}
                </span>
              </div>

              <div className="relative rounded-2xl border-2 border-dashed border-slate-300 bg-white overflow-hidden">
                <canvas
                  ref={signatureCanvasRef}
                  className="block w-full h-44 bg-white"
                  style={{ touchAction: "none" }}
                  onPointerDown={startSignatureStroke}
                  onPointerMove={moveSignatureStroke}
                  onPointerUp={endSignatureStroke}
                  onPointerCancel={endSignatureStroke}
                  onPointerLeave={(event) => {
                    if (signatureDrawingRef.current) {
                      endSignatureStroke(event);
                    }
                  }}
                  aria-label="Área para firma del guardia"
                />

                {!signatureHasInk && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="text-center text-slate-300">
                      <div className="text-3xl">✍</div>
                      <div className="text-xs font-bold mt-1">Firma aquí con tu dedo</div>
                    </div>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={clearSignaturePad}
                className="w-full mt-2 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-700 font-bold text-xs"
              >
                LIMPIAR FIRMA
              </button>
            </div>

            <label className="mt-4 flex items-start gap-3 rounded-2xl bg-slate-50 border border-slate-200 p-4 cursor-pointer">
              <input
                type="checkbox"
                checked={signatureConfirmed}
                onChange={(event) => {
                  setSignatureConfirmed(event.target.checked);
                  setSignatureError("");
                }}
                className="mt-0.5 h-4 w-4 accent-slate-900"
              />
              <span className="text-xs font-semibold text-slate-700 leading-relaxed">
                Confirmo que la información registrada durante mi turno es correcta y autorizo el cierre de la jornada.
              </span>
            </label>

            <div className="grid grid-cols-2 gap-3 mt-5">
              <button
                type="button"
                onClick={() => {
                  setShowSignatureModal(false);
                  clearSignaturePad();
                  setSignatureConfirmed(false);
                  setShowConfirmModal(true);
                }}
                className="py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm"
              >
                REGRESAR
              </button>

              <button
                type="button"
                onClick={() => void confirmSignatureAndOpenCamera()}
                disabled={!signatureHasInk || !signatureConfirmed}
                className={cn(
                  "py-3 rounded-2xl font-bold text-sm transition",
                  signatureHasInk && signatureConfirmed
                    ? "bg-slate-900 text-white active:scale-[0.99]"
                    : "bg-slate-100 text-slate-400 cursor-not-allowed"
                )}
              >
                CONTINUAR A FOTO
              </button>
            </div>
          </div>
        </div>
      )}

      {showMapModal && selectedMapRecord && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-[2px] flex items-center justify-center px-4">
          <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl border border-slate-100 overflow-hidden">
            <div className="p-5 border-b border-slate-100">
              <h3 className="text-xl font-extrabold text-slate-900 text-center">
                Ubicación del registro
              </h3>
              <p className="text-sm text-slate-600 text-center mt-2">
                {selectedMapRecord.tipo === "IN" ? "Entrada" : "Salida"} • {selectedMapRecord.fechaTexto} • {selectedMapRecord.horaTexto}
              </p>
            </div>

            <div className="p-4">
              <div className="rounded-2xl overflow-hidden border border-slate-200 bg-slate-100">
                <iframe
                  title="Mapa de ubicación"
                  src={buildOsmEmbedUrl(selectedMapRecord.lat, selectedMapRecord.lng)}
                  className="w-fullborder-0"
                  loading="lazy"
                />
              </div>

              <div className="mt-4 rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-2">
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Servicio
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1">
                    {selectedMapRecord.servicio}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                    Coordenadas
                  </div>
                  <div className="text-sm font-bold text-slate-900 mt-1 break-all">
                    {selectedMapRecord.lat.toFixed(6)}, {selectedMapRecord.lng.toFixed(6)}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 mt-4">
                <button
                  onClick={() => openInGoogleMaps(selectedMapRecord.lat, selectedMapRecord.lng)}
                  className="py-3 rounded-2xl bg-[#0dcaf2] text-white font-bold text-sm"
                >
                  ABRIR EN GOOGLE MAPS
                </button>

                <button
                  onClick={() => {
                    setShowMapModal(false);
                    setSelectedMapRecord(null);
                  }}
                  className="py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm"
                >
                  CERRAR
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showWarningModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-[2px] flex items-center justify-center px-6">

          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl p-6 border border-slate-100">

            <div className="w-14 h-14 rounded-2xl bg-red-100 text-red-700 flex items-center justify-center text-2xl font-bold mx-auto mb-4">
              ⚠
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center">
              {warningTitle}
            </h3>

            <p className="text-sm text-slate-600 text-center mt-2">
              {warningText}
            </p>

            <button
              onClick={async () => {

                // Cerrar advertencia
                setShowWarningModal(false);

                // Esperar un instante para evitar conflicto entre modales
                setTimeout(() => {
                  openNovedadModal(true);
                }, 250);

              }}
              className="w-full mt-5 py-3 rounded-2xl bg-slate-900 text-white font-bold text-sm"
            >
              ENTENDIDO
            </button>

          </div>

        </div>
      )}

      {showTrackingPermissionModal && (
        <div
          className="fixed inset-0 bg-slate-900/60 backdrop-blur-[2px] flex items-center justify-center px-5 py-5 overflow-y-auto"
          style={{ zIndex: 13000 }}
        >
          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl p-6 border border-slate-100 my-auto">
            <div className="w-14 h-14 rounded-2xl bg-cyan-100 text-cyan-700 flex items-center justify-center text-2xl font-black mx-auto mb-4">
              ◎
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center">
              Falta un último paso
            </h3>

            <p className="text-sm text-slate-600 text-center mt-2 leading-relaxed">
              Para que JLBS pueda mantener el monitoreo GPS durante toda tu
              jornada, incluso si cierras la app o bloqueas el teléfono,
              configura la ubicación en <strong>Permitir todo el tiempo</strong>
              {" "}y deja activa <strong>Ubicación precisa</strong>.
            </p>

            <div className="mt-4 rounded-2xl border border-cyan-100 bg-cyan-50 p-4 text-xs text-cyan-900 leading-relaxed">
              <div className="font-extrabold mb-2">
                En la pantalla que se abrirá:
              </div>
              <div>1. Pulsa <strong>Permisos</strong>.</div>
              <div>2. Pulsa <strong>Ubicación</strong>.</div>
              <div>3. Selecciona <strong>Permitir todo el tiempo</strong>.</div>
              <div>4. Verifica que <strong>Ubicación precisa</strong> esté activa.</div>
            </div>

            <div className="mt-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600 leading-relaxed">
              Cuando regreses a JLBS, comprobaremos el permiso
              <strong> automáticamente</strong> y continuaremos con tu entrada.
            </div>

            {trackingPermissionError && (
              <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-800">
                {trackingPermissionError}
              </div>
            )}

            <button
              type="button"
              disabled={trackingPermissionChecking}
              onClick={() => void openTrackingPermissionSettings()}
              className="w-full mt-5 py-3 rounded-2xl bg-slate-900 text-white font-bold text-sm disabled:opacity-60"
            >
              {trackingPermissionChecking
                ? "COMPROBANDO..."
                : "ABRIR CONFIGURACIÓN"}
            </button>

            <p className="text-[10px] text-slate-400 text-center mt-4 leading-relaxed">
              Esta configuración normalmente se realiza una sola vez en este
              teléfono. El permiso queda guardado para las siguientes jornadas;
              al finalizar el turno, JLBS detiene el monitoreo sin eliminarlo.
            </p>
          </div>
        </div>
      )}

      {uploadProgress.active && (
        <div
          className="fixed inset-0 bg-slate-900/55 backdrop-blur-[2px] flex items-center justify-center px-6"
          style={{ zIndex: 12000 }}
        >
          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl p-6 border border-slate-100">
            <div className="w-14 h-14 rounded-2xl bg-cyan-100 text-cyan-700 flex items-center justify-center text-xl font-black mx-auto mb-4">
              ↑
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center">
              {uploadProgress.title}
            </h3>

            <p className="text-sm text-slate-600 text-center mt-2">
              {uploadProgress.detail}
            </p>

            <div className="mt-5 rounded-2xl bg-slate-50 border border-slate-200 p-4">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] font-extrabold uppercase tracking-widest text-slate-400">
                  {uploadProgress.step}
                </span>
                <strong className="text-sm text-slate-900">
                  {Math.round(uploadProgress.percent)}%
                </strong>
              </div>

              <div className="mt-3 h-3 rounded-full bg-slate-200 overflow-hidden">
                <div
                  className="h-full rounded-full bg-[#0dcaf2] transition-[width] duration-150"
                  style={{
                    width: `${Math.max(
                      2,
                      Math.min(100, uploadProgress.percent)
                    )}%`,
                  }}
                />
              </div>

              {uploadProgress.totalBytes > 0 && (
                <div className="mt-3 flex items-center justify-between gap-3 text-xs text-slate-500">
                  <span>Envío actual</span>
                  <span className="font-semibold text-slate-700">
                    {formatUploadBytes(uploadProgress.loadedBytes)} de{" "}
                    {formatUploadBytes(uploadProgress.totalBytes)}
                  </span>
                </div>
              )}
            </div>

            <div className="mt-4 rounded-2xl border border-cyan-100 bg-cyan-50 px-4 py-3 text-xs font-semibold text-cyan-800 text-center">
              Mantén abierta esta pantalla mientras termina el envío.
            </div>
          </div>
        </div>
      )}

      {showSuccessModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-[2px] flex items-center justify-center px-6">
          <div className="w-full max-w-sm bg-white rounded-3xl shadow-2xl p-6 border border-slate-100">
            <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center text-2xl font-bold mx-auto mb-4">
              ✓
            </div>

            <h3 className="text-xl font-extrabold text-slate-900 text-center">{successTitle}</h3>
            <p className="text-sm text-slate-600 text-center mt-2">{successText}</p>

            <button
                onClick={() => setShowSuccessModal(false)}
                className="w-full mt-5 py-3 rounded-2xl bg-slate-900 text-white font-bold text-sm"
              >
                ENTENDIDO
              </button>
                      </div>
        </div>
      )}

      <div className="flex items-center justify-between mb-6">
        <div>
          <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">
            Control de turno
          </p>
          <h2 className="text-2xl font-extrabold text-slate-900">
            Registro de turno
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            Turno:{" "}
            <span className="font-semibold text-slate-900">
              {resolvedAssignedShift || currentOpenShift || "Sin asignar"}
            </span>
          </p>
          <p className="text-xs text-[#0dcaf2] font-bold mt-2">
            Hora actual: {formatOnlyTime(now)}
          </p>
          <div
            className={cn(
              "inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-widest border mt-3",
              isOnline
                ? "bg-emerald-50 text-emerald-700 border-emerald-100"
                : "bg-red-50 text-red-700 border-red-100"
            )}
          >
            <span className={cn("w-2 h-2 rounded-full", isOnline ? "bg-emerald-500" : "bg-red-500")} />
            {isOnline ? "En línea" : "Sin conexión"}
            {pendingCount > 0 && ` • ${pendingCount} pendiente(s)`}
          </div>
        </div>

        <button
          onClick={onBack}
          className="bg-slate-900 text-white px-4 py-2 rounded-xl font-bold text-xs"
        >
          Volver
        </button>
      </div>

      <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 mb-4">
        <div>
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
            Estado
          </div>
          <div className="text-sm font-extrabold text-slate-900 mt-1">{statusLabel}</div>
        </div>
      </div>

      {shiftIsOpen && (
        <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 mb-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                Resumen del turno actual
              </div>
              <div className="text-base font-extrabold text-slate-900 mt-1">
                {currentOpenService || "Servicio no disponible"}
              </div>
            </div>
            <div className="rounded-xl bg-cyan-50 text-cyan-700 px-3 py-2 text-xs font-extrabold">
              {formatElapsedTime(elapsedSeconds)}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 mt-4">
            <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
              <div className="text-[9px] uppercase tracking-widest font-bold text-slate-400">Entrada</div>
              <div className="text-xs font-bold text-slate-900 mt-1">
                {openEntryRecord?.hora ? formatDateTime(openEntryRecord.hora).time : "-"}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
              <div className="text-[9px] uppercase tracking-widest font-bold text-slate-400">Novedades</div>
              <div className="text-xs font-bold text-slate-900 mt-1">{currentTurnNovelties.length}</div>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
              <div className="text-[9px] uppercase tracking-widest font-bold text-slate-400">Sincronización</div>
              <div className={cn("text-xs font-bold mt-1", pendingCount > 0 ? "text-amber-700" : "text-emerald-700")}>
                {pendingCount > 0 ? pendingCount : "OK"}
              </div>
            </div>
          </div>

          {shiftExitStatus && (
            <>
              <div className="grid grid-cols-2 gap-2 mt-2">
                <div className="rounded-xl bg-slate-50 border border-slate-100 p-3">
                  <div className="text-[9px] uppercase tracking-widest font-bold text-slate-400">
                    Salida estimada
                  </div>
                  <div className="text-xs font-bold text-slate-900 mt-1">
                    {formatShiftExitClock(shiftExitStatus.expectedExitAt)}
                  </div>
                </div>

                <div
                  className={cn(
                    "rounded-xl border p-3",
                    shiftExitStatus.isOverdue
                      ? "bg-red-50 border-red-200"
                      : "bg-cyan-50 border-cyan-100"
                  )}
                >
                  <div
                    className={cn(
                      "text-[9px] uppercase tracking-widest font-bold",
                      shiftExitStatus.isOverdue
                        ? "text-red-500"
                        : "text-cyan-600"
                    )}
                  >
                    {shiftExitStatus.isOverdue
                      ? "Salida pendiente"
                      : "Tiempo restante"}
                  </div>
                  <div
                    className={cn(
                      "text-xs font-extrabold mt-1",
                      shiftExitStatus.isOverdue
                        ? "text-red-800"
                        : "text-cyan-800"
                    )}
                  >
                    {formatShiftExitDuration(
                      shiftExitStatus.isOverdue
                        ? shiftExitStatus.overdueSeconds
                        : shiftExitStatus.remainingSeconds
                    )}
                  </div>
                </div>
              </div>

              {shiftExitStatus.isOverdue && (
                <div className="mt-3 rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-red-800">
                  <div className="text-xs font-extrabold">
                    Tu jornada ya superó la hora estimada de salida
                  </div>
                  <div className="text-[10px] mt-1 leading-relaxed">
                    Registra la novedad de salida y finaliza el turno para evitar que quede abierto.
                  </div>
                </div>
              )}
            </>
          )}

          {inspectionStatus?.requires_inspection && (
            <button
              type="button"
              onClick={() => onOpenInspection?.()}
              className={cn(
                "w-full mt-4 rounded-2xl border px-4 py-3 text-left",
                inspectionStatus.overdue || !inspectionStatus.latest_inspection
                  ? "bg-red-50 border-red-200 text-red-800"
                  : "bg-emerald-50 border-emerald-200 text-emerald-800"
              )}
            >
              <div className="text-xs font-extrabold">
                {inspectionStatus.overdue || !inspectionStatus.latest_inspection
                  ? "Inspección requerida"
                  : "Inspección al corriente"}
              </div>
              <div className="text-[10px] mt-1">{inspectionStatus.message}</div>
            </button>
          )}

          {operationalLoading && (
            <div className="text-[10px] text-slate-400 mt-3">Actualizando información...</div>
          )}
        </div>
      )}

      {lastMovementData && (
        <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 mb-4">
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
            Último movimiento
          </div>

          <div className="mt-3">
            <div className="text-sm font-extrabold text-slate-900">
              {lastMovementData.tipoTexto}
            </div>
            <div className="text-xs text-slate-500 mt-1">{lastMovementData.fecha}</div>
            <div className="text-sm font-semibold text-slate-800 mt-1">
              {lastMovementData.hora}
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <span className="text-[10px] font-bold uppercase tracking-widest text-slate-500 bg-slate-50 px-2 py-1 rounded-lg border border-slate-200">
                {lastMovementData.turno}
              </span>
              <span className="text-[10px] font-bold uppercase tracking-widest text-slate-500 bg-slate-50 px-2 py-1 rounded-lg border border-slate-200">
                {lastMovementData.servicio}
              </span>

              {itHasMap(lastItem) && (
                <button
                  onClick={() =>
                    openMapModal({
                      tipo: String(lastItem?.tipo || "").toUpperCase() === "IN" ? "IN" : "OUT",
                      lat: Number(lastItem.lat),
                      lng: Number(lastItem.lng),
                      fechaTexto: lastMovementData.fecha,
                      horaTexto: lastMovementData.hora,
                      servicio: lastMovementData.servicio,
                    })
                  }
                  className="text-[10px] font-bold uppercase tracking-widest text-blue-700 bg-blue-50 px-2 py-1 rounded-lg border border-blue-200"
                >
                  Ver mapa
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {msg && (
        <div
          className={cn(
            "p-3 rounded-xl text-xs font-bold text-center mb-4",
            msg.includes("✅")
              ? "bg-emerald-500/15 text-emerald-700"
              : "bg-red-500/15 text-red-700"
          )}
        >
          {msg}
        </div>
      )}

      <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 mb-4">
        <div className="mb-4">
          <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
            Datos del turno
          </div>
          <p className="text-xs text-slate-500 mt-1">
            El turno y el servicio son los asignados por el administrador.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4">
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">
              Turno asignado
            </label>
            <div className="w-full rounded-2xl border border-slate-200 bg-slate-50 text-slate-900 px-4 py-3 text-sm font-semibold">
              {loadingAssignedShift
                ? "Cargando turno..."
                : resolvedAssignedShift || "Sin turno asignado"}
            </div>
          </div>

          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-2">
              Servicio asignado
            </label>
            <div className="w-full rounded-2xl border border-slate-200 bg-slate-50 text-slate-900 px-4 py-3 text-sm font-semibold">
              {loadingAssignedService
                ? "Cargando servicio..."
                : resolvedAssignedService || "Sin servicio asignado"}
            </div>
          </div>

          {(assignedServiceError || assignedShiftError) && (
            <div className="rounded-xl bg-amber-50 border border-amber-200 px-4 py-3 text-xs font-semibold text-amber-800">
              {assignedServiceError || assignedShiftError}
            </div>
          )}

          {showSingleOpenEntryMessage && (
            <div className="rounded-xl bg-amber-500/10 border border-amber-200 px-4 py-3 text-sm font-semibold text-amber-800">
              Tienes una entrada abierta. La salida usará el mismo turno y servicio con el que iniciaste.
            </div>
          )}

          {!showSingleOpenEntryMessage &&
            !loadingAssignedService &&
            !loadingAssignedShift &&
            resolvedAssignedShift &&
            resolvedAssignedService && (
              <div className="rounded-xl bg-cyan-50 border border-cyan-100 px-4 py-3 text-xs font-semibold text-cyan-800">
                Estos datos se usarán automáticamente al registrar la entrada.
              </div>
            )}
        </div>
      </div>

      {shiftIsOpen && (
        <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-100 mb-4">
          <div className="flex items-start gap-3">
            <div className="w-11 h-11 rounded-2xl bg-cyan-50 text-[#0dcaf2] flex items-center justify-center shrink-0 font-black">
              +
            </div>

            <div className="flex-1">
              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                Bitácora del turno
              </div>
              <h3 className="text-base font-extrabold text-slate-900 mt-1">
                Reportar novedad
              </h3>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                Registra recorridos, incidencias u observaciones durante tu servicio.
              </p>

              <button
                type="button"
                onClick={() => openNovedadModal(false)}
                disabled={novedadLoading}
                className="w-full mt-4 py-3 rounded-2xl bg-[#0dcaf2] text-white font-bold text-sm shadow-sm active:scale-[0.99]"
              >
                REGISTRAR NOVEDAD
              </button>

              <div className="mt-5 border-t border-slate-100 pt-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">
                    Novedades de este turno
                  </div>
                  <span className="text-[10px] font-extrabold text-slate-600 bg-slate-100 px-2 py-1 rounded-full">
                    {currentTurnNovelties.length}
                  </span>
                </div>

                {currentTurnNovelties.length === 0 ? (
                  <div className="text-xs text-slate-500 mt-3 rounded-xl bg-slate-50 border border-slate-100 px-3 py-3">
                    Todavía no hay novedades durante este turno.
                  </div>
                ) : (
                  <div className="space-y-2 mt-3 max-h-56 overflow-y-auto pr-1">
                    {currentTurnNovelties.slice(0, 8).map((item, index) => (
                      <div
                        key={`${item.id}-${index}`}
                        className="rounded-xl bg-slate-50 border border-slate-100 p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-bold text-slate-400">
                            {formatCompactDateTime(item.creado_en)}
                          </span>
                          {item.local_pending && (
                            <span className="text-[9px] font-extrabold uppercase tracking-wider text-amber-700 bg-amber-100 px-2 py-1 rounded-full">
                              Pendiente
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-semibold text-slate-800 mt-1 whitespace-pre-wrap">
                          {item.novedad || "Sin descripción"}
                        </div>
                        {(item.fotos_count || 0) > 0 && (
                          <div className="text-[10px] text-slate-500 mt-1">
                            {item.fotos_count} foto(s) de evidencia
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {restDayToday && !shiftIsOpen && (
        <div className="mb-4 rounded-2xl border border-indigo-200 bg-indigo-50 px-4 py-4">
          <div className="text-sm font-extrabold text-indigo-900">
            Descanso programado
          </div>
          <div className="text-xs text-indigo-700 mt-1 leading-relaxed">
            Hoy tienes un día de descanso asignado por administración.
            No puedes registrar una nueva entrada mientras esta fecha siga
            programada como descanso.
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 mb-6">
        <button
          disabled={!canIN}
          onClick={() => {
            void prepareEntryLocationPermission();
          }}
          className={cn(
            "py-4 rounded-2xl font-bold text-sm border transition shadow-sm",
            !canIN
              ? "bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed"
              : "bg-[#0dcaf2] text-white border-[#0dcaf2] hover:brightness-[0.98] active:scale-[0.99]"
          )}
        >
          {restDayToday && !shiftIsOpen
            ? "DESCANSO PROGRAMADO"
            : "REGISTRAR ENTRADA"}
        </button>

        <button
          disabled={!canOUT}
          onClick={handleFinishShift}
          className={cn(
            "py-4 rounded-2xl font-bold text-sm border transition shadow-sm",
            !canOUT
              ? "bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed"
              : "bg-slate-900 text-white border-slate-900 hover:brightness-[0.98] active:scale-[0.99]"
          )}
        >
          FINALIZAR TURNO
        </button>
      </div>
    </div>
  );
}
