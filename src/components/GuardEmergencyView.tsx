import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Geolocation } from "@capacitor/geolocation";
import {
  ArrowLeft,
  CarFront,
  CheckCircle2,
  CircleAlert,
  Flame,
  HeartPulse,
  MapPinned,
  RefreshCw,
  ShieldAlert,
  Siren,
  TriangleAlert,
} from "lucide-react";

import { cn } from "../lib/utils";

type EmergencyType =
  | "medica"
  | "incendio"
  | "seguridad"
  | "accidente"
  | "otra";

type LocationState = {
  lat: number;
  lng: number;
  accuracy: number | null;
};

type EmergencyResponse = {
  success?: boolean;
  duplicated?: boolean;
  message?: string;
  error?: string;
  emergency?: {
    id?: number;
    estado?: string;
    creado_en?: string;
  };
};

type Props = {
  apiUrl: string;
  token: string;
  servicio?: string | null;
  jornada?: string | null;
  onBack: () => void;
};

const HOLD_DURATION_MS = 1400;

const EMERGENCY_OPTIONS: Array<{
  value: EmergencyType;
  label: string;
  description: string;
  icon: typeof Siren;
}> = [
  {
    value: "medica",
    label: "Emergencia médica",
    description: "Lesión, desmayo o problema de salud.",
    icon: HeartPulse,
  },
  {
    value: "incendio",
    label: "Incendio",
    description: "Fuego, humo o riesgo de combustión.",
    icon: Flame,
  },
  {
    value: "seguridad",
    label: "Riesgo de seguridad",
    description: "Intrusión, amenaza, agresión o situación peligrosa.",
    icon: ShieldAlert,
  },
  {
    value: "accidente",
    label: "Accidente",
    description: "Accidente vehicular, laboral o dentro del servicio.",
    icon: CarFront,
  },
  {
    value: "otra",
    label: "Otra emergencia",
    description: "Una situación urgente no contemplada anteriormente.",
    icon: CircleAlert,
  },
];

