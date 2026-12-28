FROM alpine:3
RUN <<'EOF_6e872708'
set -e
apk add nginx
EOF_6e872708
RUN cat <<A > /a && cat <<-'B' | sh
home is $HOME
A
	echo '$5'
B
COPY <<'app.conf' extra.conf /etc/app/
price=$5

app.conf
COPY --chmod=644 <<version /etc/version
${VERSION}
version
ADD <<'empty' /etc/empty
empty