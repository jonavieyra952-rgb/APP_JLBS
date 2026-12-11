import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Capacitor } from "@capacitor/core";
import { Camera } from "@capacitor/camera";
import { Geolocation } from "@capacitor/geolocation";
import { LocalNotifications } from "@capacitor/local-notifications";
import {
  ArrowLeft,
  Bell,
  Camera as CameraIcon,
  Info,
  LogOut,
  MapPinned,
  RefreshCw,
  ShieldCheck,
  User,
  Wifi,
  WifiOff,
} from "lucide-react";
import { cn } from "../lib/utils";

export const APP_VERSION = "1.1";

type PermissionKey = "location" | "camera" | "notifications";
type PermissionStatus = "granted" | "denied" | "prompt" | "unknown";

type Props = {
  userName: string;
  email: string;
  roleLabel: string;
  shift?: string | null;
  isOnline: boolean;
  gpsConsentAccepted?: boolean | null;
  onBack: () => void;
  onOpenPrivacy: () => void;
  onLogout: () => void;
};

function normalize(value?: string | null): PermissionStatus {
  if (value === "granted") return "granted";
  if (value === "denied") return "denied";
  if (value === "prompt" || value === "prompt-with-rationale") return "prompt";
  return "unknown";
}

async function readPermission(key: PermissionKey): Promise<PermissionStatus> {
  try {
    if (key === "location") {
      const result = await Geolocation.checkPermissions();
      return normalize(result.location);
    }
    if (key === "camera") {
      const result = await Camera.checkPermissions();
      return normalize(result.camera);
    }
    const result = await LocalNotifications.checkPermissions();
    return normalize(result.display);
  } catch {
    return "unknown";
  }
}

async function askPermission(key: PermissionKey) {
  try {
    if (key === "location") await Geolocation.requestPermissions();
    else if (key === "camera") await Camera.requestPermissions({ permissions: ["camera"] });
    else await LocalNotifications.requestPermissions();
  } catch {
    /* El sistema puede rechazar la solicitud sin mostrar diálogo. */
  }
}

const STATUS_STYLE: Record<PermissionStatus, { label: string; className: string }> = {
  granted: { label: "Permitido", className: "bg-emerald-50 text-emerald-700 border-emerald-100" },
  denied: { label: "Bloqueado", className: "bg-red-50 text-red-700 border-red-100" },
  prompt: { label: "Sin conceder", className: "bg-amber-50 text-amber-700 border-amber-100" },
  unknown: { label: "No disponible", className: "bg-slate-100 text-slate-500 border-slate-200" },
};

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-5">
      <div className="text-[10px] font-extrabold uppercase tracking-widest text-slate-400 mb-2 px-1">
        {title}
      </div>
      <div className="bg-white rounded-3xl border border-slate-100 shadow-sm divide-y divide-slate-100">
        {children}
      </div>
    </section>
  );
}

function Row({
  icon,
  label,
  value,
  action,
}: {
  icon: ReactNode;
  label: string;
  value?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="px-4 py-3.5 flex items-center gap-3">
      <div className="w-9 h-9 rounded-xl bg-slate-100 text-slate-600 flex items-center justify-center shrink-0">
        {icon}
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[11px] text-slate-500">{label}</div>
        {value !== undefined && (
          <div className="text-sm font-bold text-slate-900 truncate">{value}</div>
        )}
      </div>
      {action}
    </div>
  );
}

