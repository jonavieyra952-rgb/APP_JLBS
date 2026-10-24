import { useCallback, useEffect, useState } from "react";

const DB_NAME = "jlbs-offline";
const DB_VERSION = 1;
const STORE_NAME = "requests";
const QUEUE_EVENT = "jlbs:offline-queue-change";
const SYNC_EVENT = "jlbs:offline-sync-complete";

export type OfflineRequestKind = "punch" | "novedad";

export type StoredFormField = {
  name: string;
  value: string;
};

export type StoredFormFile = {
  fieldName: string;
  blob: Blob;
  fileName: string;
  mimeType: string;
};

export type QueuedRequest = {
  id: string;
  kind: OfflineRequestKind;
  endpoint: string;
  createdAt: string;
  clientUuid: string;
  ownerKey?: string;
  fields: StoredFormField[];
  files: StoredFormFile[];
};

export type PendingPunchPreview = {
  id: string;
  tipo: "IN" | "OUT";
  turno: string;
  lugar_trabajo: string;
  servicio: string;
  jornada: string;
  hora: string;
  fecha: string;
  lat: number | null;
  lng: number | null;
  novedades: string | null;
  local_pending: true;
};

export type PendingNoveltyPreview = {
  id: string;
  tipo_novedad: "entrada" | "turno" | "salida";
  servicio: string;
  turno: string;
  jornada: string;
  novedad: string;
  lat: number | null;
  lng: number | null;
  creado_en: string;
  fotos_count: number;
  local_pending: true;
};

function emitQueueChange() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(QUEUE_EVENT));
  }
}

function emitSyncComplete() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SYNC_EVENT));
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("El almacenamiento sin conexión no está disponible."));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, {
          keyPath: "id",
        });
        store.createIndex("createdAt", "createdAt", {
          unique: false,
        });
        store.createIndex("kind", "kind", {
          unique: false,
        });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("No se pudo abrir la cola local."));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  callback: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDatabase();

  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, mode);
    const store = transaction.objectStore(STORE_NAME);
    const request = callback(store);

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Error en la cola local."));
    transaction.oncomplete = () => db.close();
    transaction.onerror = () => {
      db.close();
      reject(transaction.error || new Error("No se pudo completar la operación local."));
    };
  });
}

export function createClientUuid(prefix = "jlbs") {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

  return `${prefix}-${random}`;
}

export type UploadProgressInfo = {
  loaded: number;
  total: number;
  percent: number | null;
};

export async function uploadFormDataWithProgress(params: {
  url: string;
  formData: FormData;
  token: string;
  onProgress?: (progress: UploadProgressInfo) => void;
  onUploadComplete?: () => void;
  timeoutMs?: number;
}) {
  return new Promise<{
    ok: boolean;
    status: number;
    data: any;
  }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    let settled = false;
    let responseWatchdog: number | null = null;

    const clearResponseWatchdog = () => {
      if (responseWatchdog != null) {
        window.clearTimeout(responseWatchdog);
        responseWatchdog = null;
      }
    };

    const parseResponseData = () => {
      const contentType =
        xhr.getResponseHeader("content-type") || "";

      let data: any = {};

      if (
        contentType.includes("application/json") ||
        String(xhr.responseText || "").trim().startsWith("{")
      ) {
        try {
          data = JSON.parse(xhr.responseText || "{}");
        } catch {
          data = {};
        }
      } else if (xhr.responseText) {
        data = {
          _raw: xhr.responseText,
        };
      }

      return data;
    };

    const finishFromResponse = () => {
      if (settled || xhr.readyState !== XMLHttpRequest.DONE) {
        return;
      }

      /*
       * En algunos WebView Android, especialmente usando Legacy Bridge para
       * mantener plugins nativos activos en segundo plano, puede ocurrir que
       * `xhr.onload` no se dispare aunque la respuesta HTTP ya haya llegado.
       *
       * Por eso finalizamos también desde `readystatechange` / `loadend`.
       */
      if (xhr.status <= 0) {
        return;
      }

      settled = true;
      clearResponseWatchdog();

      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        data: parseResponseData(),
      });
    };

    const rejectAsNetworkError = () => {
      if (settled) return;

      settled = true;
      clearResponseWatchdog();

      reject(
        new TypeError(
          "Failed to fetch"
        )
      );
    };

    xhr.open("POST", params.url, true);

    /*
     * Timeout total de seguridad. Normalmente la respuesta debe llegar mucho
     * antes. Si el servidor ya guardó el registro, `client_uuid` hace seguro
     * el reintento desde la cola offline.
     */
    xhr.timeout = Math.max(
      15000,
      params.timeoutMs ?? 45000
    );

    xhr.setRequestHeader(
      "Authorization",
      `Bearer ${params.token}`
    );
    xhr.upload.onprogress = (event) => {
      const total =
        event.lengthComputable && event.total > 0
          ? event.total
          : 0;

      const percent =
        total > 0
          ? Math.max(
              0,
              Math.min(
                100,
                (event.loaded / total) * 100
              )
            )
          : null;

      params.onProgress?.({
        loaded: event.loaded,
        total,
        percent,
      });
    };

    xhr.upload.onload = () => {
      params.onUploadComplete?.();

      /*
       * Una vez enviados todos los bytes, la respuesta JSON normalmente tarda
       * sólo unos instantes. Si el WebView no entrega ningún evento de respuesta
       * en 15 s, abortamos para que el flujo existente lo trate como fallo de red
       * y conserve la petición en la cola offline.
       */
      clearResponseWatchdog();
      responseWatchdog = window.setTimeout(() => {
        if (settled) return;

        try {
          xhr.abort();
        } catch {
          // Algunos WebView no implementan abort de forma consistente.
        }

        /*
         * No dependemos de que Android dispare xhr.onabort. La promesa se
         * rechaza aquí mismo y el flujo puede continuar mediante la cola
         * offline protegida por client_uuid.
         */
        rejectAsNetworkError();
      }, 15000);
    };

    xhr.onreadystatechange = () => {
      if (xhr.readyState === XMLHttpRequest.DONE) {
        finishFromResponse();
      }
    };

    xhr.onload = finishFromResponse;

    xhr.onloadend = () => {
      finishFromResponse();
    };

    xhr.onerror = rejectAsNetworkError;
    xhr.onabort = rejectAsNetworkError;
    xhr.ontimeout = rejectAsNetworkError;

    try {
      xhr.send(params.formData);
    } catch {
      rejectAsNetworkError();
    }
  });
}

