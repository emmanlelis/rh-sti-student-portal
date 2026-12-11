/**
 * The campus gate reader: MFRC522 on an ESP32-WROOM-32, speaking to POST /campus/scans.
 *
 * Three things this firmware deliberately does not do:
 *
 * - **It does not know which door it is on.** The tap body is `{ "uid": ... }` and nothing else;
 *   `direction` comes back from the `campus_devices` row. A reader that could claim it was the
 *   entrance would be a reader that reports entries from the exit, so the claim is not offered.
 * - **It does not keep time.** `occurred_at` is the server's `transaction_timestamp()`, so there is no
 *   RTC on the board, no NTP client, and no way for a reader with a wrong clock to backdate a passage.
 * - **It does not authenticate the card.** Only the UID is sent, so the MIFARE key blocks are never
 *   touched and no sector keys live on a board that can walk out of the building in a bag.
 *
 * What it does decide is one thing, and it is the only part worth getting right: whether the light the
 * student sees matches the row the ledger kept. A green flash for a tap that never reached PostgreSQL
 * invents an attendance record nobody can produce afterwards, so an error - transport, 401, 429, 500 -
 * is red and long, and says NOT RECORDED on the serial log. A refusal, by contrast, is a tap that
 * worked: the gate answered and the row exists, so it gets the red the office reads on the monitor too.
 *
 * A door fitted with one bulb cannot carry that vocabulary, so `READER_SINGLE_LAMP` moves it from colour
 * to rhythm - see flashLamp - while `READER_RELIABILITY` is the separate decision about timing and the
 * serial log: reads gated on the card leaving the field, and every scan step named. The exit carries
 * both; the entrance carries only the reliability one, so it keeps the green and amber its lamps are
 * wired to. Neither flag changes what a tap sends, or what the gate answers.
 */

#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <MFRC522.h>
#include <SPI.h>
#include <WiFi.h>

#include "config.h"

