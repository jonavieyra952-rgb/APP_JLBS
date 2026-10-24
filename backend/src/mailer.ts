import nodemailer from "nodemailer";

export const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  tls: {
    rejectUnauthorized: false,
  },
});

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getFromAddress() {
  return process.env.SMTP_FROM || process.env.SMTP_USER;
}

function getOperationsRecipient() {
  return (
    process.env.OPERATIONAL_EMAIL_TO ||
    "seguridad@jlbservicios.com"
  );
}

function createMapUrl(lat: number, lng: number) {
  return (
    "https://www.google.com/maps/search/?api=1&query=" +
    `${encodeURIComponent(String(lat))},${encodeURIComponent(String(lng))}`
  );
}

export async function sendVerificationEmail(
  to: string,
  code: string,
) {
  const appName = process.env.APP_NAME || "App";

  return transporter.sendMail({
    from: getFromAddress(),
    to,
    subject: `${appName} - Código de verificación`,
    text: `Tu código de verificación es: ${code}`,
  });
}

/* ===================================================== */
/* MONITOREO GPS INICIADO                                */
/* ===================================================== */

export async function sendGuardEntryNotification(data: {
  nombre: string;
  correo: string;
  servicio: string;
  turno: string;
  jornada: string;
  fecha: string;
  hora: string;
}) {
  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject: "🛰️ Guardia en monitoreo GPS",
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.5;color:#172033">
        <div style="padding:22px;background:#0369a1;color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0">Monitoreo GPS iniciado</h1>
        </div>
        <div style="padding:24px;border:1px solid #bae6fd;background:#fff">
          <p>El guardia registró su entrada y quedó bajo monitoreo GPS durante su turno.</p>
          <p><b>Guardia:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Turno:</b> ${escapeHtml(data.turno)}</p>
          <p><b>Jornada:</b> ${escapeHtml(data.jornada)}</p>
          <p><b>Fecha:</b> ${escapeHtml(data.fecha)}</p>
          <p><b>Hora de inicio:</b> ${escapeHtml(data.hora)}</p>
        </div>
        <div style="padding:16px 24px;background:#f0f9ff;border:1px solid #bae6fd;border-top:0;border-radius:0 0 16px 16px;color:#075985">
          El seguimiento permanecerá activo hasta que el guardia registre su salida.
        </div>
      </div>
    `,
  });

  console.log("📧 Notificación de inicio de monitoreo GPS enviada");
}

/* ===================================================== */
/* MONITOREO GPS FINALIZADO                              */
/* ===================================================== */

export async function sendGuardExitNotification(data: {
  nombre: string;
  correo: string;
  servicio: string;
  turno: string;
  jornada: string;
  fecha: string;
  hora: string;
}) {
  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject: "⏹️ Monitoreo GPS finalizado",
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.5;color:#172033">
        <div style="padding:22px;background:#334155;color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0">Monitoreo GPS finalizado</h1>
        </div>
        <div style="padding:24px;border:1px solid #cbd5e1;background:#fff">
          <p>El guardia registró su salida y el monitoreo GPS de este turno terminó.</p>
          <p><b>Guardia:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Turno:</b> ${escapeHtml(data.turno)}</p>
          <p><b>Jornada:</b> ${escapeHtml(data.jornada)}</p>
          <p><b>Fecha:</b> ${escapeHtml(data.fecha)}</p>
          <p><b>Hora de finalización:</b> ${escapeHtml(data.hora)}</p>
        </div>
        <div style="padding:16px 24px;background:#f8fafc;border:1px solid #cbd5e1;border-top:0;border-radius:0 0 16px 16px;color:#475569">
          Ya no se recibirán posiciones GPS correspondientes a este turno.
        </div>
      </div>
    `,
  });

  console.log("📧 Notificación de fin de monitoreo GPS enviada");
}

/* ===================================================== */
/* NOVEDAD DE GUARDIA                                    */
/* ===================================================== */

export async function sendGuardNoveltyNotification(data: {
  nombre: string;
  servicio: string;
  novedad: string;
  hora: string;
}) {
  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject: "⚠️ Nueva novedad registrada",
    html: `
      <div style="font-family:Arial;line-height:1.5">
        <h2>Nueva novedad reportada</h2>
        <p><b>Guardia:</b> ${escapeHtml(data.nombre)}</p>
        <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
        <p><b>Novedad:</b> ${escapeHtml(data.novedad)}</p>
        <p><b>Hora:</b> ${escapeHtml(data.hora)}</p>
      </div>
    `,
  });

  console.log("📧 Correo de novedad enviado");
}

