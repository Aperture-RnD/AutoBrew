/*
 * tk_core.c - monotonic/UTC conversion (see tk.h). Pure C, host-tested.
 */
#include "tk.h"

#include <string.h>

void tk_init(tk_t *tk, uint32_t boot_id)
{
    memset(tk, 0, sizeof *tk);
    tk->boot_id = boot_id;
}

bool tk_on_sync(tk_t *tk, int64_t mono_ms, int64_t utc_ms)
{
    if (mono_ms < 0 || utc_ms < TK_MIN_EPOCH_MS || utc_ms > TK_MAX_EPOCH_MS) {
        return false; /* a server claiming 1970 or 2200 is not a sync */
    }
    tk->offset_ms = utc_ms - mono_ms;
    tk->synced = true;
    return true;
}

bool tk_now(const tk_t *tk, int64_t mono_ms, int64_t *utc_ms)
{
    return tk_to_utc(tk, false, mono_ms, tk->boot_id, utc_ms);
}

bool tk_to_utc(const tk_t *tk, bool is_utc, int64_t stamp_ms, uint32_t stamp_boot_id, int64_t *utc_ms)
{
    int64_t v;
    if (is_utc) {
        v = stamp_ms;
    } else {
        if (!tk->synced || stamp_boot_id != tk->boot_id || stamp_ms < 0) {
            return false;
        }
        v = stamp_ms + tk->offset_ms;
    }
    if (v < TK_MIN_EPOCH_MS || v > TK_MAX_EPOCH_MS) {
        return false;
    }
    *utc_ms = v;
    return true;
}