namespace {

constexpr uint32_t kTapCooldownMs = 1200;
constexpr uint32_t kWifiRetryMs = 5000;
constexpr uint32_t kAuthBackoffMs = 60000;
constexpr uint32_t kHttpTimeoutMs = 4000;

#ifdef READER_RELIABILITY
/** How long a UID counts as "the card I just read", so a flap at the edge of the field is not a tap. */
constexpr uint32_t kSameUidHoldMs = 2000;
/** The idle probe cadence. Long enough to yield the task, short enough that a lift-and-present is kept. */
constexpr uint32_t kPollGapMs = 2;
/** The refused-credential train repeats on this period, so a backed-off reader is not mistaken for a dead one. */
constexpr uint32_t kAuthChirpPeriodMs = 3000;
/** A card wobbling on the pad would otherwise print every pass. */
constexpr uint32_t kHoldLogGapMs = 500;
#endif

MFRC522 reader(PIN_MFRC522_SDA, PIN_MFRC522_RST);

uint32_t authBlockedUntil = 0;

#ifdef READER_RELIABILITY
String lastUid;
uint32_t lastScanAt = 0;
uint32_t nextAuthChirpAt = 0;
uint32_t nextHoldLogAt = 0;
uint32_t nextProbeLogAt = 0;
#endif

void beep(uint32_t onMs, uint32_t times, uint32_t gapMs) {
  for (uint32_t i = 0; i < times; i += 1) {
    digitalWrite(PIN_BUZZER, HIGH);
    delay(onMs);
    digitalWrite(PIN_BUZZER, LOW);
    if (i + 1 < times) delay(gapMs);
  }
}

void lamp(uint8_t pin, uint32_t onMs, uint32_t times) {
  for (uint32_t i = 0; i < times; i += 1) {
    digitalWrite(pin, HIGH);
    delay(onMs);
    digitalWrite(pin, LOW);
    if (i + 1 < times) delay(onMs / 2);
  }
}

/** The 8-40 hex digits `normalizeRfidUid` accepts, uppercase and undecorated. */
String uidToHex(const byte *bytes, byte size) {
  static const char *kHex = "0123456789ABCDEF";
  String out;

  for (byte i = 0; i < size; i += 1) {
    out += kHex[bytes[i] >> 4];
    out += kHex[bytes[i] & 0x0F];
  }

  return out;
}

#ifdef READER_SPI_DIAG
/**
 * Build-time diagnostic for a board that cannot show its own state, enabled by `-DREADER_SPI_DIAG` in
 * one reader's platformio.ini and absent from the other's, so the shipped entrance image keeps its
 * shape. A reader with only one lamp fitted answers a tap with silence twice over - chip dead, or chip
 * alive and no field - and those two need opposite fixes.
 *
 * 0x00 and 0xFF mean MISO never carried an answer: the PCD is held in power-down, unpowered, or the RST
 * or SS line is not making contact. Any other value is a chip that speaks SPI, which leaves supply
 * droop on 3.3 V or the coil as the only reason a card goes unread.
 */
void reportReaderHealth() {
  const byte version = reader.PCD_ReadRegister(MFRC522::VersionReg);

  if (version == 0x00 || version == 0xFF) {
    Serial.printf("mfrc522: NO SPI RESPONSE version=0x%02X - check RST/GPIO22, SDA/GPIO5, 3.3V\n", version);
    return;
  }

  const byte txControl = reader.PCD_ReadRegister(MFRC522::TxControlReg);
  Serial.printf("mfrc522: responding version=0x%02X antenna_bits=0x%02X %s\n", version, txControl,
                (txControl & 0x03) == 0x03 ? "field enabled" : "FIELD OFF after PCD_Init");
}
#endif

/**
 * The disconnect codes this reader can actually meet at a wall, in words someone at the desk can act
 * on. The number is printed beside it because a code outside this list is still a fact.
 */
const char *wifiReasonName(uint8_t reason) {
  switch (reason) {
    case WIFI_REASON_AUTH_EXPIRE:
      return "authentication expired";
    case WIFI_REASON_ASSOC_TOOMANY:
      return "access point is full";
    case WIFI_REASON_NOT_AUTHED:
      return "class 2 frame received before authentication";
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT:
      return "WPA handshake timed out";
    case WIFI_REASON_BEACON_TIMEOUT:
      return "beacons lost - out of range, or the board is brown-outing on transmit";
    case WIFI_REASON_NO_AP_FOUND:
      return "SSID not visible - wrong name, or the access point is 5 GHz only";
    case WIFI_REASON_AUTH_FAIL:
      return "access point rejected the password";
    case WIFI_REASON_ASSOC_FAIL:
      return "access point refused the association - MAC filter, or it dropped us mid-handshake";
    case WIFI_REASON_HANDSHAKE_TIMEOUT:
      return "connection handshake timed out";
    case WIFI_REASON_CONNECTION_FAIL:
      return "connection failed before it started";
    default:
      return "unlisted code, see the number";
  }
}

void onWifiEvent(arduino_event_t *event) {
  if (event->event_id != ARDUINO_EVENT_WIFI_STA_DISCONNECTED) return;

  Serial.printf("wifi: dropped reason=%u (%s)\n", event->event_info.wifi_sta_disconnected.reason,
                wifiReasonName(event->event_info.wifi_sta_disconnected.reason));
}

void ensureWifi() {
  static uint32_t lastAttempt = 0;
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastAttempt < kWifiRetryMs) return;

  lastAttempt = millis();
  Serial.println(F("wifi: connecting"));
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  for (uint32_t waited = 0; waited < 15000 && WiFi.status() != WL_CONNECTED; waited += 250)
    delay(250);

  if (WiFi.status() == WL_CONNECTED) Serial.println(WiFi.localIP());
  else Serial.println(F("wifi: still down - taps will be reported as NOT RECORDED"));
}

/** What the reader learned, so the indicator and the log cannot disagree about what happened. */
struct TapResult {
  bool reached;
  int status;
  bool accepted;
  bool duplicate;
  bool authBlocked;
  String message;
  String directionLabel;
};

