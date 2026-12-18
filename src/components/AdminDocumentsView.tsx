import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  FileText,
  FolderOpen,
  Inbox,
  RefreshCw,
  Search,
  X,
  XCircle,
} from "lucide-react";
import { cn } from "../lib/utils";
import type { GuardDocumentState } from "./GuardDocumentsView";

/* ===================================================== */
/* PANEL ADMIN: DOCUMENTOS DEL PERSONAL                  */
/* Recibe los documentos que guardias, supervisores y    */
/* operativos envían desde la app y permite revisarlos.  */
/* ===================================================== */

type StaffRole = "guard" | "supervisor" | "operativo";

type DocFile = { index: number; nombre: string; mime: string; size: number };

type AdminDocument = {
  tipo: string;
  nombre: string;
  descripcion: string;
  requiere_vencimiento: boolean;
  id: number | null;
  estado: GuardDocumentState;
  dias_para_vencer: number | null;
  fecha_vencimiento: string | null;
  motivo_rechazo: string | null;
  enviado_en: string | null;
  revisado_en: string | null;
  archivos: DocFile[];
};

type InboxItem = AdminDocument & {
  user_id: number;
  guardia: string;
  numero_empleado: string;
  rol: StaffRole;
};

type Summary = {
  total: number;
  aprobados: number;
  por_atender: number;
  en_revision: number;
  porcentaje: number;
};

type Person = {
  user_id: number;
  nombre: string;
  numero_empleado: string;
  rol: StaffRole;
  activo: boolean;
  ultimo_envio: string | null;
  summary: Summary;
};

type Expediente = {
  user: { user_id: number; nombre: string; numero_empleado: string; rol: StaffRole; email: string };
  items: AdminDocument[];
  summary: Summary;
};

type Props = { apiUrl: string; token: string };

const ROLE_LABEL: Record<string, string> = {
  guard: "Guardia",
  supervisor: "Supervisor",
  operativo: "Operativo",
};

const STATE_STYLE: Record<GuardDocumentState, { label: string; className: string }> = {
  aprobado: { label: "Aprobado", className: "bg-emerald-50 text-emerald-800" },
  revision: { label: "En revisión", className: "bg-amber-50 text-amber-800" },
  rechazado: { label: "Rechazado", className: "bg-red-50 text-red-700" },
  pendiente: { label: "Sin enviar", className: "bg-slate-100 text-slate-600" },
  por_vencer: { label: "Por vencer", className: "bg-orange-50 text-orange-800" },
  vencido: { label: "Vencido", className: "bg-red-50 text-red-700" },
};

