# ble_central: NimBLE central (LESC level 4, bond-map identity, 2 nodes + pairing link).
idf_component_register(
    SRCS "ble_central.c"
    INCLUDE_DIRS "include"
    REQUIRES ab_core
    PRIV_REQUIRES bt nvs_flash esp_timer esp_hw_support
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wformat=2)