function decodeBase64Url(value: string) {
  const normalized = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padded = normalized.padEnd(
    Math.ceil(normalized.length / 4) * 4,
    "="
  );
  return decodeURIComponent(
    Array.from(atob(padded))
      .map(
        (character) =>
          `%${character
            .charCodeAt(0)
            .toString(16)
            .padStart(2, "0")}`
      )
      .join("")
  );
}

export function getTokenOwnerKey(token: string) {
  const cleanToken = String(token || "").trim();

  if (!cleanToken) return "anonymous";

  try {
    const payloadPart = cleanToken.split(".")[1];
    const payload = JSON.parse(
      decodeBase64Url(payloadPart)
    );

    const identity =
      payload?.id ??
      payload?.user_id ??
      payload?.sub ??
      payload?.email;

    if (
      identity !== null &&
      typeof identity !== "undefined"
    ) {
      return `user:${String(identity)}`;
    }
  } catch {
    // Se usa una huella local cuando el token no tiene formato JWT.
  }

  return `token:${cleanToken.slice(-32)}`;
}

async function serializeFormData(formData: FormData) {
  const fields: StoredFormField[] = [];
  const files: StoredFormFile[] = [];

  for (const [name, value] of formData.entries()) {
    if (typeof value === "string") {
      fields.push({ name, value });
      continue;
    }

    files.push({
      fieldName: name,
      blob: value,
      fileName: value.name || `${name}-${Date.now()}.jpg`,
      mimeType: value.type || "application/octet-stream",
    });
  }

  return { fields, files };
}

function restoreFormData(item: QueuedRequest) {
  const formData = new FormData();

  item.fields.forEach((field) => {
    formData.append(field.name, field.value);
  });

  item.files.forEach((file) => {
    const restored = new File([file.blob], file.fileName, {
      type: file.mimeType,
      lastModified: Date.now(),
    });
    formData.append(file.fieldName, restored, file.fileName);
  });

  return formData;
}

export async function enqueueFormDataRequest(params: {
  kind: OfflineRequestKind;
  endpoint: string;
  formData: FormData;
  clientUuid: string;
  token: string;
}) {
  const { fields, files } = await serializeFormData(params.formData);

  const item: QueuedRequest = {
    id: params.clientUuid,
    kind: params.kind,
    endpoint: params.endpoint,
    createdAt: new Date().toISOString(),
    clientUuid: params.clientUuid,
    ownerKey: getTokenOwnerKey(params.token),
    fields,
    files,
  };

  await withStore("readwrite", (store) => store.put(item));
  emitQueueChange();
  return item;
}

export async function getPendingRequests(
  token?: string
): Promise<QueuedRequest[]> {
  const items = await withStore<QueuedRequest[]>(
    "readonly",
    (store) => store.getAll()
  );

  const ownerKey = token
    ? getTokenOwnerKey(token)
    : null;

  return [...(items || [])]
    .filter(
      (item) =>
        !ownerKey ||
        item.ownerKey === ownerKey
    )
    .sort(
      (a, b) =>
        new Date(a.createdAt).getTime() -
        new Date(b.createdAt).getTime()
    );
}

export async function getPendingCount(
  token?: string
) {
  return (await getPendingRequests(token)).length;
}

export async function removePendingRequest(id: string) {
  await withStore("readwrite", (store) => store.delete(id));
  emitQueueChange();
}

function getField(item: QueuedRequest, name: string) {
  return item.fields.find((field) => field.name === name)?.value || "";
}

