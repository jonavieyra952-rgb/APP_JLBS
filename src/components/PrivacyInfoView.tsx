import { useState, type ComponentType, type ReactNode } from "react";
import {
  ArrowLeft,
  Bell,
  Camera,
  ChevronDown,
  Database,
  FileText,
  FolderLock,
  Lock,
  MapPinned,
  ShieldCheck,
  Siren,
  UserCheck,
} from "lucide-react";
import { cn } from "../lib/utils";

/**
 * Datos del responsable del tratamiento.
 * Completa estos valores con la información legal oficial de la empresa.
 * Si un valor queda vacío, la pantalla muestra un texto alternativo
 * indicando que se solicite a administración.
 */
export const LEGAL_INFO = {
  responsable: "JLBS Seguridad",
  domicilio: "",
  correoPrivacidad: "",
  ultimaActualizacion: "Noviembre 2026",
};

type Role = "guard" | "supervisor" | "operativo";

type Props = {
  role: Role;
  onBack: () => void;
  gpsConsent?: {
    accepted: boolean;
    version?: string | null;
    acceptedAt?: string | null;
  } | null;
};

type Section = {
  id: string;
  icon: ComponentType<{ className?: string }>;
  title: string;
  summary: string;
  body: ReactNode;
};

function Paragraph({ children }: { children: ReactNode }) {
  return <p className="text-xs text-slate-600 leading-relaxed">{children}</p>;
}

