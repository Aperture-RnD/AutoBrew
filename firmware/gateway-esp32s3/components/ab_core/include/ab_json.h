/*
 * ab_json.h - strict, bounded, allocation-free JSON reader and writer for the gateway.
 *
 * Why not cJSON: cJSON allocates per node on the heap, which the firmware rules forbid on hot
 * paths (CLAUDE.md §6), and it is lenient (duplicate keys, any depth). Every MQTT message the
 * gateway reads comes from across a trust boundary, so this reader is deliberately strict:
 *  - fixed token array supplied by the caller, bounded nesting depth;
 *  - top level must be an object; trailing garbage rejected;
 *  - strings must be printable ASCII (no control bytes, no bytes >= 0x80): no AutoBrew command
 *    field carries free text, so anything else is hostile or broken;
 *  - object keys must be plain (no escapes) and unique within their object;
 *  - numbers follow the JSON grammar; typed getters narrow them further (integers without
 *    fraction/exponent, fixed-point values with <= 4 decimals).
 * The writer produces compact JSON into a caller buffer and fails closed on overflow.
 */
#ifndef AB_JSON_H
#define AB_JSON_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/** Token types. */
typedef enum {
    AJ_OBJ = 1,
    AJ_ARR,
    AJ_STR,
    AJ_NUM,
    AJ_TRUE,
    AJ_FALSE,
    AJ_NULL,
} aj_type_t;

/**
 * One token. For AJ_STR, [start, end) excludes the quotes. `size` is the number of direct
 * children (object: key/value PAIRS; array: elements). `next` is the index of the first token
 * after this token's whole subtree, so callers can skip values without recursion.
 */
typedef struct {
    uint8_t type;
    uint16_t start;
    uint16_t end;
    uint16_t size;
    uint16_t next;
} aj_tok_t;

/** Maximum nesting depth accepted by aj_parse (objects/arrays). */
#define AJ_MAX_DEPTH 6u
/** Largest document aj_parse accepts (offsets are 16-bit). */
#define AJ_MAX_DOC_LEN 65535u

/**
 * Parses `js[0..len)` into `toks`. Returns the number of tokens (>= 1, token 0 is the root
 * object) or -1 if the document is malformed, too deep, too large or needs more than
 * `max_toks` tokens.
 */
int aj_parse(const char *js, size_t len, aj_tok_t *toks, size_t max_toks);

/** True if string token `t` equals the NUL-terminated literal `lit` byte for byte. */
bool aj_str_eq(const char *js, const aj_tok_t *t, const char *lit);

/** Index of the value for `key` in object token `obj`, or -1 if absent / not an object. */
int aj_obj_get(const char *js, const aj_tok_t *toks, int obj, const char *key);

/**
 * True if every key of object `obj` is in the NULL-terminated `allowed` list
 * (strict schemas: unknown fields are rejected, OWASP API3).
 */
bool aj_obj_keys_allowed(const char *js, const aj_tok_t *toks, int obj, const char *const *allowed);

/** Strict integer (no fraction, no exponent) within [min, max]. */
bool aj_get_i64(const char *js, const aj_tok_t *t, int64_t min, int64_t max, int64_t *out);

/**
 * Fixed-point number with at most 4 decimals, converted to ten-thousandths (ADR-0002 rev. 2)
 * and range-checked against +-`abs_max_e4`. No exponents (the cloud never emits them for
 * values in the catalog ranges).
 */
bool aj_get_e4(const char *js, const aj_tok_t *t, int64_t abs_max_e4, int32_t *out_e4);

/** Boolean token. */
bool aj_get_bool(const aj_tok_t *t, bool *out);

/** Copies a string token (no escapes allowed) into `buf` (NUL-terminated). */
bool aj_get_str(const char *js, const aj_tok_t *t, char *buf, size_t cap);

/* ---------------------------------- writer ----------------------------------------- */

#define AJW_MAX_DEPTH 8u

/** Bounded writer; errors are sticky and make ajw_finish() return 0. */
typedef struct {
    char *buf;
    size_t cap;
    size_t len;
    bool err;
    bool after_key;
    uint8_t depth;
    bool need_comma[AJW_MAX_DEPTH];
} ajw_t;

void ajw_init(ajw_t *w, char *buf, size_t cap);
void ajw_obj_begin(ajw_t *w);
void ajw_obj_end(ajw_t *w);
void ajw_arr_begin(ajw_t *w);
void ajw_arr_end(ajw_t *w);
/** Writes `"key":`. Keys are compile-time literals (never escaped). */
void ajw_key(ajw_t *w, const char *key);
/** Writes a string value, escaping `"`, `\` and control characters. */
void ajw_str(ajw_t *w, const char *s);
void ajw_i64(ajw_t *w, int64_t v);
void ajw_bool(ajw_t *w, bool v);
void ajw_null(ajw_t *w);
/** Writes ten-thousandths as a decimal number with no trailing zeros (201250 -> 20.125). */
void ajw_e4(ajw_t *w, int32_t v_e4);
/** NUL-terminates; returns the length (excluding NUL) or 0 on any error / unbalanced nesting. */
size_t ajw_finish(ajw_t *w);

#ifdef __cplusplus
}
#endif

#endif /* AB_JSON_H */
