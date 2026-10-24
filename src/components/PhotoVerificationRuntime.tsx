import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Geolocation } from "@capacitor/geolocation";
import { Camera, CircleAlert, MapPin, RefreshCw, ShieldCheck, Siren } from "lucide-react";
import { canvasToOptimizedJpegBlob, cn } from "../lib/utils";
import { pushNotificationEvents } from "../lib/pushNotifications";

type WorkerRole = "guard" | "supervisor";

type PhotoVerificationItem = {
  id: number;
  user_id: number;
  tracking_role: WorkerRole;
  servicio_id?: number | null;
  servicio_nombre_snapshot?: string | null;
  active_record_id: number;
  requested_by_admin_id?: number | null;
  estado: "PENDING" | "COMPLETED" | "EXPIRED" | "CANCELLED" | string;
  requested_at?: string | null;
  first_deadline_at?: string | null;
  reminder_count?: number | null;
  persona_nombre?: string | null;
  numero_empleado?: string | null;
  solicitado_por_nombre?: string | null;
  overdue?: number | boolean | null;
};

type RuntimeProps = {
  enabled: boolean;
  apiUrl: string;
  authToken: string;
  role: WorkerRole | "";
  accountKey: string;
  isOnline: boolean;
  onLogout?: () => void | Promise<void>;
  onEmergency?: () => void;
  onShiftAction?: () => void;
};

type CapturePhase =
  | "idle"
  | "notice"
  | "preparing"
  | "countdown"
  | "capturing"
  | "uploading"
  | "success"
  | "error";

const CONSENT_CACHE_PREFIX = "jlbs_photo_verification_consent:";
const CONSENT_VERSION = "photo_verification_v1";
const FOREGROUND_VIBRATION_INTERVAL_MS = 4500;
const PENDING_POLL_INTERVAL_MS = 6000;

function sleep(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}

function normalizeApiUrl(value: string) {
  return String(value || "").replace(/\/+$/, "");
}

function consentCacheKey(accountKey: string) {
  return `${CONSENT_CACHE_PREFIX}${String(accountKey || "default").trim().toLowerCase()}`;
}

function getCachedConsent(accountKey: string) {
  try {
    return localStorage.getItem(consentCacheKey(accountKey)) === CONSENT_VERSION;
  } catch {
    return false;
  }
}

function setCachedConsent(accountKey: string, accepted: boolean) {
  try {
    const key = consentCacheKey(accountKey);
    if (accepted) localStorage.setItem(key, CONSENT_VERSION);
    else localStorage.removeItem(key);
  } catch {
    // El backend sigue siendo la fuente de verdad; el caché es sólo comodidad offline.
  }
}

function formatDateTime(value?: string | null) {
  if (!value) return "Ahora";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Ahora";
  return date.toLocaleString("es-MX", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function triggerVibration() {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([650, 220, 650, 220, 900]);
    }
  } catch {
    // Algunos equipos o modos de ahorro pueden bloquear la vibración web.
  }
}

function stopVibration() {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(0);
    }
  } catch {
    // Sin acción.
  }
}

async function waitForVideoReady(video: HTMLVideoElement) {
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) return;

  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("La cámara tardó demasiado en iniciar."));
    }, 12000);

    const onReady = () => {
      if (video.videoWidth <= 0 || video.videoHeight <= 0) return;
      cleanup();
      resolve();
    };

    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener("loadedmetadata", onReady);
      video.removeEventListener("canplay", onReady);
    };

    video.addEventListener("loadedmetadata", onReady);
    video.addEventListener("canplay", onReady);
  });
}

