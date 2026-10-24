import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import {
  PushNotifications,
  type ActionPerformed,
  type PushNotificationSchema,
  type RegistrationError,
  type Token,
} from "@capacitor/push-notifications";

const DEVICE_ID_KEY = "jlbs_device_id";
const PUSH_TOKEN_KEY = "jlbs_push_token";
const PENDING_NAVIGATION_KEY = "jlbs_pending_push_navigation";
const PUSH_RECEIVED_EVENT = "jlbs:push-received";

export type PushNavigationTarget =
  | {
      screen: "announcements";
      comunicadoId?: number;
    }
  | {
      screen: "rest-days";
      restDate?: string;
      restEvent?: "assigned" | "updated" | "cancelled" | "today";
    }
  | {
      screen: "photo-verification";
      verificationId?: number;
      verificationEvent?: "requested" | "reminder";
    };

type RegisterPushOptions = {
  apiUrl: string;
  authToken: string;
};

type InstallListenersOptions = {
  onOpen?: (target: PushNavigationTarget) => void;
  onReceived?: (notification: PushNotificationSchema) => void;
};

export type PushRegistrationResult = {
  supported: boolean;
  granted: boolean;
  registered: boolean;
  token?: string;
  reason?: string;
};

function buildAuthHeaders(authToken: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${authToken}`,
  };
}

function generateFallbackUuid() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    const value = char === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

export function getOrCreatePushDeviceId() {
  const existing = localStorage.getItem(DEVICE_ID_KEY);
  if (existing) return existing;

  const generated =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : generateFallbackUuid();

  localStorage.setItem(DEVICE_ID_KEY, generated);
  return generated;
}

export function getStoredPushToken() {
  return localStorage.getItem(PUSH_TOKEN_KEY) || "";
}

export function hasRegisteredPushToken() {
  return Boolean(getStoredPushToken());
}

function normalizeNavigationTarget(data: any): PushNavigationTarget | null {
  if (!data) return null;

  const screen = String(data.screen || "").trim().toLowerCase();

  if (screen === "announcements") {
    const comunicadoId = Number(data.comunicado_id || data.comunicadoId || 0);

    return {
      screen: "announcements",
      comunicadoId:
        Number.isFinite(comunicadoId) && comunicadoId > 0
          ? comunicadoId
          : undefined,
    };
  }

  if (screen === "rest-days") {
    const rawEvent = String(data.rest_event || "").trim().toLowerCase();
    const validEvents = ["assigned", "updated", "cancelled", "today"] as const;

    const restEvent = validEvents.includes(rawEvent as (typeof validEvents)[number])
      ? (rawEvent as "assigned" | "updated" | "cancelled" | "today")
      : undefined;

    const restDate = String(data.rest_date || "").trim().slice(0, 10);

    return {
      screen: "rest-days",
      restDate: /^\d{4}-\d{2}-\d{2}$/.test(restDate) ? restDate : undefined,
      restEvent,
    };
  }

  if (screen === "photo-verification") {
    const verificationId = Number(
      data.verification_id || data.verificationId || 0,
    );
    const rawEvent = String(
      data.verification_event || data.verificationEvent || "",
    )
      .trim()
      .toLowerCase();

    return {
      screen: "photo-verification",
      verificationId:
        Number.isFinite(verificationId) && verificationId > 0
          ? verificationId
          : undefined,
      verificationEvent:
        rawEvent === "requested" || rawEvent === "reminder"
          ? rawEvent
          : undefined,
    };
  }

  return null;
}

function savePendingNavigation(target: PushNavigationTarget) {
  localStorage.setItem(PENDING_NAVIGATION_KEY, JSON.stringify(target));
}

export function consumePendingPushNavigation(): PushNavigationTarget | null {
  try {
    const raw = localStorage.getItem(PENDING_NAVIGATION_KEY);
    if (!raw) return null;

    localStorage.removeItem(PENDING_NAVIGATION_KEY);
    const parsed = JSON.parse(raw);
    return normalizeNavigationTarget(parsed);
  } catch {
    localStorage.removeItem(PENDING_NAVIGATION_KEY);
    return null;
  }
}

async function postPushToken(options: RegisterPushOptions, pushToken: string) {
  const response = await fetch(`${options.apiUrl}/api/guard-operations/push/register`, {
    method: "POST",
    headers: buildAuthHeaders(options.authToken),
    body: JSON.stringify({
      dispositivo_id: getOrCreatePushDeviceId(),
      push_token: pushToken,
      plataforma: Capacitor.getPlatform() === "ios" ? "ios" : "android",
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data?.success) {
    throw new Error(data?.error || "No se pudo registrar el dispositivo para notificaciones.");
  }

  return data;
}

async function createNotificationChannels() {
  if (Capacitor.getPlatform() !== "android") return;

  await PushNotifications.createChannel({
    id: "jlbs_comunicados",
    name: "Avisos JLBS",
    description: "Comunicados, descansos y avisos administrativos de JLBS",
    importance: 4,
    visibility: 1,
    vibration: true,
  });

  await PushNotifications.createChannel({
    id: "jlbs_verificacion",
    name: "Verificaciones de jornada",
    description:
      "Avisos urgentes de verificación fotográfica durante una jornada activa",
    importance: 5,
    visibility: 1,
    vibration: true,
    sound: "default",
  });
}

let registrationInFlight: Promise<PushRegistrationResult> | null = null;

export async function registerPushDevice(
  options: RegisterPushOptions,
): Promise<PushRegistrationResult> {
  if (!Capacitor.isNativePlatform()) {
    return {
      supported: false,
      granted: false,
      registered: false,
      reason: "Las notificaciones push solo se registran en la aplicación instalada.",
    };
  }

  if (!options.authToken || options.authToken === "DEMO_TOKEN") {
    return {
      supported: true,
      granted: false,
      registered: false,
      reason: "Se necesita una sesión real para registrar el dispositivo.",
    };
  }

  if (registrationInFlight) return registrationInFlight;

  registrationInFlight = (async () => {
    await createNotificationChannels();

    let permission = await PushNotifications.checkPermissions();

    if (permission.receive === "prompt" || permission.receive === "prompt-with-rationale") {
      permission = await PushNotifications.requestPermissions();
    }

    if (permission.receive !== "granted") {
      return {
        supported: true,
        granted: false,
        registered: false,
        reason: "El permiso de notificaciones fue rechazado.",
      };
    }

    const storedToken = getStoredPushToken();

    if (storedToken) {
      try {
        await postPushToken(options, storedToken);
      } catch (error) {
        console.warn("[PUSH TOKEN CACHE SYNC ERROR]", error);
      }
    }

    return await new Promise<PushRegistrationResult>(async (resolve) => {
      let settled = false;
      let registrationHandle: PluginListenerHandle | null = null;
      let errorHandle: PluginListenerHandle | null = null;

      const finish = async (result: PushRegistrationResult) => {
        if (settled) return;
        settled = true;
        await registrationHandle?.remove().catch(() => undefined);
        await errorHandle?.remove().catch(() => undefined);
        resolve(result);
      };

      const timeoutId = window.setTimeout(() => {
        void finish({
          supported: true,
          granted: true,
          registered: Boolean(storedToken),
          token: storedToken || undefined,
          reason: storedToken
            ? "Se reutilizó el token guardado porque Firebase tardó en responder."
            : "Firebase no devolvió un token dentro del tiempo esperado.",
        });
      }, 20000);

      registrationHandle = await PushNotifications.addListener(
        "registration",
        async (token: Token) => {
          window.clearTimeout(timeoutId);

          try {
            const value = String(token.value || "").trim();
            if (!value) throw new Error("Firebase devolvió un token vacío.");

            localStorage.setItem(PUSH_TOKEN_KEY, value);
            await postPushToken(options, value);

            await finish({
              supported: true,
              granted: true,
              registered: true,
              token: value,
            });
          } catch (error: any) {
            await finish({
              supported: true,
              granted: true,
              registered: false,
              reason: error?.message || "No se pudo guardar el token push.",
            });
          }
        },
      );

      errorHandle = await PushNotifications.addListener(
        "registrationError",
        async (error: RegistrationError) => {
          window.clearTimeout(timeoutId);
          await finish({
            supported: true,
            granted: true,
            registered: false,
            reason: error?.error || "Firebase no pudo registrar el dispositivo.",
          });
        },
      );

      try {
        await PushNotifications.register();
      } catch (error: any) {
        window.clearTimeout(timeoutId);
        await finish({
          supported: true,
          granted: true,
          registered: false,
          reason: error?.message || "No se pudo iniciar el registro de notificaciones.",
        });
      }
    });
  })();

  try {
    return await registrationInFlight;
  } finally {
    registrationInFlight = null;
  }
}

export async function deactivatePushDevice(options: RegisterPushOptions) {
  if (!Capacitor.isNativePlatform()) return;
  if (!options.authToken || options.authToken === "DEMO_TOKEN") return;

  const response = await fetch(`${options.apiUrl}/api/guard-operations/push/deactivate`, {
    method: "POST",
    headers: buildAuthHeaders(options.authToken),
    body: JSON.stringify({
      dispositivo_id: getOrCreatePushDeviceId(),
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || !data?.success) {
    throw new Error(data?.error || "No se pudo desactivar el dispositivo.");
  }
}

export async function installPushNotificationListeners(
  options: InstallListenersOptions = {},
): Promise<() => Promise<void>> {
  if (!Capacitor.isNativePlatform()) {
    return async () => undefined;
  }

  const receivedHandle = await PushNotifications.addListener(
    "pushNotificationReceived",
    (notification: PushNotificationSchema) => {
      options.onReceived?.(notification);

      window.dispatchEvent(
        new CustomEvent(PUSH_RECEIVED_EVENT, {
          detail: notification,
        }),
      );
    },
  );

  const actionHandle = await PushNotifications.addListener(
    "pushNotificationActionPerformed",
    (action: ActionPerformed) => {
      const target = normalizeNavigationTarget(action.notification?.data);
      if (!target) return;

      savePendingNavigation(target);
      options.onOpen?.(target);
    },
  );

  return async () => {
    await Promise.all([
      receivedHandle.remove().catch(() => undefined),
      actionHandle.remove().catch(() => undefined),
    ]);
  };
}

export const pushNotificationEvents = {
  received: PUSH_RECEIVED_EVENT,
} as const;