export default function SettingsView({
  userName,
  email,
  roleLabel,
  shift,
  isOnline,
  gpsConsentAccepted,
  onBack,
  onOpenPrivacy,
  onLogout,
}: Props) {
  const isNative = Capacitor.isNativePlatform();
  const [permissions, setPermissions] = useState<Record<PermissionKey, PermissionStatus>>({
    location: "unknown",
    camera: "unknown",
    notifications: "unknown",
  });
  const [checking, setChecking] = useState(false);

  const refresh = useCallback(async () => {
    setChecking(true);
    const [location, camera, notifications] = await Promise.all([
      readPermission("location"),
      readPermission("camera"),
      readPermission("notifications"),
    ]);
    setPermissions({ location, camera, notifications });
    setChecking(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const request = async (key: PermissionKey) => {
    await askPermission(key);
    await refresh();
  };

  const permissionRow = (key: PermissionKey, icon: ReactNode, label: string) => {
    const status = permissions[key];
    const style = STATUS_STYLE[status];
    return (
      <Row
        key={key}
        icon={icon}
        label={label}
        value={
          <span
            className={cn(
              "inline-flex mt-0.5 px-2 py-0.5 rounded-full border text-[10px] font-extrabold uppercase tracking-widest",
              style.className,
            )}
          >
            {style.label}
          </span>
        }
        action={
          isNative && status === "prompt" ? (
            <button
              type="button"
              onClick={() => void request(key)}
              className="px-3 py-2 rounded-xl bg-[#0dcaf2] text-white text-[10px] font-extrabold"
            >
              PERMITIR
            </button>
          ) : null
        }
      />
    );
  };

  const anyDenied = Object.values(permissions).includes("denied");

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
          onClick={() => void refresh()}
          disabled={checking}
          className="px-4 h-12 rounded-2xl bg-white border border-slate-200 shadow-sm inline-flex items-center gap-2 text-xs font-extrabold text-slate-700 disabled:opacity-60"
        >
          <RefreshCw className={cn("w-4 h-4", checking && "animate-spin")} />
          ACTUALIZAR
        </button>
      </div>

      <div className="mb-6">
        <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-slate-500">
          Configuración
        </div>
        <h1 className="text-3xl font-extrabold text-slate-900 mt-1">Ajustes</h1>
        <p className="text-sm text-slate-500 mt-2 leading-relaxed">
          Revisa tu cuenta, los permisos del teléfono y la versión de la aplicación.
        </p>
      </div>

      <Group title="Cuenta">
        <Row icon={<User className="w-4 h-4" />} label="Nombre" value={userName || "—"} />
        <Row icon={<Info className="w-4 h-4" />} label="Correo" value={email || "—"} />
        <Row
          icon={<ShieldCheck className="w-4 h-4" />}
          label="Rol"
          value={shift ? `${roleLabel} · Turno ${shift}` : roleLabel}
        />
      </Group>

      <Group title="Permisos del teléfono">
        {permissionRow("location", <MapPinned className="w-4 h-4" />, "Ubicación")}
        {permissionRow("camera", <CameraIcon className="w-4 h-4" />, "Cámara")}
        {permissionRow("notifications", <Bell className="w-4 h-4" />, "Notificaciones")}
      </Group>

      {anyDenied && (
        <div className="-mt-3 mb-5 rounded-2xl bg-amber-50 border border-amber-200 px-4 py-3 text-xs text-amber-800 leading-relaxed">
          Un permiso bloqueado solo se puede activar desde los ajustes del teléfono: Ajustes ›
          Aplicaciones › JLBS › Permisos. Para la ubicación elige “Permitir todo el tiempo”.
        </div>
      )}

      <Group title="Avisos y privacidad">
        {gpsConsentAccepted !== null && gpsConsentAccepted !== undefined && (
          <Row
            icon={<MapPinned className="w-4 h-4" />}
            label="Aviso de monitoreo GPS"
            value={gpsConsentAccepted ? "Aceptado" : "Pendiente"}
          />
        )}
        <button type="button" onClick={onOpenPrivacy} className="w-full text-left">
          <Row
            icon={<ShieldCheck className="w-4 h-4" />}
            label="Consultar"
            value="Aviso de privacidad y términos"
          />
        </button>
      </Group>

      <Group title="Aplicación">
        <Row
          icon={isOnline ? <Wifi className="w-4 h-4" /> : <WifiOff className="w-4 h-4" />}
          label="Conexión"
          value={isOnline ? "En línea" : "Sin conexión"}
        />
        <Row icon={<Info className="w-4 h-4" />} label="Versión" value={`JLBS ${APP_VERSION}`} />
      </Group>

      <button
        type="button"
        onClick={onLogout}
        className="w-full py-4 rounded-2xl bg-red-50 text-red-600 font-extrabold text-xs border border-red-100 inline-flex items-center justify-center gap-2 mb-4"
      >
        <LogOut className="w-4 h-4" />
        CERRAR SESIÓN
      </button>
    </div>
  );
}
