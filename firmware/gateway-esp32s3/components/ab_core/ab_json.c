/*
 * ab_json.c - strict bounded JSON reader/writer (see ab_json.h for the rules and rationale).
 * Pure C11: no allocation, no OS dependencies, so it runs in host unit tests unchanged.
 */
#include "ab_json.h"

#include <string.h>

/* ------------------------------------------------------------------------------------ */
/* Reader                                                                               */
/* ------------------------------------------------------------------------------------ */

/** Parser state. `n` tokens of `toks[0..max)` are in use. */
typedef struct {
    const char *js;
    size_t len;
    size_t pos;
    aj_tok_t *toks;
    size_t max;
    size_t n;
} aj_parser_t;

static bool parse_value(aj_parser_t *p, unsigned depth);

/** Skips JSON insignificant whitespace. */
static void skip_ws(aj_parser_t *p)
{
    while (p->pos < p->len) {
        const char c = p->js[p->pos];
        if (c != ' ' && c != '\t' && c != '\n' && c != '\r') {
            break;
        }
        p->pos++;
    }
}

/** Allocates the next token from the caller's array; -1 when the array is exhausted. */
static int new_tok(aj_parser_t *p, aj_type_t type, size_t start)
{
    if (p->n >= p->max) {
        return -1;
    }
    aj_tok_t *t = &p->toks[p->n];
    t->type = (uint8_t)type;
    t->start = (uint16_t)start;
    t->end = (uint16_t)start;
    t->size = 0u;
    t->next = 0u;
    return (int)p->n++;
}

