import React, { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  CalendarDays,
  Clock3,
  MapPinned,
  RefreshCw,
  ClipboardList,
  CircleAlert,
  ChevronLeft,
  ChevronRight,
  X,
} from "lucide-react";

type ScheduleStatus = "pendiente" | "realizada" | "cancelada" | string;

type ScheduledSupervision = {
  id: number;
  fecha: string;
  hora: string;
  hora_fin?: string | null;
  observaciones?: string | null;
  estado: ScheduleStatus;
  servicio_id: number;
  servicio_nombre: string;
  servicio_direccion?: string | null;
  created_at?: string;
  updated_at?: string;
};

type Props = {
  apiUrl: string;
  token: string;
  onBack: () => void;
  onAttend?: (item: ScheduledSupervision) => void;
};

const cx = (...classes: Array<string | false | null | undefined>) =>
  classes.filter(Boolean).join(" ");

function toDateKey(value?: string | null) {
  if (!value) return "";
  const raw = String(value);

  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return raw.slice(0, 10);
  }

  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;

  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");

  return `${yyyy}-${mm}-${dd}`;
}

function formatDate(value?: string | null) {
  const key = toDateKey(value);
  if (!key) return "Fecha no disponible";

  const [year, month, day] = key.split("-").map(Number);
  const d = new Date(year, month - 1, day);

  if (Number.isNaN(d.getTime())) return key;

  return d.toLocaleDateString("es-MX", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  });
}

function formatShortDate(value?: string | null) {
  const key = toDateKey(value);
  if (!key) return "--/--";

  const [year, month, day] = key.split("-").map(Number);
  const d = new Date(year, month - 1, day);

  if (Number.isNaN(d.getTime())) return key;

  return d.toLocaleDateString("es-MX", {
    day: "2-digit",
    month: "short",
  });
}

function formatTime(value?: string | null) {
  if (!value) return "--:--";

  const raw = String(value);

  if (/^\d{2}:\d{2}/.test(raw)) {
    const [hh, mm] = raw.split(":");
    return `${hh}:${mm}`;
  }

  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 5);

  return d.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function todayKey() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function isToday(value?: string | null) {
  return toDateKey(value) === todayKey();
}

function isUpcoming(value?: string | null) {
  const key = toDateKey(value);
  if (!key) return false;
  return key >= todayKey();
}

function statusLabel(status?: string) {
  const value = String(status || "pendiente").toLowerCase();

  if (value === "realizada") return "Realizada";
  if (value === "cancelada") return "Cancelada";
  return "Pendiente";
}

function statusClass(status?: string) {
  const value = String(status || "pendiente").toLowerCase();

  if (value === "realizada") return "bg-emerald-50 text-emerald-700 border-emerald-100";
  if (value === "cancelada") return "bg-red-50 text-red-700 border-red-100";
  return "bg-amber-50 text-amber-700 border-amber-100";
}

