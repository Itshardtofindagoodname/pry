# Pry server image, built from this source tree. Hosts that build from Git (Render, Railway, Fly) use this file.
#   docker build -t pry .
FROM golang:alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/pry ./cmd/pry

FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata wget su-exec \
 && adduser -D -u 10001 pry \
 && mkdir -p /data && chown pry:pry /data
COPY --from=build /out/pry /usr/local/bin/pry
ENV PRY_MODE=org PRY_DATA=/data PORT=8080
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s CMD wget -qO- http://127.0.0.1:${PORT}/api/ping >/dev/null || exit 1
# Hosts mount new disks owned by root. Start as root, fix the owner once, then run as the unprivileged "pry" user.
ENTRYPOINT ["sh", "-c", "[ \"$(stat -c %u \"$PRY_DATA\")\" = 10001 ] || chown -R pry:pry \"$PRY_DATA\"; exec su-exec pry pry serve"]
