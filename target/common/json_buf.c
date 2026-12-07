#include "json_buf.h"

#include <ctype.h>
#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void jb_init(json_buf_t *jb, char *storage, size_t cap) {
    jb->data = storage;
    jb->cap = cap;
    jb->len = 0;
    jb->overflow = false;
    if (cap > 0) {
        jb->data[0] = '\0';
    }
}

void jb_reset(json_buf_t *jb) {
    jb->len = 0;
    jb->overflow = false;
    if (jb->cap > 0) {
        jb->data[0] = '\0';
    }
}

void jb_putc(json_buf_t *jb, char c) {
    if (jb->cap == 0 || jb->len + 1 >= jb->cap) {
        jb->overflow = true;
        return;
    }
    jb->data[jb->len++] = c;
    jb->data[jb->len] = '\0';
}

void jb_puts(json_buf_t *jb, const char *s) {
    if (!s) return;
    while (*s) {
        jb_putc(jb, *s++);
    }
}

void jb_printf(json_buf_t *jb, const char *fmt, ...) {
    if (jb->cap == 0 || jb->len + 1 >= jb->cap) {
        jb->overflow = true;
        return;
    }
    va_list ap;
    va_start(ap, fmt);
    size_t avail = jb->cap - jb->len;
    int written = vsnprintf(jb->data + jb->len, avail, fmt, ap);
    va_end(ap);
    if (written < 0) {
        jb->overflow = true;
        return;
    }
    if ((size_t)written >= avail) {
        jb->len = jb->cap - 1;
        jb->data[jb->len] = '\0';
        jb->overflow = true;
    } else {
        jb->len += (size_t)written;
    }
}

void jb_escaped_str(json_buf_t *jb, const char *s) {
    jb_putc(jb, '"');
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; ++p) {
            unsigned char ch = *p;
            switch (ch) {
                case '"':  jb_puts(jb, "\\\""); break;
                case '\\': jb_puts(jb, "\\\\"); break;
                case '\b': jb_puts(jb, "\\b"); break;
                case '\f': jb_puts(jb, "\\f"); break;
                case '\n': jb_puts(jb, "\\n"); break;
                case '\r': jb_puts(jb, "\\r"); break;
                case '\t': jb_puts(jb, "\\t"); break;
                default:
                    if (ch < 0x20) {
                        jb_printf(jb, "\\u%04x", (unsigned)ch);
                    } else {
                        jb_putc(jb, (char)ch);
                    }
                    break;
            }
        }
    }
    jb_putc(jb, '"');
}

void jb_kv_str(json_buf_t *jb, const char *k, const char *v, bool comma) {
    if (comma) jb_putc(jb, ',');
    jb_escaped_str(jb, k);
    jb_putc(jb, ':');
    jb_escaped_str(jb, v ? v : "");
}

void jb_kv_i64(json_buf_t *jb, const char *k, int64_t v, bool comma) {
    if (comma) jb_putc(jb, ',');
    jb_escaped_str(jb, k);
    jb_printf(jb, ":%" PRId64, v);
}

void jb_kv_u64(json_buf_t *jb, const char *k, uint64_t v, bool comma) {
    if (comma) jb_putc(jb, ',');
    jb_escaped_str(jb, k);
    jb_printf(jb, ":%" PRIu64, v);
}

void jb_kv_dbl(json_buf_t *jb, const char *k, double v, bool comma) {
    if (comma) jb_putc(jb, ',');
    jb_escaped_str(jb, k);
    jb_printf(jb, ":%.2f", v);
}

void jb_kv_bool(json_buf_t *jb, const char *k, bool v, bool comma) {
    if (comma) jb_putc(jb, ',');
    jb_escaped_str(jb, k);
    jb_puts(jb, v ? ":true" : ":false");
}

static const char *find_json_key(const char *json, const char *key) {
    if (!json || !key) return NULL;
    char pattern[128];
    int n = snprintf(pattern, sizeof(pattern), "\"%s\"", key);
    if (n <= 0 || (size_t)n >= sizeof(pattern)) return NULL;
    const char *p = strstr(json, pattern);
    if (!p) return NULL;
    p += n;
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p != ':') return NULL;
    p++;
    while (*p && isspace((unsigned char)*p)) p++;
    return p;
}

bool jb_extract_str(const char *json, const char *key, char *out, size_t out_cap) {
    if (!out || out_cap == 0) return false;
    const char *p = find_json_key(json, key);
    if (!p || *p != '"') return false;
    p++;
    size_t i = 0;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) {
            p++;
        }
        if (i + 1 < out_cap) {
            out[i++] = *p;
        }
        p++;
    }
    if (*p != '"') return false;
    out[i] = '\0';
    return true;
}

bool jb_extract_int(const char *json, const char *key, int *out) {
    if (!out) return false;
    const char *p = find_json_key(json, key);
    if (!p) return false;
    if (*p != '-' && !isdigit((unsigned char)*p)) return false;
    char *end = NULL;
    long val = strtol(p, &end, 10);
    if (end == p) return false;
    *out = (int)val;
    return true;
}
