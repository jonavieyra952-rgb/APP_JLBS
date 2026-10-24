package com.jlbs.seguridad;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;

import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public class JlbsTrackingService extends Service {

    private static final String TAG = "JLBS_TRACKING";

    public static final String ACTION_START =
            "com.jlbs.seguridad.action.START_TRACKING";
    public static final String ACTION_STOP =
            "com.jlbs.seguridad.action.STOP_TRACKING";

    public static final String EXTRA_API_URL = "api_url";
    public static final String EXTRA_TOKEN = "token";
    public static final String EXTRA_ENTRY_ID = "fichaje_entrada_id";
    public static final String EXTRA_SERVICE_NAME = "service_name";
    public static final String EXTRA_DEVICE_ID = "tracking_device_id";

    public static final String PREFS_NAME = "jlbs_native_tracking";
    public static final String KEY_ACTIVE = "active";
    public static final String KEY_API_URL = "api_url";
    public static final String KEY_TOKEN = "token";
    public static final String KEY_ENTRY_ID = "fichaje_entrada_id";
    public static final String KEY_SERVICE_NAME = "service_name";
    public static final String KEY_DEVICE_ID = "tracking_device_id";
    private static final String KEY_PENDING_POINTS = "pending_points";

    private static final String CHANNEL_ID = "jlbs_tracking_channel";
    private static final int NOTIFICATION_ID = 48120;

    /*
     * Seguimiento más fluido para el mapa en vivo.
     * Pedimos una fijación cada ~10 s y permitimos entregas desde 5 s.
     * El filtro de micro-movimiento evita llenar el historial con ruido GPS.
     */
    private static final long LOCATION_INTERVAL_MS = 10_000L;
    private static final long LOCATION_MIN_INTERVAL_MS = 5_000L;

    /*
     * El GPS de un teléfono no tiene precisión submétrica. Si el equipo está
     * prácticamente quieto, una deriva de 2-5 m puede ser sólo ruido.
     * La banda muerta se calcula a partir de la precisión reportada.
     */
    private static final float LIVE_JITTER_MIN_METERS = 3.0f;
    private static final float LIVE_JITTER_MAX_METERS = 8.0f;
    private static final float LIVE_JITTER_ACCURACY_FACTOR = 0.35f;
    private static final float LIVE_STATIONARY_SPEED_MPS = 1.2f;
    private static final long LIVE_STATIONARY_KEEPALIVE_MS = 60_000L;

    /*
     * Al volver a encender el GPS, algunos equipos entregan primero una
     * ubicación de red/caché antes de estabilizar la señal satelital.
     * Durante esta ventana sólo aceptamos lecturas realmente frescas y precisas.
     */
    private static final long GPS_RECOVERY_WINDOW_MS = 45_000L;
    private static final long GPS_RECOVERY_MAX_FIX_AGE_MS = 15_000L;
    private static final float GPS_RECOVERY_MAX_ACCURACY_M = 40.0f;
    private static final long STATUS_CHECK_MINUTES = 5L;
    private static final long HEALTH_HEARTBEAT_SECONDS = 15L;

    /*
     * Evita falsos "GPS desactivado" durante cambios transitorios del
     * proveedor. El estado OFF debe permanecer estable algunos segundos.
     */
    private static final long GPS_DISABLED_CONFIRM_MS = 6_000L;

    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 20_000;
    private static final int MAX_PENDING_POINTS = 3000;
    private static final int MAX_FLUSH_PER_PASS = 120;

    private final Object queueLock = new Object();

    private FusedLocationProviderClient fusedLocationClient;
    private LocationCallback locationCallback;
    private ExecutorService networkExecutor;
    private ScheduledExecutorService statusScheduler;
    private ExecutorService healthExecutor;
    private SharedPreferences prefs;
    private BroadcastReceiver locationModeReceiver;
    private volatile long gpsRecoveryUntilMs = 0L;
    private volatile long gpsDisabledCandidateSinceMs = 0L;
    private final AtomicBoolean healthHeartbeatInFlight = new AtomicBoolean(false);

    /*
     * Última fijación aceptada para el mapa operativo. Se usa únicamente para
     * eliminar deriva de pocos metros cuando el teléfono está quieto.
     */
    private volatile Location lastAcceptedLiveLocation = null;
    private volatile long lastAcceptedLiveLocationAtMs = 0L;

    private volatile boolean stopping = false;
    private volatile long lastImmediateHealthCheckAtMs = 0L;

    private String apiUrl = "";
    private String token = "";
    private long entryId = 0L;
    private String serviceName = "";
    private String deviceId = "";

    @Override
    public void onCreate() {
        super.onCreate();

        prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        fusedLocationClient = LocationServices.getFusedLocationProviderClient(this);

        networkExecutor = Executors.newSingleThreadExecutor();
        healthExecutor = Executors.newSingleThreadExecutor();
        statusScheduler = Executors.newSingleThreadScheduledExecutor();

        createNotificationChannel();
        registerLocationModeReceiver();

        locationCallback = new LocationCallback() {
            @Override
            public void onLocationResult(LocationResult locationResult) {
                if (locationResult == null || stopping) return;

                List<Location> locations = locationResult.getLocations();
                if (locations == null || locations.isEmpty()) return;

                for (Location location : locations) {
                    if (location != null) handleLocation(location);
                }
            }
        };
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            Log.i(TAG, "Solicitud de detención recibida.");
            stopTrackingAndSelf(true);
            return START_NOT_STICKY;
        }

        if (intent != null && ACTION_START.equals(action)) {
            readConfigurationFromIntent(intent);
            persistTrackingConfiguration();
        } else {
            restoreTrackingConfiguration();
        }

        if (!hasValidConfiguration()) {
            Log.w(TAG, "No existe una configuración de rastreo válida.");
            stopTrackingAndSelf(true);
            return START_NOT_STICKY;
        }

        startAsForegroundService();
        startLocationUpdates();
        scheduleStatusChecks();
        flushQueueAsync();

        Log.i(
                TAG,
                "Monitoreo nativo iniciado. fichajeEntradaId="
                        + entryId
                        + ", servicio="
                        + serviceName
        );

        return START_STICKY;
    }

    private void readConfigurationFromIntent(Intent intent) {
        apiUrl = normalizeApiUrl(intent.getStringExtra(EXTRA_API_URL));
        token = safeString(intent.getStringExtra(EXTRA_TOKEN));
        entryId = intent.getLongExtra(EXTRA_ENTRY_ID, 0L);
        serviceName = safeString(intent.getStringExtra(EXTRA_SERVICE_NAME));
        deviceId = safeString(intent.getStringExtra(EXTRA_DEVICE_ID)).trim();

        if (deviceId.isEmpty()) {
            deviceId = safeString(
                    prefs.getString(KEY_DEVICE_ID, "")
            ).trim();
        }
    }

    private void restoreTrackingConfiguration() {
        if (!prefs.getBoolean(KEY_ACTIVE, false)) return;

        apiUrl = normalizeApiUrl(prefs.getString(KEY_API_URL, ""));
        token = safeString(prefs.getString(KEY_TOKEN, ""));
        entryId = prefs.getLong(KEY_ENTRY_ID, 0L);
        serviceName = safeString(prefs.getString(KEY_SERVICE_NAME, ""));
        deviceId = safeString(prefs.getString(KEY_DEVICE_ID, "")).trim();
    }

    private void persistTrackingConfiguration() {
        SharedPreferences.Editor editor = prefs.edit()
                .putBoolean(KEY_ACTIVE, true)
                .putString(KEY_API_URL, apiUrl)
                .putString(KEY_TOKEN, token)
                .putLong(KEY_ENTRY_ID, entryId)
                .putString(KEY_SERVICE_NAME, serviceName);

        if (!deviceId.isEmpty()) {
            editor.putString(KEY_DEVICE_ID, deviceId);
        }

        editor.apply();
    }

    private void clearTrackingConfiguration() {
        prefs.edit()
                .putBoolean(KEY_ACTIVE, false)
                .remove(KEY_API_URL)
                .remove(KEY_TOKEN)
                .remove(KEY_ENTRY_ID)
                .remove(KEY_SERVICE_NAME)
                .apply();

        apiUrl = "";
        token = "";
        entryId = 0L;
        serviceName = "";
        deviceId = safeString(prefs.getString(KEY_DEVICE_ID, "")).trim();
    }

    private boolean hasValidConfiguration() {
        return !apiUrl.isEmpty() && !token.isEmpty() && entryId > 0L;
    }

    private void startAsForegroundService() {
        Notification notification = buildNotification();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private Notification buildNotification() {
        Intent openAppIntent = new Intent(this, MainActivity.class);
        openAppIntent.setFlags(
                Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP
        );

        int pendingIntentFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            pendingIntentFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        PendingIntent pendingIntent = PendingIntent.getActivity(
                this,
                48121,
                openAppIntent,
                pendingIntentFlags
        );

        String secondaryText = serviceName.trim().isEmpty()
                ? "Monitoreo GPS activo durante tu turno."
                : "Monitoreo activo en " + serviceName + ".";

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("JLBS Seguridad • Monitoreo GPS")
                .setContentText(secondaryText)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(
                        secondaryText
                                + " La ubicación se seguirá verificando aunque cierres JLBS."
                ))
                .setContentIntent(pendingIntent)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Monitoreo GPS de jornada",
                NotificationManager.IMPORTANCE_LOW
        );

        channel.setDescription(
                "Mantiene activo el monitoreo GPS mientras el guardia tiene una jornada abierta."
        );
        channel.setShowBadge(false);

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.createNotificationChannel(channel);
    }

    private void startLocationUpdates() {
        if (ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_FINE_LOCATION
        ) != PackageManager.PERMISSION_GRANTED
                && ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_COARSE_LOCATION
        ) != PackageManager.PERMISSION_GRANTED) {

            Log.e(TAG, "No existe permiso de ubicación.");
            stopTrackingAndSelf(true);
            return;
        }

        LocationRequest request = new LocationRequest.Builder(
                Priority.PRIORITY_HIGH_ACCURACY,
                LOCATION_INTERVAL_MS
        )
                .setMinUpdateIntervalMillis(LOCATION_MIN_INTERVAL_MS)
                .setMaxUpdateDelayMillis(LOCATION_INTERVAL_MS)
                .setWaitForAccurateLocation(true)
                .build();

        try {
            fusedLocationClient.removeLocationUpdates(locationCallback);

            fusedLocationClient.requestLocationUpdates(
                    request,
                    locationCallback,
                    Looper.getMainLooper()
            );

            Log.i(TAG, "Actualizaciones GPS solicitadas.");
        } catch (SecurityException securityException) {
            Log.e(TAG, "Android rechazó el permiso GPS.", securityException);
            stopTrackingAndSelf(true);
        } catch (Exception exception) {
            Log.e(
                    TAG,
                    "No se pudieron iniciar las actualizaciones GPS.",
                    exception
            );
        }
    }

    private void handleLocation(Location location) {
        if (stopping || entryId <= 0L) return;

        /*
         * Una ubicación marcada por Android como simulada nunca debe mover
         * al guardia en el mapa operativo.
         */
        if (isMockLocation(location)) {
            Log.w(TAG, "Ubicación simulada descartada.");
            return;
        }

        /*
         * Al iniciar/reanudar el proveedor algunos equipos pueden entregar una
         * ubicación en caché. Si tiene más de 3 minutos no representa la
         * posición actual del guardia y se descarta antes de enviarla.
         */
        long locationTime = location.getTime();
        long now = System.currentTimeMillis();

        if (locationTime > 0L && now - locationTime > 180_000L) {
            Log.w(
                    TAG,
                    "Ubicación antigua descartada. edadMs=" + (now - locationTime)
            );
            return;
        }

        /*
         * Después de volver a encender "Ubicación" esperamos una lectura
         * realmente fresca y precisa antes de enviarla al backend. Esto evita
         * que el primer punto aproximado de Fused Location mueva el marcador
         * varios cientos de metros y genere un falso "Fuera de zona".
         */
        if (now <= gpsRecoveryUntilMs) {
            long fixAgeMs = locationTime > 0L ? Math.max(0L, now - locationTime) : 0L;
            boolean freshEnough = locationTime <= 0L || fixAgeMs <= GPS_RECOVERY_MAX_FIX_AGE_MS;
            boolean accurateEnough =
                    location.hasAccuracy() &&
                    location.getAccuracy() <= GPS_RECOVERY_MAX_ACCURACY_M;

            if (!freshEnough || !accurateEnough) {
                Log.w(
                        TAG,
                        "Lectura de recuperación GPS descartada. edadMs="
                                + fixAgeMs
                                + ", accuracy="
                                + (location.hasAccuracy() ? location.getAccuracy() : -1f)
                );
                return;
            }

            // Ya obtuvimos una fijación suficientemente estable.
            gpsRecoveryUntilMs = 0L;
            Log.i(TAG, "GPS estabilizado después de reactivación.");
        }

        /*
         * Filtro de micro-deriva:
         * Si el teléfono está quieto y la nueva coordenada sólo se separa unos
         * metros de la anterior, no movemos el marcador. Con una precisión de
         * ±10-15 m es normal que Android oscile 2-5 m aun sin mover el equipo.
         *
         * Cada 60 s dejamos pasar una fijación aunque siga quieto para mantener
         * fresca la "última ubicación" y no confundirlo con falta de señal.
         */
        Location previousAccepted = lastAcceptedLiveLocation;
        if (previousAccepted != null) {
            float displacementMeters = previousAccepted.distanceTo(location);
            float currentAccuracy = location.hasAccuracy()
                    ? Math.max(0f, location.getAccuracy())
                    : LIVE_JITTER_MAX_METERS;
            float previousAccuracy = previousAccepted.hasAccuracy()
                    ? Math.max(0f, previousAccepted.getAccuracy())
                    : currentAccuracy;
            float referenceAccuracy = Math.max(currentAccuracy, previousAccuracy);
            float dynamicDeadband = Math.max(
                    LIVE_JITTER_MIN_METERS,
                    Math.min(
                            LIVE_JITTER_MAX_METERS,
                            referenceAccuracy * LIVE_JITTER_ACCURACY_FACTOR
                    )
            );
            float reportedSpeed = location.hasSpeed()
                    ? Math.max(0f, location.getSpeed())
                    : 0f;
            long sinceLastAcceptedMs =
                    Math.max(0L, now - lastAcceptedLiveLocationAtMs);

            boolean probableJitter =
                    displacementMeters < dynamicDeadband
                            && reportedSpeed <= LIVE_STATIONARY_SPEED_MPS
                            && sinceLastAcceptedMs < LIVE_STATIONARY_KEEPALIVE_MS;

            if (probableJitter) {
                Log.d(
                        TAG,
                        "Micro-deriva GPS ignorada: "
                                + (Math.round(displacementMeters * 10f) / 10f)
                                + " m; banda="
                                + (Math.round(dynamicDeadband * 10f) / 10f)
                                + " m."
                );
                return;
            }
        }

        try {
            JSONObject point = new JSONObject();

            point.put("fichaje_entrada_id", entryId);

            if (!deviceId.isEmpty()) {
                point.put("tracking_device_id", deviceId);
            }

            point.put("lat", location.getLatitude());
            point.put("lng", location.getLongitude());

            if (location.hasAccuracy()) {
                point.put("accuracy_m", location.getAccuracy());
            } else {
                point.put("accuracy_m", JSONObject.NULL);
            }

            if (location.hasAltitude()) {
                point.put("altitude_m", location.getAltitude());
            } else {
                point.put("altitude_m", JSONObject.NULL);
            }

            if (location.hasSpeed()) {
                point.put("speed_mps", location.getSpeed());
            } else {
                point.put("speed_mps", JSONObject.NULL);
            }

            if (location.hasBearing()) {
                point.put("heading_deg", location.getBearing());
            } else {
                point.put("heading_deg", JSONObject.NULL);
            }

            point.put("simulated", isMockLocation(location));
            point.put(
                    "recorded_at",
                    toIsoUtc(
                            location.getTime() > 0L
                                    ? location.getTime()
                                    : System.currentTimeMillis()
                    )
            );
            point.put("client_uuid", UUID.randomUUID().toString());

            enqueuePoint(point);

            /*
             * Guardamos una copia independiente: Android puede reutilizar el
             * objeto Location recibido en callbacks posteriores.
             */
            lastAcceptedLiveLocation = new Location(location);
            lastAcceptedLiveLocationAtMs = now;

            flushQueueAsync();

        } catch (Exception exception) {
            Log.e(TAG, "No se pudo preparar la ubicación GPS.", exception);
        }
    }

    private boolean isMockLocation(Location location) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return location.isMock();
        }
        return location.isFromMockProvider();
    }

    private void enqueuePoint(JSONObject point) {
        synchronized (queueLock) {
            try {
                JSONArray queue = readQueueLocked();
                queue.put(point);

                while (queue.length() > MAX_PENDING_POINTS) {
                    queue = removeFirst(queue);
                }

                writeQueueLocked(queue);
            } catch (Exception exception) {
                Log.e(
                        TAG,
                        "No se pudo guardar la posición en cola.",
                        exception
                );
            }
        }
    }

    private JSONArray readQueueLocked() {
        String raw = prefs.getString(KEY_PENDING_POINTS, "[]");

        try {
            return new JSONArray(raw == null ? "[]" : raw);
        } catch (Exception exception) {
            return new JSONArray();
        }
    }

    private void writeQueueLocked(JSONArray queue) {
        prefs.edit()
                .putString(KEY_PENDING_POINTS, queue.toString())
                .apply();
    }

    private JSONArray removeFirst(JSONArray source) {
        JSONArray next = new JSONArray();

        for (int i = 1; i < source.length(); i++) {
            next.put(source.opt(i));
        }

        return next;
    }

    private JSONObject peekFirstPoint() {
        synchronized (queueLock) {
            JSONArray queue = readQueueLocked();

            if (queue.length() == 0) return null;

            JSONObject first = queue.optJSONObject(0);

            if (first == null) {
                writeQueueLocked(removeFirst(queue));
            }

            return first;
        }
    }

    private void removeFirstPoint() {
        synchronized (queueLock) {
            JSONArray queue = readQueueLocked();

            if (queue.length() > 0) {
                writeQueueLocked(removeFirst(queue));
            }
        }
    }

    private void flushQueueAsync() {
        if (networkExecutor == null
                || networkExecutor.isShutdown()
                || stopping) {
            return;
        }

        networkExecutor.execute(new Runnable() {
            @Override
            public void run() {
                flushQueueBlocking();
            }
        });
    }

    private void flushQueueBlocking() {
        if (!hasValidConfiguration()) return;

        int processed = 0;

        while (!stopping && processed < MAX_FLUSH_PER_PASS) {
            JSONObject point = peekFirstPoint();

            if (point == null) return;

            HttpResult result = performRequest(
                    "POST",
                    apiUrl + "/api/guard-tracking/location",
                    point
            );

            processed += 1;

            if (result.isSuccess()) {
                removeFirstPoint();
                continue;
            }

            if (isPermanentPointFailure(result.statusCode)) {
                Log.w(
                        TAG,
                        "Posición descartada por respuesta HTTP "
                                + result.statusCode
                );
                removeFirstPoint();
                continue;
            }

            Log.w(
                    TAG,
                    "No se pudo sincronizar GPS. HTTP "
                            + result.statusCode
            );
            break;
        }
    }

    private boolean isPermanentPointFailure(int statusCode) {
        return statusCode == 400
                || statusCode == 404
                || statusCode == 409
                || statusCode == 422;
    }

    private void scheduleStatusChecks() {
        if (statusScheduler == null || statusScheduler.isShutdown()) return;
        if (!prefs.getBoolean(KEY_ACTIVE, false)) return;

        statusScheduler.shutdownNow();
        statusScheduler = Executors.newSingleThreadScheduledExecutor();

        statusScheduler.scheduleWithFixedDelay(
                new Runnable() {
                    @Override
                    public void run() {
                        verifyShiftStillOpen();
                    }
                },
                STATUS_CHECK_MINUTES,
                STATUS_CHECK_MINUTES,
                TimeUnit.MINUTES
        );

        /*
         * Señal de salud independiente de las posiciones GPS.
         * Permite saber si el usuario apagó el GPS, retiró permisos o si el
         * servicio dejó de comunicarse aunque la última posición siga visible.
         */
        statusScheduler.scheduleWithFixedDelay(
                new Runnable() {
                    @Override
                    public void run() {
                        sendTrackingHealthHeartbeatAsync();
                    }
                },
                0L,
                HEALTH_HEARTBEAT_SECONDS,
                TimeUnit.SECONDS
        );
    }

    private void registerLocationModeReceiver() {
        if (locationModeReceiver != null) return;

        locationModeReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (stopping || !hasValidConfiguration()) return;

                String action = intent != null ? intent.getAction() : "";
                if (!LocationManager.PROVIDERS_CHANGED_ACTION.equals(action)
                        && !LocationManager.MODE_CHANGED_ACTION.equals(action)) {
                    return;
                }

                /*
                 * Android emite este broadcast en cuanto el usuario enciende o
                 * apaga "Ubicación". Enviamos un heartbeat inmediato para que
                 * el panel no tenga que esperar al siguiente ciclo periódico.
                 */
                long now = System.currentTimeMillis();
                if (now - lastImmediateHealthCheckAtMs < 1500L) return;
                lastImmediateHealthCheckAtMs = now;

                boolean gpsEnabledNow = isGpsEnabled();

                Log.i(
                        TAG,
                        "Cambio del estado de ubicación detectado; gpsEnabled="
                                + gpsEnabledNow
                                + "."
                );

                if (gpsEnabledNow) {
                    // Recuperación: se informa de inmediato y se reinician fixes.
                    gpsDisabledCandidateSinceMs = 0L;
                    sendTrackingHealthHeartbeatAsync();
                    gpsRecoveryUntilMs =
                            System.currentTimeMillis() + GPS_RECOVERY_WINDOW_MS;
                    startLocationUpdates();
                    flushQueueAsync();
                } else {
                    /*
                     * Android puede emitir varios cambios transitorios mientras
                     * recompone sus proveedores. No declaramos GPS_OFF por un
                     * único instante: iniciamos una ventana de confirmación y
                     * volvemos a medir unos segundos después.
                     */
                    if (gpsDisabledCandidateSinceMs == 0L) {
                        gpsDisabledCandidateSinceMs = System.currentTimeMillis();
                    }

                    if (statusScheduler != null && !statusScheduler.isShutdown()) {
                        statusScheduler.schedule(
                                new Runnable() {
                                    @Override
                                    public void run() {
                                        sendTrackingHealthHeartbeatAsync();
                                    }
                                },
                                GPS_DISABLED_CONFIRM_MS + 500L,
                                TimeUnit.MILLISECONDS
                        );
                    }
                }
            }
        };

        IntentFilter filter = new IntentFilter();
        filter.addAction(LocationManager.PROVIDERS_CHANGED_ACTION);
        filter.addAction(LocationManager.MODE_CHANGED_ACTION);

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(
                        locationModeReceiver,
                        filter,
                        Context.RECEIVER_EXPORTED
                );
            } else {
                registerReceiver(locationModeReceiver, filter);
            }
        } catch (Exception exception) {
            Log.w(TAG, "No se pudo registrar el detector de cambios de ubicación.", exception);
            locationModeReceiver = null;
        }
    }

    private void unregisterLocationModeReceiver() {
        if (locationModeReceiver == null) return;

        try {
            unregisterReceiver(locationModeReceiver);
        } catch (Exception exception) {
            Log.w(TAG, "No se pudo retirar el detector de cambios de ubicación.", exception);
        } finally {
            locationModeReceiver = null;
        }
    }

    private void sendTrackingHealthHeartbeatAsync() {
        if (healthExecutor == null || healthExecutor.isShutdown()) return;

        // Evita acumular heartbeats si una petición HTTP tarda demasiado.
        if (!healthHeartbeatInFlight.compareAndSet(false, true)) return;

        try {
            healthExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        sendTrackingHealthHeartbeat();
                    } finally {
                        healthHeartbeatInFlight.set(false);
                    }
                }
            });
        } catch (Exception exception) {
            healthHeartbeatInFlight.set(false);
            Log.w(TAG, "No se pudo programar el heartbeat inmediato.", exception);
        }
    }

    private boolean isGpsEnabled() {
        try {
            LocationManager manager =
                    (LocationManager) getSystemService(Context.LOCATION_SERVICE);

            if (manager == null) return false;

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return manager.isLocationEnabled();
            }

            return manager.isProviderEnabled(LocationManager.GPS_PROVIDER)
                    || manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Exception exception) {
            Log.w(TAG, "No se pudo consultar si el GPS está habilitado.", exception);
            return false;
        }
    }

    private boolean getStableGpsEnabledForHeartbeat() {
        final boolean enabledNow = isGpsEnabled();
        final long now = System.currentTimeMillis();

        if (enabledNow) {
            gpsDisabledCandidateSinceMs = 0L;
            return true;
        }

        if (gpsDisabledCandidateSinceMs == 0L) {
            gpsDisabledCandidateSinceMs = now;
        }

        final long disabledForMs = now - gpsDisabledCandidateSinceMs;

        if (disabledForMs < GPS_DISABLED_CONFIRM_MS) {
            Log.i(
                    TAG,
                    "GPS aparentemente apagado, esperando confirmación. ms="
                            + disabledForMs
            );
            // Mientras se confirma, mantenemos el último estado saludable.
            return true;
        }

        return false;
    }

    private boolean hasFineLocationPermission() {
        return ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_FINE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasCoarseLocationPermission() {
        return ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_COARSE_LOCATION
        ) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasBackgroundLocationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true;

        return ActivityCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_BACKGROUND_LOCATION
        ) == PackageManager.PERMISSION_GRANTED;
    }

    private void sendTrackingHealthHeartbeat() {
        if (stopping || !hasValidConfiguration()) return;

        try {
            JSONObject body = new JSONObject();
            body.put("fichaje_entrada_id", entryId);
            body.put("tracking_device_id", deviceId);
            body.put("gps_enabled", getStableGpsEnabledForHeartbeat());
            body.put("fine_permission", hasFineLocationPermission());
            body.put("coarse_permission", hasCoarseLocationPermission());
            body.put("background_permission", hasBackgroundLocationPermission());
            body.put("tracking_service_active", true);
            body.put("sdk_int", Build.VERSION.SDK_INT);
            body.put("reported_at", toIsoUtc(System.currentTimeMillis()));

            HttpResult result = performRequest(
                    "POST",
                    apiUrl + "/api/guard-tracking/health",
                    body
            );

            if (result.statusCode >= 400 && result.statusCode != 409) {
                Log.w(
                        TAG,
                        "El backend rechazó el heartbeat GPS. status="
                                + result.statusCode
                );
            }
        } catch (Exception exception) {
            Log.w(TAG, "No se pudo enviar el heartbeat del monitoreo GPS.", exception);
        }
    }

    private void verifyShiftStillOpen() {
        if (stopping || !hasValidConfiguration()) return;

        HttpResult result = performRequest(
                "GET",
                apiUrl + "/api/guard-tracking/status",
                null
        );

        if (!result.isSuccess() || result.body == null) return;

        try {
            JSONObject body = new JSONObject(result.body);

            if (body.optBoolean("success", true)
                    && !body.optBoolean("in_shift", false)) {

                Log.i(
                        TAG,
                        "El backend indica que el turno terminó. "
                                + "Deteniendo monitoreo nativo."
                );

                flushQueueBlocking();
                stopTrackingAndSelf(true);
            }
        } catch (Exception exception) {
            Log.w(
                    TAG,
                    "No se pudo interpretar el estado del turno.",
                    exception
            );
        }
    }

    private HttpResult performRequest(
            String method,
            String requestUrl,
            @Nullable JSONObject body
    ) {
        HttpURLConnection connection = null;

        try {
            URL url = new URL(requestUrl);
            connection = (HttpURLConnection) url.openConnection();

            connection.setRequestMethod(method);
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setUseCaches(false);

            connection.setRequestProperty(
                    "Authorization",
                    "Bearer " + token
            );
            connection.setRequestProperty(
                    "Accept",
                    "application/json"
            );

            if ("POST".equals(method)) {
                connection.setDoOutput(true);
                connection.setRequestProperty(
                        "Content-Type",
                        "application/json; charset=UTF-8"
                );

                byte[] bytes = (body == null ? "{}" : body.toString())
                        .getBytes(StandardCharsets.UTF_8);

                connection.setFixedLengthStreamingMode(bytes.length);

                OutputStream outputStream = connection.getOutputStream();
                outputStream.write(bytes);
                outputStream.flush();
                outputStream.close();
            }

            int statusCode = connection.getResponseCode();

            InputStream stream =
                    statusCode >= 200 && statusCode < 400
                            ? connection.getInputStream()
                            : connection.getErrorStream();

            String responseBody = readStream(stream);

            return new HttpResult(statusCode, responseBody);

        } catch (Exception exception) {
            Log.w(
                    TAG,
                    "Error de red en " + requestUrl,
                    exception
            );

            return new HttpResult(0, null);

        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private String readStream(@Nullable InputStream stream) {
        if (stream == null) return null;

        StringBuilder builder = new StringBuilder();

        try {
            BufferedReader reader = new BufferedReader(
                    new InputStreamReader(
                            stream,
                            StandardCharsets.UTF_8
                    )
            );

            String line;

            while ((line = reader.readLine()) != null) {
                builder.append(line);
            }

            reader.close();

            return builder.toString();

        } catch (Exception exception) {
            return null;
        }
    }

    private void stopLocationUpdates() {
        try {
            if (fusedLocationClient != null && locationCallback != null) {
                fusedLocationClient.removeLocationUpdates(locationCallback);
            }
        } catch (Exception exception) {
            Log.w(
                    TAG,
                    "No se pudieron retirar las actualizaciones GPS.",
                    exception
            );
        }
    }

    private void stopTrackingAndSelf(boolean clearConfig) {
        if (stopping) return;

        stopping = true;
        stopLocationUpdates();

        if (clearConfig) clearTrackingConfiguration();

        if (statusScheduler != null) {
            statusScheduler.shutdownNow();
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }

        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        Log.i(
                TAG,
                "JLBS fue retirada de recientes; "
                        + "el servicio GPS permanece activo."
        );

        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        unregisterLocationModeReceiver();
        stopLocationUpdates();

        if (statusScheduler != null) {
            statusScheduler.shutdownNow();
        }

        if (networkExecutor != null) {
            networkExecutor.shutdownNow();
        }

        if (healthExecutor != null) {
            healthExecutor.shutdownNow();
        }

        Log.i(TAG, "JlbsTrackingService destruido.");
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private String normalizeApiUrl(String value) {
        String result = safeString(value).trim();

        while (result.endsWith("/")) {
            result = result.substring(0, result.length() - 1);
        }

        return result;
    }

    private String safeString(String value) {
        return value == null ? "" : value;
    }

    private String toIsoUtc(long millis) {
        SimpleDateFormat format = new SimpleDateFormat(
                "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
                Locale.US
        );

        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return format.format(new Date(millis));
    }

    private static class HttpResult {
        final int statusCode;
        final String body;

        HttpResult(int statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body;
        }

        boolean isSuccess() {
            return statusCode >= 200 && statusCode < 300;
        }
    }
}
