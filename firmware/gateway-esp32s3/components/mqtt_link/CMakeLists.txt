# mqtt_link: MQTT 5 over mutual TLS (esp-mqtt), LWT, backoff + jitter, pre-send checks.
idf_component_register(
    SRCS "mqtt_link.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_common
    PRIV_REQUIRES mqtt esp_timer esp_hw_support ab_core router
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wformat=2)
