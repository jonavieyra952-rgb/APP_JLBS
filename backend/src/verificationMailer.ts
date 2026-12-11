import { transporter } from "./mailer";

const OPERATIONS_VERIFICATION_EMAIL =
  process.env.OPERATIVOS_VERIFICATION_EMAIL ||
  process.env.OPERATIONS_EMAIL ||
  "operativos@jlbservicios.com";

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function getOperationalVerificationEmail() {
  return OPERATIONS_VERIFICATION_EMAIL;
}

export function isOperationalRole(role: string) {
  return role === "guard" || role === "supervisor" || role === "operativo";
}

export function getPublicUserEmail(
  role: string,
  storedEmail?: string | null,
) {
  return isOperationalRole(role)
    ? OPERATIONS_VERIFICATION_EMAIL
    : String(storedEmail || "");
}

export async function sendOperationalVerificationEmail(data: {
  nombre: string;
  numeroEmpleado: string;
  code: string;
  servicio?: string | null;
  role?: string | null;
}) {
  const nombre = String(data.nombre || "Usuario JLBS").trim();
  const numeroEmpleado = String(data.numeroEmpleado || "").trim();
  const servicio = String(data.servicio || "").trim();
  const code = String(data.code || "").trim();
  const roleLabel =
    data.role === "supervisor"
      ? "Supervisor"
      : data.role === "operativo"
        ? "Operativo (Recursos Humanos)"
        : "Guardia";

  if (!numeroEmpleado || !code) {
    throw new Error(
      "No se puede enviar la verificación sin usuario y código.",
    );
  }

  const subject =
    `JLBS SEGURIDAD | Verificación de ${numeroEmpleado} - ${nombre}`;

  const serviceLine = servicio
    ? `<p style="margin:8px 0"><b>Servicio / cobertura:</b> ${escapeHtml(servicio)}</p>`
    : "";

  const textLines = [
    `Hola ${nombre},`,
    "",
    "Te enviamos tu código de verificación para el registro de la APP JLBS SEGURIDAD.",
    "",
    `Usuario: ${numeroEmpleado}`,
    `Tipo de usuario: ${roleLabel}`,
    servicio ? `Servicio / cobertura: ${servicio}` : "",
    `Código de verificación: ${code}`,
    "",
    "Este código tiene una vigencia limitada. Si expira, puedes solicitar uno nuevo desde la aplicación.",
    "",
    "JLBS SERVICIOS SA DE CV",
  ].filter(Boolean).join("\n");

  return transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: OPERATIONS_VERIFICATION_EMAIL,
    subject,
    text: textLines,
    html: `
      <div style="max-width:640px;margin:0 auto;font-family:Arial,sans-serif;color:#172033;line-height:1.55">
        <div style="background:#0f172a;color:#fff;padding:24px;border-radius:16px 16px 0 0">
          <div style="font-size:12px;font-weight:700;letter-spacing:1.2px">JLBS SERVICIOS</div>
          <h1 style="margin:8px 0 0;font-size:24px">Código de verificación</h1>
        </div>
        <div style="border:1px solid #dbe5ec;border-top:0;padding:26px;background:#fff">
          <p style="font-size:17px;margin-top:0">Hola <b>${escapeHtml(nombre)}</b>,</p>
          <p>
            Te enviamos tu código de verificación para el registro de la
            <b>APP JLBS SEGURIDAD</b>.
          </p>

          <div style="margin:20px 0;padding:18px;border-radius:12px;background:#f8fafc;border:1px solid #e2e8f0">
            <p style="margin:8px 0"><b>Usuario:</b> ${escapeHtml(numeroEmpleado)}</p>
            <p style="margin:8px 0"><b>Tipo:</b> ${escapeHtml(roleLabel)}</p>
            ${serviceLine}
          </div>

          <div style="margin:24px 0;text-align:center">
            <div style="font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:700">Código de verificación</div>
            <div style="font-size:36px;letter-spacing:8px;font-weight:800;color:#0f172a;margin-top:8px">${escapeHtml(code)}</div>
          </div>

          <p style="color:#64748b;font-size:13px">
            Si el código expira, solicita uno nuevo desde la pantalla de verificación de la aplicación.
          </p>
        </div>
        <div style="padding:15px 24px;background:#f1f5f9;border:1px solid #dbe5ec;border-top:0;border-radius:0 0 16px 16px;color:#475569;font-size:12px">
          JLBS SERVICIOS SA DE CV · Correo operativo: ${escapeHtml(OPERATIONS_VERIFICATION_EMAIL)}
        </div>
      </div>
    `,
  });
}
