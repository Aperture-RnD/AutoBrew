# offline_store: flash ring buffer core (ostore.c) + backfill planner (backfill.c), both pure C
# and host-tested, plus the ESP-IDF partition/NVS backend (ostore_flash.c).
idf_component_register(
    SRCS "ostore.c" "backfill.c" "ostore_flash.c"
    INCLUDE_DIRS "include"
    REQUIRES ab_core router timekeeping
    PRIV_REQUIRES esp_partition nvs_flash
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wformat=2)
