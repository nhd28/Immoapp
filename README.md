# Immo-Pipeline 🏠

Gemeinsame Web-App für zwei (oder mehr) Käufer, um Immobilien-Exposés zu sammeln, zu bewerten und
durch den Kaufprozess zu begleiten.

## Funktionen

- **Exposés hochladen** – PDF(s), Bilder und weitere Dokumente per Drag & Drop. Jedes neue Objekt landet im **Eingang**.
- **Pipeline (Kanban)** von Eingang bis Kauf:
  `Eingang → In Prüfung → Besichtigung → Angebot abgegeben → Finanzierung → Notartermin → Gekauft` (+ `Abgelehnt`).
  Status per Drag & Drop, Dropdown oder Klick auf den Schritt ändern – jede Änderung landet im Verlauf.
- **Bewertung pro Person** – 1–5 Sterne für Lage, Zustand, Preis/Leistung, Rendite, Potenzial, dazu
  „Kaufen / Vielleicht / Nein“ und ein Kommentar. Die Übersicht zeigt den Durchschnitt und wer wie entschieden hat.
- **Bilder** – Galerie mit Titelbild, Vollbild-Ansicht (Pfeiltasten), Upload und Löschen.
- **Kennzahlen automatisch** – Preis/m², Bruttomietrendite, Kaufpreisfaktor, Nebenkosten (~10,5 %), Gesamtinvest, grobe Nettorendite.
- **KI-Analyse (optional)** – mit gesetztem `ANTHROPIC_API_KEY` liest Claude das Exposé-PDF, füllt leere Eckdaten
  automatisch aus und liefert Score (1–10), Stärken, Schwächen, Risiken, Fragen an den Makler und fehlende Unterlagen.
- **Verlauf & Kommentare**, Listenansicht mit Sortierung, Suche, mobil nutzbar.

## Starten

Voraussetzung: Node.js ≥ 22.13

```bash
npm install
APP_PASSWORD=geheim APP_USERS="DeinName,Matthias" npm start
# → http://localhost:3000
```

Ohne weitere Einstellungen liegen alle Daten (SQLite-Datenbank + Uploads) in `./data` (über `DATA_DIR` änderbar) – diesen Ordner sichern.

### Konfiguration

| Variable | Bedeutung |
|---|---|
| `APP_USERS` | Namen für den Login-Bildschirm, kommagetrennt (Standard `Ich,Matthias`) |
| `APP_PASSWORD` | Gemeinsames Passwort. Online (`NODE_ENV=production`) startet die App nur mit Passwort. |
| `ANTHROPIC_API_KEY` | Aktiviert die KI-Analyse der Exposés |
| `CLAUDE_MODEL` | Optional, Standard `claude-opus-5-5` |
| `DATABASE_URL`, `SUPABASE_SECRET_KEY` | Daten bei Supabase statt in `DATA_DIR` ablegen (siehe Hosting) |
| `PORT`, `DATA_DIR` | Port und Datenverzeichnis |

## Gemeinsam nutzen (Hosting)

### Kostenlos: Render + Supabase

Die Website läuft im Gratis-Tarif von Render, Datenbank und Dateien liegen im Gratis-Tarif von Supabase.

1. **Supabase**: Auf [supabase.com](https://supabase.com) ein Projekt anlegen, Region *Frankfurt*. Das Datenbank-Passwort
   generieren lassen und notieren (nur Buchstaben und Ziffern, Sonderzeichen stören in der Adresse).
2. Dort zwei Werte kopieren:
   - **Connect → Session pooler**: die Adresse `postgresql://postgres.…pooler.supabase.com:5432/postgres`,
     darin `[YOUR-PASSWORD]` durch das Passwort ersetzen → `DATABASE_URL`. (Nicht *Direct connection*, die nutzt IPv6.)
   - **Project Settings → API Keys → Secret key** (`sb_secret_…`) → `SUPABASE_SECRET_KEY`.
3. **Render**: Auf [render.com](https://render.com) anmelden, GitHub verbinden und auf den Button klicken:

   [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/nhd28/Immoapp)
4. Die abgefragten Werte eintragen: `APP_USERS` (z. B. `DeinName,Matthias`), `APP_PASSWORD` (lang und zufällig),
   `DATABASE_URL`, `SUPABASE_SECRET_KEY`, optional `ANTHROPIC_API_KEY`.
5. Die Adresse (`https://immo-pipeline-xxxx.onrender.com`) an Matthias schicken. In der nativen App
   gebt ihr sie beim ersten Start ein (siehe `mobile/README.md`).

Tabellen und der private Datei-Bucket `immo` werden automatisch angelegt. Beide Zugangsdaten nur bei Render eintragen, nie ins Repo.

Grenzen: Nach 15 Minuten ohne Besuch schläft die Seite ein und braucht dann bis zu einer Minute zum Start. Supabase bietet 1 GB für
Dateien, 500 MB für die Datenbank und pausiert Projekte nach einer Woche ohne Nutzung (im Supabase-Dashboard wieder starten).
Der Gratis-Tarif enthält **keine Backups**: wichtige Unterlagen zusätzlich selbst aufbewahren.

### Render mit Festplatte (ca. 7–8 $/Monat)

Schläft nicht ein, 5 GB Platz, tägliche Snapshots. In `render.yaml` `plan: starter` setzen, `DATABASE_URL` und
`SUPABASE_SECRET_KEY` entfernen und ergänzen:

```yaml
    disk:
      name: immo-data
      mountPath: /var/data
      sizeGB: 5
    envVars:
      - key: DATA_DIR
        value: /var/data
```

Vorhandene Daten werden beim Wechsel nicht automatisch übernommen. Preise bitte auf render.com/pricing prüfen.

Eigene Domain (z. B. `immo.deinname.de`): Render → Service → *Settings → Custom Domains*.

### Docker (eigener Server)

```bash
docker build -t immo-pipeline .
docker run -d -p 3000:3000 -v immo-data:/data \
  -e APP_PASSWORD=geheim -e APP_USERS="DeinName,Matthias" -e ANTHROPIC_API_KEY=sk-ant-... \
  immo-pipeline
```

Wichtig ist ein **persistentes Volume** für `/data` und HTTPS davor.

## Native App (iOS & Android)

Unter [`mobile/`](mobile/README.md) liegt eine native App-Hülle (Capacitor). Android-APKs baut GitHub Actions
automatisch, iOS-Builds gehen per Workflow direkt zu TestFlight – Anleitung in [`mobile/README.md`](mobile/README.md).
Zusätzlich lässt sich die Web-App auf iPhone/Android über „Zum Home-Bildschirm“ wie eine App installieren.

## Technik

Express + `node:sqlite` oder Postgres (keine nativen Abhängigkeiten), Multer für Uploads, Frontend ohne Build-Schritt
(`public/`), `@anthropic-ai/sdk` für die KI-Analyse.
