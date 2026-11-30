# AutoBrew nRF52840 sensor node (nRF Connect SDK / Zephyr).
cmake_minimum_required(VERSION 3.20.0)

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(autobrew_node LANGUAGES C)

# Shared on-air codec (header-only) and the host-tested core.
target_include_directories(app PRIVATE
  ${CMAKE_CURRENT_SOURCE_DIR}/../protocol
  ${CMAKE_CURRENT_SOURCE_DIR}/src/core
  ${CMAKE_CURRENT_SOURCE_DIR}/src
)

target_sources(app PRIVATE
  src/core/ab_ctrl.c
  src/core/ab_cmd_proc.c
  src/core/ab_util.c
  src/main.c
  src/ble.c
  src/sensors.c
  src/indicators.c
  src/storage.c
)
target_sources_ifdef(CONFIG_AUTOBREW_SHELL app PRIVATE src/shell_cmds.c)
target_sources_ifdef(CONFIG_AUTOBREW_UF2_TOUCH_RESET app PRIVATE src/uf2_touch.c)

# Stricter than the Zephyr defaults for our own code (CERT C: INT31-C, EXP33-C...).
target_compile_options(app PRIVATE -Wall -Wextra -Wshadow -Wno-unused-parameter)
