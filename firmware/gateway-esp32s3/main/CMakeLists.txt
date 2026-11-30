idf_component_register(
    SRCS "app_main.c" "gw_config.c" "gw_app.c"
    INCLUDE_DIRS "."
    PRIV_REQUIRES nvs_flash esp_partition esp_timer esp_system app_update esp_app_format esp_hw_support
                  ab_core router mqtt_link ble_central offline_store timekeeping provisioning
)
# Project code is held to a stricter bar than IDF's default -Werror set (CLAUDE.md §6).
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wformat=2)
