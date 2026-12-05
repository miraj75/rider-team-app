export interface RiderBackgroundLocationPlugin {
  /** Start the foreground location service. Returns { started: boolean }. */
  start(options: {
    uid: string;
    username: string;
    idToken: string;
    refreshToken: string;
    apiKey: string;
    alertRadius?: number;
  }): Promise<{ started: boolean; reason?: string }>;
  /** Stop the foreground location service. */
  stop(): Promise<{ stopped: boolean; reason?: string }>;
  /** Whether the service is (or was persisted as) running. */
  isRunning(): Promise<{ running: boolean; persisted?: boolean }>;
  /** Request ACCESS_FINE_LOCATION (shows the system dialog). */
  requestFineLocation(): Promise<{ granted: boolean }>;
  /** Request ACCESS_BACKGROUND_LOCATION (Android 10 dialog; Android 11+ needs Settings). */
  requestBackgroundLocation(): Promise<{ granted: boolean }>;
  /** Open the "ignore battery optimisations" prompt for this app. */
  openBatteryOptimizationSettings(): Promise<void>;
  /** Open this app's page in Android Settings. */
  openAppSettings(): Promise<void>;
}

declare const RiderBackgroundLocation: RiderBackgroundLocationPlugin;
export default RiderBackgroundLocation;