export default function SupervisorScheduleSimple({
  apiUrl,
  token,
  onBack,
  onAttend,
}: Props) {
  const [items, setItems] = useState<ScheduledSupervision[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"upcoming" | "today" | "all">("upcoming");

  const fetchSchedule = async () => {
    if (!token) return;

    setLoading(true);
    setError("");

    try {
      const res = await fetch(`${apiUrl}/api/supervision/my-schedule`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          
          Authorization: `Bearer ${token}`,
        },
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok || (!data.ok && !data.success)) {
        throw new Error(
          data.message ||
            data.error ||
            "No se pudo cargar tu calendario de supervisiones."
        );
      }

      const rawItems = Array.isArray(data.data)
        ? data.data
        : Array.isArray(data.items)
        ? data.items
        : [];

      const normalized = rawItems
        .map((item: any) => ({
          id: Number(item.id),
          fecha: String(item.fecha || ""),
          hora: String(item.hora || ""),
          hora_fin: item.hora_fin || null,
          observaciones: item.observaciones || null,
          estado: item.estado || "pendiente",
          servicio_id: Number(item.servicio_id),
          servicio_nombre: item.servicio_nombre || "Servicio no disponible",
          servicio_direccion: item.servicio_direccion || null,
          created_at: item.created_at,
          updated_at: item.updated_at,
        }))
        .sort((a: ScheduledSupervision, b: ScheduledSupervision) => {
          const aTime = `${toDateKey(a.fecha)} ${formatTime(a.hora)}`;
          const bTime = `${toDateKey(b.fecha)} ${formatTime(b.hora)}`;
          return aTime.localeCompare(bTime);
        });

      setItems(normalized);
    } catch (err: any) {
      console.error("[SUPERVISOR SCHEDULE ERROR]", err);
      setItems([]);
      setError(err?.message || "No se pudo cargar tu calendario.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSchedule();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const filteredItems = useMemo(() => {
    if (filter === "today") {
      return items.filter((item) => isToday(item.fecha));
    }

    if (filter === "upcoming") {
      return items.filter(
        (item) =>
          isUpcoming(item.fecha) &&
          String(item.estado || "pendiente").toLowerCase() !== "cancelada"
      );
    }

    return items;
  }, [filter, items]);

  const todayItemsCount = items.filter((item) => isToday(item.fecha)).length;
  const upcomingItemsCount = items.filter(
    (item) =>
      isUpcoming(item.fecha) &&
      String(item.estado || "pendiente").toLowerCase() !== "cancelada"
  ).length;

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col p-6 font-sans max-w-md mx-auto">
      <div className="flex items-center justify-between mb-6">
        <button
          onClick={onBack}
          className="w-11 h-11 rounded-2xl bg-white border border-slate-100 shadow-sm flex items-center justify-center text-slate-700 active:scale-95 transition"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <button
          onClick={fetchSchedule}
          disabled={loading}
          className={cx(
            "h-11 px-4 rounded-2xl border border-slate-100 shadow-sm flex items-center gap-2 text-xs font-extrabold uppercase tracking-widest transition",
            loading
              ? "bg-slate-100 text-slate-400 cursor-not-allowed"
              : "bg-white text-slate-700 active:scale-95"
          )}
        >
          <RefreshCw className={cx("w-4 h-4", loading && "animate-spin")} />
          Actualizar
        </button>
      </div>

      <div className="bg-slate-900 p-6 text-white shadow-xl mb-5 relative overflow-hidden">
        <div className="absolute -right-10 -top-10 w-36 h-36 rounded-full bg-[#0dcaf2]/20" />
        <div className="absolute -left-12 -bottom-12 w-40 h-40 rounded-full bg-white/5" />

        <div className="relative">
          <div className="w-14 h-14 rounded-2xl bg-white/10 border border-white/10 flex items-center justify-center mb-5">
            <CalendarDays className="w-7 h-7 text-[#0dcaf2]" />
          </div>

          <p className="text-[10px] font-extrabold uppercase tracking-[0.22em] text-[#0dcaf2]">
            Calendario
          </p>

          <h1 className="text-3xl font-extrabold mt-2 leading-tight">
            Mis supervisiones
          </h1>

          <p className="text-sm text-white/60 mt-3 leading-relaxed">
            Consulta las supervisiones que el administrador programó para ti.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 mb-5">
        <div className="bg-white rounded-3xl p-4 border border-slate-100 shadow-sm">
          <div className="flex items-center gap-2 text-slate-400">
            <CalendarDays className="w-4 h-4" />
            <span className="text-[10px] font-bold uppercase tracking-widest">Hoy</span>
          </div>
          <div className="text-3xl font-extrabold text-slate-900 mt-3">
            {loading ? "..." : todayItemsCount}
          </div>
          <div className="text-xs text-slate-500 mt-1">Programadas</div>
        </div>

        <div className="bg-white rounded-3xl p-4 border border-slate-100 shadow-sm">
          <div className="flex items-center gap-2 text-slate-400">
            <ClipboardList className="w-4 h-4" />
            <span className="text-[10px] font-bold uppercase tracking-widest">Próximas</span>
          </div>
          <div className="text-3xl font-extrabold text-slate-900 mt-3">
            {loading ? "..." : upcomingItemsCount}
          </div>
          <div className="text-xs text-slate-500 mt-1">Pendientes</div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2 mb-5">
        <button
          onClick={() => setFilter("upcoming")}
          className={cx(
            "py-3 rounded-2xl text-xs font-extrabold uppercase tracking-widest border transition",
            filter === "upcoming"
              ? "bg-slate-900 text-white border-slate-900"
              : "bg-white text-slate-500 border-slate-100"
          )}
        >
          Próximas
        </button>

        <button
          onClick={() => setFilter("today")}
          className={cx(
            "py-3 rounded-2xl text-xs font-extrabold uppercase tracking-widest border transition",
            filter === "today"
              ? "bg-slate-900 text-white border-slate-900"
              : "bg-white text-slate-500 border-slate-100"
          )}
        >
          Hoy
        </button>

        <button
          onClick={() => setFilter("all")}
          className={cx(
            "py-3 rounded-2xl text-xs font-extrabold uppercase tracking-widest border transition",
            filter === "all"
              ? "bg-slate-900 text-white border-slate-900"
              : "bg-white text-slate-500 border-slate-100"
          )}
        >
          Todas
        </button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-100 text-red-700 rounded-2xl p-4 text-sm font-semibold mb-5 flex items-start gap-3">
          <CircleAlert className="w-5 h-5 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {loading && (
        <div className="bg-white border border-slate-100 shadow-sm p-8 text-center">
          <div className="w-10 h-10 rounded-full border-4 border-slate-100 border-t-[#0dcaf2] animate-spin mx-auto" />
          <p className="text-sm font-bold text-slate-500 mt-4">
            Cargando calendario...
          </p>
        </div>
      )}

      {!loading && !error && filteredItems.length === 0 && (
        <div className="bg-white border border-slate-100 shadow-sm p-8 text-center">
          <div className="w-16 h-16 rounded-3xl bg-slate-100 text-slate-500 flex items-center justify-center mx-auto">
            <CalendarDays className="w-8 h-8" />
          </div>

          <h2 className="text-lg font-extrabold text-slate-900 mt-5">
            Sin supervisiones
          </h2>

          <p className="text-sm text-slate-500 mt-2 leading-relaxed">
            No hay supervisiones programadas para este filtro.
          </p>
        </div>
      )}

      {!loading && !error && filteredItems.length > 0 && (
        <div className="space-y-4">
          {filteredItems.map((item) => (
            <div
              key={item.id}
              className="bg-white border border-slate-100 shadow-sm p-5"
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-[10px] font-extrabold uppercase tracking-widest text-slate-400">
                    {formatShortDate(item.fecha)}
                  </div>

                  <h2 className="text-xl font-extrabold text-slate-900 mt-1 leading-tight">
                    {item.servicio_nombre}
                  </h2>
                </div>

                <span
                  className={cx(
                    "px-3 py-1 rounded-full border text-[10px] font-extrabold uppercase tracking-widest shrink-0",
                    statusClass(item.estado)
                  )}
                >
                  {statusLabel(item.estado)}
                </span>
              </div>

              <div className="mt-5 space-y-3">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-xl bg-indigo-50 text-indigo-700 flex items-center justify-center shrink-0">
                    <CalendarDays className="w-4 h-4" />
                  </div>

                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Fecha
                    </div>
                    <div className="text-sm font-bold text-slate-800 capitalize">
                      {formatDate(item.fecha)}
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-xl bg-cyan-50 text-[#0dcaf2] flex items-center justify-center shrink-0">
                    <Clock3 className="w-4 h-4" />
                  </div>

                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Horario
                    </div>
                    <div className="text-sm font-bold text-slate-800">
                      Entrada {formatTime(item.hora)}
                      {item.hora_fin ? ` • Salida ${formatTime(item.hora_fin)}` : ""}
                    </div>
                  </div>
                </div>

                {item.servicio_direccion && (
                  <div className="flex items-start gap-3">
                    <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
                      <MapPinned className="w-4 h-4" />
                    </div>

                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                        Dirección
                      </div>
                      <div className="text-sm font-semibold text-slate-700 leading-relaxed">
                        {item.servicio_direccion}
                      </div>
                    </div>
                  </div>
                )}

                {item.observaciones && (
                  <div className="bg-slate-50 rounded-2xl p-4 border border-slate-100">
                    <div className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Observaciones
                    </div>
                    <div className="text-sm font-semibold text-slate-700 mt-1 leading-relaxed">
                      {item.observaciones}
                    </div>
                  </div>
                )}
              </div>

              {String(item.estado || "pendiente").toLowerCase() !== "cancelada" &&
                String(item.estado || "pendiente").toLowerCase() !== "realizada" && (
                  <button
                    type="button"
                    onClick={() => onAttend?.(item)}
                    className="w-full mt-5 py-4 rounded-2xl bg-[#0dcaf2] text-white font-extrabold text-sm uppercase tracking-widest shadow-lg shadow-cyan-500/20 active:scale-[0.99] transition inline-flex items-center justify-center gap-2"
                  >
                    Atender supervisión
                    <ArrowUpRight className="w-4 h-4" />
                  </button>
                )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
