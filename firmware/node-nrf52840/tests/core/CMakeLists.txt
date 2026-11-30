# ztest suite for the node core (same source as the host runner tests/host/run.mjs).
cmake_minimum_required(VERSION 3.20.0)
find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(autobrew_node_core_tests LANGUAGES C)

set(APP_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../..)
target_include_directories(app PRIVATE ${APP_DIR}/../protocol ${APP_DIR}/src/core)
target_sources(app PRIVATE
  src/test_core.c
  ${APP_DIR}/src/core/ab_ctrl.c
  ${APP_DIR}/src/core/ab_cmd_proc.c
  ${APP_DIR}/src/core/ab_util.c
)