function createClientUuid() {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }

  return `emergency-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
}

function formatAccuracy(value: number | null) {
  if (value === null || !Number.isFinite(value)) {
    return "Precisión no disponible";
  }

  return `Precisión aproximada: ${Math.round(value)} m`;
}

export default function GuardEmergencyView({
  apiUrl,
  token,
  servicio,
  jornada,
  onBack,
}: Props) {
  const [type, setType] = useState<EmergencyType>("seguridad");
  const [description, setDescription] = useState("");
  const [location, setLocation] = useState<LocationState | null>(null);
  const [locationLoading, setLocationLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState<{
    id: number | null;
    message: string;
  } | null>(null);
  const [holdProgress, setHoldProgress] = useState(0);

  const holdTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const holdStartedAtRef = useRef<number | null>(null);
  const submitStartedRef = useRef(false);
  const clientUuidRef = useRef(createClientUuid());

  const clearHold = useCallback((resetProgress = true) => {
    if (holdTimeoutRef.current) {
      clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }

    if (holdIntervalRef.current) {
      clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }

    holdStartedAtRef.current = null;

    if (resetProgress) {
      setHoldProgress(0);
    }
  }, []);

  useEffect(() => {
    return () => clearHold(false);
  }, [clearHold]);

  const obtainLocation = useCallback(async () => {
    setLocationLoading(true);
    setError("");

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
        throw new Error(
          "Debes permitir el acceso a la ubicación para reportar una emergencia.",
        );
      }

      const position = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 0,
      });

      const nextLocation: LocationState = {
        lat: position.coords.latitude,
        lng: position.coords.longitude,
        accuracy:
          typeof position.coords.accuracy === "number"
            ? position.coords.accuracy
            : null,
      };

      setLocation(nextLocation);
      return nextLocation;
    } catch (locationError: any) {
      const message =
        locationError?.message ||
        "No se pudo obtener la ubicación. Activa el GPS e intenta nuevamente.";

      setLocation(null);
      setError(message);
      throw new Error(message);
    } finally {
      setLocationLoading(false);
    }
  }, []);

  useEffect(() => {
    void obtainLocation().catch(() => undefined);
  }, [obtainLocation]);

  const submitEmergency = useCallback(async () => {
    if (submitStartedRef.current || submitting) return;

    submitStartedRef.current = true;
    setSubmitting(true);
    setError("");

    try {
      if (!token) {
        throw new Error(
          "Tu sesión no es válida. Regresa e inicia sesión nuevamente.",
        );
      }

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        throw new Error(
          "No hay conexión a Internet. La emergencia no se ha enviado. Comunícate directamente con administración o con los servicios de emergencia.",
        );
      }

      const currentLocation = location || (await obtainLocation());

      const response = await fetch(`${apiUrl}/api/emergencies`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          
        },
        body: JSON.stringify({
          client_uuid: clientUuidRef.current,
          tipo: type,
          descripcion: description.trim() || null,
          servicio: servicio || null,
          jornada: jornada || null,
          lat: currentLocation.lat,
          lng: currentLocation.lng,
          precision_metros: currentLocation.accuracy,
        }),
      });

      const data = (await response
        .json()
        .catch(() => ({}))) as EmergencyResponse;

      if (!response.ok || !data.success) {
        throw new Error(
          data.error ||
            `No se pudo registrar la emergencia (${response.status}).`,
        );
      }

      if (typeof navigator !== "undefined" && "vibrate" in navigator) {
        navigator.vibrate([180, 80, 180]);
      }

      setSuccess({
        id: Number(data.emergency?.id) || null,
        message:
          data.message ||
          "La emergencia fue registrada y enviada al panel administrativo.",
      });
    } catch (submitError: any) {
      setError(
        submitError?.message ||
          "No se pudo registrar la emergencia. Comunícate directamente con administración.",
      );
    } finally {
      setSubmitting(false);
      submitStartedRef.current = false;
      clearHold();
    }
  }, [
    apiUrl,
    clearHold,
    description,
    jornada,
    location,
    obtainLocation,
    servicio,
    submitting,
    token,
    type,
  ]);

  const startHold = (
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (submitting || locationLoading || success) return;

    event.currentTarget.setPointerCapture?.(event.pointerId);
    clearHold();

    holdStartedAtRef.current = Date.now();
    setHoldProgress(1);

    if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      navigator.vibrate(35);
    }

    holdIntervalRef.current = setInterval(() => {
      const startedAt = holdStartedAtRef.current;
      if (!startedAt) return;

      const elapsed = Date.now() - startedAt;
      setHoldProgress(Math.min(100, (elapsed / HOLD_DURATION_MS) * 100));
    }, 30);

    holdTimeoutRef.current = setTimeout(() => {
      clearHold(false);
      setHoldProgress(100);
      void submitEmergency();
    }, HOLD_DURATION_MS);
  };

  const cancelHold = () => {
    if (!submitting) {
      clearHold();
    }
  };

  const openMap = () => {
    if (!location) return;

    window.open(
      `https://www.google.com/maps?q=${location.lat},${location.lng}`,
      "_blank",
    );
  };

  if (success) {
    return (
      <div className="min-h-screen bg-slate-50 px-5 py-7">
        <div className="mx-auto max-w-md">
          <button
            type="button"
            onClick={onBack}
            className="mb-7 inline-flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200 bg-white text-slate-900 shadow-sm"
            aria-label="Regresar"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>

          <section className="overflow-hidden rounded-[30px] border border-emerald-100 bg-white shadow-sm">
            <div className="bg-emerald-600 px-6 py-8 text-white">
              <div className="flex h-16 w-16 items-center justify-center rounded-3xl bg-white/15">
                <CheckCircle2 className="h-9 w-9" />
              </div>

              <h1 className="mt-5 text-2xl font-black">
                Emergencia enviada
              </h1>

              <p className="mt-2 text-sm leading-relaxed text-emerald-50">
                Administración recibió el reporte y su ubicación.
              </p>
            </div>

            <div className="space-y-4 p-6">
              {success.id && (
                <div className="rounded-2xl bg-slate-50 p-4">
                  <div className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-400">
                    Folio de emergencia
                  </div>
                  <div className="mt-1 text-xl font-black text-slate-950">
                    #{success.id}
                  </div>
                </div>
              )}

              <p className="text-sm leading-relaxed text-slate-600">
                {success.message}
              </p>

              {location && (
                <button
                  type="button"
                  onClick={openMap}
                  className="flex w-full items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-4 text-sm font-extrabold text-slate-800"
                >
                  <MapPinned className="h-5 w-5" />
                  Ver ubicación enviada
                </button>
              )}

              <button
                type="button"
                onClick={onBack}
                className="w-full rounded-2xl bg-slate-950 px-4 py-4 text-sm font-black text-white"
              >
                Regresar al inicio
              </button>
            </div>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 px-5 py-7">
      <div className="mx-auto max-w-md pb-10">
        <div className="mb-7 flex items-center justify-between">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-200 bg-white text-slate-900 shadow-sm"
            aria-label="Regresar"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>

          <div className="rounded-full border border-red-100 bg-red-50 px-3 py-1.5 text-[10px] font-black uppercase tracking-[0.14em] text-red-700">
            Atención inmediata
          </div>
        </div>

        <header className="mb-6">
          <div className="text-[10px] font-black uppercase tracking-[0.2em] text-red-600">
            Seguridad operativa
          </div>
          <h1 className="mt-2 text-3xl font-black tracking-tight text-slate-950">
            Reportar emergencia
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-slate-600">
            Utiliza esta función únicamente ante una situación urgente. Tu
            ubicación se enviará a administración.
          </p>
        </header>

        <section className="mb-5 rounded-[28px] border border-red-100 bg-red-50 p-5">
          <div className="flex items-start gap-3">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-red-600 text-white">
              <Siren className="h-6 w-6" />
            </div>

            <div>
              <div className="text-sm font-black text-red-950">
                En peligro inmediato
              </div>
              <p className="mt-1 text-xs leading-relaxed text-red-800">
                Contacta también a los servicios públicos de emergencia cuando
                la situación lo requiera. Este reporte avisa al personal de JLBS.
              </p>
            </div>
          </div>
        </section>

        <section className="mb-5 rounded-[28px] border border-slate-200 bg-white p-5 shadow-sm">
          <div className="mb-4 text-[10px] font-black uppercase tracking-[0.16em] text-slate-400">
            Tipo de emergencia
          </div>

          <div className="space-y-3">
            {EMERGENCY_OPTIONS.map((option) => {
              const Icon = option.icon;
              const selected = option.value === type;

              return (
                <button
                  type="button"
                  key={option.value}
                  onClick={() => setType(option.value)}
                  className={cn(
                    "flex w-full items-center gap-3 rounded-2xl border p-4 text-left transition",
                    selected
                      ? "border-red-300 bg-red-50"
                      : "border-slate-200 bg-white",
                  )}
                >
                  <div
                    className={cn(
                      "flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl",
                      selected
                        ? "bg-red-600 text-white"
                        : "bg-slate-100 text-slate-600",
                    )}
                  >
                    <Icon className="h-5 w-5" />
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-black text-slate-950">
                      {option.label}
                    </div>
                    <div className="mt-1 text-[11px] leading-relaxed text-slate-500">
                      {option.description}
                    </div>
                  </div>

                  <div
                    className={cn(
                      "h-5 w-5 rounded-full border-2",
                      selected
                        ? "border-red-600 bg-red-600 shadow-[inset_0_0_0_4px_white]"
                        : "border-slate-300",
                    )}
                  />
                </button>
              );
            })}
          </div>
        </section>

        <section className="mb-5 rounded-[28px] border border-slate-200 bg-white p-5 shadow-sm">
          <label
            htmlFor="emergency-description"
            className="text-[10px] font-black uppercase tracking-[0.16em] text-slate-400"
          >
            Descripción
          </label>

          <textarea
            id="emergency-description"
            value={description}
            onChange={(event) => setDescription(event.target.value.slice(0, 500))}
            placeholder="Describe brevemente qué está ocurriendo..."
            rows={4}
            className="mt-3 w-full resize-none rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-900 outline-none focus:border-red-300 focus:ring-4 focus:ring-red-50"
          />

          <div className="mt-2 text-right text-[10px] font-bold text-slate-400">
            {description.length}/500
          </div>
        </section>

        <section className="mb-5 rounded-[28px] border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <div
                className={cn(
                  "flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl",
                  location
                    ? "bg-emerald-50 text-emerald-700"
                    : "bg-amber-50 text-amber-700",
                )}
              >
                <MapPinned className="h-5 w-5" />
              </div>

              <div className="min-w-0">
                <div className="text-sm font-black text-slate-950">
                  Ubicación GPS
                </div>

                {location ? (
                  <>
                    <div className="mt-1 break-all text-xs text-slate-600">
                      {location.lat.toFixed(7)}, {location.lng.toFixed(7)}
                    </div>
                    <div className="mt-1 text-[10px] font-bold text-emerald-700">
                      {formatAccuracy(location.accuracy)}
                    </div>
                  </>
                ) : (
                  <div className="mt-1 text-xs leading-relaxed text-slate-500">
                    La ubicación es obligatoria para enviar el reporte.
                  </div>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void obtainLocation().catch(() => undefined)}
              disabled={locationLoading || submitting}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 disabled:opacity-50"
              aria-label="Actualizar ubicación"
            >
              <RefreshCw
                className={cn(
                  "h-4 w-4",
                  locationLoading && "animate-spin",
                )}
              />
            </button>
          </div>

          {(servicio || jornada) && (
            <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4">
              <div className="rounded-2xl bg-slate-50 p-3">
                <div className="text-[9px] font-black uppercase tracking-widest text-slate-400">
                  Servicio
                </div>
                <div className="mt-1 text-xs font-extrabold text-slate-900">
                  {servicio || "No identificado"}
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 p-3">
                <div className="text-[9px] font-black uppercase tracking-widest text-slate-400">
                  Jornada
                </div>
                <div className="mt-1 text-xs font-extrabold text-slate-900">
                  {jornada || "No identificada"}
                </div>
              </div>
            </div>
          )}
        </section>

        {error && (
          <div className="mb-5 flex items-start gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-red-800">
            <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0" />
            <div className="text-xs font-bold leading-relaxed">{error}</div>
          </div>
        )}

        <button
          type="button"
          onPointerDown={startHold}
          onPointerUp={cancelHold}
          onPointerCancel={cancelHold}
          onPointerLeave={cancelHold}
          onContextMenu={(event) => event.preventDefault()}
          disabled={submitting || locationLoading || !location}
          className={cn(
            "relative w-full touch-none select-none overflow-hidden rounded-2xl border-0 px-5 py-5 text-center text-sm font-black text-white shadow-lg transition",
            submitting || locationLoading || !location
              ? "cursor-not-allowed bg-slate-300 shadow-none"
              : "bg-red-600 active:scale-[0.99]",
          )}
        >
          <span
            className="absolute inset-y-0 left-0 bg-red-800 transition-[width] duration-75"
            style={{ width: `${holdProgress}%` }}
          />

          <span className="relative flex items-center justify-center gap-2">
            {submitting ? (
              <>
                <RefreshCw className="h-5 w-5 animate-spin" />
                Enviando emergencia...
              </>
            ) : locationLoading ? (
              <>
                <RefreshCw className="h-5 w-5 animate-spin" />
                Obteniendo ubicación...
              </>
            ) : !location ? (
              <>
                <MapPinned className="h-5 w-5" />
                Ubicación requerida
              </>
            ) : (
              <>
                <Siren className="h-5 w-5" />
                Mantén presionado para enviar
              </>
            )}
          </span>
        </button>

        <div className="mt-3 flex items-start justify-center gap-2 px-4 text-center text-[10px] font-bold leading-relaxed text-slate-500">
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Mantén el botón presionado hasta completar la barra. Esto evita reportes accidentales.
        </div>
      </div>
    </div>
  );
}