/**
 * The seven answers a tap can get, named once so the lamp, the beep and the log agree. `Blocked` and
 * `Rearmed` are not tap outcomes - they bracket the minute a refused credential sits out - and they live
 * here so one routing table decides what every state looks like.
 */
enum class Outcome { Transport, Credential, Accepted, Duplicate, Refused, Blocked, Rearmed };

Outcome classify(const TapResult &result) {
  if (!result.reached) return Outcome::Transport;
  if (result.authBlocked) return Outcome::Credential;
  if (result.accepted) return Outcome::Accepted;
  if (result.duplicate) return Outcome::Duplicate;
  return Outcome::Refused;
}

/**
 * Indicator routing, and nothing else: `READER_SINGLE_LAMP` is the decision about which bulb says what,
 * while the timing and the serial log belong to `READER_RELIABILITY`. A door with the green, amber and
 * red fitted keeps the vocabulary it has always shipped; a door with one bulb has to be told the seven
 * states apart by how many flashes arrive and how wide each one is, because going quiet is what made
 * the intermittent taps undiagnosable.
 */
void flashLamp(Outcome outcome) {
#ifdef READER_SINGLE_LAMP
  switch (outcome) {
    case Outcome::Accepted:   lamp(PIN_LED_RED, 450, 1); break;  // one long hold - the ledger kept it
    case Outcome::Duplicate:  lamp(PIN_LED_RED, 110, 1); break;  // one tick - answered, thrown away
    case Outcome::Refused:    lamp(PIN_LED_RED, 180, 2); break;  // two - the card was not good enough
    case Outcome::Transport:  lamp(PIN_LED_RED, 260, 3); break;  // three long - NOT RECORDED
    case Outcome::Credential: lamp(PIN_LED_RED, 60, 5); break;   // five rapid - re-provision this door
    case Outcome::Blocked:    lamp(PIN_LED_RED, 60, 5); break;   // the same train, still sitting it out
    case Outcome::Rearmed:    lamp(PIN_LED_RED, 450, 2); break;  // two long - reading again
  }
#else
  switch (outcome) {
    case Outcome::Accepted:   lamp(PIN_LED_GREEN, 450, 1); break;
    case Outcome::Duplicate:  lamp(PIN_LED_AMBER, 300, 1); break;
    case Outcome::Refused:    lamp(PIN_LED_RED, 180, 2); break;
    case Outcome::Transport:  lamp(PIN_LED_RED, 260, 3); break;
    case Outcome::Rearmed:    lamp(PIN_LED_AMBER, 450, 2); break;
    // A refused credential is the door's own problem and wears the same red as a refusal until someone
    // reads the log - which is what the serial trace is for. The one-bulb routing gives it five rapid.
    case Outcome::Credential: lamp(PIN_LED_RED, 180, 2); break;
    // The shipped entrance held amber solid for the whole backoff by blocking 900 ms every pass. Same
    // colour, same meaning, and the loop gets to keep polling Wi-Fi: a beat of amber every three seconds.
    case Outcome::Blocked:    lamp(PIN_LED_AMBER, 300, 1); break;
  }
#endif
}