function PhotoVerificationRuntimeView({
  enabled,
  apiUrl,
  authToken,
  role,
  accountKey,
  isOnline,
  onLogout,
  onEmergency,
  onShiftAction,
}: RuntimeProps) {
  const [consentKnown, setConsentKnown] = useState(false);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [consentChecked, setConsentChecked] = useState(false);
  const [consentSaving, setConsentSaving] = useState(false);
  const [consentError, setConsentError] = useState("");

  const [pending, setPending] = useState<PhotoVerificationItem | null>(null);
  const [phase, setPhase] = useState<CapturePhase>("idle");
  const [countdown, setCountdown] = useState(3);
  const [captureError, setCaptureError] = useState("");
  const [successMessage, setSuccessMessage] = useState("");
  const [emergencyBypass, setEmergencyBypass] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const autoStartedIdRef = useRef<number | null>(null);
  const captureRunningRef = useRef(false);
  const mountedRef = useRef(true);

  const baseUrl = useMemo(() => normalizeApiUrl(apiUrl), [apiUrl]);
  const roleEnabled = role === "guard" || role === "supervisor";
  const active = enabled && roleEnabled && Boolean(authToken);

  const authHeaders = useMemo(
    () => ({ Authorization: `Bearer ${authToken}` }),
    [authToken],
  );

  const stopCamera = () => {
    const stream = streamRef.current;
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
    }
    streamRef.current = null;

    if (videoRef.current) {
      try {
        videoRef.current.srcObject = null;
      } catch {
        // Sin acción.
      }
    }
  };

  const resetCaptureState = () => {
    stopCamera();
    captureRunningRef.current = false;
    setPhase("idle");
    setCountdown(3);
    setCaptureError("");
  };

  const fetchConsent = async () => {
    if (!active) {
      setConsentKnown(false);
      setConsentAccepted(false);
      return false;
    }

    const cached = getCachedConsent(accountKey);

    if (!isOnline) {
      setConsentKnown(true);
      setConsentAccepted(cached);
      return cached;
    }

    try {
      const response = await fetch(`${baseUrl}/api/photo-verification/consent`, {
        headers: authHeaders,
        cache: "no-store",
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data?.success) {
        throw new Error(data?.error || "No se pudo consultar el aviso de verificación.");
      }

      const accepted = Boolean(data.accepted);
      setConsentKnown(true);
      setConsentAccepted(accepted);
      setCachedConsent(accountKey, accepted);
      return accepted;
    } catch (error) {
      console.warn("[PHOTO VERIFICATION CONSENT LOAD ERROR]", error);
      setConsentKnown(true);
      setConsentAccepted(cached);
      return cached;
    }
  };

  const fetchPending = async () => {
    if (!active || !consentAccepted || !isOnline) return null;

    try {
      const response = await fetch(`${baseUrl}/api/photo-verification/mine/pending`, {
        headers: authHeaders,
        cache: "no-store",
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data?.success) {
        throw new Error(data?.error || "No se pudo consultar la verificación pendiente.");
      }

      const item = data.item && String(data.item.estado) === "PENDING"
        ? (data.item as PhotoVerificationItem)
        : null;

      setPending((current) => {
        if (!item) return null;
        if (!current || Number(current.id) !== Number(item.id)) return item;
        return { ...current, ...item };
      });

      if (!item) {
        autoStartedIdRef.current = null;
        setEmergencyBypass(false);
        resetCaptureState();
      }

      return item;
    } catch (error) {
      console.warn("[PHOTO VERIFICATION PENDING LOAD ERROR]", error);
      return null;
    }
  };

  const acceptConsent = async () => {
    if (!consentChecked) {
      setConsentError("Marca la casilla para confirmar que leíste el aviso.");
      return;
    }

    if (!isOnline) {
      setConsentError("Necesitas conexión a internet para registrar la aceptación por primera vez.");
      return;
    }

    setConsentSaving(true);
    setConsentError("");

    try {
      const response = await fetch(`${baseUrl}/api/photo-verification/consent`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ accepted: true }),
      });
      const data = await response.json().catch(() => ({}));

      if (!response.ok || !data?.success) {
        throw new Error(data?.error || "No se pudo registrar la aceptación.");
      }

      setCachedConsent(accountKey, true);
      setConsentAccepted(true);
      setConsentKnown(true);
      setConsentChecked(false);
      await fetchPending();
    } catch (error: any) {
      setConsentError(error?.message || "No se pudo registrar la aceptación.");
    } finally {
      setConsentSaving(false);
    }
  };

  const completeVerification = async (
    item: PhotoVerificationItem,
    photoBlob: Blob,
    coordinates: { lat: number; lng: number; accuracy: number | null },
  ) => {
    setPhase("uploading");

    const formData = new FormData();
    formData.append("foto", photoBlob, `verificacion-${item.id}-${Date.now()}.jpg`);
    formData.append("lat", String(coordinates.lat));
    formData.append("lng", String(coordinates.lng));
    if (coordinates.accuracy != null) {
      formData.append("accuracy_m", String(coordinates.accuracy));
    }

    const response = await fetch(
      `${baseUrl}/api/photo-verification/mine/${item.id}/complete`,
      {
        method: "POST",
        headers: authHeaders,
        body: formData,
      },
    );
    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data?.success) {
      throw new Error(data?.error || "No se pudo enviar la fotografía de verificación.");
    }

    stopVibration();
    setPending(null);
    setPhase("success");
    setSuccessMessage("Verificación enviada correctamente.");
    autoStartedIdRef.current = null;
    setEmergencyBypass(false);

    window.setTimeout(() => {
      if (!mountedRef.current) return;
      setSuccessMessage("");
      setPhase("idle");
    }, 2600);
  };

  const startCapture = async (manual = false) => {
    const item = pending;
    if (!item || captureRunningRef.current || emergencyBypass) return;

    if (!isOnline) {
      setPhase("error");
      setCaptureError(
        "No hay conexión a internet. Mantén JLBS abierta; la verificación continuará pendiente y se reintentará al recuperar señal.",
      );
      return;
    }

    captureRunningRef.current = true;
    setCaptureError("");
    setPhase(manual ? "preparing" : "notice");

    try {
      if (!manual) await sleep(1200);
      if (!mountedRef.current || !pending || Number(pending.id) !== Number(item.id)) return;

      setPhase("preparing");
      stopVibration();

      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Este dispositivo no permite iniciar la cámara de verificación.");
      }

      const [stream, position] = await Promise.all([
        navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: "user" },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        }),
        (async () => {
          const permission = await Geolocation.requestPermissions();
          const granted =
            permission.location === "granted" ||
            permission.coarseLocation === "granted";

          if (!granted) {
            throw new Error("Debes permitir la ubicación para completar la verificación.");
          }

          return Geolocation.getCurrentPosition({
            enableHighAccuracy: true,
            timeout: 12000,
            maximumAge: 3000,
          });
        })(),
      ]);

      streamRef.current = stream;

      const video = videoRef.current;
      if (!video) {
        throw new Error("No se pudo preparar la vista de cámara.");
      }

      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      await waitForVideoReady(video);

      setPhase("countdown");
      for (const value of [3, 2, 1]) {
        setCountdown(value);
        await sleep(900);
        if (!mountedRef.current || !pending || Number(pending.id) !== Number(item.id)) return;
      }

      setPhase("capturing");

      const width = Math.max(1, video.videoWidth);
      const height = Math.max(1, video.videoHeight);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");

      if (!ctx) {
        throw new Error("No se pudo procesar la fotografía.");
      }

      ctx.drawImage(video, 0, 0, width, height);

      const lat = Number(position.coords.latitude);
      const lng = Number(position.coords.longitude);
      const accuracy = Number.isFinite(Number(position.coords.accuracy))
        ? Number(position.coords.accuracy)
        : null;

      const padding = Math.max(18, Math.round(width * 0.025));
      const lineHeight = Math.max(24, Math.round(width * 0.025));
      const fontSize = Math.max(18, Math.round(width * 0.021));
      const overlayHeight = Math.min(
        Math.round(height * 0.34),
        lineHeight * 5 + padding * 2,
      );
      const y = height - overlayHeight;

      ctx.fillStyle = "rgba(2, 6, 23, 0.80)";
      ctx.fillRect(0, y, width, overlayHeight);
      ctx.fillStyle = "#ffffff";
      ctx.font = `700 ${fontSize}px Arial, sans-serif`;
      ctx.fillText("JLBS · VERIFICACIÓN FOTOGRÁFICA DE JORNADA", padding, y + padding + fontSize);

      ctx.font = `500 ${Math.max(16, fontSize - 2)}px Arial, sans-serif`;
      const lines = [
        `Persona: ${item.persona_nombre || "Usuario JLBS"}${item.numero_empleado ? ` · ${item.numero_empleado}` : ""}`,
        `Servicio: ${item.servicio_nombre_snapshot || "No disponible"}`,
        `Fecha/hora: ${new Date().toLocaleString("es-MX")}`,
        `GPS: ${lat.toFixed(6)}, ${lng.toFixed(6)}${accuracy != null ? ` · ±${Math.round(accuracy)} m` : ""}`,
      ];

      lines.forEach((line, index) => {
        ctx.fillText(
          line.slice(0, 115),
          padding,
          y + padding + fontSize + lineHeight * (index + 1),
        );
      });

      const blob = await canvasToOptimizedJpegBlob(canvas, {
        targetBytes: 750 * 1024,
        startQuality: 0.86,
        minQuality: 0.68,
        qualityStep: 0.04,
      });

      stopCamera();
      await completeVerification(item, blob, { lat, lng, accuracy });
    } catch (error: any) {
      console.error("[PHOTO VERIFICATION CAPTURE ERROR]", error);
      stopCamera();
      setPhase("error");
      setCaptureError(
        error?.message ||
          "No se pudo completar la verificación. Corrige el permiso de cámara/ubicación y vuelve a intentarlo.",
      );
      triggerVibration();
    } finally {
      captureRunningRef.current = false;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
      stopVibration();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!active) {
      setPending(null);
      setConsentKnown(false);
      setConsentAccepted(false);
      setEmergencyBypass(false);
      resetCaptureState();
      return;
    }

    void fetchConsent().then((accepted) => {
      if (accepted) void fetchPending();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, authToken, accountKey]);

  useEffect(() => {
    if (!active || !consentAccepted || !isOnline) return;

    void fetchPending();
    const interval = window.setInterval(() => void fetchPending(), PENDING_POLL_INTERVAL_MS);

    const refreshFromPush = () => {
      triggerVibration();
      void fetchPending();
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void fetchPending();
    };

    const refreshOnFocus = () => void fetchPending();

    window.addEventListener(pushNotificationEvents.received, refreshFromPush);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refreshOnFocus);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener(pushNotificationEvents.received, refreshFromPush);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshOnFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, consentAccepted, isOnline, authToken]);

  useEffect(() => {
    if (!pending || emergencyBypass || phase === "capturing" || phase === "uploading" || phase === "success") {
      stopVibration();
      return;
    }

    triggerVibration();
    const interval = window.setInterval(triggerVibration, FOREGROUND_VIBRATION_INTERVAL_MS);
    return () => {
      window.clearInterval(interval);
      stopVibration();
    };
  }, [pending?.id, emergencyBypass, phase]);

  useEffect(() => {
    if (!pending) return;

    if (autoStartedIdRef.current !== Number(pending.id) && !emergencyBypass) {
      autoStartedIdRef.current = Number(pending.id);
      setPhase("notice");
      const timer = window.setTimeout(() => void startCapture(false), 650);
      return () => window.clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending?.id, emergencyBypass]);

  useEffect(() => {
    if (isOnline && pending && phase === "error" && captureError.includes("No hay conexión")) {
      setCaptureError("");
      setPhase("notice");
    }
  }, [isOnline, pending?.id, phase, captureError]);

  if (!active) return null;

  if (!consentKnown) {
    return null;
  }

  if (!consentAccepted) {
    return (
      <div className="fixed inset-0 z-[2147483647] bg-slate-950 text-white overflow-y-auto">
        <div className="min-h-full max-w-md mx-auto px-6 py-7 flex flex-col">
          <div className="flex items-center justify-between gap-4">
            <div className="w-14 h-14 rounded-2xl bg-cyan-400/10 border border-cyan-300/20 flex items-center justify-center">
              <Camera className="w-7 h-7 text-[#0dcaf2]" />
            </div>
            <div className="text-right">
              <div className="text-[10px] uppercase tracking-[0.22em] text-cyan-300 font-extrabold">JLBS Seguridad</div>
              <div className="text-xs text-slate-500 mt-1">Aviso operativo</div>
            </div>
          </div>

          <div className="mt-8">
            <h1 className="text-3xl font-extrabold leading-tight">Verificaciones fotográficas durante la jornada</h1>
            <p className="text-sm text-slate-300 leading-relaxed mt-4">
              Durante una jornada activa, administración puede solicitar una verificación fotográfica sorpresa para comprobar la presencia y actividad operativa del guardia o supervisor.
            </p>
          </div>

          <div className="mt-6 space-y-3">
            <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
              <div className="font-extrabold text-sm">Aviso visible antes de la captura</div>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                Si JLBS está abierta, verás el aviso y una cuenta regresiva antes de usar la cámara frontal. Si la app está minimizada, recibirás una notificación visible que deberás abrir para completar la captura.
              </p>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
              <div className="font-extrabold text-sm">Alertas mientras siga pendiente</div>
              <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                La solicitud permanecerá pendiente y el teléfono podrá volver a vibrar/avisar hasta que se complete, administración la cancele o finalice la jornada.
              </p>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-4 flex gap-3">
              <MapPin className="w-5 h-5 text-cyan-300 shrink-0 mt-0.5" />
              <div>
                <div className="font-extrabold text-sm">Evidencia registrada</div>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  La evidencia incluye fotografía, fecha/hora, ubicación GPS, precisión disponible y servicio asociado a la jornada.
                </p>
              </div>
            </div>
            <div className="rounded-2xl border border-amber-400/20 bg-amber-400/5 p-4">
              <div className="font-extrabold text-sm text-amber-200">Solo en jornada activa</div>
              <p className="text-xs text-amber-100/70 mt-1 leading-relaxed">
                El backend rechaza solicitudes cuando no existe una entrada/jornada activa. La cámara no se inicia desde segundo plano: primero debe mostrarse JLBS en pantalla.
              </p>
            </div>
          </div>

          <label className="mt-6 rounded-2xl bg-white/[0.07] border border-white/10 p-4 flex items-start gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={consentChecked}
              onChange={(event) => {
                setConsentChecked(event.target.checked);
                if (event.target.checked) setConsentError("");
              }}
              className="mt-0.5 w-5 h-5 accent-[#0dcaf2]"
            />
            <span className="text-sm text-slate-200 leading-relaxed">
              He leído el aviso y acepto las verificaciones fotográficas descritas durante mis jornadas activas.
            </span>
          </label>

          {consentError && (
            <div className="mt-4 rounded-2xl bg-red-500/10 border border-red-400/20 px-4 py-3 text-xs text-red-200 leading-relaxed">
              {consentError}
            </div>
          )}

          <div className="mt-auto pt-6 space-y-3 pb-3">
            <button
              type="button"
              onClick={() => void acceptConsent()}
              disabled={!consentChecked || consentSaving}
              className={cn(
                "w-full py-4 rounded-2xl font-extrabold text-sm inline-flex items-center justify-center gap-2",
                consentChecked && !consentSaving
                  ? "bg-[#0dcaf2] text-white shadow-xl shadow-cyan-500/20"
                  : "bg-white/10 text-white/30 cursor-not-allowed",
              )}
            >
              {consentSaving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
              {consentSaving ? "REGISTRANDO..." : "ACEPTAR Y CONTINUAR"}
            </button>

            {onLogout && (
              <button
                type="button"
                onClick={() => void onLogout()}
                disabled={consentSaving}
                className="w-full py-3.5 rounded-2xl border border-white/10 text-slate-400 text-xs font-bold"
              >
                NO ACEPTAR · CERRAR SESIÓN
              </button>
            )}

            <div className="text-center text-[9px] text-slate-600 uppercase tracking-widest">
              Versión del aviso: {CONSENT_VERSION}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (successMessage) {
    return (
      <div className="fixed inset-x-4 top-4 z-[2147483647] max-w-md mx-auto rounded-3xl bg-emerald-600 text-white shadow-2xl px-5 py-4 flex items-center gap-3">
        <ShieldCheck className="w-6 h-6 shrink-0" />
        <div>
          <div className="font-extrabold">Verificación completada</div>
          <div className="text-xs text-emerald-50 mt-0.5">{successMessage}</div>
        </div>
      </div>
    );
  }

  if (!pending) return null;

  if (emergencyBypass) {
    return (
      <div className="fixed inset-x-3 top-3 z-[2147483647] max-w-md mx-auto rounded-3xl border border-amber-300 bg-amber-50 text-amber-950 shadow-2xl p-4">
        <div className="flex items-start gap-3">
          <CircleAlert className="w-6 h-6 text-amber-600 shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="font-extrabold text-sm">Verificación fotográfica pendiente</div>
            <div className="text-xs text-amber-800 mt-1">Atiéndela en cuanto termine la acción crítica.</div>
          </div>
          <button
            type="button"
            onClick={() => {
              setEmergencyBypass(false);
              autoStartedIdRef.current = null;
              setPhase("notice");
            }}
            className="rounded-xl bg-amber-600 text-white text-[10px] font-extrabold px-3 py-2"
          >
            ATENDER
          </button>
        </div>
      </div>
    );
  }

  const overdue = Boolean(Number(pending.overdue || 0));
  const cameraVisible = ["preparing", "countdown", "capturing", "uploading"].includes(phase);

  return (
    <div className="fixed inset-0 z-[2147483647] bg-slate-950 text-white overflow-y-auto">
      <div className="min-h-full max-w-md mx-auto px-5 py-5 flex flex-col">
        <div className="rounded-3xl border border-red-400/20 bg-red-500/10 p-4 flex items-start gap-3">
          <div className="w-11 h-11 rounded-2xl bg-red-500 text-white flex items-center justify-center shrink-0">
            <Camera className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-extrabold uppercase tracking-[0.22em] text-red-300">Verificación inmediata</div>
            <h1 className="text-xl font-extrabold mt-1">Administración solicita una fotografía</h1>
            <p className="text-xs text-slate-300 mt-2 leading-relaxed">
              Mantén el rostro visible y permanece en tu posición de trabajo. No se puede seleccionar una imagen de la galería.
            </p>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3">
          <div className="rounded-2xl bg-white/5 border border-white/10 p-3">
            <div className="text-[9px] uppercase tracking-widest text-slate-500 font-bold">Servicio</div>
            <div className="text-sm font-extrabold mt-1 truncate">{pending.servicio_nombre_snapshot || "No disponible"}</div>
          </div>
          <div className="rounded-2xl bg-white/5 border border-white/10 p-3">
            <div className="text-[9px] uppercase tracking-widest text-slate-500 font-bold">Solicitada</div>
            <div className="text-[11px] font-bold mt-1">{formatDateTime(pending.requested_at)}</div>
          </div>
        </div>

        {overdue && (
          <div className="mt-3 rounded-2xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-xs text-red-200 font-semibold">
            Esta solicitud ya superó el primer tiempo de respuesta y continúa registrada como no atendida mientras siga pendiente.
          </div>
        )}

        <div className="mt-4 rounded-3xl overflow-hidden border border-white/10 bg-slate-900 relative min-h-[320px] flex items-center justify-center">
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            className={cn(
              "w-full h-[420px] object-cover transition-opacity",
              cameraVisible ? "opacity-100" : "opacity-0 absolute",
            )}
            style={{ transform: "scaleX(-1)" }}
          />

          {!cameraVisible && (
            <div className="px-6 py-12 text-center">
              <div className="w-20 h-20 mx-auto rounded-full bg-red-500/15 border border-red-400/20 flex items-center justify-center">
                <Camera className="w-9 h-9 text-red-300" />
              </div>
              <div className="text-lg font-extrabold mt-5">
                {phase === "error" ? "No se pudo completar" : "Preparando verificación"}
              </div>
              <div className="text-xs text-slate-400 mt-2 leading-relaxed">
                {phase === "error"
                  ? captureError
                  : "La cámara frontal se abrirá y realizará una captura automática después de la cuenta regresiva visible."}
              </div>
            </div>
          )}

          {phase === "countdown" && (
            <div className="absolute inset-0 bg-slate-950/35 flex items-center justify-center">
              <div className="w-28 h-28 rounded-full bg-red-500/90 border-4 border-white/80 flex items-center justify-center text-6xl font-black shadow-2xl">
                {countdown}
              </div>
            </div>
          )}

          {(phase === "preparing" || phase === "capturing" || phase === "uploading") && (
            <div className="absolute left-3 right-3 bottom-3 rounded-2xl bg-slate-950/80 backdrop-blur px-4 py-3 flex items-center gap-3">
              <RefreshCw className="w-5 h-5 text-cyan-300 animate-spin" />
              <div className="text-xs font-bold">
                {phase === "preparing"
                  ? "Preparando cámara y GPS..."
                  : phase === "capturing"
                    ? "Capturando evidencia..."
                    : "Enviando al panel administrativo..."}
              </div>
            </div>
          )}
        </div>

        {phase === "error" && (
          <button
            type="button"
            onClick={() => void startCapture(true)}
            className="mt-4 w-full rounded-2xl bg-[#0dcaf2] text-white py-4 font-extrabold text-sm flex items-center justify-center gap-2"
          >
            <RefreshCw className="w-4 h-4" />
            REINTENTAR VERIFICACIÓN
          </button>
        )}

        <div className="mt-auto pt-5 space-y-2 pb-2">
          {role === "guard" && onEmergency && (
            <button
              type="button"
              onClick={() => {
                stopCamera();
                captureRunningRef.current = false;
                setEmergencyBypass(true);
                onEmergency();
              }}
              className="w-full rounded-2xl border border-red-400/30 bg-red-500/10 text-red-200 py-3.5 font-extrabold text-xs flex items-center justify-center gap-2"
            >
              <Siren className="w-4 h-4" />
              NECESITO USAR EMERGENCIA
            </button>
          )}

          {onShiftAction && (
            <button
              type="button"
              onClick={() => {
                stopCamera();
                captureRunningRef.current = false;
                setEmergencyBypass(true);
                onShiftAction();
              }}
              className="w-full rounded-2xl border border-white/10 text-slate-400 py-3 text-[10px] font-bold uppercase tracking-wider"
            >
              Necesito gestionar/finalizar mi jornada
            </button>
          )}

          <div className="text-center text-[10px] text-slate-500 leading-relaxed px-4">
            La solicitud seguirá pendiente hasta completarse, ser cancelada por administración o terminar la jornada activa.
          </div>
        </div>
      </div>
    </div>
  );
}

let runtimeHost: HTMLDivElement | null = null;
let runtimeRoot: Root | null = null;

function ensureRuntimeRoot() {
  if (runtimeRoot && runtimeHost) return runtimeRoot;

  runtimeHost = document.createElement("div");
  runtimeHost.id = "jlbs-photo-verification-runtime";
  document.body.appendChild(runtimeHost);
  runtimeRoot = createRoot(runtimeHost);
  return runtimeRoot;
}

export function usePhotoVerificationRuntime(props: RuntimeProps) {
  useEffect(() => {
    const root = ensureRuntimeRoot();
    root.render(<PhotoVerificationRuntimeView {...props} />);
  }, [
    props.enabled,
    props.apiUrl,
    props.authToken,
    props.role,
    props.accountKey,
    props.isOnline,
    props.onLogout,
    props.onEmergency,
    props.onShiftAction,
  ]);

  useEffect(() => {
    return () => {
      if (runtimeRoot) {
        runtimeRoot.unmount();
      }
      runtimeRoot = null;

      if (runtimeHost?.parentNode) {
        runtimeHost.parentNode.removeChild(runtimeHost);
      }
      runtimeHost = null;
    };
  }, []);
}
