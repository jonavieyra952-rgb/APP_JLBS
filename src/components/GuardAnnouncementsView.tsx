import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Megaphone,
  RefreshCw,
} from "lucide-react";
import { cn } from "../lib/utils";

export type GuardAnnouncement = {
  id: number;
  titulo: string;
  mensaje: string;
  prioridad: "normal" | "importante" | "urgente";
  destino_tipo: "todos" | "servicio" | "guardia";
  servicio_id?: number | null;
  servicio_nombre?: string | null;
  fecha_inicio: string;
  fecha_fin?: string | null;
  creado_en: string;
  leido: number;
  leido_en?: string | null;
};

type Props = {
  items: GuardAnnouncement[];
  loading: boolean;
  isOnline: boolean;
  onBack: () => void;
  onRefresh: () => void | Promise<void>;
  onRead: (id: number) => void | Promise<void>;
};

function formatDate(value?: string | null) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "Sin fecha";

  return date.toLocaleString("es-MX", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function priorityClasses(priority: GuardAnnouncement["prioridad"]) {
  if (priority === "urgente") {
    return {
      card: "border-red-200 bg-red-50",
      badge: "bg-red-100 text-red-700 border-red-200",
      icon: "bg-red-100 text-red-700",
      label: "Urgente",
    };
  }

  if (priority === "importante") {
    return {
      card: "border-amber-200 bg-amber-50",
      badge: "bg-amber-100 text-amber-700 border-amber-200",
      icon: "bg-amber-100 text-amber-700",
      label: "Importante",
    };
  }

  return {
    card: "border-slate-200 bg-white",
    badge: "bg-cyan-50 text-cyan-700 border-cyan-100",
    icon: "bg-cyan-50 text-cyan-700",
    label: "Informativo",
  };
}

export default function GuardAnnouncementsView({
  items,
  loading,
  isOnline,
  onBack,
  onRefresh,
  onRead,
}: Props) {
  const unreadCount = items.filter((item) => Number(item.leido) !== 1).length;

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
        <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-cyan-600">
          Información administrativa
        </div>
        <h1 className="text-3xl font-extrabold text-slate-900 mt-1">
          Comunicados
        </h1>
        <p className="text-sm text-slate-500 mt-2 leading-relaxed">
          Consulta avisos generales, instrucciones del servicio y mensajes dirigidos a tu cuenta.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 mb-5">
        <div className="rounded-2xl bg-white border border-slate-200 p-4">
          <div className="text-[9px] uppercase tracking-widest font-bold text-slate-400">
            Pendientes
          </div>
          <div className="text-2xl font-extrabold text-slate-900 mt-1">
            {unreadCount}
          </div>
        </div>

        <div className="rounded-2xl bg-white border border-slate-200 p-4">
          <div className="text-[9px] uppercase tracking-widest font-bold text-slate-400">
            Conexión
          </div>
          <div
            className={cn(
              "text-sm font-extrabold mt-2",
              isOnline ? "text-emerald-700" : "text-red-700",
            )}
          >
            {isOnline ? "En línea" : "Mostrando caché"}
          </div>
        </div>
      </div>

      {loading && items.length === 0 ? (
        <div className="rounded-3xl bg-white border border-slate-200 p-8 text-center text-sm font-semibold text-slate-500">
          Cargando comunicados...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-3xl bg-white border border-slate-200 p-8 text-center">
          <div className="w-16 h-16 rounded-2xl bg-cyan-50 text-cyan-700 flex items-center justify-center mx-auto">
            <Megaphone className="w-7 h-7" />
          </div>
          <h2 className="text-lg font-extrabold text-slate-900 mt-4">
            Sin comunicados vigentes
          </h2>
          <p className="text-sm text-slate-500 mt-2">
            Los avisos publicados por administración aparecerán aquí.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {items.map((item) => {
            const styles = priorityClasses(item.prioridad);
            const isRead = Number(item.leido) === 1;

            return (
              <article
                key={item.id}
                className={cn(
                  "rounded-3xl border p-5 shadow-sm",
                  styles.card,
                  !isRead && "ring-2 ring-cyan-100",
                )}
              >
                <div className="flex items-start gap-3">
                  <div
                    className={cn(
                      "w-11 h-11 rounded-2xl flex items-center justify-center shrink-0",
                      styles.icon,
                    )}
                  >
                    {item.prioridad === "urgente" ? (
                      <AlertTriangle className="w-5 h-5" />
                    ) : (
                      <Megaphone className="w-5 h-5" />
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "px-2.5 py-1 rounded-full border text-[9px] uppercase tracking-widest font-extrabold",
                          styles.badge,
                        )}
                      >
                        {styles.label}
                      </span>

                      {!isRead && (
                        <span className="text-[9px] uppercase tracking-widest font-extrabold text-cyan-700">
                          Nuevo
                        </span>
                      )}
                    </div>

                    <h2 className="text-lg font-extrabold text-slate-900 mt-3 leading-tight">
                      {item.titulo}
                    </h2>

                    <p className="text-sm text-slate-700 mt-3 leading-relaxed whitespace-pre-wrap">
                      {item.mensaje}
                    </p>

                    <div className="text-[10px] text-slate-500 mt-4">
                      Publicado: {formatDate(item.fecha_inicio)}
                    </div>

                    {item.servicio_nombre && (
                      <div className="text-[10px] font-bold text-slate-600 mt-1">
                        Servicio: {item.servicio_nombre}
                      </div>
                    )}

                    {!isRead ? (
                      <button
                        type="button"
                        onClick={() => void onRead(item.id)}
                        className="mt-4 w-full py-3 rounded-2xl bg-slate-900 text-white text-xs font-extrabold inline-flex items-center justify-center gap-2"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        MARCAR COMO LEÍDO
                      </button>
                    ) : (
                      <div className="mt-4 inline-flex items-center gap-2 text-[10px] font-extrabold uppercase tracking-widest text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" />
                        Leído
                      </div>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}