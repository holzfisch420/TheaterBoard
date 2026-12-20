# 🎭 TheaterBoard

Ein Soundboard fürs Theater, gemacht fürs Handy. Ein Gerät hängt an der Boombox, alle anderen Handys sind Fernbedienungen. Sounds lädt man einmal hoch, danach sind sie sofort auf allen Geräten da.

## Funktionen

- **Drei Modi pro Gerät**
  - 🔊 **Boombox**: Dieses Gerät hängt per Kabel oder Bluetooth an der Boombox. Es spielt ab, auch wenn ein Befehl von einer Fernbedienung kommt.
  - 📱 **Fernbedienung**: Steuert die Boombox. Man sieht live, was läuft, mit Fortschritt und Restzeit.
  - 🎧 **Nur dieses Gerät**: Spielt lokal ab. Gedacht zum Proben und Ausprobieren.
- **Sounds hochladen** (mehrere auf einmal) oder **direkt aufnehmen**. Bei Aufnahmen wird die Stille am Anfang und Ende automatisch entfernt.
- **Pro Sound einstellbar** (die Einstellungen gelten für alle Geräte):
  - Lautstärke (0–150 %)
  - Tonhöhe (±12 Halbtöne), ohne dass sich das Tempo ändert
  - Tempo (0.5×–2×), ohne dass sich die Tonhöhe ändert
  - Loop, Ein- und Ausblenden
  - Start- und Endpunkt, um nur einen Ausschnitt zu spielen
  - Verhalten beim Antippen: *Start/Stopp*, *Neu starten* oder *Überlagern*
  - Name, Kategorie bzw. Szene, Farbe und eine Notiz, die auf dem Knopf steht (z.B. «nach ‹Gute Nacht›»)
- **Vorhören im Editor**: Lautstärke, Tonhöhe und Tempo ändern sich live mit. Auf Wunsch hört man nur auf dem eigenen Handy (mit Kopfhörern) statt über die Boombox.
- **Showbetrieb**:
  - Grosser **STOPP**-Knopf und **Alle ausblenden**
  - Jeder laufende Sound lässt sich einzeln stoppen oder ausblenden
  - **Cue-Liste mit GO-Taste**: spielt die Sounds einer Szene der Reihe nach ab
  - **Show-Sperre** 🔒 gegen versehentliches Bearbeiten
  - Der Bildschirm bleibt an (Wake Lock)
  - Die Boombox lädt alle Sounds vorab in den Speicher, damit ein kurzer WLAN-Aussetzer nichts stört
- **Warnungen**: wenn keine Boombox verbunden ist, wenn die Boombox «stumm» ist (sie wurde nach dem Laden noch nicht angetippt) oder wenn die Verbindung abbricht. Neu verbinden geht automatisch.
- **Laptop-Tastatur**: `1`–`0` spielen die ersten zehn Sounds, `Leertaste` = GO, `Esc` = alles stoppen.
- **Optionale PIN**, damit Fremde mit dem Link nichts löschen können.

## Starten

Voraussetzung ist Node.js 18 oder neuer.

```bash
npm install
```

```bash
npm start
```

Danach läuft die App auf `http://localhost:3000`. Die anderen Handys öffnen im selben WLAN `http://<IP-des-Computers>:3000`.

### Einstellungen (Umgebungsvariablen)

| Variable | Standard | Bedeutung |
|---|---|---|
| `PORT` | `3000` | Port des Servers |
| `DATA_DIR` | `./data` | Hier liegen die Sounds und `db.json` |
| `PIN` | *(leer)* | Wenn gesetzt, muss jedes Gerät einmal diese PIN eingeben |
| `MAX_UPLOAD_MB` | `80` | Maximale Grösse einer Datei |
| `DATABASE_URL` | *(leer)* | Postgres-URL: Sicherung von Sounds und Einstellungen, für Hoster ohne festen Speicher |

```bash
PIN=1234 npm start
```

