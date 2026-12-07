#ifndef QNX_LENS_JSON_BUF_H
#define QNX_LENS_JSON_BUF_H

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

typedef struct {
    char  *data;
    size_t len;
    size_t cap;
    bool   overflow;
} json_buf_t;

void   jb_init(json_buf_t *jb, char *storage, size_t cap);
void   jb_reset(json_buf_t *jb);
void   jb_putc(json_buf_t *jb, char c);
void   jb_puts(json_buf_t *jb, const char *s);
void   jb_printf(json_buf_t *jb, const char *fmt, ...);
void   jb_escaped_str(json_buf_t *jb, const char *s);
void   jb_kv_str(json_buf_t *jb, const char *k, const char *v, bool comma);
void   jb_kv_i64(json_buf_t *jb, const char *k, int64_t v, bool comma);
void   jb_kv_u64(json_buf_t *jb, const char *k, uint64_t v, bool comma);
void   jb_kv_dbl(json_buf_t *jb, const char *k, double v, bool comma);
void   jb_kv_bool(json_buf_t *jb, const char *k, bool v, bool comma);

/* Lightweight flat JSON field extractor for incoming host commands */
bool   jb_extract_str(const char *json, const char *key, char *out, size_t out_cap);
bool   jb_extract_int(const char *json, const char *key, int *out);

#endif /* QNX_LENS_JSON_BUF_H */