static bool is_hex(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

/**
 * Parses a string starting at the opening quote. Keys may not contain escapes (our schemas
 * only have plain ASCII keys, and raw comparison must be exact).
 */
static bool parse_string(aj_parser_t *p, bool is_key)
{
    p->pos++; /* opening quote */
    const int idx = new_tok(p, AJ_STR, p->pos);
    if (idx < 0) {
        return false;
    }
    while (p->pos < p->len) {
        const unsigned char c = (unsigned char)p->js[p->pos];
        if (c == '"') {
            p->toks[idx].end = (uint16_t)p->pos;
            p->toks[idx].next = (uint16_t)p->n;
            p->pos++;
            return true;
        }
        if (c < 0x20u || c >= 0x80u) {
            return false; /* control or non-ASCII byte: never valid in an AutoBrew command */
        }
        if (c == '\\') {
            if (is_key || p->pos + 1u >= p->len) {
                return false;
            }
            const char e = p->js[p->pos + 1u];
            if (e == 'u') {
                if (p->pos + 5u >= p->len) {
                    return false;
                }
                for (size_t i = 2u; i < 6u; i++) {
                    if (!is_hex(p->js[p->pos + i])) {
                        return false;
                    }
                }
                p->pos += 6u;
                continue;
            }
            if (strchr("\"\\/bfnrt", e) == NULL || e == '\0') {
                return false;
            }
            p->pos += 2u;
            continue;
        }
        p->pos++;
    }
    return false; /* unterminated */
}

/** Parses a number per the JSON grammar: -?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)? */
static bool parse_number(aj_parser_t *p)
{
    const size_t start = p->pos;
    const char *s = p->js;
    size_t i = p->pos;
    if (i < p->len && s[i] == '-') {
        i++;
    }
    if (i >= p->len) {
        return false;
    }
    if (s[i] == '0') {
        i++;
    } else if (s[i] >= '1' && s[i] <= '9') {
        while (i < p->len && s[i] >= '0' && s[i] <= '9') {
            i++;
        }
    } else {
        return false;
    }
    if (i < p->len && s[i] == '.') {
        i++;
        const size_t f = i;
        while (i < p->len && s[i] >= '0' && s[i] <= '9') {
            i++;
        }
        if (i == f) {
            return false;
        }
    }
    if (i < p->len && (s[i] == 'e' || s[i] == 'E')) {
        i++;
        if (i < p->len && (s[i] == '+' || s[i] == '-')) {
            i++;
        }
        const size_t e = i;
        while (i < p->len && s[i] >= '0' && s[i] <= '9') {
            i++;
        }
        if (i == e) {
            return false;
        }
    }
    const int idx = new_tok(p, AJ_NUM, start);
    if (idx < 0) {
        return false;
    }
    p->toks[idx].end = (uint16_t)i;
    p->toks[idx].next = (uint16_t)p->n;
    p->pos = i;
    return true;
}

/** Parses `true`, `false` or `null`. */
static bool parse_literal(aj_parser_t *p, const char *lit, aj_type_t type)
{
    const size_t n = strlen(lit);
    if (p->len - p->pos < n || memcmp(p->js + p->pos, lit, n) != 0) {
        return false;
    }
    const int idx = new_tok(p, type, p->pos);
    if (idx < 0) {
        return false;
    }
    p->pos += n;
    p->toks[idx].end = (uint16_t)p->pos;
    p->toks[idx].next = (uint16_t)p->n;
    return true;
}

/** True if two string tokens have identical raw bytes. */
static bool tok_raw_eq(const char *js, const aj_tok_t *a, const aj_tok_t *b)
{
    const size_t la = (size_t)(a->end - a->start);
    const size_t lb = (size_t)(b->end - b->start);
    return la == lb && memcmp(js + a->start, js + b->start, la) == 0;
}

/** Parses an object; rejects duplicate keys (a classic schema-bypass trick). */
static bool parse_object(aj_parser_t *p, unsigned depth)
{
    const int obj = new_tok(p, AJ_OBJ, p->pos);
    if (obj < 0) {
        return false;
    }
    p->pos++; /* '{' */
    skip_ws(p);
    if (p->pos < p->len && p->js[p->pos] == '}') {
        p->pos++;
        p->toks[obj].end = (uint16_t)p->pos;
        p->toks[obj].next = (uint16_t)p->n;
        return true;
    }
    for (;;) {
        skip_ws(p);
        if (p->pos >= p->len || p->js[p->pos] != '"') {
            return false;
        }
        const size_t key_idx = p->n;
        if (!parse_string(p, true)) {
            return false;
        }
        /* Duplicate-key check against the keys already parsed in this object. */
        size_t k = (size_t)obj + 1u;
        while (k < key_idx) {
            if (tok_raw_eq(p->js, &p->toks[k], &p->toks[key_idx])) {
                return false;
            }
            k = p->toks[k + 1u].next; /* skip the key's value subtree */
        }
        skip_ws(p);
        if (p->pos >= p->len || p->js[p->pos] != ':') {
            return false;
        }
        p->pos++;
        skip_ws(p);
        if (!parse_value(p, depth)) {
            return false;
        }
        p->toks[obj].size++;
        skip_ws(p);
        if (p->pos >= p->len) {
            return false;
        }
        if (p->js[p->pos] == ',') {
            p->pos++;
            continue;
        }
        if (p->js[p->pos] == '}') {
            p->pos++;
            p->toks[obj].end = (uint16_t)p->pos;
            p->toks[obj].next = (uint16_t)p->n;
            return true;
        }
        return false;
    }
}

/** Parses an array. */
static bool parse_array(aj_parser_t *p, unsigned depth)
{
    const int arr = new_tok(p, AJ_ARR, p->pos);
    if (arr < 0) {
        return false;
    }
    p->pos++; /* '[' */
    skip_ws(p);
    if (p->pos < p->len && p->js[p->pos] == ']') {
        p->pos++;
        p->toks[arr].end = (uint16_t)p->pos;
        p->toks[arr].next = (uint16_t)p->n;
        return true;
    }
    for (;;) {
        skip_ws(p);
        if (!parse_value(p, depth)) {
            return false;
        }
        p->toks[arr].size++;
        skip_ws(p);
        if (p->pos >= p->len) {
            return false;
        }
        if (p->js[p->pos] == ',') {
            p->pos++;
            continue;
        }
        if (p->js[p->pos] == ']') {
            p->pos++;
            p->toks[arr].end = (uint16_t)p->pos;
            p->toks[arr].next = (uint16_t)p->n;
            return true;
        }
        return false;
    }
}

/** Parses any value. Recursion depth is bounded by AJ_MAX_DEPTH. */
static bool parse_value(aj_parser_t *p, unsigned depth)
{
    if (p->pos >= p->len) {
        return false;
    }
    switch (p->js[p->pos]) {
    case '{':
        return depth < AJ_MAX_DEPTH && parse_object(p, depth + 1u);
    case '[':
        return depth < AJ_MAX_DEPTH && parse_array(p, depth + 1u);
    case '"':
        return parse_string(p, false);
    case 't':
        return parse_literal(p, "true", AJ_TRUE);
    case 'f':
        return parse_literal(p, "false", AJ_FALSE);
    case 'n':
        return parse_literal(p, "null", AJ_NULL);
    default:
        return parse_number(p);
    }
}

int aj_parse(const char *js, size_t len, aj_tok_t *toks, size_t max_toks)
{
    if (js == NULL || toks == NULL || max_toks == 0u || len == 0u || len > AJ_MAX_DOC_LEN) {
        return -1;
    }
    aj_parser_t p = { js, len, 0u, toks, max_toks, 0u };
    skip_ws(&p);
    if (p.pos >= len || js[p.pos] != '{') {
        return -1; /* every AutoBrew message is an object */
    }
    if (!parse_value(&p, 0u)) {
        return -1;
    }
    skip_ws(&p);
    if (p.pos != len) {
        return -1; /* trailing bytes */
    }
    return (int)p.n;
}

bool aj_str_eq(const char *js, const aj_tok_t *t, const char *lit)
{
    if (t->type != AJ_STR) {
        return false;
    }
    const size_t n = strlen(lit);
    return (size_t)(t->end - t->start) == n && memcmp(js + t->start, lit, n) == 0;
}

int aj_obj_get(const char *js, const aj_tok_t *toks, int obj, const char *key)
{
    if (obj < 0 || toks[obj].type != AJ_OBJ) {
        return -1;
    }
    int k = obj + 1;
    for (uint16_t i = 0; i < toks[obj].size; i++) {
        if (aj_str_eq(js, &toks[k], key)) {
            return k + 1;
        }
        k = (int)toks[k + 1].next;
    }
    return -1;
}

bool aj_obj_keys_allowed(const char *js, const aj_tok_t *toks, int obj, const char *const *allowed)
{
    if (obj < 0 || toks[obj].type != AJ_OBJ) {
        return false;
    }
    int k = obj + 1;
    for (uint16_t i = 0; i < toks[obj].size; i++) {
        bool ok = false;
        for (const char *const *a = allowed; *a != NULL; a++) {
            if (aj_str_eq(js, &toks[k], *a)) {
                ok = true;
                break;
            }
        }
        if (!ok) {
            return false;
        }
        k = (int)toks[k + 1].next;
    }
    return true;
}

bool aj_get_i64(const char *js, const aj_tok_t *t, int64_t min, int64_t max, int64_t *out)
{
    if (t->type != AJ_NUM) {
        return false;
    }
    size_t i = t->start;
    bool neg = false;
    if (js[i] == '-') {
        neg = true;
        i++;
    }
    const size_t digits = (size_t)t->end - i;
    /* <= 18 digits always fits in int64 without overflow checks per step. */
    if (digits == 0u || digits > 18u) {
        return false;
    }
    int64_t v = 0;
    for (; i < t->end; i++) {
        const char c = js[i];
        if (c < '0' || c > '9') {
            return false; /* fraction or exponent: not an integer */
        }
        v = v * 10 + (int64_t)(c - '0');
    }
    if (neg) {
        v = -v;
    }
    if (v < min || v > max) {
        return false;
    }
    *out = v;
    return true;
}

bool aj_get_e4(const char *js, const aj_tok_t *t, int64_t abs_max_e4, int32_t *out_e4)
{
    if (t->type != AJ_NUM) {
        return false;
    }
    size_t i = t->start;
    bool neg = false;
    if (js[i] == '-') {
        neg = true;
        i++;
    }
    int64_t ip = 0;
    size_t idigits = 0u;
    while (i < t->end && js[i] >= '0' && js[i] <= '9') {
        if (++idigits > 10u) {
            return false;
        }
        ip = ip * 10 + (int64_t)(js[i] - '0');
        i++;
    }
    if (idigits == 0u) {
        return false;
    }
    int64_t frac = 0;
    if (i < t->end && js[i] == '.') {
        i++;
        size_t fdigits = 0u;
        while (i < t->end && js[i] >= '0' && js[i] <= '9') {
            if (++fdigits > 4u) {
                return false; /* > 4 decimals cannot be represented at 0.0001 resolution */
            }
            frac = frac * 10 + (int64_t)(js[i] - '0');
            i++;
        }
        for (; fdigits < 4u; fdigits++) {
            frac *= 10;
        }
    }
    if (i != t->end) {
        return false; /* exponent or junk */
    }
    int64_t v = ip * 10000 + frac;
    if (neg) {
        v = -v;
    }
    if (v > abs_max_e4 || v < -abs_max_e4) {
        return false;
    }
    *out_e4 = (int32_t)v;
    return true;
}

bool aj_get_bool(const aj_tok_t *t, bool *out)
{
    if (t->type == AJ_TRUE) {
        *out = true;
        return true;
    }
    if (t->type == AJ_FALSE) {
        *out = false;
        return true;
    }
    return false;
}

bool aj_get_str(const char *js, const aj_tok_t *t, char *buf, size_t cap)
{
    if (t->type != AJ_STR || cap == 0u) {
        return false;
    }
    const size_t n = (size_t)(t->end - t->start);
    if (n >= cap || memchr(js + t->start, '\\', n) != NULL) {
        return false;
    }
    memcpy(buf, js + t->start, n);
    buf[n] = '\0';
    return true;
}

/* ------------------------------------------------------------------------------------ */
/* Writer                                                                               */
/* ------------------------------------------------------------------------------------ */

/** Appends raw bytes; sets the sticky error on overflow (always keeps room for the NUL). */
static void ajw_raw(ajw_t *w, const char *s, size_t n)
{
    if (w->err) {
        return;
    }
    if (n >= w->cap - w->len) {
        w->err = true;
        return;
    }
    memcpy(w->buf + w->len, s, n);
    w->len += n;
}

static void ajw_ch(ajw_t *w, char c)
{
    ajw_raw(w, &c, 1u);
}

/** Emits the separating comma before a value (unless it directly follows a key). */
static void ajw_pre_value(ajw_t *w)
{
    if (w->after_key) {
        w->after_key = false;
        return;
    }
    if (w->need_comma[w->depth]) {
        ajw_ch(w, ',');
    }
    w->need_comma[w->depth] = true;
}

void ajw_init(ajw_t *w, char *buf, size_t cap)
{
    memset(w, 0, sizeof *w);
    w->buf = buf;
    w->cap = cap;
    w->err = (buf == NULL || cap == 0u);
}

static void ajw_open(ajw_t *w, char c)
{
    ajw_pre_value(w);
    if (w->depth + 1u >= AJW_MAX_DEPTH) {
        w->err = true;
        return;
    }
    ajw_ch(w, c);
    w->depth++;
    w->need_comma[w->depth] = false;
}

static void ajw_close(ajw_t *w, char c)
{
    if (w->depth == 0u || w->after_key) {
        w->err = true;
        return;
    }
    w->depth--;
    ajw_ch(w, c);
}

void ajw_obj_begin(ajw_t *w) { ajw_open(w, '{'); }
void ajw_obj_end(ajw_t *w) { ajw_close(w, '}'); }
void ajw_arr_begin(ajw_t *w) { ajw_open(w, '['); }
void ajw_arr_end(ajw_t *w) { ajw_close(w, ']'); }

void ajw_key(ajw_t *w, const char *key)
{
    if (w->after_key || w->depth == 0u) {
        w->err = true;
        return;
    }
    if (w->need_comma[w->depth]) {
        ajw_ch(w, ',');
    }
    w->need_comma[w->depth] = true;
    ajw_ch(w, '"');
    ajw_raw(w, key, strlen(key));
    ajw_raw(w, "\":", 2u);
    w->after_key = true;
}

void ajw_str(ajw_t *w, const char *s)
{
    static const char hex[] = "0123456789abcdef";
    ajw_pre_value(w);
    ajw_ch(w, '"');
    for (const char *c = s; *c != '\0'; c++) {
        const unsigned char u = (unsigned char)*c;
        if (u == '"' || u == '\\') {
            ajw_ch(w, '\\');
            ajw_ch(w, (char)u);
        } else if (u < 0x20u) {
            char esc[6] = { '\\', 'u', '0', '0', hex[(u >> 4) & 0xfu], hex[u & 0xfu] };
            ajw_raw(w, esc, sizeof esc);
        } else {
            ajw_ch(w, (char)u);
        }
    }
    ajw_ch(w, '"');
}

/** Formats an unsigned magnitude in decimal (no allocation, no printf). */
static void ajw_u64_digits(ajw_t *w, uint64_t v)
{
    char tmp[20];
    size_t n = 0u;
    do {
        tmp[n++] = (char)('0' + (char)(v % 10u));
        v /= 10u;
    } while (v != 0u && n < sizeof tmp);
    while (n > 0u) {
        ajw_ch(w, tmp[--n]);
    }
}

void ajw_i64(ajw_t *w, int64_t v)
{
    ajw_pre_value(w);
    if (v < 0) {
        ajw_ch(w, '-');
        /* Negate in unsigned arithmetic: well defined even for INT64_MIN (CERT INT32-C). */
        ajw_u64_digits(w, (uint64_t)0 - (uint64_t)v);
    } else {
        ajw_u64_digits(w, (uint64_t)v);
    }
}

void ajw_bool(ajw_t *w, bool v)
{
    ajw_pre_value(w);
    ajw_raw(w, v ? "true" : "false", v ? 4u : 5u);
}

void ajw_null(ajw_t *w)
{
    ajw_pre_value(w);
    ajw_raw(w, "null", 4u);
}

void ajw_e4(ajw_t *w, int32_t v_e4)
{
    ajw_pre_value(w);
    int64_t v = v_e4;
    if (v < 0) {
        ajw_ch(w, '-');
        v = -v;
    }
    const uint64_t ip = (uint64_t)v / 10000u;
    uint64_t frac = (uint64_t)v % 10000u;
    ajw_u64_digits(w, ip);
    if (frac != 0u) {
        char f[4];
        size_t n = 4u;
        for (size_t i = 4u; i > 0u; i--) {
            f[i - 1u] = (char)('0' + (char)(frac % 10u));
            frac /= 10u;
        }
        while (n > 0u && f[n - 1u] == '0') {
            n--; /* trim trailing zeros: 20.1250 -> 20.125 */
        }
        ajw_ch(w, '.');
        ajw_raw(w, f, n);
    }
}

size_t ajw_finish(ajw_t *w)
{
    if (w->err || w->depth != 0u || w->after_key || w->len >= w->cap) {
        if (w->buf != NULL && w->cap > 0u) {
            w->buf[0] = '\0';
        }
        return 0u;
    }
    w->buf[w->len] = '\0';
    return w->len;
}
