/**
 * RiderBackgroundLocation — JS entry point for the local Capacitor plugin.
 *
 * In the Capacitor WebView, `window.Capacitor.registerPlugin` routes calls
 * to the native Android plugin (foreground service). On plain web there is
 * no native side, so the no-op web implementation below is used and the
 * app keeps working in foreground-only mode with zero errors.
 *
 * Live GPS (v6, multi-room Dec 2026): start() accepts optional { wsUrl, teamIds } —
 * when both are given, the native service sends fixes over one WebSocket per team room
 * (own team + joined teams, ~1 Hz each) and uses Firestore only for batched route
 * history. teamId (singular, own team) stays as a fallback for older callers. Without
 * them the service keeps the original Firestore live path. getLiveStatus() reports the
 * socket state + queued route points + latest teammate positions; refreshLiveToken()
 * pushes a fresh Firebase ID token into a running socket; room broadcasts arrive as
 * events ('liveLocation', 'liveState', 'liveJoin', 'liveLeave', 'liveError') via
 * addListener().
 *
 * NOTE: the hosted web app (public/app.js) does its own registerPlugin
 * call with an inline copy of this web fallback, because it has no
 * bundler. Keep the two in sync — both are intentionally tiny. (The
 * app.js copy also needs the new getLiveStatus / refreshLiveToken stubs
 * and the wsUrl/teamId start options; see DEPLOY-NOTES-native.md.)
 */
(function (global) {
  'use strict';

  var webImpl = {
    start: async function () { return { started: false, reason: 'web' }; },
    stop: async function () { return { stopped: false, reason: 'web' }; },
    isRunning: async function () { return { running: false }; },
    getLiveStatus: async function () {
      return { running: false, persisted: false, liveConfigured: false, liveConnected: false, queuedPoints: 0, teammates: [] };
    },
    refreshLiveToken: async function () { return { updated: false, reason: 'web' }; },
    requestFineLocation: async function () { return { granted: false }; },
    requestBackgroundLocation: async function () { return { granted: false }; },
    openBatteryOptimizationSettings: async function () { return {}; },
    openAppSettings: async function () { return {}; },
    addListener: async function () { return { remove: async function () {} }; },
  };

  function create() {
    var Cap = global.Capacitor;
    if (Cap && typeof Cap.registerPlugin === 'function') {
      return Cap.registerPlugin('RiderBackgroundLocation', {
        web: function () { return webImpl; },
      });
    }
    return webImpl;
  }

  var plugin = create();
  if (typeof module !== 'undefined' && module.exports) module.exports = plugin;
  global.RiderBackgroundLocation = plugin;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
