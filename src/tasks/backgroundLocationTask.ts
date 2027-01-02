import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import * as SecureStore from "expo-secure-store";
import {
  LOCATION_TASK_NAME,
  GEOFENCE_TASK_NAME,
  TRACKING_SHIFT_ID_KEY,
  TRACKING_LAST_ERROR_KEY,
} from "@/constants/location";
import { insertRoutePointWithRetry } from "@/services/routePoints";
import { processMovementUpdate } from "@/services/movement";
import { supabase } from "@/lib/supabase";

type TrackingErrorSnapshot = {
  message: string;
  recordedAt: string;
};

async function persistTrackingError(message: string): Promise<void> {
  const snapshot: TrackingErrorSnapshot = {
    message,
    recordedAt: new Date().toISOString(),
  };
  try {
    await SecureStore.setItemAsync(
      TRACKING_LAST_ERROR_KEY,
      JSON.stringify(snapshot)
    );
  } catch {
    // SecureStore failure must never crash the background task.
  }
}

async function clearTrackingError(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(TRACKING_LAST_ERROR_KEY);
  } catch {
    // Best effort only.
  }
}

// A new shift can take ownership while native shutdown is pending.
async function stopClosedShift(shiftId: string): Promise<void> {
  try { await Location.stopLocationUpdatesAsync(LOCATION_TASK_NAME); } catch {}
  if (await SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY) !== shiftId) return;
  try { await Location.stopGeofencingAsync(GEOFENCE_TASK_NAME); } catch {}
  if (await SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY) !== shiftId) return;
  try { await SecureStore.deleteItemAsync(TRACKING_SHIFT_ID_KEY); } catch {}
  await clearTrackingError();
}

TaskManager.defineTask(LOCATION_TASK_NAME, async ({ data, error: taskError }) => {
  if (taskError) {
    await persistTrackingError(
      `Background location task failed: ${taskError.message ?? "unknown error"}`
    );
    return;
  }

  const locations = (data as { locations?: Location.LocationObject[] })
    ?.locations;
  if (!locations?.length) return;

  let shiftId: string | null = null;
  try {
    shiftId = await SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY);
  } catch {
    return;
  }

  if (!shiftId) return;

  for (const loc of locations) {
    try {
      const recordedAt = new Date(loc.timestamp).toISOString();
      const inserted = await insertRoutePointWithRetry({
        shift_id: shiftId,
        latitude: loc.coords.latitude,
        longitude: loc.coords.longitude,
        recorded_at: recordedAt,
        accuracy: loc.coords.accuracy ?? null,
        speed: loc.coords.speed ?? null,
      });

      // The database may have closed the shift automatically on return to base.
      // Check even after a rejected upload: closed shifts reject new route points.
      const { data: shiftState } = await supabase
        .from("shifts")
        .select("clock_out_at")
        .eq("id", shiftId)
        .maybeSingle();
      if (await SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY) !== shiftId) return;
      if (shiftState?.clock_out_at) {
        await stopClosedShift(shiftId);
        return;
      }

      if (!inserted) {
        await persistTrackingError(
          "Route tracking is running, but a location point could not be uploaded after retries. Check your connection."
        );
        continue;
      }

      // A successful upload proves the pipeline recovered.
      await clearTrackingError();

      await processMovementUpdate(shiftId, {
        latitude: loc.coords.latitude,
        longitude: loc.coords.longitude,
        recorded_at: recordedAt,
        speed: loc.coords.speed ?? null,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "unknown background tracking error";
      await persistTrackingError(
        `Route tracking encountered an error: ${message}`
      );
    }
  }
});

/**
 * iOS/Android region entry is an additional opportunity to upload a precise
 * location point. It does not bypass server dwell/departure checks.
 */
TaskManager.defineTask(GEOFENCE_TASK_NAME, async ({ data, error: regionError }) => {
  if (regionError) {
    await persistTrackingError("Return-to-base geofence location is unavailable.");
    return;
  }
  const event = data as { eventType?: number } | undefined;
  if (event?.eventType !== Location.GeofencingEventType.Enter) return;
  try {
    const shiftId = await SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY);
    if (!shiftId) return;
    const position = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.High,
    });
    const inserted = await insertRoutePointWithRetry({
      shift_id: shiftId,
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      recorded_at: new Date(position.timestamp).toISOString(),
      accuracy: position.coords.accuracy,
      speed: position.coords.speed,
    });
    const { data: shiftState } = await supabase
      .from("shifts")
      .select("clock_out_at")
      .eq("id", shiftId)
      .maybeSingle();
    if (await SecureStore.getItemAsync(TRACKING_SHIFT_ID_KEY) !== shiftId) return;
    if (shiftState?.clock_out_at) {
      await stopClosedShift(shiftId);
      return;
    }
    if (!inserted) {
      await persistTrackingError("Return-to-base location could not be uploaded. Check your connection.");
    }
  } catch {
    await persistTrackingError(
      "A return-to-base GPS check was unavailable. Background route tracking will continue."
    );
  }
});
