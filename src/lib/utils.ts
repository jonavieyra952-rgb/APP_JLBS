import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export type CanvasJpegOptimizationOptions = {
  targetBytes?: number;
  startQuality?: number;
  minQuality?: number;
  qualityStep?: number;
};

function canvasToJpegBlob(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (result) => {
        if (result) {
          resolve(result);
          return;
        }

        reject(
          new Error(
            "No se pudo optimizar la fotografía. Intenta tomarla nuevamente."
          )
        );
      },
      "image/jpeg",
      quality
    );
  });
}

/**
 * Convierte un canvas a JPEG y reduce la calidad de forma gradual solamente
 * cuando el archivo supera el peso objetivo.
 *
 * No cambia las dimensiones del canvas: el componente que prepara la imagen
 * decide previamente la resolución máxima adecuada para cada evidencia.
 */
export async function canvasToOptimizedJpegBlob(
  canvas: HTMLCanvasElement,
  options: CanvasJpegOptimizationOptions = {}
): Promise<Blob> {
  const targetBytes = Math.max(
    100 * 1024,
    Number(options.targetBytes) || 700 * 1024
  );

  const startQuality = Math.min(
    0.95,
    Math.max(0.5, Number(options.startQuality) || 0.84)
  );

  const minQuality = Math.min(
    startQuality,
    Math.max(0.45, Number(options.minQuality) || 0.66)
  );

  const qualityStep = Math.min(
    0.15,
    Math.max(0.02, Number(options.qualityStep) || 0.04)
  );

  let quality = startQuality;
  let blob = await canvasToJpegBlob(canvas, quality);

  while (
    blob.size > targetBytes &&
    quality - qualityStep >= minQuality
  ) {
    quality = Number((quality - qualityStep).toFixed(2));
    blob = await canvasToJpegBlob(canvas, quality);
  }

  return blob;
}

