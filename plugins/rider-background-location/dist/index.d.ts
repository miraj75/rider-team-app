export interface LiveTeammatePosition {
  uid: string;
  lat: number;
  lng: number;
  spd?: number;
  hdg?: number;
  acc?: number;
  ts: number;
}

export interface LiveStatus {
  running: boolean;
  persisted?: boolean;
  liveConfigured: boolean;
  liveConnected: boolean;
  queuedPoints: number;
  teammates: LiveTeammatePosition[];
}

export interface RiderBackgroundLocationPlugin {
  /** Start the foreground location service. Returns { started: boolean, live?: boolean }.
   * wsUrl + teamId are optional and must be given together: when both are present the
   * service sends live fixes over the WebSocket to the team's Durable Object room and
   * uses Firestore only for batched route history; without them it keeps the original
   * Firestore live path. wsUrl is the Worker base (e.g. wss://<worker-domain>); the
   * service appends /room/<teamId>?token=... itself. */
  start(options: {
    uid: string;
    username: string;
    idToken: string;
    refreshToken: string;
    apiKey: string;
    alertRadius?: number;
    wsUrl?: string;
    teamId?: string;
  }): Promise<{ started: boolean; live?: boolean; reason?: string }>;
  /** Stop the foreground location service. */
  stop(): Promise<{ stopped: boolean; reason?: string }>;
  /** Whether the service is (or was persisted as) running. */
  isRunning(): Promise<{ running: boolean; persisted?: boolean }>;
  /** Live-socket status: WS configured/connected, queued route points, latest teammate positions. */
  getLiveStatus(): Promise<LiveStatus>;
  /** Push a fresh Firebase ID token into the running live socket (proactive top-up; the socket
   * normally refreshes itself via the Secure Token API). */
  refreshLiveToken(options: { idToken: string }): Promise<{ updated: boolean; reason?: string }>;
  /** Request ACCESS_FINE_LOCATION (shows the system dialog). */
  requestFineLocation(): Promise<{ granted: boolean }>;
  /** Request ACCESS_BACKGROUND_LOCATION (Android 10 dialog; Android 11+ needs Settings). */
  requestBackgroundLocation(): Promise<{ granted: boolean }>;
  /** Open the "ignore battery optimisations" prompt for this app. */
  openBatteryOptimizationSettings(): Promise<void>;
  /** Open this app's page in Android Settings. */
  openAppSettings(): Promise<void>;
  /** Room broadcasts while the app is open. 'liveLocation' carries one teammate fix
   * ({uid, lat, lng, spd?, hdg?, acc?, ts}); 'liveState' the room snapshot/connection state. */
  addListener(
    eventName: 'liveLocation' | 'liveState' | 'liveJoin' | 'liveLeave' | 'liveError',
    listenerFunc: (data: Record<string, unknown>) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

declare const RiderBackgroundLocation: RiderBackgroundLocationPlugin;
export default RiderBackgroundLocation;
