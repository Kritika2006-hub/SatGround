/**
 * traffic_node.ino
 * ─────────────────────────────────────────────────────────────────────────────
 * TrafficSense Live GPS Tracking Edge Node — Arduino Uno
 * Hardware: NEO-6M GPS Module (with Antenna)
 *
 * Libraries required (install via Arduino IDE → Library Manager):
 *   1. TinyGPS++ by Mikal Hart → NMEA GPS parsing
 *
 * ─── WIRING SCHEMATIC ────────────────────────────────────────────────────────
 *  NEO-6M GPS Module:
 *    VCC  → Arduino 3.3V  (⚠️ NEO-6M requires 3.3V power, though some breakout
 *                           boards have a 5V level shifter. Use 3.3V for safety)
 *    GND  → Arduino GND
 *    TX   → Arduino Pin 4 (SoftwareSerial RX — Arduino receives from GPS TX)
 *    RX   → Arduino Pin 3 (SoftwareSerial TX — Arduino transmits to GPS RX)
 *
 * ─── OUTPUT FORMAT ───────────────────────────────────────────────────────────
 *  Streams JSON every 5 seconds via Hardware Serial (9600 baud):
 *  {"nodeId":"NODE-001","lat":28.613902,"lng":77.209015,"speed":32.50,
 *   "hdop":1.2,"sats":6,"gpsFixed":true,"ts":1452}
 * ─────────────────────────────────────────────────────────────────────────────
 */

#include <TinyGPSPlus.h>
#include <SoftwareSerial.h>

// ─── Pin Definitions ─────────────────────────────────────────────────────────
#define GPS_RX_PIN    4    // Pin 4 connects to GPS TX
#define GPS_TX_PIN    3    // Pin 3 connects to GPS RX
#define GPS_BAUD      9600
#define SERIAL_BAUD   9600

// ─── Node Configuration ───────────────────────────────────────────────────────
const char* NODE_ID = "NODE-001";
const unsigned long TRANSMIT_INTERVAL = 5000; // Transmit payload every 5 seconds

// ─── Objects ──────────────────────────────────────────────────────────────────
TinyGPSPlus gps;
SoftwareSerial gpsSerial(GPS_RX_PIN, GPS_TX_PIN);

// ─── State Variables ──────────────────────────────────────────────────────────
unsigned long lastTransmit = 0;
bool gpsFixed = false;

// ─────────────────────────────────────────────────────────────────────────────
void setup() {
  Serial.begin(SERIAL_BAUD);   // USB Hardware Serial to PC/Server
  gpsSerial.begin(GPS_BAUD);   // Software Serial connection to GPS module

  Serial.println(F("# TrafficSense GPS Tracking Node Starting..."));
  Serial.print(F("# Node ID: "));
  Serial.println(NODE_ID);
  Serial.println(F("# Awaiting satellite lock... (Go outdoors for best results)"));
}

// ─────────────────────────────────────────────────────────────────────────────
void loop() {
  // Feed GPS NMEA sentences into TinyGPS++ parser
  while (gpsSerial.available() > 0) {
    char c = gpsSerial.read();
    gps.encode(c);
  }

  // Determine if we have a valid, recent GPS location fix
  if (gps.location.isValid() && gps.location.age() < 2000) {
    gpsFixed = true;
  } else {
    gpsFixed = false;
  }

  // Periodic transmission loop
  unsigned long now = millis();
  if (now - lastTransmit >= TRANSMIT_INTERVAL) {
    lastTransmit = now;
    sendPayload();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
void sendPayload() {
  // Extract coordinate metrics
  double lat   = gpsFixed ? gps.location.lat()            : 0.0;
  double lng   = gpsFixed ? gps.location.lng()            : 0.0;
  double speed = gpsFixed ? gps.speed.kmph()              : 0.0;
  double hdop  = gps.hdop.isValid()      ? gps.hdop.hdop()           : 99.9;
  int    sats  = gps.satellites.isValid() ? gps.satellites.value()   : 0;
  unsigned long ts = millis() / 1000; // Seconds since boot

  // ── Print JSON Payload to Serial ──
  Serial.print(F("{"));
  Serial.print(F("\"nodeId\":\""));  Serial.print(NODE_ID);         Serial.print(F("\","));
  Serial.print(F("\"lat\":"));       Serial.print(lat, 6);          Serial.print(F(","));
  Serial.print(F("\"lng\":"));       Serial.print(lng, 6);          Serial.print(F(","));
  Serial.print(F("\"speed\":"));     Serial.print(speed, 2);        Serial.print(F(","));
  Serial.print(F("\"hdop\":"));      Serial.print(hdop, 1);         Serial.print(F(","));
  Serial.print(F("\"sats\":"));      Serial.print(sats);            Serial.print(F(","));
  Serial.print(F("\"gpsFixed\":")); Serial.print(gpsFixed ? "true" : "false"); Serial.print(F(","));
  Serial.print(F("\"ts\":"));        Serial.print(ts);
  Serial.println(F("}"));

  // Console Warning Helper
  if (!gpsFixed) {
    Serial.print(F("# [WAIT] Searching for satellites... Chars processed: "));
    Serial.println(gps.charsProcessed());
  }
}
