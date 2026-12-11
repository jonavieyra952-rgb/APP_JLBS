import { type ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import { Camera, CameraResultType, CameraSource } from "@capacitor/camera";
import {
  AlertTriangle,
  ArrowLeft,
  Camera as CameraIcon,
  CheckCircle2,
  ChevronRight,
  Clock3,
  FileText,
  FolderUp,
  Lock,
  RefreshCw,
  RotateCcw,
  Send,
  X,
} from "lucide-react";
import { cn } from "../lib/utils";

export type GuardDocumentState =
  | "pendiente"
  | "revision"
  | "aprobado"
  | "rechazado"
  | "por_vencer"
  | "vencido";

export type GuardDocument = {
  tipo: string;
  nombre: string;
  descripcion: string;
  requiere_vencimiento: boolean;
  max_archivos: number;
  requisitos: string[];
  id: number | null;
  estado: GuardDocumentState;
  dias_para_vencer: number | null;
  fecha_vencimiento: string | null;
  motivo_rechazo: string | null;
  enviado_en: string | null;
  puede_subir: boolean;
};

export type GuardDocumentsSummary = {
  total: number;
  aprobados: number;
  por_atender: number;
  en_revision: number;
  porcentaje: number;
};

type Props = {
  apiUrl: string;
  token: string;
  isOnline: boolean;
  onBack: () => void;
  onSummaryChange?: (summary: GuardDocumentsSummary) => void;
};

type PickedFile = {
  blob: Blob;
  name: string;
  type: string;
  previewUrl: string | null;
};

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ACCEPTED_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

const STATE_STYLE: Record<GuardDocumentState, { label: string; className: string }> = {
  aprobado: { label: "Aprobado", className: "bg-emerald-50 text-emerald-800" },
  revision: { label: "En revisión", className: "bg-amber-50 text-amber-800" },
  rechazado: { label: "Rechazado", className: "bg-red-50 text-red-700" },
  pendiente: { label: "Pendiente", className: "bg-slate-100 text-slate-600" },
  por_vencer: { label: "Por vencer", className: "bg-orange-50 text-orange-800" },
  vencido: { label: "Vencido", className: "bg-red-50 text-red-700" },
};

const STATE_ORDER: Record<GuardDocumentState, number> = {
  rechazado: 0,
  vencido: 1,
  por_vencer: 2,
  pendiente: 3,
  revision: 4,
  aprobado: 5,
};

function formatDate(value: string | null) {
  if (!value) return "";
  const [y, m, d] = String(value).slice(0, 10).split("-").map(Number);
  const date = new Date(y, m - 1, d);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("es-MX", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function todayInputValue() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function documentHint(doc: GuardDocument) {
  switch (doc.estado) {
    case "revision":
      return doc.enviado_en ? "Enviado, RH lo está revisando" : "En revisión";
    case "rechazado":
      return "Revisa el motivo y vuelve a subirlo";
    case "por_vencer":
      return doc.dias_para_vencer === 0
        ? "Vence hoy"
        : `Vence en ${doc.dias_para_vencer} día(s)`;
    case "vencido":
      return `Venció el ${formatDate(doc.fecha_vencimiento)}`;
    case "aprobado":
      return doc.fecha_vencimiento
        ? `Vigente hasta ${formatDate(doc.fecha_vencimiento)}`
        : "Validado por RH";
    default:
      return doc.descripcion;
  }
}

async function parseJson(response: Response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export default function GuardDocumentsView({
  apiUrl,
  token,
  isOnline,
  onBack,
  onSummaryChange,
}: Props) {
  const [items, setItems] = useState<GuardDocument[]>([]);
  const [summary, setSummary] = useState<GuardDocumentsSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");

  const [selectedType, setSelectedType] = useState<string | null>(null);
  const [step, setStep] = useState<"list" | "detail" | "preview">("list");
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [expiryDate, setExpiryDate] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selected = useMemo(
    () => items.find((item) => item.tipo === selectedType) || null,
    [items, selectedType],
  );

  const sortedItems = useMemo(
    () => [...items].sort((a, b) => STATE_ORDER[a.estado] - STATE_ORDER[b.estado]),
    [items],
  );

  const applyResponse = (data: any) => {
    const nextItems = Array.isArray(data.items) ? data.items : [];
    setItems(nextItems);
    if (data.summary) {
      setSummary(data.summary);
      onSummaryChange?.(data.summary);
    }
  };

  const load = async () => {
    if (!isOnline) {
      setError("Sin conexión. Conéctate para ver y subir tus documentos.");
      return;
    }

    setLoading(true);
    setError("");

    try {
      const response = await fetch(`${apiUrl}/api/guard-documents`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data: any = await parseJson(response);

      if (!response.ok || !data.success) {
        throw new Error(data.error || "No se pudieron cargar tus documentos.");
      }

      applyResponse(data);
    } catch (err: any) {
      setError(err?.message || "No se pudieron cargar tus documentos.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOnline]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(""), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const clearFiles = () => {
    setFiles((current) => {
      current.forEach((file) => file.previewUrl && URL.revokeObjectURL(file.previewUrl));
      return [];
    });
  };

  useEffect(() => () => clearFiles(), []);

  const openDocument = (doc: GuardDocument) => {
    clearFiles();
    setSelectedType(doc.tipo);
    setExpiryDate("");
    setActionError("");
    setToast("");
    setStep("detail");
  };

  const backToList = () => {
    clearFiles();
    setSelectedType(null);
    setActionError("");
    setStep("list");
  };

  const addFile = (blob: Blob, name: string) => {
    const type = blob.type || (name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/jpeg");

    if (!ACCEPTED_TYPES.includes(type)) {
      setActionError("Formato no permitido. Usa PDF, JPG o PNG.");
      return;
    }

    if (blob.size > MAX_FILE_BYTES) {
      setActionError("El archivo pesa más de 10 MB. Elige uno más ligero.");
      return;
    }

    const maxFiles = selected?.max_archivos || 1;

    setFiles((current) => {
      const base = current.length >= maxFiles ? [] : current;
      if (current.length >= maxFiles) {
        current.forEach((file) => file.previewUrl && URL.revokeObjectURL(file.previewUrl));
      }
      return [
        ...base,
        {
          blob,
          name,
          type,
          previewUrl: type.startsWith("image/") ? URL.createObjectURL(blob) : null,
        },
      ];
    });

    setActionError("");
    setStep("preview");
  };

  const takePhoto = async () => {
    setActionError("");

    try {
      const permissions = await Camera.requestPermissions();
      if (permissions.camera !== "granted") {
        throw new Error("Debes permitir la cámara para tomar la foto.");
      }

      const photo = await Camera.getPhoto({
        quality: 85,
        width: 2000,
        allowEditing: false,
        correctOrientation: true,
        resultType: CameraResultType.Uri,
        source: CameraSource.Camera,
      });

      if (!photo.webPath) throw new Error("No se pudo obtener la foto.");

      const response = await fetch(photo.webPath);
      const blob = await response.blob();
      const ext = photo.format === "png" ? "png" : "jpg";
      addFile(
        blob.type ? blob : new Blob([blob], { type: ext === "png" ? "image/png" : "image/jpeg" }),
        `${selected?.tipo || "documento"}-${Date.now()}.${ext}`,
      );
    } catch (err: any) {
      const message = String(err?.message || "");
      if (/cancel/i.test(message)) return;
      setActionError(message || "No se pudo tomar la foto.");
    }
  };

  const onFileChosen = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) addFile(file, file.name);
  };

  const removeFile = (index: number) => {
    setFiles((current) => {
      const target = current[index];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      const next = current.filter((_, i) => i !== index);
      if (!next.length) setStep("detail");
      return next;
    });
  };

  const submit = async () => {
    if (!selected || !files.length) return;

    if (!isOnline) {
      setActionError("Sin conexión. Intenta enviarlo cuando tengas internet.");
      return;
    }

    if (selected.requiere_vencimiento && !expiryDate) {
      setActionError("Indica la fecha de vencimiento del documento.");
      return;
    }

    setBusy(true);
    setActionError("");

    try {
      const form = new FormData();
      files.forEach((file) => form.append("archivos", file.blob, file.name));
      if (selected.requiere_vencimiento) form.append("fecha_vencimiento", expiryDate);

      const response = await fetch(
        `${apiUrl}/api/guard-documents/${encodeURIComponent(selected.tipo)}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: form,
        },
      );
      const data: any = await parseJson(response);

      if (!response.ok || !data.success) {
        throw new Error(data.error || "No se pudo enviar el documento.");
      }

      applyResponse(data);
      const name = selected.nombre;
      backToList();
      setToast(`${name} enviado. RH lo revisará en 24–48 h.`);
    } catch (err: any) {
      setActionError(err?.message || "No se pudo enviar el documento.");
    } finally {
      setBusy(false);
    }
  };

  const hiddenInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="application/pdf,image/jpeg,image/png,image/webp"
      className="hidden"
      onChange={onFileChosen}
    />
  );

  /* ================= PANTALLA: VISTA PREVIA ================= */

  if (step === "preview" && selected) {
    const canAddAnother = files.length < selected.max_archivos;

    return (
      <div className="min-h-screen bg-slate-50 p-5 font-sans max-w-md mx-auto">
        {hiddenInput}
        <div className="flex items-center gap-3 mb-6">
          <button
            type="button"
            onClick={() => {
              clearFiles();
              setStep("detail");
            }}
            className="w-12 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center justify-center text-slate-800"
            aria-label="Volver"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-cyan-700">
              {selected.nombre}
            </div>
            <h1 className="text-xl font-extrabold text-slate-900">Revisa tu documento</h1>
          </div>
        </div>

        <div className="space-y-3 mb-4">
          {files.map((file, index) => (
            <div
              key={`${file.name}-${index}`}
              className="relative rounded-3xl bg-white border border-slate-100 shadow-sm overflow-hidden"
            >
              {file.previewUrl ? (
                <img
                  src={file.previewUrl}
                  alt={`Vista previa ${index + 1} de ${selected.nombre}`}
                  className="w-full max-h-80 object-contain bg-slate-900"
                />
              ) : (
                <div className="flex items-center gap-3 p-5">
                  <div className="w-12 h-12 rounded-2xl bg-red-50 text-red-700 flex items-center justify-center">
                    <FileText className="w-6 h-6" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-extrabold text-slate-900 truncate">{file.name}</div>
                    <div className="text-[11px] text-slate-500">
                      PDF · {(file.blob.size / 1024 / 1024).toFixed(1)} MB
                    </div>
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={() => removeFile(index)}
                className="absolute top-3 right-3 w-11 h-11 rounded-full bg-white/90 border border-slate-200 flex items-center justify-center text-slate-700"
                aria-label="Quitar archivo"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ))}
        </div>

        {selected.max_archivos > 1 && canAddAnother && (
          <div className="rounded-2xl bg-cyan-50 border border-cyan-100 p-4 mb-4">
            <div className="text-xs font-bold text-cyan-900 mb-3">
              Agrega el {files.length === 1 ? "reverso" : "siguiente lado"} del documento.
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => void takePhoto()}
                className="h-11 rounded-xl bg-white border border-cyan-200 text-xs font-extrabold text-cyan-800 inline-flex items-center justify-center gap-2"
              >
                <CameraIcon className="w-4 h-4" /> Tomar foto
              </button>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-11 rounded-xl bg-white border border-cyan-200 text-xs font-extrabold text-cyan-800 inline-flex items-center justify-center gap-2"
              >
                <FolderUp className="w-4 h-4" /> Elegir archivo
              </button>
            </div>
          </div>
        )}

        <div className="rounded-2xl bg-white border border-slate-100 p-4 mb-4 space-y-2">
          {["Documento completo en la imagen", "Texto legible, sin reflejos"].map((text) => (
            <div key={text} className="flex items-center gap-2 text-xs text-slate-700">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              {text}
            </div>
          ))}
        </div>

        {selected.requiere_vencimiento && (
          <div className="rounded-2xl bg-white border border-slate-100 p-4 mb-4">
            <label htmlFor="doc-expiry" className="text-xs font-extrabold text-slate-900">
              Fecha de vencimiento
            </label>
            <input
              id="doc-expiry"
              type="date"
              min={todayInputValue()}
              value={expiryDate}
              onChange={(event) => setExpiryDate(event.target.value)}
              className="mt-2 w-full h-12 rounded-xl border border-slate-200 px-3 text-sm text-slate-900 bg-white"
            />
            <div className="text-[11px] text-slate-500 mt-2">
              Te avisaremos aquí como «Por vencer» 30 días antes de que venza.
            </div>
          </div>
        )}

        {actionError && (
          <div className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700 mb-4">
            {actionError}
          </div>
        )}

        <div className="grid grid-cols-[auto_1fr] gap-3">
          <button
            type="button"
            onClick={() => {
              clearFiles();
              setStep("detail");
            }}
            disabled={busy}
            className="h-14 px-5 rounded-2xl bg-white border border-slate-200 text-sm font-extrabold text-slate-700 inline-flex items-center gap-2 disabled:opacity-60"
          >
            <RotateCcw className="w-4 h-4" /> Repetir
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !files.length}
            className="h-14 rounded-2xl bg-cyan-700 text-white text-sm font-extrabold inline-flex items-center justify-center gap-2 disabled:opacity-60"
          >
            {busy ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {busy ? "Enviando..." : "Enviar a revisión"}
          </button>
        </div>
      </div>
    );
  }

  /* ================= PANTALLA: DETALLE ================= */

  if (step === "detail" && selected) {
    const style = STATE_STYLE[selected.estado];

    return (
      <div className="min-h-screen bg-slate-50 p-5 font-sans max-w-md mx-auto">
        {hiddenInput}
        <div className="flex items-center gap-3 mb-6">
          <button
            type="button"
            onClick={backToList}
            className="w-12 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm flex items-center justify-center text-slate-800"
            aria-label="Volver"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold text-slate-900 truncate">{selected.nombre}</h1>
            <div className="flex items-center gap-2 mt-1">
              <span className={cn("px-2 py-0.5 rounded-full text-[10px] font-extrabold", style.className)}>
                {style.label}
              </span>
              <span className="text-[11px] text-slate-500 truncate">{documentHint(selected)}</span>
            </div>
          </div>
        </div>

        {selected.estado === "rechazado" && selected.motivo_rechazo && (
          <div className="rounded-2xl bg-red-50 border border-red-200 p-4 mb-4">
            <div className="text-xs font-extrabold text-red-800 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4" /> Motivo del rechazo
            </div>
            <div className="text-xs text-red-800 mt-2 leading-relaxed">{selected.motivo_rechazo}</div>
          </div>
        )}

        {selected.estado === "revision" && (
          <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 mb-4 text-xs text-amber-900 leading-relaxed">
            Ya enviaste este documento y RH lo está revisando. Si te equivocaste, puedes enviarlo de nuevo y reemplazará al anterior.
          </div>
        )}

        {!selected.puede_subir ? (
          <div className="rounded-3xl bg-emerald-50 border border-emerald-200 p-5 text-sm text-emerald-900">
            <div className="flex items-center gap-2 font-extrabold">
              <CheckCircle2 className="w-5 h-5" /> Documento aprobado
            </div>
            <div className="text-xs mt-2">
              {selected.fecha_vencimiento
                ? `Vigente hasta ${formatDate(selected.fecha_vencimiento)}. Podrás actualizarlo 30 días antes de que venza.`
                : "No necesitas hacer nada más con este documento."}
            </div>
          </div>
        ) : (
          <>
            <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-slate-400 mb-2">
              Antes de subirlo
            </div>
            <div className="rounded-2xl bg-white border border-slate-100 p-4 mb-5 space-y-2">
              {selected.requisitos.map((req) => (
                <div key={req} className="flex items-start gap-2 text-xs text-slate-700">
                  <CheckCircle2 className="w-4 h-4 text-cyan-700 shrink-0" />
                  {req}
                </div>
              ))}
            </div>

            <div className="space-y-3">
              <button
                type="button"
                onClick={() => void takePhoto()}
                className="w-full rounded-2xl bg-cyan-700 text-white p-4 flex items-center gap-3 text-left"
              >
                <div className="w-11 h-11 rounded-xl bg-white/15 flex items-center justify-center">
                  <CameraIcon className="w-5 h-5" />
                </div>
                <div>
                  <div className="text-sm font-extrabold">Tomar foto</div>
                  <div className="text-[11px] text-white/80">Coloca el documento sobre una superficie plana</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full rounded-2xl bg-white border border-slate-200 p-4 flex items-center gap-3 text-left"
              >
                <div className="w-11 h-11 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center">
                  <FolderUp className="w-5 h-5" />
                </div>
                <div>
                  <div className="text-sm font-extrabold text-slate-900">Elegir archivo</div>
                  <div className="text-[11px] text-slate-500">PDF, JPG o PNG · máx. 10 MB</div>
                </div>
              </button>
            </div>
          </>
        )}

        {actionError && (
          <div className="rounded-2xl bg-red-50 border border-red-200 px-4 py-3 text-xs font-bold text-red-700 mt-4">
            {actionError}
          </div>
        )}

        <div className="flex items-center justify-center gap-2 text-[11px] text-slate-500 mt-6">
          <Lock className="w-3.5 h-3.5" />
          Tus documentos solo los ve Recursos Humanos de JLBS.
        </div>
      </div>
    );
  }

  /* ================= PANTALLA: LISTA ================= */

  const pct = summary?.porcentaje ?? 0;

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
          onClick={() => void load()}
          disabled={loading}
          className="px-4 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm inline-flex items-center gap-2 text-xs font-extrabold text-slate-700 disabled:opacity-60"
        >
          <RefreshCw className={cn("w-4 h-4", loading && "animate-spin")} />
          ACTUALIZAR
        </button>
      </div>

      <div className="mb-5">
        <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-cyan-700">
          Expediente digital
        </div>
        <h1 className="text-3xl font-extrabold text-slate-900 mt-1">Mis documentos</h1>
      </div>

      {toast && (
        <div className="rounded-2xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-xs font-bold text-emerald-800 mb-4 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" /> {toast}
        </div>
      )}

      {summary && (
        <div className="rounded-3xl bg-white border border-slate-100 shadow-sm p-5 mb-4">
          <div className="flex items-end justify-between">
            <div className="text-3xl font-extrabold text-slate-900">{pct}%</div>
            <div className="text-xs font-bold text-slate-500">
              {summary.aprobados} de {summary.total} aprobados
            </div>
          </div>
          <div
            className="h-2 rounded-full bg-slate-100 mt-3 overflow-hidden"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Avance del expediente"
          >
            <div className="h-full rounded-full bg-cyan-700 transition-all" style={{ width: `${pct}%` }} />
          </div>
          <div className="text-[11px] text-slate-500 mt-3 leading-relaxed">
            Recursos Humanos valida cada documento. Revisa aquí si algo vence o se rechaza.
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-2xl bg-amber-50 border border-amber-200 px-4 py-3 text-xs font-bold text-amber-800 mb-4">
          {error}
        </div>
      )}

      {loading && !items.length && (
        <div className="text-xs text-slate-400 text-center py-10">Cargando documentos...</div>
      )}

      {items.length > 0 && (
        <>
          <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-slate-400 mb-2">
            Documentos requeridos
          </div>
          <div className="rounded-3xl bg-white border border-slate-100 shadow-sm divide-y divide-slate-100 overflow-hidden">
            {sortedItems.map((doc) => {
              const style = STATE_STYLE[doc.estado];
              return (
                <button
                  key={doc.tipo}
                  type="button"
                  onClick={() => openDocument(doc)}
                  className="w-full flex items-center gap-3 px-4 py-3.5 text-left active:bg-slate-50"
                >
                  <div
                    className={cn(
                      "w-10 h-10 rounded-xl flex items-center justify-center shrink-0",
                      doc.estado === "aprobado" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600",
                    )}
                  >
                    {doc.estado === "revision" ? (
                      <Clock3 className="w-5 h-5" />
                    ) : doc.estado === "aprobado" ? (
                      <CheckCircle2 className="w-5 h-5" />
                    ) : doc.estado === "rechazado" || doc.estado === "vencido" ? (
                      <AlertTriangle className="w-5 h-5" />
                    ) : (
                      <FileText className="w-5 h-5" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-extrabold text-slate-900 truncate">{doc.nombre}</div>
                    <div className="text-[11px] text-slate-500 truncate">{documentHint(doc)}</div>
                  </div>
                  <span className={cn("px-2 py-0.5 rounded-full text-[10px] font-extrabold shrink-0", style.className)}>
                    {style.label}
                  </span>
                  <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
                </button>
              );
            })}
          </div>
        </>
      )}

      <div className="flex items-center justify-center gap-2 text-[11px] text-slate-500 mt-6">
        <Lock className="w-3.5 h-3.5" />
        Tus documentos solo los ve Recursos Humanos de JLBS.
      </div>
    </div>
  );
}