TapResult postTap(const String &uid) {
  TapResult out{false, 0, false, false, false, "", ""};

  if (WiFi.status() != WL_CONNECTED) {
#ifdef READER_RELIABILITY
    Serial.printf("post: skipped, wifi down uid=%s\n", uid.c_str());
#endif
    return out;
  }

  HTTPClient http;
  http.setTimeout(kHttpTimeoutMs);
  http.begin(String(API_BASE) + "/campus/scans");
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Id", DEVICE_ID);
  http.addHeader("X-Device-Key", DEVICE_KEY);

  String body;
  JsonDocument request;
  request["uid"] = uid;
  serializeJson(request, body);

#ifdef READER_RELIABILITY
  // The body and the two device headers are not printed: the key rides in a header, and a serial log
  // left plugged in at a wall is a log anyone can plug into.
  Serial.printf("post: -> POST /campus/scans uid=%s bytes=%u\n", uid.c_str(), body.length());
#endif

  const int status = http.POST(body);
  const String payload = http.getString();
  http.end();

  out.status = status;
  out.reached = status > 0;

#ifdef READER_RELIABILITY
  Serial.printf("post: <- http=%d body=%uB\n", status, payload.length());
#endif

  if (status == 401) {
    // The door cannot prove it is a door. Retrying would only spend the reader's own budget, so it sits
    // out a minute and says so in words a person at the desk can act on.
    authBlockedUntil = millis() + kAuthBackoffMs;
#ifdef READER_RELIABILITY
    nextAuthChirpAt = 0;
#endif
    out.authBlocked = true;
    out.message = "Credential refused - re-provision this device";
    return out;
  }

  if (status != 200) {
    out.message = status == 429 ? "Rate limit - slow down" : "Gate did not answer";
    return out;
  }

  JsonDocument doc;
  if (deserializeJson(doc, payload)) {
    out.message = "Unreadable answer";
    return out;
  }

  out.accepted = String(doc["outcome"] | "") == "accepted";
  out.duplicate = String(doc["refusal"] | "") == "duplicate";
  out.message = doc["message"] | "";
  out.directionLabel = doc["directionLabel"] | "";
  return out;
}

#ifdef READER_RELIABILITY
/**
 * A card answers the REQA that `PICC_IsNewCardPresent` sends only while it is powered and idle, and
 * `PICC_HaltA()` puts the card that was just read into HALT, where it answers nothing until it leaves
 * the field and comes back with fresh power. The field is therefore already the removal gate; what the
 * blind 1200 ms delay added on top was a window of not looking, which swallowed the next student's tap
 * whole. The hold below is a rule about the card instead of the clock: the UID just read stays invalid
 * while it could still be resting on the pad, and any other UID is read on the spot.
 */
bool awaitCard() {
  if (!reader.PICC_IsNewCardPresent()) return false;

  if (!reader.PICC_ReadCardSerial()) {
    // The card answered the request but the anticollision loop never completed - the classic sign of a
    // marginal coupling: the field is up and the UID will not come back. This is the one symptom the old
    // firmware could not tell apart from "no card", because both looked like an idle loop.
    if (millis() >= nextProbeLogAt) {
      nextProbeLogAt = millis() + kHoldLogGapMs;
      Serial.println(F("probe: answered REQA but UID did not read - spacing, coil, or 3.3V droop"));
    }
    return false;
  }

  const String uid = uidToHex(reader.uid.uidByte, reader.uid.size);
  if (uid == lastUid && millis() - lastScanAt < kSameUidHoldMs) {
    // A card hovering at the edge of the field re-powers into IDLE and answers again. That is not a
    // second passage, and the gate would only spend the door's request budget answering it duplicate,
    // so it is dropped here - out loud, because silence is what this whole diagnosis was about.
    reader.PICC_HaltA();
    if (millis() >= nextHoldLogAt) {
      nextHoldLogAt = millis() + kHoldLogGapMs;
      Serial.printf("hold: uid=%s is the card just read - lift it before the next tap\n", uid.c_str());
    }
    return false;
  }

  Serial.printf("card: uid=%s len=%u detected and selected\n", uid.c_str(), (unsigned)reader.uid.size);
  return true;
}

/** The state that outlives its own tap: a refused credential keeps the reader out of the game for a minute. */
void signalAuthBackoff() {
  if (millis() < nextAuthChirpAt) return;

  nextAuthChirpAt = millis() + kAuthChirpPeriodMs;
  Serial.printf("blocked: credential refused - not reading cards for %lus\n",
                (unsigned long)(kAuthBackoffMs / 1000));
  flashLamp(Outcome::Blocked);
}

/** The end of that minute has to be as visible as its start, or the next tap looks like the same silence. */
void clearAuthBackoff() {
  if (authBlockedUntil == 0) return;

  authBlockedUntil = 0;
  Serial.println(F("ready: credential backoff ended, cards accepted again"));
  flashLamp(Outcome::Rearmed);
}
#endif

