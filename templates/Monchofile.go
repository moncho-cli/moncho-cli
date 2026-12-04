# Monchofile — Go project
#
# Two rules: the first instruction is FROM moncho-agent, and there is no ENTRYPOINT or
# CMD (moncho-cli appends the agent's own). Everything else is an ordinary Dockerfile.
FROM moncho-agent

# The toolchain, plus git and gcc for `go build` of cgo-free modules with a module
# cache that wants to fetch.
RUN apk add --no-cache go gcc musl-dev make

WORKDIR /app

# The module cache and the build cache live outside the workspace, so the bind mount over
# /app cannot hide them, and moncho-cli shadows each with a named volume
# (bin/lib/common.sh#deps_paths_for_kind): a `go get` at run time is durable and writable
# for the mapped uid. Keeping them out of the workspace is what GOFLAGS below is for.
ENV GOPATH=/go
ENV GOCACHE=/go/build-cache
ENV GOFLAGS=-mod=mod
RUN mkdir -p /go/pkg/mod /go/build-cache

# The workspace is copied first rather than go.mod/go.sum by name: go.sum does not
# exist until something has resolved dependencies, and a COPY whose source does not
# exist fails the build. `COPY . .` cannot miss.
COPY . .
# No go.sum yet is normal (a module with no dependencies has none until `go mod tidy`
# writes one), so a failure here is a warning, not a broken image.
RUN go mod download || true

# The agent runs as the mapped host uid, so both caches have to be world-writable for a
# `go get` / `go build` at run time. The image installed the trees; the volume roots are
# chmodded by the runner.
RUN chmod -R a+rwX /go/pkg/mod /go/build-cache