export function formatFileSize(bytes: number) {
  const safeBytes = Math.max(0, Number(bytes) || 0);

  if (safeBytes < 1024) {
    return `${safeBytes} B`;
  }

  if (safeBytes < 1024 * 1024) {
    return `${Math.round(safeBytes / 1024)} KB`;
  }

  return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type GuardErrorContext =
  | "location"
  | "camera"
  | "upload"
  | "entry"
  | "exit"
  | "novelty"
  | "services"
  | "history"
  | "general";

function getRawErrorMessage(error: unknown) {
  if (typeof error === "string") return error.trim();

  if (
    error &&
    typeof error === "object" &&
    "message" in error
  ) {
    return String((error as any).message || "").trim();
  }

  return "";
}

function getErrorStatus(error: unknown) {
  if (!error || typeof error !== "object") return null;

  const raw =
    (error as any).responseStatus ??
    (error as any).status ??
    null;

  const status = Number(raw);
  return Number.isFinite(status) ? status : null;
}

function containsAny(value: string, terms: string[]) {
  return terms.some((term) => value.includes(term));
}

/**
 * Convierte errores técnicos de red, permisos, GPS, cámara y API en mensajes
 * claros para el guardia. Si el backend ya devuelve una validación útil en
 * español (por ejemplo, "Ya tienes una entrada registrada..."), se conserva.
 */
export function getFriendlyGuardError(
  error: unknown,
  context: GuardErrorContext = "general"
) {
  const raw = getRawErrorMessage(error);
  const normalized = raw.toLowerCase();
  const status = getErrorStatus(error);

  const browserOffline =
    typeof navigator !== "undefined" &&
    navigator.onLine === false;

  if (browserOffline) {
    return "No tienes conexión a Internet. Tu registro está protegido en este teléfono y se enviará automáticamente cuando vuelva la conexión.";
  }

  if (status === 401) {
    return "Tu sesión venció o ya no es válida. Vuelve a iniciar sesión para continuar.";
  }

  if (status === 403) {
    return "Tu usuario no tiene permiso para realizar esta acción. Si el problema continúa, comunícalo al administrador.";
  }

  if (status === 413) {
    return "Una de las fotografías todavía es demasiado pesada. Vuelve a tomarla e intenta nuevamente.";
  }

  if (status === 429) {
    return "Se realizaron varios intentos en poco tiempo. Espera unos segundos e intenta nuevamente.";
  }

  if (
    status != null &&
    status >= 500
  ) {
    return "El servidor está teniendo dificultades para responder. Tu información no se borró; espera unos segundos e intenta nuevamente.";
  }

  const looksLikeNetworkError =
    containsAny(normalized, [
      "failed to fetch",
      "network error",
      "networkerror",
      "load failed",
      "connection",
      "socket hang up",
      "econnreset",
      "econnrefused",
      "etimedout",
      "timeout",
      "timed out",
      "xmlhttprequest",
    ]);

  if (looksLikeNetworkError) {
    return "La conexión se interrumpió mientras se enviaba la información. Si el registro quedó pendiente, la app lo enviará automáticamente cuando la conexión sea estable.";
  }

  if (context === "location") {
    if (
      containsAny(normalized, [
        "permission",
        "permiso",
        "denied",
        "not granted",
        "authorization",
      ])
    ) {
      return "No podemos obtener tu ubicación porque el permiso de GPS está desactivado. Activa el permiso de ubicación para esta app e intenta nuevamente.";
    }

    if (
      containsAny(normalized, [
        "timeout",
        "timed out",
      ])
    ) {
      return "El GPS tardó demasiado en responder. Verifica que la ubicación esté activada, sal a un lugar con mejor señal e intenta nuevamente.";
    }

    return "No pudimos obtener tu ubicación. Verifica que el GPS esté activado e intenta nuevamente.";
  }

  if (context === "camera") {
    if (
      containsAny(normalized, [
        "permission",
        "permiso",
        "denied",
        "not granted",
        "authorization",
      ])
    ) {
      return "No podemos abrir la cámara porque el permiso está desactivado. Activa el permiso de cámara para esta app e intenta nuevamente.";
    }

    if (
      containsAny(normalized, [
        "cancel",
        "cancelled",
        "canceled",
      ])
    ) {
      return "La cámara se cerró sin tomar una fotografía. Intenta nuevamente cuando estés listo.";
    }

    if (
      containsAny(normalized, [
        "webpath",
        "obtener la foto",
        "photo",
        "camera",
        "cámara",
      ])
    ) {
      return "No pudimos obtener la fotografía. Vuelve a abrir la cámara y tómala nuevamente.";
    }

    return "No pudimos completar la fotografía. Intenta tomarla nuevamente.";
  }

  /*
   * Mensajes que ya son claros y específicos del negocio se conservan para no
   * ocultar validaciones importantes del backend.
   */
  const usefulBusinessMessage =
    raw &&
    !containsAny(normalized, [
      "failed to fetch",
      "networkerror",
      "typeerror",
      "syntaxerror",
      "unexpected token",
      "internal server error",
      "error 500",
      "request failed",
    ]) &&
    containsAny(normalized, [
      "entrada",
      "salida",
      "turno",
      "servicio",
      "jornada",
      "novedad",
      "foto",
      "fotografía",
      "firma",
      "guardia",
      "ubicación",
      "ubicacion",
      "inspección",
      "inspeccion",
      "seleccionar",
      "obligatoria",
      "obligatorio",
      "registrada",
      "registrado",
      "no puedes",
      "debes",
    ]);

  if (usefulBusinessMessage) {
    return raw;
  }

  const fallbacks: Record<GuardErrorContext, string> = {
    location:
      "No pudimos obtener tu ubicación. Verifica que el GPS esté activado e intenta nuevamente.",
    camera:
      "No pudimos completar la fotografía. Intenta tomarla nuevamente.",
    upload:
      "No pudimos enviar la información. Revisa tu conexión e intenta nuevamente.",
    entry:
      "No pudimos registrar la entrada. Tus datos permanecen en la pantalla para que puedas intentarlo nuevamente.",
    exit:
      "No pudimos finalizar el turno. Tus datos de cierre permanecen en la pantalla para que puedas intentarlo nuevamente.",
    novelty:
      "No pudimos registrar la novedad. Tus datos permanecen en la pantalla para que puedas intentarlo nuevamente.",
    services:
      "No pudimos actualizar los servicios desde el servidor. Se mostrarán los datos disponibles en el teléfono.",
    history:
      "No pudimos actualizar el historial en este momento. Los registros pendientes del teléfono seguirán visibles.",
    general:
      "No pudimos completar la operación. Intenta nuevamente.",
  };

  return fallbacks[context];
}