void indicate(const TapResult &result, const String &uid) {
  const Outcome outcome = classify(result);

  if (outcome == Outcome::Transport) {
    Serial.printf("NOT RECORDED uid=%s http=%d %s\n", uid.c_str(), result.status,
                  result.message.c_str());
    flashLamp(outcome);
    beep(260, 3, 120);
#ifdef READER_RELIABILITY
    Serial.println(F("ready: listening for the next card"));
#endif
    return;
  }

  if (outcome == Outcome::Accepted) {
    Serial.printf("ok uid=%s IN/OUT=%s %s\n", uid.c_str(), result.directionLabel.c_str(),
                  result.message.c_str());
    flashLamp(outcome);
    beep(90, 1, 0);
#ifdef READER_RELIABILITY
    Serial.println(F("recorded: gate kept this tap, listening for the next card"));
#endif
    return;
  }

  if (outcome == Outcome::Duplicate) {
    // The tap was answered and thrown away, which is neither a success to celebrate nor a refusal to
    // worry about. With three lamps it wears amber; with one it wears the shortest flash there is.
    Serial.printf("duplicate uid=%s %s\n", uid.c_str(), result.message.c_str());
    flashLamp(outcome);
    beep(60, 1, 0);
#ifdef READER_RELIABILITY
    Serial.println(F("ready: no row written, listening for the next card"));
#endif
    return;
  }

  Serial.printf("rejected uid=%s %s\n", uid.c_str(), result.message.c_str());
  flashLamp(outcome);
  beep(140, 3, 90);
#ifdef READER_RELIABILITY
  Serial.println(outcome == Outcome::Credential
                     ? F("ready: reading resumes after the minute, see blocked:")
                     : F("ready: refusal recorded, listening for the next card"));
#endif
}

}  // namespace

void setup() {
  pinMode(PIN_LED_GREEN, OUTPUT);
  pinMode(PIN_LED_AMBER, OUTPUT);
  pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);

  Serial.begin(115200);
  lamp(PIN_LED_AMBER, 200, 2);

  WiFi.mode(WIFI_STA);
  WiFi.onEvent(onWifiEvent);
  ensureWifi();

  SPI.begin();
  reader.PCD_Init();

#ifdef READER_SPI_DIAG
  reportReaderHealth();
#endif

  lamp(PIN_LED_GREEN, 300, 1);

#ifdef READER_RELIABILITY
  Serial.println(F("gate: reliability build - removal-gated reads, full serial trace"));
#endif

#ifdef READER_SINGLE_LAMP
  // The green flash above is invisible on a gate fitted with one bulb, so this one says the reader is armed.
  Serial.println(F("lamps: single red - every state is a blink count, see flashLamp"));
  lamp(PIN_LED_RED, 600, 1);
#endif
}

void loop() {
  ensureWifi();

#ifdef READER_RELIABILITY
  clearAuthBackoff();

  if (millis() < authBlockedUntil) {
    signalAuthBackoff();
    return;
  }

  if (!awaitCard()) {
    delay(kPollGapMs);
    return;
  }
#else
  if (millis() < authBlockedUntil) {
    lamp(PIN_LED_AMBER, 900, 1);
    return;
  }

  if (!reader.PICC_IsNewCardPresent() || !reader.PICC_ReadCardSerial()) return;
#endif

  const String uid = uidToHex(reader.uid.uidByte, reader.uid.size);
  // Halt, so a card left resting on the reader is not re-read on every pass of the loop. The server
  // would answer those taps `duplicate` and write nothing, but 120 taps a minute is the door's whole
  // budget, and a reader that spends it on one forgotten card cannot report the next student.
  reader.PICC_HaltA();

#ifdef READER_RELIABILITY
  lastUid = uid;
  lastScanAt = millis();
#endif

  indicate(postTap(uid), uid);

  // The blind minute-and-a-fifth the tap used to end with is the window that lost legitimate taps. The
  // halt above, not the clock, is what keeps a parked card from being reported twice.
#ifdef READER_RELIABILITY
  delay(kPollGapMs);
#else
  delay(kTapCooldownMs);
#endif
}
