/**
 * RiderBackgroundLocation — JS entry point for the local Capacitor plugin.
 *
 * In the Capacitor WebView, `window.Capacitor.registerPlugin` routes calls
 * to the native Android plugin (foreground service). On plain web there is
 * no native side, so the no-op web implementation below is used and the
 * app keeps working in foreground-only mode with zero errors.
 *
 * NOTE: the hosted web app (public/app.js) does its own registerPlugin
 * call with an inline copy of this web fallback, because it has no
 * bundler. Keep the two in sync — both are intentionally tiny.
 */
(function (global) {
  'use strict';

  var webImpl = {
    start: async function () { return { started: false, reason: 'web' }; },
    stop: async function () { return { stopped: false, reason: 'web' }; },
    isRunning: async function () { return { running: false }; },
    requestFineLocation: async function () { return { granted: false }; },
    requestBackgroundLocation: async function () { return { granted: false }; },
    openBatteryOptimizationSettings: async function () { return {}; },
    openAppSettings: async function () { return {}; },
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