function formatDate(value: string | null, withTime = false) {
  if (!value) return "—";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("es-MX", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}

function formatSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function StateBadge({ estado }: { estado: GuardDocumentState }) {
  const style = STATE_STYLE[estado] || STATE_STYLE.pendiente;
  return (
    <span className={cn("inline-block px-2.5 py-1 rounded-lg text-[11px] font-bold", style.className)}>
      {style.label}
    </span>
  );
}

export default function AdminDocumentsView({ apiUrl, token }: Props) {
  const [tab, setTab] = useState<"inbox" | "people">("inbox");
  const [estado, setEstado] = useState<"revision" | "aprobado" | "rechazado" | "todos">("revision");
  const [rol, setRol] = useState<"" | StaffRole>("");
  const [search, setSearch] = useState("");

  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [expediente, setExpediente] = useState<Expediente | null>(null);
  const [expedienteLoading, setExpedienteLoading] = useState(false);

  const [rejecting, setRejecting] = useState<number | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [savingId, setSavingId] = useState<number | null>(null);

  const [preview, setPreview] = useState<{ url: string; mime: string; nombre: string } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const authHeaders = useMemo(() => ({ Authorization: `Bearer ${token}` }), [token]);

  const request = useCallback(
    async (path: string, init?: RequestInit) => {
      const response = await fetch(`${apiUrl}/api/guard-documents${path}`, {
        ...init,
        headers: { ...authHeaders, ...(init?.headers || {}) },
        cache: "no-store",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data?.success) {
        throw new Error(data?.error || "No se pudo completar la solicitud.");
      }
      return data;
    },
    [apiUrl, authHeaders],
  );

  const loadInbox = useCallback(async () => {
    const params = new URLSearchParams({ estado });
    if (rol) params.set("rol", rol);
    if (search.trim()) params.set("q", search.trim());
    const data = await request(`/admin/list?${params}`);
    setInbox(data.items || []);
  }, [estado, rol, search, request]);

  const loadPeople = useCallback(async () => {
    const params = new URLSearchParams();
    if (rol) params.set("rol", rol);
    const data = await request(`/admin/people?${params}`);
    setPeople(data.items || []);
  }, [rol, request]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      if (tab === "inbox") await loadInbox();
      else await loadPeople();
    } catch (err: any) {
      setError(err?.message || "No se pudieron cargar los documentos.");
    } finally {
      setLoading(false);
    }
  }, [tab, loadInbox, loadPeople]);

  // La búsqueda por texto se aplica con Enter o el botón; estado, rol y pestaña recargan solos.
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, estado, rol, token]);

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview.url);
    };
  }, [preview]);

  const openExpediente = async (userId: number) => {
    setExpedienteLoading(true);
    setExpediente(null);
    setError("");
    try {
      const data = await request(`/admin/user/${userId}`);
      setExpediente({ user: data.user, items: data.items || [], summary: data.summary });
    } catch (err: any) {
      setError(err?.message || "No se pudo cargar el expediente.");
    } finally {
      setExpedienteLoading(false);
    }
  };

  const openFile = async (docId: number, file: DocFile) => {
    setPreviewLoading(true);
    try {
      const response = await fetch(`${apiUrl}/api/guard-documents/file/${docId}/${file.index}`, {
        headers: authHeaders,
        cache: "no-store",
      });
      if (!response.ok) throw new Error("No se pudo abrir el archivo.");
      const blob = await response.blob();
      setPreview({ url: URL.createObjectURL(blob), mime: file.mime, nombre: file.nombre });
    } catch (err: any) {
      setError(err?.message || "No se pudo abrir el archivo.");
    } finally {
      setPreviewLoading(false);
    }
  };

  const review = async (docId: number, decision: "aprobado" | "rechazado") => {
    const motivo = rejectReason.trim();
    if (decision === "rechazado" && !motivo) {
      setError("Escribe el motivo del rechazo; la persona lo verá en su app.");
      return;
    }

    setSavingId(docId);
    setError("");
    setNotice("");
    try {
      await request(`/admin/${docId}/review`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, motivo: decision === "rechazado" ? motivo : "" }),
      });
      setNotice(decision === "aprobado" ? "Documento aprobado." : "Documento rechazado; se notificó el motivo.");
      setRejecting(null);
      setRejectReason("");
      await refresh();
      if (expediente) await openExpediente(expediente.user.user_id);
    } catch (err: any) {
      setError(err?.message || "No se pudo guardar la revisión.");
    } finally {
      setSavingId(null);
    }
  };

  const filteredPeople = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return people;
    return people.filter(
      (p) =>
        String(p.nombre || "").toLowerCase().includes(q) ||
        String(p.numero_empleado || "").toLowerCase().includes(q),
    );
  }, [people, search]);

  const renderFiles = (doc: AdminDocument) =>
    doc.id && doc.archivos.length ? (
      <div className="flex flex-wrap gap-2">
        {doc.archivos.map((file) => (
          <button
            key={file.index}
            onClick={() => void openFile(doc.id as number, file)}
            disabled={previewLoading}
            title={file.nombre}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold"
          >
            <Eye className="w-3.5 h-3.5" />
            {doc.archivos.length > 1 ? `Archivo ${file.index + 1}` : "Ver"}
            <span className="font-medium text-slate-400">{formatSize(file.size)}</span>
          </button>
        ))}
      </div>
    ) : (
      <span className="text-xs text-slate-400">—</span>
    );

  const renderActions = (doc: AdminDocument) => {
    if (!doc.id || doc.estado === "pendiente") return null;
    const busy = savingId === doc.id;

    if (rejecting === doc.id) {
      return (
        <div className="flex flex-col gap-2 min-w-[240px]">
          <textarea
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            maxLength={500}
            rows={2}
            autoFocus
            placeholder="Motivo del rechazo (ej. foto borrosa, documento vencido)"
            className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-red-300"
          />
          <div className="flex gap-2">
            <button
              onClick={() => void review(doc.id as number, "rechazado")}
              disabled={busy || !rejectReason.trim()}
              className="flex-1 px-3 py-2 rounded-lg bg-red-600 disabled:bg-red-200 text-white text-[11px] font-bold"
            >
              {busy ? "Guardando..." : "Confirmar rechazo"}
            </button>
            <button
              onClick={() => {
                setRejecting(null);
                setRejectReason("");
              }}
              className="px-3 py-2 rounded-lg bg-slate-100 text-slate-700 text-[11px] font-bold"
            >
              Cancelar
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-wrap gap-2">
        {doc.estado !== "aprobado" && doc.estado !== "por_vencer" && (
          <button
            onClick={() => void review(doc.id as number, "aprobado")}
            disabled={busy}
            className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 text-[11px] font-bold"
          >
            <CheckCircle2 className="w-3.5 h-3.5" /> Aprobar
          </button>
        )}
        {doc.estado !== "rechazado" && (
          <button
            onClick={() => {
              setRejecting(doc.id);
              setRejectReason("");
            }}
            disabled={busy}
            className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 text-[11px] font-bold"
          >
            <XCircle className="w-3.5 h-3.5" /> Rechazar
          </button>
        )}
      </div>
    );
  };

  const vencimiento = (doc: AdminDocument) => {
    if (!doc.requiere_vencimiento) return <span className="text-xs text-slate-400">No aplica</span>;
    if (!doc.fecha_vencimiento) return <span className="text-xs text-slate-400">—</span>;
    const days = doc.dias_para_vencer;
    return (
      <div className="text-xs">
        <div className="font-semibold text-slate-700">{formatDate(doc.fecha_vencimiento)}</div>
        {days !== null && (
          <div className={cn(days < 0 ? "text-red-600" : days <= 30 ? "text-orange-600" : "text-slate-400")}>
            {days < 0 ? `Venció hace ${Math.abs(days)} días` : `Faltan ${days} días`}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="bg-white shadow-xl p-8 border border-slate-100">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center">
            <FileText className="w-7 h-7" />
          </div>
          <div>
            <h2 className="text-xl font-bold text-slate-900">Documentos del personal</h2>
            <p className="text-sm text-slate-500">
              Documentos personales enviados desde la app por guardias, supervisores y operativos.
            </p>
          </div>
        </div>

        <div className="flex rounded-xl bg-slate-100 p-1">
          <button
            onClick={() => setTab("inbox")}
            className={cn(
              "inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-bold",
              tab === "inbox" ? "bg-white text-slate-900 shadow-sm" : "text-slate-500",
            )}
          >
            <Inbox className="w-4 h-4" /> Bandeja de revisión
          </button>
          <button
            onClick={() => setTab("people")}
            className={cn(
              "inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-bold",
              tab === "people" ? "bg-white text-slate-900 shadow-sm" : "text-slate-500",
            )}
          >
            <FolderOpen className="w-4 h-4" /> Expedientes
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3 mb-5">
        {tab === "inbox" && (
          <div>
            <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Estado</label>
            <select
              value={estado}
              onChange={(e) => setEstado(e.target.value as typeof estado)}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm font-semibold outline-none"
            >
              <option value="revision">Por revisar</option>
              <option value="aprobado">Aprobados</option>
              <option value="rechazado">Rechazados</option>
              <option value="todos">Todos</option>
            </select>
          </div>
        )}

        <div>
          <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Rol</label>
          <select
            value={rol}
            onChange={(e) => setRol(e.target.value as typeof rol)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm font-semibold outline-none"
          >
            <option value="">Todos</option>
            <option value="guard">Guardias</option>
            <option value="supervisor">Supervisores</option>
            <option value="operativo">Operativos</option>
          </select>
        </div>

        <div className="flex-1 min-w-[220px]">
          <label className="block text-[10px] font-bold uppercase tracking-widest text-slate-400 mb-2">Buscar</label>
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && tab === "inbox") void refresh();
              }}
              placeholder="Nombre o número de empleado"
              className="w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 py-2.5 text-sm font-semibold outline-none"
            />
          </div>
        </div>

        <button
          onClick={() => void refresh()}
          disabled={loading}
          className="inline-flex items-center gap-2 bg-slate-900 text-white px-4 py-2.5 rounded-xl font-bold text-sm"
        >
          <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
          {loading ? "Cargando..." : "Actualizar"}
        </button>
      </div>

      {(error || notice) && (
        <div
          className={cn(
            "mb-5 rounded-xl border p-3 text-sm font-semibold",
            error ? "bg-red-50 border-red-100 text-red-700" : "bg-emerald-50 border-emerald-100 text-emerald-700",
          )}
        >
          {error || notice}
        </div>
      )}

      {tab === "inbox" ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-widest text-slate-400 border-b border-slate-100">
                <th className="py-3 pr-4">Persona</th>
                <th className="py-3 pr-4">Documento</th>
                <th className="py-3 pr-4">Enviado</th>
                <th className="py-3 pr-4">Vencimiento</th>
                <th className="py-3 pr-4">Estado</th>
                <th className="py-3 pr-4">Archivos</th>
                <th className="py-3">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {inbox.length ? (
                inbox.map((doc) => (
                  <tr key={doc.id} className="border-b border-slate-50 align-top">
                    <td className="py-4 pr-4">
                      <button
                        onClick={() => void openExpediente(doc.user_id)}
                        className="text-left font-bold text-slate-900 hover:text-[#0b9fc0]"
                      >
                        {doc.guardia}
                      </button>
                      <div className="text-xs text-slate-400">
                        {ROLE_LABEL[doc.rol] || doc.rol} · {doc.numero_empleado || "s/n"}
                      </div>
                    </td>
                    <td className="py-4 pr-4">
                      <div className="font-semibold text-slate-800 text-sm">{doc.nombre}</div>
                      {doc.motivo_rechazo && (
                        <div className="text-xs text-red-600 mt-1 max-w-[220px]">Motivo: {doc.motivo_rechazo}</div>
                      )}
                    </td>
                    <td className="py-4 pr-4 text-xs text-slate-600">{formatDate(doc.enviado_en, true)}</td>
                    <td className="py-4 pr-4">{vencimiento(doc)}</td>
                    <td className="py-4 pr-4"><StateBadge estado={doc.estado} /></td>
                    <td className="py-4 pr-4">{renderFiles(doc)}</td>
                    <td className="py-4">{renderActions(doc)}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="p-12 text-center text-slate-400 italic">
                    {loading
                      ? "Cargando documentos..."
                      : estado === "revision"
                        ? "No hay documentos pendientes de revisar."
                        : "No hay documentos con estos filtros."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead>
              <tr className="text-[10px] font-bold uppercase tracking-widest text-slate-400 border-b border-slate-100">
                <th className="py-3 pr-4">Persona</th>
                <th className="py-3 pr-4">Rol</th>
                <th className="py-3 pr-4">Avance</th>
                <th className="py-3 pr-4">Por revisar</th>
                <th className="py-3 pr-4">Por atender</th>
                <th className="py-3 pr-4">Último envío</th>
                <th className="py-3"></th>
              </tr>
            </thead>
            <tbody>
              {filteredPeople.length ? (
                filteredPeople.map((p) => (
                  <tr key={p.user_id} className="border-b border-slate-50">
                    <td className="py-3 pr-4">
                      <div className="font-bold text-slate-900">{p.nombre}</div>
                      <div className="text-xs text-slate-400">
                        {p.numero_empleado || "s/n"}
                        {!p.activo && " · Inactivo"}
                      </div>
                    </td>
                    <td className="py-3 pr-4 text-sm text-slate-600">{ROLE_LABEL[p.rol] || p.rol}</td>
                    <td className="py-3 pr-4 min-w-[160px]">
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-2 rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className={cn(
                              "h-full rounded-full",
                              p.summary.porcentaje === 100 ? "bg-emerald-500" : "bg-[#0dcaf2]",
                            )}
                            style={{ width: `${p.summary.porcentaje}%` }}
                          />
                        </div>
                        <span className="text-xs font-bold text-slate-600 tabular-nums">
                          {p.summary.aprobados}/{p.summary.total}
                        </span>
                      </div>
                    </td>
                    <td className="py-3 pr-4">
                      {p.summary.en_revision ? (
                        <span className="px-2 py-1 rounded-lg bg-amber-50 text-amber-800 text-xs font-bold">
                          {p.summary.en_revision}
                        </span>
                      ) : (
                        <span className="text-xs text-slate-400">0</span>
                      )}
                    </td>
                    <td className="py-3 pr-4 text-sm text-slate-600 tabular-nums">{p.summary.por_atender}</td>
                    <td className="py-3 pr-4 text-xs text-slate-600">{formatDate(p.ultimo_envio, true)}</td>
                    <td className="py-3 text-right">
                      <button
                        onClick={() => void openExpediente(p.user_id)}
                        className="px-3 py-2 rounded-lg bg-slate-900 text-white text-[11px] font-bold"
                      >
                        Ver expediente
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="p-12 text-center text-slate-400 italic">
                    {loading ? "Cargando expedientes..." : "No hay personal con estos filtros."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {(expediente || expedienteLoading) && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/50 flex items-start justify-center p-6 overflow-y-auto"
          onClick={() => {
            setExpediente(null);
            setRejecting(null);
          }}
        >
          <div
            className="w-full max-w-5xl bg-white shadow-2xl rounded-2xl p-8 my-8"
            onClick={(e) => e.stopPropagation()}
          >
            {expedienteLoading || !expediente ? (
              <div className="p-12 text-center text-slate-400">Cargando expediente...</div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-4 mb-6">
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Expediente</p>
                    <h3 className="text-2xl font-bold text-slate-900">{expediente.user.nombre}</h3>
                    <p className="text-sm text-slate-500">
                      {ROLE_LABEL[expediente.user.rol] || expediente.user.rol} ·{" "}
                      {expediente.user.numero_empleado || "s/n"} · {expediente.summary.aprobados} de{" "}
                      {expediente.summary.total} aprobados
                    </p>
                  </div>
                  <button
                    onClick={() => {
                      setExpediente(null);
                      setRejecting(null);
                    }}
                    aria-label="Cerrar expediente"
                    className="w-10 h-10 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="text-[10px] font-bold uppercase tracking-widest text-slate-400 border-b border-slate-100">
                        <th className="py-3 pr-4">Documento</th>
                        <th className="py-3 pr-4">Estado</th>
                        <th className="py-3 pr-4">Enviado</th>
                        <th className="py-3 pr-4">Vencimiento</th>
                        <th className="py-3 pr-4">Archivos</th>
                        <th className="py-3">Acciones</th>
                      </tr>
                    </thead>
                    <tbody>
                      {expediente.items.map((doc) => (
                        <tr key={doc.tipo} className="border-b border-slate-50 align-top">
                          <td className="py-3 pr-4">
                            <div className="font-semibold text-slate-800 text-sm">{doc.nombre}</div>
                            <div className="text-xs text-slate-400">{doc.descripcion}</div>
                            {doc.motivo_rechazo && (
                              <div className="text-xs text-red-600 mt-1">Motivo: {doc.motivo_rechazo}</div>
                            )}
                          </td>
                          <td className="py-3 pr-4"><StateBadge estado={doc.estado} /></td>
                          <td className="py-3 pr-4 text-xs text-slate-600">{formatDate(doc.enviado_en, true)}</td>
                          <td className="py-3 pr-4">{vencimiento(doc)}</td>
                          <td className="py-3 pr-4">{renderFiles(doc)}</td>
                          <td className="py-3">{renderActions(doc)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {preview && (
        <div className="fixed inset-0 z-50 bg-slate-900/80 flex flex-col p-6" onClick={() => setPreview(null)}>
          <div className="flex items-center justify-between gap-4 text-white mb-4" onClick={(e) => e.stopPropagation()}>
            <span className="font-bold truncate">{preview.nombre}</span>
            <div className="flex gap-2">
              <a
                href={preview.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-sm font-bold"
              >
                <ExternalLink className="w-4 h-4" /> Abrir en otra pestaña
              </a>
              <button
                onClick={() => setPreview(null)}
                aria-label="Cerrar vista previa"
                className="w-10 h-10 rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>
          <div className="flex-1 flex items-center justify-center min-h-0" onClick={(e) => e.stopPropagation()}>
            {preview.mime === "application/pdf" ? (
              <iframe src={preview.url} title={preview.nombre} className="w-full h-full max-w-5xl bg-white rounded-xl" />
            ) : (
              <img src={preview.url} alt={preview.nombre} className="max-w-full max-h-full object-contain rounded-xl" />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
