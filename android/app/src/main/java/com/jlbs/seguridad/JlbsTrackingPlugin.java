package com.jlbs.seguridad;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import androidx.core.content.ContextCompat;

import java.util.UUID;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "JlbsTracking")
public class JlbsTrackingPlugin extends Plugin {

    private static final String TAG = "JLBS_TRACKING_PLUGIN";

    @PluginMethod
    public void start(PluginCall call) {
        String apiUrl = safeString(call.getString("apiUrl")).trim();
        String token = safeString(call.getString("token")).trim();
        long entryId = readLongValue(call, "fichajeEntradaId");
        String serviceName = safeString(call.getString("serviceName")).trim();
        String deviceId = getOrCreateDeviceId();

        if (apiUrl.isEmpty()) {
            call.reject("Falta apiUrl para iniciar el monitoreo GPS.");
            return;
        }

        if (token.isEmpty()) {
            call.reject("Falta el token para iniciar el monitoreo GPS.");
            return;
        }

        if (entryId <= 0L) {
            Log.e(TAG, "fichajeEntradaId inválido recibido desde Capacitor.");
            call.reject("El fichaje de entrada es inválido.");
            return;
        }

        try {
            Context context = getContext();

            Intent intent = new Intent(context, JlbsTrackingService.class);
            intent.setAction(JlbsTrackingService.ACTION_START);

            intent.putExtra(JlbsTrackingService.EXTRA_API_URL, apiUrl);
            intent.putExtra(JlbsTrackingService.EXTRA_TOKEN, token);
            intent.putExtra(JlbsTrackingService.EXTRA_ENTRY_ID, entryId);
            intent.putExtra(JlbsTrackingService.EXTRA_SERVICE_NAME, serviceName);
            intent.putExtra(JlbsTrackingService.EXTRA_DEVICE_ID, deviceId);

            Log.i(
                    TAG,
                    "Iniciando servicio GPS nativo. fichajeEntradaId="
                            + entryId
                            + ", servicio="
                            + serviceName
            );

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(context, intent);
            } else {
                context.startService(intent);
            }

            JSObject result = new JSObject();
            result.put("started", true);
            result.put("fichajeEntradaId", entryId);
            result.put("serviceName", serviceName);
            result.put("deviceId", deviceId);

            call.resolve(result);

        } catch (Exception exception) {
            Log.e(TAG, "No se pudo iniciar JlbsTrackingService.", exception);

            call.reject(
                    "No se pudo iniciar el servicio GPS nativo.",
                    exception
            );
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        try {
            Context context = getContext();

            Intent intent = new Intent(context, JlbsTrackingService.class);
            intent.setAction(JlbsTrackingService.ACTION_STOP);

            context.startService(intent);

            JSObject result = new JSObject();
            result.put("stopped", true);

            call.resolve(result);

        } catch (Exception exception) {
            clearPersistedTrackingState();

            JSObject result = new JSObject();
            result.put("stopped", true);
            result.put("alreadyStopped", true);

            call.resolve(result);
        }
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        try {
            SharedPreferences prefs =
                    getContext().getSharedPreferences(
                            JlbsTrackingService.PREFS_NAME,
                            Context.MODE_PRIVATE
                    );

            boolean active =
                    prefs.getBoolean(
                            JlbsTrackingService.KEY_ACTIVE,
                            false
                    );

            long entryId =
                    prefs.getLong(
                            JlbsTrackingService.KEY_ENTRY_ID,
                            0L
                    );

            String serviceName =
                    safeString(
                            prefs.getString(
                                    JlbsTrackingService.KEY_SERVICE_NAME,
                                    ""
                            )
                    );

            JSObject result = new JSObject();
            result.put("active", active);
            result.put(
                    "fichajeEntradaId",
                    entryId > 0L ? entryId : null
            );
            result.put("serviceName", serviceName);
            result.put("deviceId", getOrCreateDeviceId());

            call.resolve(result);

        } catch (Exception exception) {
            call.reject(
                    "No se pudo consultar el estado del servicio GPS.",
                    exception
            );
        }
    }

