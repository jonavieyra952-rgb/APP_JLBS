import { LocalNotifications } from "@capacitor/local-notifications";

const EXIT_REMINDER_ID = 4810;
const EXIT_FOLLOW_UP_ID = 4811;
const EXIT_REMINDER_STORAGE_KEY = "jlbs_shift_exit_reminder";

const SHIFT_DURATION_HOURS: Record<string, number> = {
  "12x12": 12,
  "24x24": 24,
  "48x48": 48,
};

export type ShiftExitReminderInput = {
  entryId?: number | string | null;
  entryAt?: string | Date | null;
  shift?: string | null;
  service?: string | null;
};

export type ShiftExitStatus = {
  entryAt: Date;
  expectedExitAt: Date;
  durationHours: number;
  remainingSeconds: number;
  overdueSeconds: number;
  isOverdue: boolean;
};

type StoredExitReminder = {
  entryKey: string;
  expectedExitAt: string;
  scheduledAt: string;
};

function readStoredReminder(): StoredExitReminder | null {
  if (typeof window === "undefined") return null;

  try {
    const raw = window.localStorage.getItem(EXIT_REMINDER_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredExitReminder) : null;
  } catch {
    return null;
  }
}

function writeStoredReminder(value: StoredExitReminder) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(EXIT_REMINDER_STORAGE_KEY, JSON.stringify(value));
}

function removeStoredReminder() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(EXIT_REMINDER_STORAGE_KEY);
}

function parseDate(value?: string | Date | null) {
  if (!value) return null;

  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function getShiftDurationHours(value?: string | null) {
  const normalized = String(value || "").trim();
  return SHIFT_DURATION_HOURS[normalized] ?? null;
}

export function calculateShiftExitStatus(params: {
  entryAt?: string | Date | null;
  shift?: string | null;
  now?: string | Date | null;
}): ShiftExitStatus | null {
  const entryAt = parseDate(params.entryAt);
  const now = parseDate(params.now) || new Date();
  const durationHours = getShiftDurationHours(params.shift);

  if (!entryAt || !durationHours) return null;

  const expectedExitAt = new Date(
    entryAt.getTime() + durationHours * 60 * 60 * 1000
  );

  const differenceSeconds = Math.floor(
    (expectedExitAt.getTime() - now.getTime()) / 1000
  );

  return {
    entryAt,
    expectedExitAt,
    durationHours,
    remainingSeconds: Math.max(0, differenceSeconds),
    overdueSeconds: Math.max(0, -differenceSeconds),
    isOverdue: differenceSeconds <= 0,
  };
}

export function formatShiftExitClock(value?: string | Date | null) {
  const date = parseDate(value);
  if (!date) return "-";

  return date.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatShiftExitDuration(totalSeconds: number) {
  const safeSeconds = Math.max(0, Math.floor(totalSeconds || 0));
  const days = Math.floor(safeSeconds / 86400);
  const hours = Math.floor((safeSeconds % 86400) / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);

  if (days > 0) {
    return `${days} d ${String(hours).padStart(2, "0")} h`;
  }

  return `${String(hours).padStart(2, "0")} h ${String(minutes).padStart(
    2,
    "0"
  )} min`;
}

async function requestNotificationPermission() {
  const current = await LocalNotifications.checkPermissions();

  if (current.display === "granted") {
    return true;
  }

  const requested = await LocalNotifications.requestPermissions();
  return requested.display === "granted";
}

async function cancelScheduledNotifications() {
  await LocalNotifications.cancel({
    notifications: [
      { id: EXIT_REMINDER_ID },
      { id: EXIT_FOLLOW_UP_ID },
    ],
  });
}

export async function cancelShiftExitReminders() {
  try {
    await cancelScheduledNotifications();
  } catch (error) {
    console.warn("[SHIFT EXIT REMINDER CANCEL ERROR]", error);
  } finally {
    removeStoredReminder();
  }
}

export async function ensureShiftExitReminders(
  input: ShiftExitReminderInput
): Promise<{
  scheduled: boolean;
  reused?: boolean;
  permissionDenied?: boolean;
  status?: ShiftExitStatus;
}> {
  const status = calculateShiftExitStatus({
    entryAt: input.entryAt,
    shift: input.shift,
  });

  if (!status) {
    return { scheduled: false };
  }

  const entryKey = `${String(input.entryId ?? "sin-id")}|${status.entryAt.toISOString()}|${String(
    input.shift || ""
  )}`;

  const stored = readStoredReminder();

  if (
    stored?.entryKey === entryKey &&
    stored.expectedExitAt === status.expectedExitAt.toISOString()
  ) {
    return {
      scheduled: true,
      reused: true,
      status,
    };
  }

  const granted = await requestNotificationPermission();

  if (!granted) {
    return {
      scheduled: false,
      permissionDenied: true,
      status,
    };
  }

  try {
    await cancelScheduledNotifications();

    const nowMs = Date.now();
    const expectedMs = status.expectedExitAt.getTime();

    const firstReminderAt =
      expectedMs > nowMs + 10_000
        ? status.expectedExitAt
        : new Date(nowMs + 10_000);

    const followUpAt = new Date(
      Math.max(
        expectedMs + 30 * 60 * 1000,
        firstReminderAt.getTime() + 30 * 60 * 1000
      )
    );

    const service = String(input.service || "tu servicio").trim() || "tu servicio";

    await LocalNotifications.schedule({
      notifications: [
        {
          id: EXIT_REMINDER_ID,
          title: "Hora de finalizar turno",
          body: `Tu jornada en ${service} llegó a su hora estimada de salida. Registra tu salida en JLBS Seguridad.`,
          schedule: {
            at: firstReminderAt,
            allowWhileIdle: true,
          },
          smallIcon: "ic_stat_icon_config_sample",
          extra: {
            screen: "timeclock",
            type: "shift-exit-reminder",
            entryKey,
          },
        },
        {
          id: EXIT_FOLLOW_UP_ID,
          title: "Salida todavía pendiente",
          body: `Aún no se ha registrado la salida del turno en ${service}. Abre la app y finaliza el turno.`,
          schedule: {
            at: followUpAt,
            allowWhileIdle: true,
          },
          smallIcon: "ic_stat_icon_config_sample",
          extra: {
            screen: "timeclock",
            type: "shift-exit-follow-up",
            entryKey,
          },
        },
      ],
    });

    writeStoredReminder({
      entryKey,
      expectedExitAt: status.expectedExitAt.toISOString(),
      scheduledAt: new Date().toISOString(),
    });

    return {
      scheduled: true,
      status,
    };
  } catch (error) {
    console.warn("[SHIFT EXIT REMINDER SCHEDULE ERROR]", error);
    return {
      scheduled: false,
      status,
    };
  }
}