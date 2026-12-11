/**
 * Copy this file to `config.h` in the same folder and fill it in. `config.h` is gitignored: the two
 * secrets below are what let a reader write to the entry ledger, and a firmware config that lands in
 * git history is a credential that has to be rotated twice - once for the repo, once for the school.
 *
 * Nothing here is read at runtime. Flashing writes it into the binary, so re-flashing is how a leaked
 * key is replaced - and `npm run db:provision-device -w @rh-sti/backend` run again for the same device
 * name is how the old one is stopped on its next tap.
 */

#pragma once

#define WIFI_SSID "<wifi ssid>"
#define WIFI_PASS "<wifi passphrase>"

/** The machine running the backend, reachable from the reader's network. */
#define API_BASE "http://<host>:4000/api/v1"

/** Both printed once by `npm run db:provision-device -w @rh-sti/backend`. */
#define DEVICE_ID "00000000-0000-4000-8000-000000000000"
#define DEVICE_KEY "the key the command printed"

/** MFRC522, SPI2/VSPI on an ESP32-WROOM-32 devkit. The module is 3.3 V only - never wire it to 5V. */
#define PIN_MFRC522_RST 22
#define PIN_MFRC522_SDA 5

/** Three indicators and a buzzer, because with no door to open the tap's only feedback is this light. */
#define PIN_LED_GREEN 26
#define PIN_LED_AMBER 27
#define PIN_LED_RED 25
#define PIN_BUZZER 33