    /*
     * Identificador aleatorio y persistente de esta instalación de JLBS.
     * Se conserva entre actualizaciones de la app y sólo cambia si Android
     * elimina los datos de la aplicación o si la app se desinstala.
     */
    @PluginMethod
    public void getDeviceId(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("deviceId", getOrCreateDeviceId());
            call.resolve(result);
        } catch (Exception exception) {
            Log.e(TAG, "No se pudo obtener el identificador del dispositivo.", exception);
            call.reject(
                    "No se pudo identificar este teléfono.",
                    exception
            );
        }
    }

    /*
     * Comprobación nativa real de permisos. Geolocation de Capacitor confirma
     * la ubicación en primer plano, pero no distingue de forma suficiente si
     * Android conserva ACCESS_BACKGROUND_LOCATION ("Permitir todo el tiempo").
     */
    @PluginMethod
    public void getLocationPermissionStatus(PluginCall call) {
        try {
            Context context = getContext();

            boolean fine =
                    ContextCompat.checkSelfPermission(
                            context,
                            Manifest.permission.ACCESS_FINE_LOCATION
                    ) == PackageManager.PERMISSION_GRANTED;

            boolean coarse =
                    ContextCompat.checkSelfPermission(
                            context,
                            Manifest.permission.ACCESS_COARSE_LOCATION
                    ) == PackageManager.PERMISSION_GRANTED;

            boolean background;

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                background =
                        ContextCompat.checkSelfPermission(
                                context,
                                Manifest.permission.ACCESS_BACKGROUND_LOCATION
                        ) == PackageManager.PERMISSION_GRANTED;
            } else {
                // ACCESS_BACKGROUND_LOCATION no existe antes de Android 10.
                background = fine;
            }

            JSObject result = new JSObject();
            result.put("fine", fine);
            result.put("coarse", coarse);
            result.put("background", background);
            result.put("sdkInt", Build.VERSION.SDK_INT);
            result.put("readyForTracking", fine && background);

            call.resolve(result);

        } catch (Exception exception) {
            Log.e(TAG, "No se pudo comprobar el permiso de ubicación.", exception);
            call.reject(
                    "No se pudo comprobar el permiso de ubicación.",
                    exception
            );
        }
    }

    /*
     * En Android 11+ el sistema ya no ofrece "Permitir todo el tiempo" dentro
     * del cuadro normal de permisos. Abrimos la ficha oficial de JLBS para que
     * el usuario pueda entrar a Permisos > Ubicación y concederlo una sola vez.
     */
    @PluginMethod
    public void openLocationSettings(PluginCall call) {
        Context context = getContext();

        /*
         * Preferimos abrir Ajustes desde la Activity visible de Capacitor.
         * En algunos equipos (especialmente capas de fabricante) lanzar la
         * pantalla de Ajustes únicamente desde el Context de la aplicación
         * puede ser rechazado aunque se use FLAG_ACTIVITY_NEW_TASK.
         */
        try {
            Intent appDetailsIntent = new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", context.getPackageName(), null)
            );

            if (getActivity() != null) {
                getActivity().startActivity(appDetailsIntent);
            } else {
                appDetailsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(appDetailsIntent);
            }

            JSObject result = new JSObject();
            result.put("opened", true);
            result.put("screen", "app_details");
            call.resolve(result);
            return;

        } catch (Exception appDetailsException) {
            Log.w(
                    TAG,
                    "No se pudo abrir la ficha de JLBS. Intentando lista de aplicaciones.",
                    appDetailsException
            );
        }

        /*
         * Segundo intento: lista de aplicaciones instaladas. Desde ahí el
         * guardia puede entrar a JLBS Seguridad > Permisos > Ubicación.
         */
        try {
            Intent applicationsIntent = new Intent(
                    Settings.ACTION_APPLICATION_SETTINGS
            );

            if (getActivity() != null) {
                getActivity().startActivity(applicationsIntent);
            } else {
                applicationsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(applicationsIntent);
            }

            JSObject result = new JSObject();
            result.put("opened", true);
            result.put("fallback", true);
            result.put("screen", "applications");
            call.resolve(result);
            return;

        } catch (Exception applicationsException) {
            Log.w(
                    TAG,
                    "No se pudo abrir la lista de aplicaciones. Intentando Ajustes generales.",
                    applicationsException
            );
        }

        /* Último respaldo: Ajustes generales de Android. */
        try {
            Intent settingsIntent = new Intent(Settings.ACTION_SETTINGS);

            if (getActivity() != null) {
                getActivity().startActivity(settingsIntent);
            } else {
                settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(settingsIntent);
            }

            JSObject result = new JSObject();
            result.put("opened", true);
            result.put("fallback", true);
            result.put("screen", "settings");
            call.resolve(result);

        } catch (Exception settingsException) {
            Log.e(
                    TAG,
                    "Android no permitió abrir ninguna pantalla de Ajustes.",
                    settingsException
            );

            call.reject(
                    "No se pudo abrir la configuración de ubicación.",
                    settingsException
            );
        }
    }

    private String getOrCreateDeviceId() {
        SharedPreferences prefs =
                getContext().getSharedPreferences(
                        JlbsTrackingService.PREFS_NAME,
                        Context.MODE_PRIVATE
                );

        String current = safeString(
                prefs.getString(
                        JlbsTrackingService.KEY_DEVICE_ID,
                        ""
                )
        ).trim();

        if (!current.isEmpty()) {
            return current;
        }

        String generated = UUID.randomUUID().toString();

        prefs.edit()
                .putString(
                        JlbsTrackingService.KEY_DEVICE_ID,
                        generated
                )
                .apply();

        return generated;
    }

    private long readLongValue(
            PluginCall call,
            String key
    ) {
        try {
            Object rawValue = call.getData().opt(key);

            if (rawValue instanceof Number) {
                return ((Number) rawValue).longValue();
            }

            if (rawValue instanceof String) {
                return Long.parseLong(
                        ((String) rawValue).trim()
                );
            }
        } catch (Exception exception) {
            Log.w(
                    TAG,
                    "No se pudo convertir "
                            + key
                            + " a long.",
                    exception
            );
        }

        return 0L;
    }

    private void clearPersistedTrackingState() {
        try {
            SharedPreferences prefs =
                    getContext().getSharedPreferences(
                            JlbsTrackingService.PREFS_NAME,
                            Context.MODE_PRIVATE
                    );

            prefs.edit()
                    .putBoolean(
                            JlbsTrackingService.KEY_ACTIVE,
                            false
                    )
                    .remove(JlbsTrackingService.KEY_API_URL)
                    .remove(JlbsTrackingService.KEY_TOKEN)
                    .remove(JlbsTrackingService.KEY_ENTRY_ID)
                    .remove(JlbsTrackingService.KEY_SERVICE_NAME)
                    .apply();

        } catch (Exception ignored) {
            // No hay nada más que hacer.
        }
    }

    private String safeString(String value) {
        return value == null ? "" : value;
    }
}
