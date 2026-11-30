/*
 * tk_platform.h - ESP-IDF side of timekeeping: boot ID counter (NVS) and SNTP.
 */
#ifndef TK_PLATFORM_H
#define TK_PLATFORM_H

#include "esp_err.h"
#include "tk.h"

#ifdef __cplusplus
extern "C" {
#endif

/** Called on every SNTP sync with the monotonic and UTC times (ms). Must not block. */
typedef void (*tk_sync_cb_t)(int64_t mono_ms, int64_t utc_ms);

/** Monotonic milliseconds since boot. */
int64_t tk_mono_ms(void);

/** Increments and persists the boot ID, then initializes `tk`. NVS must be up. */
esp_err_t tk_platform_init(tk_t *tk);

/** Starts SNTP (CONFIG_AB_SNTP_SERVER). Call once after the network stack is initialized. */
esp_err_t tk_sntp_start(tk_sync_cb_t cb);

#ifdef __cplusplus
}
#endif

#endif /* TK_PLATFORM_H */
