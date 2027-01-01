import * as Location from "expo-location";
import * as SecureStore from "expo-secure-store";
import { supabase } from "@/lib/supabase";
import {
  LOCATION_TASK_NAME,
  GEOFENCE_TASK_NAME,
  TRACKING_SHIFT_ID_KEY,
  TRACKING_LAST_ERROR_KEY,
  LOCATION_UPDATE_INTERVAL_MS,
  LOCATION_DISTANCE_INTERVAL_M,
  LOCATION_REQUEST_TIMEOUT_MS,
  LOCATION_PERMISSION_CHECK_TIMEOUT_MS,
  LOCATION_PERMISSION_DIALOG_TIMEOUT_MS,
  LOCATION_TRACKING_START_TIMEOUT_MS,
  LOCATION_TASK_IMPORT_TIMEOUT_MS,
} from "@/constants/location";

/** Foreground / background permission for UI gating (not raw expo status strings). */
export type PermissionGateState =
  | "granted"
  | "denied"
  | "undetermined"
  | "unavailable";

async function racePermission<T>(
  promise: Promise<T>,
  ms: number
): Promise<{ ok: true; value: T } | { ok: false; timedOut: true }> {
  return Promise.race([
    promise.then((value) => ({ ok: true as const, value })),
    new Promise<{ ok: false; timedOut: true }>((resolve) =>
      setTimeout(() => resolve({ ok: false, timedOut: true }), ms)
    ),
  ]);
}

export async function getForegroundPermissionState(): Promise<{
  state: PermissionGateState;
}> {
  const r = await racePermission(
    Location.getForegroundPermissionsAsync(),
    LOCATION_PERMISSION_CHECK_TIMEOUT_MS
  );
  if (!r.ok) {
    return { state: "unavailable" };
  }
  const { status } = r.value;
  if (status === "granted") return { state: "granted" };
  if (status === "denied") return { state: "denied" };
  return { state: "undetermined" };
}

export async function getBackgroundPermissionState(): Promise<{
  state: PermissionGateState;
}> {
  const r = await racePermission(
    Location.getBackgroundPermissionsAsync(),
    LOCATION_PERMISSION_CHECK_TIMEOUT_MS
  );
  if (!r.ok) {
    return { state: "unavailable" };
  }
  const { status } = r.value;
  if (status === "granted") return { state: "granted" };
  if (status === "denied") return { state: "denied" };
  return { state: "undetermined" };
}

export async function requestForegroundPermission(): Promise<boolean> {
  const r = await racePermission(
    Location.requestForegroundPermissionsAsync(),
    LOCATION_PERMISSION_DIALOG_TIMEOUT_MS
  );
  if (!r.ok) {
    return false;
  }
  return r.value.status === "granted";
}

export async function requestBackgroundPermission(): Promise<boolean> {
  const r = await racePermission(
    Location.requestBackgroundPermissionsAsync(),
    LOCATION_PERMISSION_DIALOG_TIMEOUT_MS
  );
  if (!r.ok) {
    return false;
  }
  return r.value.status === "granted";
}

export async function getForegroundPermissionStatus(): Promise<boolean> {
  const { state } = await getForegroundPermissionState();
  return state === "granted";
}

export async function getBackgroundPermissionStatus(): Promise<boolean> {
  const { state } = await getBackgroundPermissionState();
  return state === "granted";
}

export type GetCurrentPositionResult =
  | { ok: true; lat: number; lng: number }
  | { ok: false; error: string };

function timeoutPromise(ms: number): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(
      () => reject(new Error("LOCATION_TIMEOUT")),
      ms
    );
  });
}

function isLocationUnavailableError(e: unknown): boolean {
  if (e instanceof Error) {
    const msg = e.message.toLowerCase();
    return (
      msg.includes("location unavailable") ||
      msg.includes("could not get location") ||
      msg.includes("location services")
    );
  }
  return false;
}

export async function getCurrentPosition(): Promise<GetCurrentPositionResult> {
  try {
    const { state: fgState } = await getForegroundPermissionState();
    if (fgState === "denied") {
      return {
        ok: false,
        error:
          "Location permission was denied. Enable it in Settings to continue.",
      };
    }

    if (fgState === "unavailable") {
      return {
        ok: false,
        error:
          "Could not verify location permission. Check Settings or try again.",
      };
    }

    if (fgState === "undetermined") {
      const granted = await requestForegroundPermission();
      if (!granted) {
        return {
          ok: false,
          error:
            "Location permission is required. Please allow access in Settings.",
        };
      }
    }

    const { state: afterState } = await getForegroundPermissionState();
    if (afterState !== "granted") {
      return {
        ok: false,
        error:
          "Location permission was denied. Enable it in Settings to continue.",
      };
    }

    const locationPromise = Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    const location = await Promise.race([
      locationPromise,
      timeoutPromise(LOCATION_REQUEST_TIMEOUT_MS),
    ]);

    const lat = location.coords.latitude;
    const lng = location.coords.longitude;
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180
    ) {
      return {
        ok: false,
        error: "Invalid coordinates received. Please try again.",
      };
    }
    return { ok: true, lat, lng };
  } catch (e) {
    if (e instanceof Error && e.message === "LOCATION_TIMEOUT") {
      return {
        ok: false,
        error:
          "Location request timed out. Move to a place with better GPS signal and try again.",
      };
    }
    if (isLocationUnavailableError(e)) {
      return {
        ok: false,
        error:
          "Location services are unavailable. Turn on Location in Settings and try again.",
      };
    }
    const message = e instanceof Error ? e.message : "Unknown error";
    return {
      ok: false,
      error: `Could not get location: ${message}. Please try again.`,
    };
  }
}

