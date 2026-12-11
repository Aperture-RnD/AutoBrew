/*
 * AutoBrew breadboard bring-up test (Arduino, Adafruit nRF52 core), by Daniel Hoffmeister.
 *
 * Purpose: prove the wiring of one node before flashing the real firmware. It reads the
 * DS18B20 brew probe (1-Wire) and the SHT30 (I2C) once a second, prints both over USB
 * serial at 115200 baud, and lights each sensor's LED while that sensor returns a
 * plausible reading. It has no BLE link, no alert rules and no cloud connection.
 *
 * The node's real firmware is the Zephyr application in firmware/node-nrf52840 (src/).
 * Its pin assignments in boards/promicro_nrf52840_nrf52840_uf2.overlay were taken from
 * this sketch, which found the board's pins by testing because no reliable pinout was
 * available for our Pro Micro clone.
 *
 * Libraries (Arduino Library Manager): Adafruit TinyUSB, OneWire, DallasTemperature,
 * Adafruit SHT31. Board package: Adafruit nRF52 (Bluefruit).
 *
 * Arduino pin numbers below are this board package's numbering, not nRF pin names; the
 * mapping is in the "Notes" comment.
 */
#include <Adafruit_TinyUSB.h>
#include <Wire.h>
#include <bluefruit.h>

#include <OneWire.h>
#include <DallasTemperature.h>
#include <Adafruit_SHT31.h>

#define ONE_WIRE_BUS 1 //

/*Notes
P0.06 = 11 = SDA = Data(SHT30 white)
P0.08 = 12 = SCL = Clock(SHT30 yellow)
P0.24 = 1 = Thermocouple One_Wire
P1.15 = 3  = Blue LED(SHT30)
P0.02 = 18  = Red LED(Thermocouple)

Troubles:
- During testing, if a serial address for an object is not created. ex)sht30.begin(0x44) arduino
COM ports fail and need to be reset by shorting RST pin twice. Otherwise will never connect.
- Previous unknown issue with COM port connection originally. Only worked when RST was connected to 3V3 and
no connections otherwise
- Could not find accurate pinouts for board. Had to manually brute force testing to identify correct digital pin numbers.
- nan(temperature) fails for some reason, but having a temperature range works????
*/

OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature sensors(&oneWire);
Adafruit_SHT31 sht30 = Adafruit_SHT31();
const uint8_t LED_PIN = 18;

/** Starts serial, the 1-Wire probe and the SHT30 (I2C on the pins found by testing). */
void setup() {
  Serial.begin(115200);
  sensors.begin();
  Wire.setPins(11, 12);   // SDA, SCL
  Wire.begin();

  if (!sht30.begin(0x44)) {
    Serial.println("SHT30 not found!");
  }
  else {
    Serial.println("SHT30 found!");
  }

  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
}

/**
 * Once a second: read both sensors, print them, and light each sensor's LED while its
 * reading is inside the sensor's physical range. A range check is used because a failed
 * read is not reliably reported as NaN (see Troubles above).
 */
void loop() {
  //Thermocouple Output
  sensors.requestTemperatures();
  Serial.print("Thermocouple Temperature: ");
  Serial.print(sensors.getTempCByIndex(0));
  Serial.println(" C");

  //SHT30 Output and LED
  float temperature = sht30.readTemperature();
  float humidity = sht30.readHumidity();
  float thermoTemp = sensors.getTempCByIndex(0);
  const int SHT_LED_PIN = 3;
  const int THERMO_LED_PIN = 18;

    // SHT30 LED
    if (temperature > -40 && temperature < 125 &&
    humidity >= 0 && humidity <= 100) {
    digitalWrite(SHT_LED_PIN, HIGH);
      }
    else {
    digitalWrite(SHT_LED_PIN, LOW);
    }

    // Thermocouple / DS18B20 LED
    if (thermoTemp > -55 && thermoTemp < 125) {
      digitalWrite(THERMO_LED_PIN, HIGH);
    }
    else {
     digitalWrite(THERMO_LED_PIN, LOW);
    }

  Serial.print("SHT30 Temperature: ");
  Serial.print(temperature);
  Serial.print(" C   ");

  Serial.print("SHT30 Humidity: ");
  Serial.print(humidity);
  Serial.println(" %");
  delay(1000);
 }
