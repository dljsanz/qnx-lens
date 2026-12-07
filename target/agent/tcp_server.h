#ifndef QNX_LENS_TCP_SERVER_H
#define QNX_LENS_TCP_SERVER_H

#include <stdbool.h>
#include <stddef.h>

typedef void (*tcp_cmd_handler_t)(const char *line, void *user_ctx);

typedef struct {
    int listen_fd;
    int client_fd;
    char rx_buf[4096];
    size_t rx_len;
} tcp_server_t;

bool tcp_server_init(tcp_server_t *srv, int port);
void tcp_server_poll(tcp_server_t *srv, int timeout_ms, tcp_cmd_handler_t on_cmd, void *ctx);
void tcp_server_send_line(tcp_server_t *srv, const char *data, size_t len);
void tcp_server_close(tcp_server_t *srv);

#endif /* QNX_LENS_TCP_SERVER_H */