function parseNullableNumber(value: string) {
  if (!value) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export async function getPendingPunchPreviews(
  token?: string
): Promise<PendingPunchPreview[]> {
  const requests = await getPendingRequests(token);

  return requests
    .filter((item) => item.kind === "punch")
    .map((item) => {
      const created = new Date(item.createdAt);
      const tipo = getField(item, "tipo").toUpperCase() === "OUT" ? "OUT" : "IN";

      return {
        id: item.id,
        tipo,
        turno: getField(item, "turno"),
        lugar_trabajo: getField(item, "lugar_trabajo") || getField(item, "servicio"),
        servicio: getField(item, "servicio") || getField(item, "lugar_trabajo"),
        jornada: getField(item, "jornada") || getField(item, "turno"),
        hora: item.createdAt,
        fecha: created.toISOString().slice(0, 10),
        lat: parseNullableNumber(getField(item, "lat")),
        lng: parseNullableNumber(getField(item, "lng")),
        novedades: getField(item, "novedades") || null,
        local_pending: true as const,
      };
    });
}

export async function getPendingNoveltyPreviews(
  token?: string
): Promise<PendingNoveltyPreview[]> {
  const requests = await getPendingRequests(token);

  return requests
    .filter((item) => item.kind === "novedad")
    .map((item) => {
      const rawTipo = getField(item, "tipo_novedad").toLowerCase();
      const tipo_novedad =
        rawTipo === "entrada" || rawTipo === "salida" ? rawTipo : "turno";

      return {
        id: item.id,
        tipo_novedad,
        servicio: getField(item, "servicio"),
        turno: getField(item, "turno"),
        jornada: getField(item, "turno"),
        novedad: getField(item, "novedad"),
        lat: parseNullableNumber(getField(item, "lat")),
        lng: parseNullableNumber(getField(item, "lng")),
        creado_en: item.createdAt,
        fotos_count: item.files.filter((file) => file.fieldName === "fotos").length,
        local_pending: true as const,
      };
    });
}

export function isLikelyNetworkError(error: unknown) {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  return error instanceof TypeError || String((error as any)?.message || "").includes("Failed to fetch");
}

export async function syncPendingRequests(params: {
  apiUrl: string;
  token: string;
  onProgress?: (remaining: number) => void;
}) {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return {
      synced: 0,
      remaining: await getPendingCount(
        params.token
      ),
    };
  }

  const requests = await getPendingRequests(
    params.token
  );
  let synced = 0;

  for (const item of requests) {
    try {
      const formData = restoreFormData(item);
      const response = await fetch(`${params.apiUrl}${item.endpoint}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.token}`,
          
        },
        body: formData,
      });

      const contentType = response.headers.get("content-type") || "";
      const payload = contentType.includes("application/json")
        ? await response.json().catch(() => ({}))
        : {};

      if (!response.ok || payload?.success === false) {
        if (response.status >= 500) break;
        throw new Error(payload?.error || `No se pudo sincronizar (${response.status}).`);
      }

      await removePendingRequest(item.id);
      synced += 1;
      params.onProgress?.(Math.max(0, requests.length - synced));
    } catch (error) {
      if (isLikelyNetworkError(error)) break;
      console.error("[OFFLINE SYNC ITEM ERROR]", item.id, error);
      break;
    }
  }

  const remaining = await getPendingCount(
    params.token
  );
  if (synced > 0) emitSyncComplete();
  emitQueueChange();

  return { synced, remaining };
}

export function useConnectivity(apiUrl: string) {
  const [isOnline, setIsOnline] = useState(
    typeof navigator === "undefined" ? true : navigator.onLine
  );
  const [checking, setChecking] = useState(false);

  const checkConnection = useCallback(async () => {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setIsOnline(false);
      return false;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    setChecking(true);

    try {
      const response = await fetch(`${apiUrl}/api/health`, {
        method: "GET",
        headers: {
          
        },
        signal: controller.signal,
        cache: "no-store",
      });

      const online = response.ok;
      setIsOnline(online);
      return online;
    } catch {
      setIsOnline(false);
      return false;
    } finally {
      clearTimeout(timeout);
      setChecking(false);
    }
  }, [apiUrl]);

  useEffect(() => {
    const handleOnline = () => void checkConnection();
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    void checkConnection();
    const interval = window.setInterval(() => void checkConnection(), 20000);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      clearInterval(interval);
    };
  }, [checkConnection]);

  return {
    isOnline,
    checking,
    refreshConnection: checkConnection,
  };
}

export function useOfflineQueueCount(
  token?: string
) {
  const [pendingCount, setPendingCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      setPendingCount(
        await getPendingCount(token)
      );
    } catch {
      setPendingCount(0);
    }
  }, [token]);

  useEffect(() => {
    const handleChange = () => void refresh();
    window.addEventListener(QUEUE_EVENT, handleChange);
    window.addEventListener(SYNC_EVENT, handleChange);
    void refresh();

    return () => {
      window.removeEventListener(QUEUE_EVENT, handleChange);
      window.removeEventListener(SYNC_EVENT, handleChange);
    };
  }, [refresh]);

  return { pendingCount, refreshPendingCount: refresh };
}

export const offlineQueueEvents = {
  queueChange: QUEUE_EVENT,
  syncComplete: SYNC_EVENT,
};
