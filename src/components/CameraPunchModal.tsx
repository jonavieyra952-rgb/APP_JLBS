import React, { useEffect, useState } from "react";
import { Camera, CameraResultType, CameraSource } from "@capacitor/camera";
import { Geolocation } from "@capacitor/geolocation";
import { canvasToOptimizedJpegBlob, cn, getFriendlyGuardError } from "../lib/utils";

type Props = {
  open: boolean;
  tipo?: string | null;
  title?: string;
  subtitle?: string;
  headerLabel?: string;
  servicio: string;
  shift: string;
  unidad?: string;
  jornada?: string;
  initialLat?: number | null;
  initialLng?: number | null;
  embedded?: boolean;
  autoConfirmOnCapture?: boolean;
  captureButtonLabel?: string;
  onClose: () => void;
  onConfirm: (payload: {
    blob: Blob;
    lat: number | null;
    lng: number | null;
  }) => void | Promise<void>;
};

type Coordinates = {
  lat: number | null;
  lng: number | null;
};

function getTipoLabel(tipo?: string | null) {
  const normalized = String(tipo || "").toUpperCase().trim();
  if (normalized === "IN") return "Entrada";
  if (normalized === "OUT") return "Salida";
  return "Registro";
}

function formatOverlayNow(date: Date) {
  const fecha = date.toLocaleDateString("es-MX", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const hora = date.toLocaleTimeString("es-MX", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  return `${fecha} ${hora.toLowerCase()}`;
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number
) {
  const words = text.split(" ");
  let line = "";
  let currentY = y;

  for (let n = 0; n < words.length; n++) {
    const testLine = line + words[n] + " ";
    const metrics = ctx.measureText(testLine);
    const testWidth = metrics.width;

    if (testWidth > maxWidth && n > 0) {
      ctx.fillText(line.trim(), x, currentY);
      line = words[n] + " ";
      currentY += lineHeight;
    } else {
      line = testLine;
    }
  }

  ctx.fillText(line.trim(), x, currentY);
  return currentY;
}

export default function CameraPunchModal({
  open,
  tipo = null,
  title,
  subtitle,
  headerLabel,
  servicio,
  shift,
  initialLat = null,
  initialLng = null,
  embedded = false,
  autoConfirmOnCapture = false,
  captureButtonLabel,
  onClose,
  onConfirm,
}: Props) {
  const [cameraError, setCameraError] = useState("");
  const [lat, setLat] = useState<number | null>(initialLat);
  const [lng, setLng] = useState<number | null>(initialLng);
  const [locationText, setLocationText] = useState("Obteniendo ubicación...");
  const [capturedBlob, setCapturedBlob] = useState<Blob | null>(null);
  const [capturedUrl, setCapturedUrl] = useState("");
  const [processing, setProcessing] = useState(false);

  const tipoLabel = getTipoLabel(tipo);

  const resolvedTitle =
    title || `Foto obligatoria de ${tipoLabel.toLowerCase()}`;
  const resolvedSubtitle =
    subtitle ||
    "Toma la foto directamente con la cámara. Debe verse claramente tu rostro y que estás en el servicio establecido.";
  const resolvedHeaderLabel = headerLabel || tipoLabel.toUpperCase();
  const resolvedCaptureButtonLabel =
    captureButtonLabel || `TOMAR FOTO DE ${tipoLabel.toUpperCase()}`;

  useEffect(() => {
    if (!open) {
      if (capturedUrl) URL.revokeObjectURL(capturedUrl);
      setCapturedBlob(null);
      setCapturedUrl("");
      setCameraError("");
      setLat(null);
      setLng(null);
      setLocationText("Obteniendo ubicación...");
      return;
    }

    setLat(initialLat);
    setLng(initialLng);

    if (initialLat != null && initialLng != null) {
      setLocationText(
        `Lat: ${initialLat.toFixed(6)} | Lng: ${initialLng.toFixed(6)}`
      );
    } else {
      setLocationText("La ubicación se actualizará al abrir la cámara");
    }
  }, [open, initialLat, initialLng]);

  useEffect(() => {
    return () => {
      if (capturedUrl) URL.revokeObjectURL(capturedUrl);
    };
  }, [capturedUrl]);

  const getNativeLocation = async (): Promise<Coordinates> => {
    try {
      const permissions = await Geolocation.requestPermissions();

      const granted =
        permissions.location === "granted" ||
        permissions.coarseLocation === "granted";

      if (!granted) {
        throw new Error("Debes permitir la ubicación para continuar.");
      }

      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 20000,
        maximumAge: 0,
      });

      const newLat = pos.coords.latitude;
      const newLng = pos.coords.longitude;

      setLat(newLat);
      setLng(newLng);
      setLocationText(
        `Lat: ${newLat.toFixed(6)} | Lng: ${newLng.toFixed(6)}`
      );

      return { lat: newLat, lng: newLng };
    } catch (err: any) {
      setLat(null);
      setLng(null);
      setLocationText("Ubicación no disponible");
      throw new Error(getFriendlyGuardError(err, "location"));
    }
  };

  const buildAnnotatedImage = async (
    blob: Blob,
    coordinates: Coordinates
  ): Promise<Blob> => {
    const imageUrl = URL.createObjectURL(blob);

    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = imageUrl;
      });

      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");

      if (!ctx) {
        throw new Error("No se pudo procesar la imagen.");
      }

      const sourceWidth = img.naturalWidth || img.width;
      const sourceHeight = img.naturalHeight || img.height;
      const maxDimension = 1440;
      const scale = Math.min(
        1,
        maxDimension / Math.max(sourceWidth, sourceHeight)
      );

      canvas.width = Math.max(1, Math.round(sourceWidth * scale));
      canvas.height = Math.max(1, Math.round(sourceHeight * scale));

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const overlayHeight = Math.max(canvas.height * 0.22, 180);
      const overlayY = canvas.height - overlayHeight;

      ctx.fillStyle = "rgba(0,0,0,0.55)";
      ctx.fillRect(0, overlayY, canvas.width, overlayHeight);

      const paddingX = Math.max(canvas.width * 0.03, 20);
      let currentY = overlayY + Math.max(canvas.height * 0.04, 34);
      const lineHeight = Math.max(canvas.height * 0.032, 24);
      const maxTextWidth = canvas.width - paddingX * 2;

      ctx.fillStyle = "#ffffff";

      ctx.font = `bold ${Math.max(canvas.width * 0.04, 26)}px sans-serif`;
      ctx.fillText(
        `${resolvedHeaderLabel} • ${formatOverlayNow(new Date())}`,
        paddingX,
        currentY
      );

      currentY += lineHeight * 1.05;

      ctx.font = `${Math.max(canvas.width * 0.03, 20)}px sans-serif`;
      ctx.fillText(`Tipo: ${tipoLabel}`, paddingX, currentY);

      currentY += lineHeight;
      ctx.fillText(`Turno: ${shift || "No disponible"}`, paddingX, currentY);

      currentY += lineHeight;
      currentY = drawWrappedText(
        ctx,
        `Servicio: ${servicio || "No disponible"}`,
        paddingX,
        currentY,
        maxTextWidth,
        lineHeight
      );

      currentY += lineHeight;
      const ubicacionTexto =
        coordinates.lat != null && coordinates.lng != null
          ? `Ubicación: ${coordinates.lat.toFixed(6)}, ${coordinates.lng.toFixed(6)}`
          : "Ubicación: no disponible";

      drawWrappedText(
        ctx,
        ubicacionTexto,
        paddingX,
        currentY,
        maxTextWidth,
        lineHeight
      );

      /*
       * La foto obligatoria se conserva nítida, pero se reduce antes de
       * guardarla/enviarla para evitar archivos de varios MB en datos móviles.
       * El objetivo es aproximadamente 700 KB como máximo habitual.
       */
      const finalBlob = await canvasToOptimizedJpegBlob(canvas, {
        targetBytes: 700 * 1024,
        startQuality: 0.84,
        minQuality: 0.68,
        qualityStep: 0.04,
      });

      if (capturedUrl) URL.revokeObjectURL(capturedUrl);
      const finalUrl = URL.createObjectURL(finalBlob);

      setCapturedBlob(finalBlob);
      setCapturedUrl(finalUrl);

      return finalBlob;
    } finally {
      URL.revokeObjectURL(imageUrl);
    }
  };

  const openCamera = async () => {
    setProcessing(true);
    setCameraError("");

    try {
      const coordinates = await getNativeLocation();

      const photo = await Camera.getPhoto({
        quality: 90,
        allowEditing: false,
        resultType: CameraResultType.Uri,
        source: CameraSource.Camera,
      });

      if (!photo.webPath) {
        throw new Error("No se pudo obtener la foto.");
      }

      const response = await fetch(photo.webPath);
      const blob = await response.blob();
      const finalBlob = await buildAnnotatedImage(blob, coordinates);

      if (autoConfirmOnCapture) {
        await onConfirm({
          blob: finalBlob,
          lat: coordinates.lat,
          lng: coordinates.lng,
        });
      }
    } catch (err: any) {
      setCameraError(
        getFriendlyGuardError(
          err,
          String(err?.message || "").toLowerCase().includes("ubic")
            ? "location"
            : "camera"
        )
      );
    } finally {
      setProcessing(false);
    }
  };

  const handleUsePhoto = async () => {
    if (!capturedBlob) return;
    await onConfirm({ blob: capturedBlob, lat, lng });
  };

  if (!open) return null;

  const captureContent = (
    <>
      <div className="rounded-2xl overflow-hidden border border-slate-200 bg-slate-100 flex items-center justify-center">
        {capturedUrl ? (
          <img
            src={capturedUrl}
            alt="Vista previa"
            className="w-full h-auto max-h-72 object-cover"
          />
        ) : (
          <div className="px-6 py-8 text-center w-full">
            <div className="text-sm font-bold text-slate-700">
              Foto de identificación del fichaje
            </div>
            <div className="text-xs text-slate-500 mt-2">{locationText}</div>
          </div>
        )}
      </div>

      {cameraError && (
        <div className="mt-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-center">
          <div className="text-sm font-semibold text-red-700">
            {cameraError}
          </div>
          <div className="text-xs text-red-600 mt-2">
            Corrige el problema y vuelve a intentarlo. La información que ya capturaste no se borrará.
          </div>
        </div>
      )}

      {embedded ? (
        <div className="mt-3">
          <button
            type="button"
            onClick={openCamera}
            disabled={processing}
            className={cn(
              "w-full py-3 rounded-2xl font-bold text-sm border transition",
              processing
                ? "bg-[#0dcaf2]/60 text-white border-[#0dcaf2]/60 cursor-not-allowed"
                : capturedBlob
                  ? "bg-white text-slate-800 border-slate-300"
                  : "bg-[#0dcaf2] text-white border-[#0dcaf2]"
            )}
          >
            {processing
              ? "ABRIENDO CÁMARA..."
              : capturedBlob
                ? "VOLVER A TOMAR FOTO"
                : resolvedCaptureButtonLabel}
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 mt-5">
          {!capturedBlob ? (
            <>
              <button
                onClick={onClose}
                disabled={processing}
                className={cn(
                  "py-3 rounded-2xl font-bold text-sm border",
                  processing
                    ? "bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed"
                    : "bg-slate-100 text-slate-700 border-slate-200"
                )}
              >
                CANCELAR
              </button>

              <button
                onClick={openCamera}
                disabled={processing}
                className={cn(
                  "py-3 rounded-2xl font-bold text-sm border",
                  processing
                    ? "bg-[#0dcaf2]/60 text-white border-[#0dcaf2]/60 cursor-not-allowed"
                    : "bg-[#0dcaf2] text-white border-[#0dcaf2]"
                )}
              >
                {processing ? "PROCESANDO..." : "ABRIR CÁMARA"}
              </button>
            </>
          ) : (
            <>
              <button
                onClick={onClose}
                className="py-3 rounded-2xl bg-slate-100 text-slate-700 font-bold text-sm border border-slate-200"
              >
                CANCELAR
              </button>

              <button
                onClick={handleUsePhoto}
                className="py-3 rounded-2xl bg-slate-900 text-white font-bold text-sm border border-slate-900"
              >
                USAR FOTO
              </button>
            </>
          )}
        </div>
      )}
    </>
  );

  if (embedded) {
    return <div className="w-full">{captureContent}</div>;
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-[2px] flex items-center justify-center px-4">
      <div className="w-full max-w-md bg-white rounded-3xl shadow-2xl border border-slate-100 overflow-hidden max-h-[92vh] overflow-y-auto">
        <div className="p-6 text-center border-b border-slate-200">
          <h3 className="text-xl font-extrabold text-slate-900">
            {resolvedTitle}
          </h3>

          <p className="text-sm text-slate-600 mt-3 leading-relaxed">
            {resolvedSubtitle}
          </p>
        </div>

        <div className="p-4">{captureContent}</div>
      </div>
    </div>
  );
}
