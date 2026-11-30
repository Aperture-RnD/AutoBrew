# timekeeping: pure monotonic/UTC core (tk_core.c, host-tested) + SNTP/NVS glue (tk_sntp.c).
idf_component_register(
    SRCS "tk_core.c" "tk_sntp.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES esp_netif esp_timer nvs_flash lwip
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wformat=2)
