# Slim Linux x86_64 cross-compilation container for QNX SDP 8.0 on Apple Silicon macOS.
# Unlike the full 4GB ROS2 docker-mac image, this ~250MB image contains only what is needed
# to cross-compile pure-C QNX 8.0 binaries using mounted ~/qnx800 Linux host tools.
#
# Build:  docker build --platform linux/amd64 -t qnx800-slim infra/docker-slim
# Run:    docker run --rm --platform linux/amd64 -v "$HOME/qnx800:/opt/qnx800:ro" \
#           -v "$(pwd)/target:/work" qnx800-slim \
#           bash -lc "source /opt/qnx800/qnxsdp-env.sh && cd /work && make ARCH=aarch64le"

FROM --platform=linux/amd64 ubuntu:22.04

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
      make \
      ca-certificates \
      libc6 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /work
CMD ["/bin/bash"]