function Bullets({ items }: { items: ReactNode[] }) {
  return (
    <ul className="space-y-1.5">
      {items.map((item, index) => (
        <li key={index} className="flex gap-2 text-xs text-slate-600 leading-relaxed">
          <span className="mt-1.5 w-1.5 h-1.5 rounded-full bg-[#0dcaf2] shrink-0" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

function formatDate(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("es-MX", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function buildSections(role: Role): Section[] {
  const isSupervisor = role === "supervisor";
  const isOperativo = role === "operativo";
  const contacto = LEGAL_INFO.correoPrivacidad
    ? `al correo ${LEGAL_INFO.correoPrivacidad}`
    : "a través del área de administración de JLBS Seguridad";

  return [
    {
      id: "aviso",
      icon: ShieldCheck,
      title: "Aviso de privacidad",
      summary: "Quién es responsable de tus datos y para qué se usan.",
      body: (
        <div className="space-y-3">
          <Paragraph>
            <strong>{LEGAL_INFO.responsable}</strong>
            {LEGAL_INFO.domicilio ? `, con domicilio en ${LEGAL_INFO.domicilio},` : ""} es
            responsable del tratamiento de los datos personales que se recaban a través de esta
            aplicación, conforme a la Ley Federal de Protección de Datos Personales en Posesión de
            los Particulares.
          </Paragraph>
          <Paragraph>Tus datos se utilizan para las siguientes finalidades:</Paragraph>
          <Bullets
            items={[
              "Identificarte y permitir el acceso seguro a tu cuenta.",
              "Registrar asistencia, entradas, salidas y jornadas laborales.",
              "Verificar tu presencia en el servicio asignado durante el turno.",
              isOperativo
                ? "Documentar con evidencia fotográfica tus registros de entrada y salida."
                : isSupervisor
                  ? "Documentar supervisiones, novedades y evidencias de los servicios."
                  : "Documentar inspecciones de unidad, novedades y reportes del servicio.",
              "Atender emergencias y coordinar apoyo operativo.",
              "Integrar y mantener actualizado tu expediente laboral.",
              "Enviarte avisos, comunicados y recordatorios relacionados con tu trabajo.",
            ]}
          />
          <Paragraph>
            Tus datos no se venden ni se comparten con terceros para fines comerciales. Solo podrán
            compartirse cuando lo exija una autoridad competente o sea necesario para cumplir
            obligaciones laborales, de seguridad social o contractuales con el cliente del servicio.
          </Paragraph>
        </div>
      ),
    },
    {
      id: "datos",
      icon: Database,
      title: "Datos que recopilamos",
      summary: "Qué información guarda la aplicación sobre ti.",
      body: (
        <div className="space-y-3">
          <Bullets
            items={[
              <><strong>Identificación:</strong> nombre, correo electrónico, número de empleado, rol y turno asignado.</>,
              <><strong>Acceso:</strong> contraseña (almacenada cifrada, nadie puede verla) y sesiones activas.</>,
              <><strong>Asistencia:</strong> fecha y hora de entrada y salida, servicio, jornada y fotografía de registro.</>,
              <><strong>Ubicación:</strong> coordenadas GPS y precisión durante tu jornada activa y al registrar eventos.</>,
              <><strong>Fotografías:</strong> verificaciones fotográficas, evidencias de {isOperativo ? "asistencia" : isSupervisor ? "supervisión" : "inspección de unidad"} y registros de asistencia.</>,
              <><strong>Documentos del expediente:</strong> INE, CURP, comprobante de domicilio, antecedentes no penales, certificado médico, acta de nacimiento, NSS, comprobante de estudios y constancia de situación fiscal, cuando los cargas.</>,
              <><strong>Dispositivo:</strong> identificador para notificaciones push y estado de conexión.</>,
            ]}
          />
          <Paragraph>
            Algunos documentos del expediente (por ejemplo, antecedentes no penales o certificado
            médico) pueden contener datos sensibles. Se tratan con medidas de seguridad reforzadas y
            solo los consulta personal autorizado.
          </Paragraph>
        </div>
      ),
    },
    {
      id: "gps",
      icon: MapPinned,
      title: "Monitoreo GPS",
      summary: "Cuándo y cómo se usa la ubicación de tu teléfono.",
      body: (
        <div className="space-y-3">
          <Bullets
            items={[
              "El seguimiento comienza al registrar tu entrada y termina al registrar tu salida.",
              "Puede continuar en segundo plano si minimizas la app o bloqueas la pantalla mientras el turno siga activo.",
              "La ubicación se envía de forma periódica (aproximadamente cada minuto) y se usa para verificar presencia en el servicio y apoyar la supervisión.",
              "Fuera de tu jornada no se recopila ubicación de seguimiento.",
              "Tu aceptación queda registrada con tu cuenta y la versión vigente del aviso.",
            ]}
          />
        </div>
      ),
    },
    {
      id: "fotos",
      icon: Camera,
      title: "Verificación fotográfica",
      summary: "Solicitudes de foto durante la jornada.",
      body: (
        <div className="space-y-3">
          <Bullets
            items={[
              "Durante una jornada activa, administración puede solicitar una verificación fotográfica sorpresa.",
              "Siempre verás un aviso y una cuenta regresiva antes de que se use la cámara frontal. La cámara nunca se activa sin que la app esté en pantalla.",
              "La evidencia incluye fotografía, fecha y hora, ubicación GPS, precisión y servicio asociado.",
              "No se pueden solicitar verificaciones si no tienes una jornada activa.",
            ]}
          />
        </div>
      ),
    },
    {
      id: "permisos",
      icon: Bell,
      title: "Permisos del dispositivo",
      summary: "Para qué pide la app cada permiso.",
      body: (
        <Bullets
          items={[
            <><strong>Ubicación (incluida en segundo plano):</strong> monitoreo durante el turno, registros de asistencia y emergencias.</>,
            <><strong>Cámara:</strong> fotografías de asistencia, verificaciones, evidencias y documentos.</>,
            <><strong>Archivos / galería:</strong> cargar documentos de tu expediente.</>,
            <><strong>Notificaciones:</strong> comunicados, recordatorios de salida, descansos y solicitudes de verificación.</>,
          ]}
        />
      ),
    },
    {
      id: "emergencias",
      icon: Siren,
      title: "Emergencias",
      summary: "Qué se envía al reportar una emergencia.",
      body: (
        <Paragraph>
          Al reportar una emergencia se envía de inmediato al panel administrativo tu nombre, tu
          ubicación actual, el servicio y la jornada en curso, junto con la información que agregues
          en el reporte, para poder coordinar apoyo.
        </Paragraph>
      ),
    },
    {
      id: "seguridad",
      icon: Lock,
      title: "Seguridad y conservación",
      summary: "Cómo protegemos y cuánto tiempo guardamos tus datos.",
      body: (
        <div className="space-y-3">
          <Bullets
            items={[
              "La comunicación entre la app y el servidor está protegida y requiere una sesión autenticada.",
              "Las contraseñas se guardan cifradas.",
              "El acceso a la información está limitado según el rol (guardia, supervisor o administrador).",
              "Si no hay conexión, algunos registros se guardan temporalmente en tu teléfono y se envían al recuperar la señal.",
              "Los datos se conservan mientras exista la relación laboral y durante los plazos que exijan las leyes laborales, fiscales y de seguridad social aplicables.",
            ]}
          />
        </div>
      ),
    },
    {
      id: "derechos",
      icon: UserCheck,
      title: "Tus derechos (ARCO)",
      summary: "Acceder, rectificar, cancelar u oponerte al uso de tus datos.",
      body: (
        <div className="space-y-3">
          <Paragraph>
            Tienes derecho a <strong>Acceder</strong> a tus datos, <strong>Rectificarlos</strong> si
            son inexactos, <strong>Cancelarlos</strong> cuando ya no sean necesarios y{" "}
            <strong>Oponerte</strong> a su uso para fines específicos. También puedes revocar tu
            consentimiento o limitar el uso de tus datos.
          </Paragraph>
          <Paragraph>
            Para ejercer estos derechos envía tu solicitud {contacto}, indicando tu nombre, número
            de empleado, el derecho que deseas ejercer y una copia de identificación.
          </Paragraph>
          <Paragraph>
            Ten en cuenta que revocar el consentimiento para el monitoreo GPS o la verificación
            fotográfica puede impedir el uso de las funciones de registro de jornada en la app.
          </Paragraph>
        </div>
      ),
    },
    {
      id: "terminos",
      icon: FileText,
      title: "Términos y condiciones de uso",
      summary: "Reglas para usar la aplicación.",
      body: (
        <div className="space-y-3">
          <Bullets
            items={[
              "La aplicación es una herramienta de trabajo de uso exclusivo para personal autorizado de JLBS Seguridad.",
              "Tu cuenta es personal e intransferible. No compartas tu contraseña ni permitas que otra persona registre asistencia por ti.",
              "Debes registrar información veraz. Alterar ubicaciones, fotografías o registros puede ser motivo de sanción conforme al reglamento interno.",
              "Las fotografías y evidencias deben tomarse solo con fines operativos y respetando la privacidad de terceros.",
              "La información de clientes, servicios y compañeros que veas en la app es confidencial.",
              "Al cerrar tu relación laboral, tu acceso a la aplicación será desactivado.",
              "Estos términos y el aviso de privacidad pueden actualizarse; los cambios relevantes se notificarán en la app.",
            ]}
          />
        </div>
      ),
    },
  ];
}

export default function PrivacyInfoView({ role, onBack, gpsConsent }: Props) {
  const sections = buildSections(role);
  const [openId, setOpenId] = useState<string | null>("aviso");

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
      </div>

      <div className="mb-6">
        <div className="text-[10px] uppercase tracking-[0.22em] font-extrabold text-[#0dcaf2]">
          Privacidad y datos
        </div>
        <h1 className="text-3xl font-extrabold text-slate-900 mt-1">Tus datos en JLBS</h1>
        <p className="text-sm text-slate-500 mt-2 leading-relaxed">
          Consulta el aviso de privacidad, los términos de uso y cómo se maneja tu información
          personal en la aplicación.
        </p>
      </div>

      <div className="rounded-3xl bg-slate-900 text-white p-5 mb-5 shadow-lg">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-cyan-400/10 border border-cyan-300/20 flex items-center justify-center">
            <FolderLock className="w-5 h-5 text-[#0dcaf2]" />
          </div>
          <div>
            <div className="text-[10px] font-extrabold uppercase tracking-widest text-cyan-300">
              Avisos aceptados
            </div>
            <div className="text-sm font-extrabold mt-0.5">Estado de tus consentimientos</div>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          <div className="rounded-2xl bg-white/5 border border-white/10 px-4 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-bold">
              <MapPinned className="w-4 h-4 text-cyan-300" />
              Monitoreo GPS
            </div>
            <div className="text-right">
              {gpsConsent ? (
                <>
                  <div
                    className={cn(
                      "text-[10px] font-extrabold uppercase tracking-widest",
                      gpsConsent.accepted ? "text-emerald-300" : "text-amber-300",
                    )}
                  >
                    {gpsConsent.accepted ? "Aceptado" : "Pendiente"}
                  </div>
                  {gpsConsent.accepted && gpsConsent.acceptedAt && (
                    <div className="text-[10px] text-slate-400 mt-0.5">
                      {formatDate(gpsConsent.acceptedAt)}
                    </div>
                  )}
                </>
              ) : (
                <div className="text-[10px] font-extrabold uppercase tracking-widest text-slate-400">
                  Se solicita al iniciar jornada
                </div>
              )}
            </div>
          </div>

          <div className="rounded-2xl bg-white/5 border border-white/10 px-4 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs font-bold">
              <Camera className="w-4 h-4 text-cyan-300" />
              Verificación fotográfica
            </div>
            <div className="text-[10px] font-extrabold uppercase tracking-widest text-slate-400 text-right">
              Se solicita en la app
            </div>
          </div>
        </div>
      </div>

      <div className="space-y-3">
        {sections.map((section) => {
          const isOpen = openId === section.id;
          const Icon = section.icon;
          return (
            <div
              key={section.id}
              className={cn(
                "rounded-3xl border bg-white transition",
                isOpen ? "border-cyan-200 shadow-sm" : "border-slate-200",
              )}
            >
              <button
                type="button"
                onClick={() => setOpenId(isOpen ? null : section.id)}
                className="w-full p-4 flex items-center gap-3 text-left"
                aria-expanded={isOpen}
              >
                <div
                  className={cn(
                    "w-11 h-11 rounded-2xl flex items-center justify-center shrink-0",
                    isOpen ? "bg-[#0dcaf2]/10 text-[#0dcaf2]" : "bg-slate-100 text-slate-600",
                  )}
                >
                  <Icon className="w-5 h-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-extrabold text-slate-900">{section.title}</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{section.summary}</div>
                </div>
                <ChevronDown
                  className={cn(
                    "w-5 h-5 text-slate-400 shrink-0 transition-transform",
                    isOpen && "rotate-180",
                  )}
                />
              </button>

              {isOpen && <div className="px-4 pb-5 pt-1">{section.body}</div>}
            </div>
          );
        })}
      </div>

      <div className="text-center text-[10px] text-slate-400 uppercase tracking-widest mt-6 mb-2">
        Última actualización: {LEGAL_INFO.ultimaActualizacion}
        {gpsConsent?.version ? ` · Aviso GPS ${gpsConsent.version}` : ""}
      </div>
    </div>
  );
}