### Gratis online (Render Free + Render Postgres Free)

Ist `DATABASE_URL` gesetzt, sichert der Server jede Änderung (Sounds und Einstellungen) zusätzlich in Postgres und stellt beim Start alles wieder her. Darum reicht ein Gratis-Webservice ohne festen Speicher. Die App pingt den Server alle paar Minuten an, solange sie offen ist, damit er nicht einschläft.

- Die kostenlose Render-Datenbank läuft nach **30 Tagen** ab (1 GB).
- Nach 15 Minuten ohne offene App schläft der Gratis-Server ein. Die erste Anfrage danach dauert etwa eine Minute.

### Online stellen

Alle Funktionen gibt es nur über **HTTPS**: Aufnehmen, «Bildschirm anlassen» und die beste Qualität bei der Tonhöhe. Der Server braucht ausserdem **dauerhaften Speicher** für `DATA_DIR`, sonst sind die Sounds nach einem Neustart weg.

- **Render.com**: `render.yaml` liegt bei (Web Service mit Persistent Disk). Bitte eine `PIN` setzen.
- Jeder andere Node-Hoster mit festem Speicherplatz geht auch: Fly.io (Volume), Railway (Volume), ein eigener VPS usw.
- **Ohne Internet im Theater**: Auf einem Laptop `npm start` ausführen. Die Handys verbinden sich per WLAN mit `http://<Laptop-IP>:3000`. Das funktioniert, nur Aufnehmen und «Bildschirm anlassen» fallen dann weg. Für die Tonhöhe nutzt die App automatisch einen Ersatzweg.

## Tipps für die Vorstellung

1. Am Boombox-Gerät den Modus «🔊 Boombox» wählen und **einmal auf den Bildschirm tippen**. Browser erlauben Ton erst nach einer Berührung.
2. Am iPhone den Lautlos-Schalter aus, Nicht stören an und das Ladekabel anschliessen.
3. Warten, bis «Lade Sounds…» verschwindet.
4. Auf den Fernbedienungen muss oben `→ <Gerätename>` mit **grünem** Punkt stehen.
5. 🔒 Show-Sperre einschalten.

**Formate:** MP3, M4A/AAC und WAV laufen auf allen Geräten. OGG/Opus geht auf älteren iPhones nicht.

## Technik

- **Server** (`server.js`): Express, `ws` und `multer`. Die Sounds liegen als Dateien in `DATA_DIR/sounds`, die Einstellungen in `db.json` (wird atomar geschrieben). Der WebSocket leitet die Befehle der Fernbedienungen an alle Boomboxen weiter und schickt allen Geräten, was gerade läuft.
- **Audio-Engine** (`public/engine.js`):
  - Kurze Sounds (≤ 30 s) werden vollständig dekodiert. Sie starten sofort und können sich überlagern.
  - Lange Sounds (Musik) laufen über einen Pool von `<audio>`-Elementen. Das spart Speicher.
  - Beide Wege laufen durch Web Audio: Tonhöhe → Fade → Lautstärke → Master.
  - Die Elemente werden beim ersten Tippen freigeschaltet. Deshalb dürfen sie später auch ohne Berührung starten, wenn der Befehl von der Fernbedienung kommt.
- **Tonhöhe** (`public/pitch-shifter.js`): Ein Pitch-Shifter mit Verzögerungsleitung und zwei überblendeten Leseköpfen. Er läuft als AudioWorklet, ohne HTTPS als ScriptProcessor. Tempo und Tonhöhe sind unabhängig voneinander.
- Keine Build-Tools. Das Frontend besteht aus reinen ES-Modulen.

## Tests

```bash
npm test
```

Die Tests prüfen die Server-API, die Fernsteuerung über WebSocket, die PIN und dass die Daten einen Neustart überstehen. Für den Pitch-Shifter misst ein Test die Frequenz (+12 Halbtöne ergeben aus 440 Hz genau 880 Hz).
