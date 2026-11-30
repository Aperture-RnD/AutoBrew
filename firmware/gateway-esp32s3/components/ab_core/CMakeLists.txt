# ab_core: pure C11 helpers shared by the gateway components (JSON, topics/IDs, backoff,
# CRC, UUID) plus the shared BLE protocol header from firmware/protocol (read-only contract).
# No ESP-IDF dependencies, so the same sources build in the host unit tests (test/host).
idf_component_register(
    SRCS "ab_json.c" "ab_topic.c" "ab_util.c"
    INCLUDE_DIRS "include" "../../../protocol"
)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wall -Wextra -Werror -Wconversion -Wshadow -Wformat=2)
