#include "tcp_server.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>

static void set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags >= 0) {
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
}

bool tcp_server_init(tcp_server_t *srv, int port) {
    memset(srv, 0, sizeof(*srv));
    srv->listen_fd = -1;
    srv->client_fd = -1;

    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        perror("socket");
        return false;
    }

    int opt = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)port);

    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        close(fd);
        return false;
    }
    if (listen(fd, 4) < 0) {
        perror("listen");
        close(fd);
        return false;
    }
    set_nonblock(fd);
    srv->listen_fd = fd;
    return true;
}

void tcp_server_poll(tcp_server_t *srv, int timeout_ms, tcp_cmd_handler_t on_cmd, void *ctx) {
    if (srv->listen_fd < 0) return;

    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(srv->listen_fd, &rfds);
    int maxfd = srv->listen_fd;
    if (srv->client_fd >= 0) {
        FD_SET(srv->client_fd, &rfds);
        if (srv->client_fd > maxfd) maxfd = srv->client_fd;
    }

    struct timeval tv;
    tv.tv_sec = timeout_ms / 1000;
    tv.tv_usec = (timeout_ms % 1000) * 1000;

    int ready = select(maxfd + 1, &rfds, NULL, NULL, &tv);
    if (ready <= 0) return;

    if (FD_ISSET(srv->listen_fd, &rfds)) {
        int cfd = accept(srv->listen_fd, NULL, NULL);
        if (cfd >= 0) {
            if (srv->client_fd >= 0) {
                close(srv->client_fd);
            }
            int nodelay = 1;
            setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
            set_nonblock(cfd);
            srv->client_fd = cfd;
            srv->rx_len = 0;
        }
    }

    if (srv->client_fd >= 0 && FD_ISSET(srv->client_fd, &rfds)) {
        ssize_t n = recv(srv->client_fd, srv->rx_buf + srv->rx_len,
                         sizeof(srv->rx_buf) - 1 - srv->rx_len, 0);
        if (n <= 0) {
            if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) {
                close(srv->client_fd);
                srv->client_fd = -1;
                srv->rx_len = 0;
            }
            return;
        }
        srv->rx_len += (size_t)n;
        srv->rx_buf[srv->rx_len] = '\0';

        char *start = srv->rx_buf;
        char *nl = NULL;
        while ((nl = strchr(start, '\n')) != NULL) {
            *nl = '\0';
            if (on_cmd && start[0] != '\0') {
                on_cmd(start, ctx);
            }
            start = nl + 1;
        }
        size_t rem = strlen(start);
        if (rem > 0 && start != srv->rx_buf) {
            memmove(srv->rx_buf, start, rem);
        }
        srv->rx_len = rem;
        if (srv->rx_len >= sizeof(srv->rx_buf) - 1) {
            srv->rx_len = 0;
        }
    }
}

void tcp_server_send_line(tcp_server_t *srv, const char *data, size_t len) {
    if (srv->client_fd < 0 || !data || len == 0) return;

    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(srv->client_fd, data + sent, len - sent, 0);
        if (n <= 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                usleep(1000);
                continue;
            }
            close(srv->client_fd);
            srv->client_fd = -1;
            return;
        }
        sent += (size_t)n;
    }
    const char nl = '\n';
    (void)send(srv->client_fd, &nl, 1, 0);
}

void tcp_server_close(tcp_server_t *srv) {
    if (srv->client_fd >= 0) close(srv->client_fd);
    if (srv->listen_fd >= 0) close(srv->listen_fd);
    srv->client_fd = -1;
    srv->listen_fd = -1;
}
