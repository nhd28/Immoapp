import type { CapacitorConfig } from '@capacitor/cli';

// www/index.html fragt beim ersten Start nach der Server-Adresse und öffnet dann die gehostete
// Immo-Pipeline. So sehen alle dieselben Daten, und Änderungen am Web-Frontend brauchen kein App-Update.
// Erlaubt sind Render-Adressen; für eine eigene Domain beim Bauen IMMO_SERVER_URL setzen.
const server = process.env.IMMO_SERVER_URL ? new URL(process.env.IMMO_SERVER_URL) : null;

const config: CapacitorConfig = {
  appId: process.env.IMMO_APP_ID || 'com.nhd28.immopipeline',
  appName: 'Immo-Pipeline',
  webDir: 'www',
  server: {
    allowNavigation: [server ? server.hostname : '*.onrender.com'],
    cleartext: server?.protocol === 'http:',
    errorPath: 'offline.html',
  },
  plugins: {
    SplashScreen: { launchShowDuration: 800, backgroundColor: '#0f766e', showSpinner: false },
    StatusBar: { overlaysWebView: false, backgroundColor: '#0f766e', style: 'DARK' },
  },
  android: { allowMixedContent: false },
  ios: { contentInset: 'never', limitsNavigationsToAppBoundDomains: false },
};

export default config;
