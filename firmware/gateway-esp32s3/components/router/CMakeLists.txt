# router: command routing + BLE frame <-> MQTT JSON translation. Pure C11 (host-tested).
idf_component_register(
    SRCS "router.c"
    INCLUDE_DIRS "include"
    REQUIRES ab_core
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wconversion -Wshadow -Wformat=2)