/* ===================================================== */
/* INSPECCIÓN DE UNIDAD                                  */
/* ===================================================== */

export async function sendUnitInspectionNotification(data: {
  inspeccionId: number;
  nombre: string;
  numeroEmpleado: string;
  correo: string;
  unidad: string;
  servicio: string;
  turno: string;
  conIncidencia: boolean;
  observaciones: string;
  fotosCount: number;
  fechaHora: string;
}) {
  const accentColor = data.conIncidencia ? "#b45309" : "#047857";
  const borderColor = data.conIncidencia ? "#fed7aa" : "#a7f3d0";
  const statusLabel = data.conIncidencia
    ? "Con incidencias"
    : "Sin incidencias";

  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject:
      `${data.conIncidencia ? "⚠️" : "🚓"} Inspección de unidad ` +
      `#${data.inspeccionId} - ${statusLabel}`,
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.5;color:#172033">
        <div style="padding:22px;background:${accentColor};color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0">Inspección de unidad registrada</h1>
        </div>
        <div style="padding:24px;border:1px solid ${borderColor};background:#fff">
          <p><b>Folio:</b> #${escapeHtml(data.inspeccionId)}</p>
          <p><b>Resultado:</b> ${escapeHtml(statusLabel)}</p>
          <p><b>Guardia:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Número de empleado:</b> ${escapeHtml(data.numeroEmpleado)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Unidad:</b> ${escapeHtml(data.unidad)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Turno:</b> ${escapeHtml(data.turno)}</p>
          <p><b>Fecha y hora:</b> ${escapeHtml(data.fechaHora)}</p>
          <p><b>Fotografías:</b> ${escapeHtml(data.fotosCount)}</p>
          <p><b>Observaciones:</b><br />${escapeHtml(data.observaciones)}</p>
        </div>
        <div style="padding:16px 24px;background:#f8fafc;border:1px solid ${borderColor};border-top:0;border-radius:0 0 16px 16px;color:${accentColor}">
          Consulta el detalle y las evidencias desde el módulo de inspecciones del panel administrativo.
        </div>
      </div>
    `,
  });

  console.log(`📧 Correo de inspección #${data.inspeccionId} enviado`);
}

/* ===================================================== */
/* GUARDIA FUERA DE LA GEOCERCA                         */
/* ===================================================== */

export async function sendGuardOutsideGeofenceNotification(data: {
  nombre: string;
  numeroEmpleado: string;
  correo: string;
  servicio: string;
  direccionServicio: string;
  lat: number;
  lng: number;
  precisionMetros: number | null;
  distanciaMetros: number | null;
  radioPermitidoMetros: number;
  fechaHora: string;
}) {
  const mapUrl = createMapUrl(data.lat, data.lng);

  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject: `🚨 Guardia fuera del rango GPS - ${data.servicio}`,
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.5;color:#172033">
        <div style="padding:22px;background:#b91c1c;color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0">Guardia fuera del rango del servicio</h1>
        </div>
        <div style="padding:24px;border:1px solid #fecaca;background:#fff">
          <p>El GPS confirmó que el guardia se encuentra fuera de la geocerca configurada.</p>
          <p><b>Guardia:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Número de empleado:</b> ${escapeHtml(data.numeroEmpleado)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Dirección del servicio:</b> ${escapeHtml(data.direccionServicio)}</p>
          <p><b>Fecha y hora:</b> ${escapeHtml(data.fechaHora)}</p>
          <p><b>Distancia al centro:</b> ${
            data.distanciaMetros == null
              ? "No disponible"
              : `${escapeHtml(data.distanciaMetros.toFixed(2))} metros`
          }</p>
          <p><b>Radio permitido:</b> ${escapeHtml(data.radioPermitidoMetros)} metros</p>
          <p><b>Precisión GPS:</b> ${
            data.precisionMetros == null
              ? "No disponible"
              : `${escapeHtml(data.precisionMetros.toFixed(2))} metros`
          }</p>
          <p><b>Ubicación:</b> ${escapeHtml(data.lat)}, ${escapeHtml(data.lng)}</p>
          <a href="${mapUrl}" target="_blank" rel="noreferrer" style="display:inline-block;margin-top:12px;padding:14px 22px;border-radius:10px;background:#b91c1c;color:#fff;text-decoration:none;font-weight:bold">
            Abrir ubicación en Google Maps
          </a>
        </div>
        <div style="padding:16px 24px;background:#fff7ed;border:1px solid #fed7aa;border-top:0;border-radius:0 0 16px 16px;color:#9a3412">
          No se enviará otra alerta mientras el guardia continúe fuera. Se habilitará una nueva alerta después de que regrese al rango permitido y vuelva a salir.
        </div>
      </div>
    `,
  });

  console.log(`📧 Alerta de geocerca enviada para ${data.nombre}`);
}

/* ===================================================== */
/* EMERGENCIA DE GUARDIA                                 */
/* ===================================================== */

export async function sendGuardEmergencyNotification(data: {
  emergencyId: number;
  nombre: string;
  numeroEmpleado: string;
  correo: string;
  servicio: string;
  jornada: string;
  tipo: string;
  descripcion: string;
  lat: number;
  lng: number;
  precisionMetros: number | null;
  fechaHora: string;
}) {
  const mapUrl = createMapUrl(data.lat, data.lng);
  const typeLabels: Record<string, string> = {
    medica: "Emergencia médica",
    incendio: "Incendio",
    seguridad: "Riesgo de seguridad",
    accidente: "Accidente",
    otra: "Otra emergencia",
  };
  const typeLabel = typeLabels[data.tipo] || data.tipo || "Emergencia";

  await transporter.sendMail({
    from: getFromAddress(),
    to: process.env.EMERGENCY_EMAIL_TO || getOperationsRecipient(),
    subject: `🚨 EMERGENCIA #${data.emergencyId} - ${typeLabel}`,
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.5;color:#172033">
        <div style="padding:22px;background:#b91c1c;color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0">Emergencia reportada</h1>
        </div>
        <div style="padding:24px;border:1px solid #fecaca;background:#fff">
          <p><b>Folio:</b> #${data.emergencyId}</p>
          <p><b>Tipo:</b> ${escapeHtml(typeLabel)}</p>
          <p><b>Guardia:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Número de empleado:</b> ${escapeHtml(data.numeroEmpleado)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Jornada:</b> ${escapeHtml(data.jornada)}</p>
          <p><b>Fecha y hora:</b> ${escapeHtml(data.fechaHora)}</p>
          <p><b>Descripción:</b><br />${escapeHtml(data.descripcion)}</p>
          <p><b>Ubicación:</b> ${escapeHtml(data.lat)}, ${escapeHtml(data.lng)}</p>
          <p><b>Precisión GPS:</b> ${
            data.precisionMetros !== null
              ? `${escapeHtml(data.precisionMetros.toFixed(2))} metros`
              : "No disponible"
          }</p>
          <a href="${mapUrl}" target="_blank" rel="noreferrer" style="display:inline-block;margin-top:12px;padding:14px 22px;border-radius:10px;background:#b91c1c;color:#fff;text-decoration:none;font-weight:bold">
            Abrir ubicación en Google Maps
          </a>
        </div>
        <div style="padding:16px 24px;background:#fff7ed;border:1px solid #fed7aa;border-top:0;border-radius:0 0 16px 16px;color:#9a3412">
          Esta alerta requiere revisión inmediata en el panel administrativo.
        </div>
      </div>
    `,
  });

  console.log(`📧 Correo de emergencia #${data.emergencyId} enviado`);
}

/* ===================================================== */
/* CAMBIO DE ESTADO DE EMERGENCIA -> CORREO AL GUARDIA  */
/* ===================================================== */

export async function sendGuardEmergencyStatusNotification(data: {
  emergencyId: number;
  to: string;
  guardiaNombre: string;
  numeroEmpleado: string;
  servicio: string;
  tipo: string;
  estado: "activa" | "en_camino" | "en_atencion" | "cerrada";
  actualizadoPor: string;
  nota?: string | null;
  fechaHora: string;
}) {
  const destination = String(data.to || "").trim();

  if (!destination || !destination.includes("@")) {
    console.warn(
      `[EMERGENCY STATUS EMAIL SKIPPED] Emergencia #${data.emergencyId}: el guardia no tiene un correo válido.`,
    );
    return;
  }

  const typeLabels: Record<string, string> = {
    medica: "Emergencia médica",
    incendio: "Incendio",
    seguridad: "Riesgo de seguridad",
    accidente: "Accidente",
    otra: "Otra emergencia",
  };

  const statusMeta: Record<
    string,
    { label: string; subject: string; accent: string; intro: string }
  > = {
    activa: {
      label: "Activa",
      subject: "Emergencia reabierta",
      accent: "#b91c1c",
      intro:
        "La emergencia volvió a estado activo y continuará bajo seguimiento del personal administrativo.",
    },
    en_camino: {
      label: "Personal en camino",
      subject: "Personal en camino",
      accent: "#2563eb",
      intro:
        "Tu emergencia fue atendida por administración y el personal responsable se encuentra en camino.",
    },
    en_atencion: {
      label: "En atención",
      subject: "Atención iniciada",
      accent: "#b45309",
      intro:
        "La atención de tu emergencia ya fue iniciada por el personal responsable.",
    },
    cerrada: {
      label: "Atendida",
      subject: "Emergencia atendida",
      accent: "#047857",
      intro:
        "La emergencia fue marcada como atendida por administración.",
    },
  };

  const status = statusMeta[data.estado] || statusMeta.activa;
  const typeLabel = typeLabels[data.tipo] || data.tipo || "Emergencia";
  const note = String(data.nota || "").trim();

  await transporter.sendMail({
    from: getFromAddress(),
    to: destination,
    subject: `JLBS - Emergencia #${data.emergencyId}: ${status.subject}`,
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.55;color:#172033">
        <div style="padding:22px;background:${status.accent};color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0;font-size:24px">${escapeHtml(status.subject)}</h1>
        </div>
        <div style="padding:24px;border:1px solid #dbe5ec;background:#fff">
          <p>Hola <b>${escapeHtml(data.guardiaNombre)}</b>.</p>
          <p>${escapeHtml(status.intro)}</p>
          <p><b>Folio:</b> #${escapeHtml(data.emergencyId)}</p>
          <p><b>Tipo:</b> ${escapeHtml(typeLabel)}</p>
          <p><b>Estado actual:</b> ${escapeHtml(status.label)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Número de empleado:</b> ${escapeHtml(data.numeroEmpleado)}</p>
          <p><b>Actualizado por:</b> ${escapeHtml(data.actualizadoPor)}</p>
          <p><b>Fecha y hora:</b> ${escapeHtml(data.fechaHora)}</p>
          ${
            note
              ? `<div style="margin-top:18px;padding:16px;border-radius:12px;background:#f8fafc;border:1px solid #e2e8f0"><b>Mensaje de administración:</b><br />${escapeHtml(note)}</div>`
              : ""
          }
        </div>
        <div style="padding:16px 24px;background:#f8fafc;border:1px solid #dbe5ec;border-top:0;border-radius:0 0 16px 16px;color:#526575">
          Conserva el folio de esta emergencia para cualquier seguimiento adicional.
        </div>
      </div>
    `,
  });

  console.log(
    `📧 Estado de emergencia #${data.emergencyId} enviado al guardia.`,
  );
}

/* ===================================================== */
/* SALUD DEL MONITOREO GPS                               */
/* ===================================================== */

export type TrackingHealthIssueCode =
  | "GPS_DISABLED"
  | "LOCATION_PERMISSION_DENIED"
  | "BACKGROUND_PERMISSION_DENIED"
  | "NO_HEARTBEAT";

function getTrackingHealthIssueMeta(issueCode: TrackingHealthIssueCode) {
  const meta: Record<
    TrackingHealthIssueCode,
    { title: string; subject: string; detail: string; accent: string }
  > = {
    GPS_DISABLED: {
      title: "GPS desactivado",
      subject: "🚨 GPS desactivado durante monitoreo",
      detail:
        "El teléfono reportó que la ubicación/GPS fue desactivada mientras existía una actividad de monitoreo abierta.",
      accent: "#b91c1c",
    },
    LOCATION_PERMISSION_DENIED: {
      title: "Permiso de ubicación retirado",
      subject: "🚨 Permiso GPS retirado durante monitoreo",
      detail:
        "El teléfono ya no cuenta con permiso de ubicación mientras existe una actividad de monitoreo abierta.",
      accent: "#b91c1c",
    },
    BACKGROUND_PERMISSION_DENIED: {
      title: "Permiso de ubicación en segundo plano retirado",
      subject: "⚠️ Permiso GPS en segundo plano retirado",
      detail:
        "El teléfono ya no cuenta con el permiso necesario para continuar el monitoreo cuando JLBS no está visible.",
      accent: "#b45309",
    },
    NO_HEARTBEAT: {
      title: "Monitoreo GPS sin comunicación",
      subject: "⚠️ Monitoreo GPS interrumpido",
      detail:
        "El servidor dejó de recibir la señal de estado del teléfono. Puede deberse a que la app fue forzada a detenerse, el teléfono se apagó o perdió conexión.",
      accent: "#b45309",
    },
  };

  return meta[issueCode];
}

export async function sendTrackingHealthAlertNotification(data: {
  nombre: string;
  role: "guard" | "supervisor";
  correo: string;
  numeroEmpleado: string;
  servicio: string;
  issueCode: TrackingHealthIssueCode;
  fechaHora: string;
  ultimaComunicacion?: string | null;
  trackingDeviceId?: string | null;
}) {
  const meta = getTrackingHealthIssueMeta(data.issueCode);
  const roleLabel = data.role === "supervisor" ? "Supervisor" : "Guardia";

  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject: `${meta.subject} - ${data.nombre}`,
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.55;color:#172033">
        <div style="padding:22px;background:${meta.accent};color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0;font-size:24px">${escapeHtml(meta.title)}</h1>
        </div>
        <div style="padding:24px;border:1px solid #fecaca;background:#fff">
          <p>${escapeHtml(meta.detail)}</p>
          <p><b>Personal:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Tipo:</b> ${escapeHtml(roleLabel)}</p>
          <p><b>Número de empleado:</b> ${escapeHtml(data.numeroEmpleado)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Fecha y hora:</b> ${escapeHtml(data.fechaHora)}</p>
          ${
            data.ultimaComunicacion
              ? `<p><b>Última comunicación:</b> ${escapeHtml(data.ultimaComunicacion)}</p>`
              : ""
          }
          ${
            data.trackingDeviceId
              ? `<p><b>Dispositivo:</b> ${escapeHtml(data.trackingDeviceId)}</p>`
              : ""
          }
        </div>
        <div style="padding:16px 24px;background:#fff7ed;border:1px solid #fed7aa;border-top:0;border-radius:0 0 16px 16px;color:#9a3412">
          La alerta no se repetirá mientras continúe la misma incidencia. El sistema registrará una recuperación cuando el monitoreo vuelva a estar disponible.
        </div>
      </div>
    `,
  });

  console.log(`📧 Alerta de salud GPS enviada para ${data.nombre}: ${data.issueCode}`);
}

export async function sendTrackingHealthRestoredNotification(data: {
  nombre: string;
  role: "guard" | "supervisor";
  correo: string;
  numeroEmpleado: string;
  servicio: string;
  fechaHora: string;
  trackingDeviceId?: string | null;
}) {
  const roleLabel = data.role === "supervisor" ? "Supervisor" : "Guardia";

  await transporter.sendMail({
    from: getFromAddress(),
    to: getOperationsRecipient(),
    subject: `✅ Monitoreo GPS restablecido - ${data.nombre}`,
    html: `
      <div style="max-width:680px;margin:0 auto;font-family:Arial,sans-serif;line-height:1.55;color:#172033">
        <div style="padding:22px;background:#047857;color:#fff;border-radius:16px 16px 0 0">
          <div style="font-size:13px;font-weight:bold;letter-spacing:1px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0;font-size:24px">Monitoreo GPS restablecido</h1>
        </div>
        <div style="padding:24px;border:1px solid #a7f3d0;background:#fff">
          <p>El teléfono volvió a reportar condiciones correctas para continuar el monitoreo GPS.</p>
          <p><b>Personal:</b> ${escapeHtml(data.nombre)}</p>
          <p><b>Tipo:</b> ${escapeHtml(roleLabel)}</p>
          <p><b>Número de empleado:</b> ${escapeHtml(data.numeroEmpleado)}</p>
          <p><b>Correo:</b> ${escapeHtml(data.correo)}</p>
          <p><b>Servicio:</b> ${escapeHtml(data.servicio)}</p>
          <p><b>Fecha y hora:</b> ${escapeHtml(data.fechaHora)}</p>
          ${
            data.trackingDeviceId
              ? `<p><b>Dispositivo:</b> ${escapeHtml(data.trackingDeviceId)}</p>`
              : ""
          }
        </div>
        <div style="padding:16px 24px;background:#ecfdf5;border:1px solid #a7f3d0;border-top:0;border-radius:0 0 16px 16px;color:#065f46">
          El seguimiento continuará normalmente mientras la actividad permanezca abierta.
        </div>
      </div>
    `,
  });

  console.log(`📧 Recuperación de salud GPS enviada para ${data.nombre}`);
}
