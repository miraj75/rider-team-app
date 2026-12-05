/**
 * Firebase config for Rider Team.
 *
 * !!! FILL THIS IN AFTER CREATING THE FIREBASE PROJECT !!!
 * Firebase console → Project settings → Your apps → Web app → copy the
 * firebaseConfig object and paste its values below. These keys are public
 * client identifiers (not secrets) — security comes from Firestore rules +
 * Firebase Auth, never from hiding these values. Never put a service-account
 * key, Admin SDK credential, or API token in this repo.
 *
 * Project to create: "rider-team-app" (free Spark plan)
 *   - Authentication → Sign-in method → Email/Password → Enable
 *   - Firestore Database → Create database → Production mode → eur3 (Europe)
 *   - Hosting → Get started
 * Expected Hosting URL once created: https://rider-team-app.web.app
 */
export const firebaseConfig = {
  apiKey: 'AIzaSyA8jWO4-drUh5ffww9QGD5O9luMbri6TQw',
  authDomain: 'rider-team-app.firebaseapp.com',
  projectId: 'rider-team-app',
  storageBucket: 'rider-team-app.firebasestorage.app',
  messagingSenderId: '1059692505162',
  appId: '1:1059692505162:web:3a1a7c73d2ffea79d69eb3',
};

export const CONFIGURED = firebaseConfig.apiKey !== 'PASTE_YOUR_API_KEY_HERE';
