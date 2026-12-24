// Läuft automatisch vor "cap copy/sync": übernimmt IMMO_SERVER_URL (optional) als feste Adresse in die App.
import fs from 'node:fs';

const url = process.env.IMMO_SERVER_URL ? new URL(process.env.IMMO_SERVER_URL).origin : null;
fs.writeFileSync(new URL('../www/server.js', import.meta.url), `window.IMMO_SERVER = ${JSON.stringify(url)};\n`);