/**
 * Starts native background location updates for `shiftId`.
 * Caller must already have granted foreground + background (Always) — e.g. `useShiftLocationTracking`
 * runs `ensureForegroundAndBackgroundForTracking` first. No permission dialogs here (single source of truth).
 */
let pendingNativeStart: Promise<void> | null = null;
let trackingStartInProgress = false;

export async function startBackgroundLocationTracking(
  shiftId: string
): Promise<boolean> {
  if (trackingStartInProgress || pendingNativeStart) return false;
  trackingStartInProgress = true;
  let nativeStart: Promise<void> | null = null;
  try {
    await Promise.race([
      import("@/tasks/backgroundLocationTask"),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("LOCATION_TASK_IMPORT_TIMEOUT")),
          LOCATION_TASK_IMPORT_TIMEOUT_MS
        )
      ),
    ]);

    await Promise.all([
      SecureStore.setItemAsync(TRACKING_SHIFT_ID_KEY, shiftId),
      SecureStore.deleteItemAsync(TRACKING_LAST_ERROR_KEY),
    ]);

    const [fg, bg] = await Promise.all([
      getForegroundPermissionState(),
      getBackgroundPermissionState(),
    ]);
    if (fg.state !== "granted" || bg.state !== "granted") {
      try {
        await Promise.all([
          SecureStore.deleteItemAsync(TRACKING_SHIFT_ID_KEY),
          SecureStore.deleteItemAsync(TRACKING_LAST_ERROR_KEY),
        ]);
      } catch {
        // best effort — avoid orphaned shift id when we bail before starting updates
      }
      return false;
    }

    nativeStart = Location.startLocationUpdatesAsync(LOCATION_TASK_NAME, {
        accuracy: Location.Accuracy.High,
        timeInterval: LOCATION_UPDATE_INTERVAL_MS,
        distanceInterval: LOCATION_DISTANCE_INTERVAL_M,
        // During an active paid shift, preserve background arrival samples.
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: "Shift tracking active",
          notificationBody:
            "First Choice Transportation is recording your route.",
          notificationColor: "#2563eb",
        },
      });
    pendingNativeStart = nativeStart;
    await Promise.race([
      nativeStart,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("START_LOCATION_UPDATES_TIMEOUT")),
          LOCATION_TRACKING_START_TIMEOUT_MS
        )
      ),
    ]);

    pendingNativeStart = null;

    // Extra native wake-up at the approved return bases. Tracking still
    // requires a separate sequence of accurate GPS samples before auto-end.
    try {
      const { data: driverShift } = await supabase
        .from("shifts")
        .select("driver_id")
        .eq("id", shiftId)
        .maybeSingle();
      if (driverShift?.driver_id) {
        const { data: bases } = await supabase
          .from("driver_bases")
          .select("id,name,latitude,longitude")
          .eq("driver_id", driverShift.driver_id);
        const regions = (bases ?? [])
          .filter((base) => ["home", "office"].includes(base.name.trim().toLowerCase()))
          .filter((base) => Number.isFinite(base.latitude) && Number.isFinite(base.longitude))
          .map((base) => ({
            identifier: `return-base:${base.id}`,
            latitude: base.latitude,
            longitude: base.longitude,
            radius: 180,
            notifyOnEnter: true,
            notifyOnExit: false,
          }));
        if (regions.length) {
          await Location.startGeofencingAsync(GEOFENCE_TASK_NAME, regions);
        }
      }
    } catch {
      // Geofence notifications are best-effort. Route tracking remains active.
    }

    return true;
  } catch {
    try {
      await Promise.all([
        SecureStore.deleteItemAsync(TRACKING_SHIFT_ID_KEY),
        SecureStore.deleteItemAsync(TRACKING_LAST_ERROR_KEY),
      ]);
    } catch {
      // Best effort cleanup after a failed start.
    }
    if (nativeStart && pendingNativeStart === nativeStart) {
      // A timeout does not cancel the native promise. Block retries until cleanup.
      void nativeStart.catch(() => {}).then(async () => {
        try { await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME); } catch {}
        finally { pendingNativeStart = null; }
      });
    }
    return false;
  } finally {
    trackingStartInProgress = false;
  }
}

export async function stopBackgroundLocationTracking(): Promise<void> {
  try { await Location.stopGeofencingAsync(GEOFENCE_TASK_NAME); } catch {
    // Region tracking may not have been enabled.
  }
  try {
    await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME);
  } catch {
    // Native task may already be stopped; local cleanup must still run.
  }

  try {
    await Promise.all([
      SecureStore.deleteItemAsync(TRACKING_SHIFT_ID_KEY),
      SecureStore.deleteItemAsync(TRACKING_LAST_ERROR_KEY),
    ]);
  } catch {
    // Best effort SecureStore cleanup.
  }
}

export async function isLocationTrackingActive(): Promise<boolean> {
  try {
    const r = await racePermission(
      Promise.all([
        SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY).then((v) => v != null),
        Location.hasStartedLocationUpdatesAsync(LOCATION_TASK_NAME),
      ]).then(([hasShiftId, hasStarted]) => hasShiftId && hasStarted),
      LOCATION_PERMISSION_CHECK_TIMEOUT_MS
    );
    if (!r.ok) {
      return false;
    }
    return r.value;
  } catch {
    return false;
  }
}
