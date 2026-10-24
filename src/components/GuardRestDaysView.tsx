import { ArrowLeft, CalendarCheck2, CalendarDays, RefreshCw } from "lucide-react";
import { cn } from "../lib/utils";

export type GuardRestDay = {
  id: number;
  fecha: string;
  numero_empleado?: string | null;
  guardia?: string | null;
  turno?: string | null;
  servicio?: string | null;
};

type Props = {
  items: GuardRestDay[];
  loading: boolean;
  isOnline: boolean;
  onBack: () => void;
  onRefresh: () => void | Promise<void>;
};

function normalizeDate(value: string) {
  const clean = String(value || "").slice(0, 10);
  const [year, month, day] = clean.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function formatLongDate(value: string) {
  const date = normalizeDate(value);
  if (Number.isNaN(date.getTime())) return value;

  return date.toLocaleDateString("es-MX", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
}

function daysUntil(value: string) {
  const target = normalizeDate(value);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  target.setHours(0, 0, 0, 0);
  return Math.round((target.getTime() - today.getTime()) / 86400000);
}

export default function GuardRestDaysView({
  items,
  loading,
  isOnline,
  onBack,
  onRefresh,
}: Props) {
  const nextRest = items[0] || null;
  const nextDays = nextRest ? daysUntil(nextRest.fecha) : null;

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
          onClick={() => void onRefresh()}
          disabled={loading}
          className="px-4 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm inline-flex items-center gap-2 text-xs font-extrabold text-slate-700 disabled:opacity-60"
        >
          <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
          ACTUALIZAR
        </button>
      </div>

      <div className="mb-6">
        <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-indigo-600">
          Calendario personal
        </div>
        <h1 className="text-3xl font-extrabold text-slate-900 mt-1">
          Mis descansos
        </h1>
        <p className="text-sm text-slate-500 mt-2 leading-relaxed">
          Consulta los días de descanso asignados por administración.
        </p>
      </div>

      {nextRest && (
        <div
          className="rounded-3xl p-5 shadow-lg mb-5 border border-indigo-500/20"
          style={{
            background: "linear-gradient(135deg, #4f46e5 0%, #6d28d9 100%)",
            color: "#ffffff",
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="text-[10px] uppercase tracking-widest font-extrabold text-white/70">
                Próximo descanso
              </div>
              <div className="text-xl font-extrabold mt-2 capitalize text-white">
                {formatLongDate(nextRest.fecha)}
              </div>
            </div>

            <div className="w-12 h-12 rounded-2xl flex items-center justify-center text-white"
              style={{ backgroundColor: "rgba(255,255,255,0.18)" }}>
              <CalendarCheck2 className="w-6 h-6" />
            </div>
          </div>

          <div className="mt-5 rounded-2xl px-4 py-3"
            style={{
              backgroundColor: "rgba(255,255,255,0.14)",
              border: "1px solid rgba(255,255,255,0.18)",
            }}>
            <div className="text-sm font-bold text-white">
              {nextDays === 0
                ? "Hoy es tu día de descanso"
                : nextDays === 1
                  ? "Falta 1 día"
                  : `Faltan ${nextDays} días`}
            </div>
            <div className="text-xs mt-1" style={{ color: "rgba(255,255,255,0.82)" }}>
              {nextRest.servicio || "Sin servicio asignado"} · {nextRest.turno || "Sin jornada"}
            </div>
          </div>
        </div>
      )}

      {!isOnline && (
        <div className="rounded-2xl bg-amber-50 border border-amber-200 px-4 py-3 text-xs font-bold text-amber-800 mb-4">
          Sin conexión. Se muestran los descansos guardados en el dispositivo.
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="rounded-3xl bg-white border border-slate-200 p-8 text-center text-sm font-semibold text-slate-500">
          Cargando descansos...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-3xl bg-white border border-slate-200 p-8 text-center">
          <div className="w-16 h-16 rounded-2xl bg-indigo-50 text-indigo-700 flex items-center justify-center mx-auto">
            <CalendarDays className="w-7 h-7" />
          </div>
          <h2 className="text-lg font-extrabold text-slate-900 mt-4">
            Sin descansos próximos
          </h2>
          <p className="text-sm text-slate-500 mt-2">
            Cuando administración asigne una fecha, aparecerá en este apartado.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item, index) => {
            const remaining = daysUntil(item.fecha);
            const isToday = remaining === 0;

            return (
              <div
                key={item.id}
                className={cn(
                  "rounded-3xl border p-4 flex items-center gap-4",
                  isToday
                    ? "bg-emerald-50 border-emerald-200"
                    : "bg-white border-slate-200",
                )}
              >
                <div
                  className={cn(
                    "w-14 h-14 rounded-2xl flex flex-col items-center justify-center shrink-0",
                    isToday
                      ? "bg-emerald-100 text-emerald-800"
                      : index === 0
                        ? "bg-indigo-100 text-indigo-800"
                        : "bg-slate-100 text-slate-700",
                  )}
                >
                  <div className="text-[9px] font-extrabold uppercase">
                    {normalizeDate(item.fecha)
                      .toLocaleDateString("es-MX", { month: "short" })
                      .replace(".", "")}
                  </div>
                  <div className="text-xl font-extrabold leading-none mt-1">
                    {String(normalizeDate(item.fecha).getDate()).padStart(2, "0")}
                  </div>
                </div>

                <div className="min-w-0 flex-1">
                  <div className="text-sm font-extrabold text-slate-900 capitalize">
                    {formatLongDate(item.fecha)}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    {item.servicio || "Sin servicio asignado"}
                  </div>
                  <div className="text-[10px] font-bold text-slate-500 mt-1">
                    Jornada: {item.turno || "No disponible"}
                  </div>
                </div>

                <div
                  className={cn(
                    "text-[9px] uppercase tracking-widest font-extrabold text-right",
                    isToday ? "text-emerald-700" : "text-slate-500",
                  )}
                >
                  {isToday
                    ? "Hoy"
                    : remaining === 1
                      ? "1 día"
                      : `${remaining} días`}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}