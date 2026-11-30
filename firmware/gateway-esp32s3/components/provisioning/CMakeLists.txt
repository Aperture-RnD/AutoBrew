# provisioning: Wi-Fi over BLE (wifi_provisioning, security2/SRP6a) + STA backoff reconnects.
idf_component_register(
    SRCS "provisioning.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_common
    PRIV_REQUIRES wifi_provisioning esp_wifi esp_netif esp_event esp_timer esp_hw_support esp_driver_gpio ab_core
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wformat=2)
