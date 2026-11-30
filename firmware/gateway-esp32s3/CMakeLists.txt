# AutoBrew ESP32-S3 gateway (ESP-IDF v5.5). See README.md for build, provisioning and flashing.
cmake_minimum_required(VERSION 3.16)

# Firmware version reported in the gateway status message (SemVer, see shared/ FirmwareVersion).
set(PROJECT_VER "0.1.0")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(autobrew_gateway)
