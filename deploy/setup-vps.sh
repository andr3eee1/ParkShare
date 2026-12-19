#!/usr/bin/env bash
# ParkShare: full VPS setup, everything self-hosted on one machine.
#
#   Apache  : park-share.ro (landing) + /platform (Expo web app) + /api (backend proxy)
#   Node    : backend as the systemd service "parkshare-api" on 127.0.0.1:8745
#   Postgres: local PostgreSQL 17, listening only on localhost
#   Mail    : Postfix + Dovecot + OpenDKIM on mail.park-share.ro
#             (support@ and noreply@ mailboxes, IMAP 993, submission 587)
#   Extras  : Let's Encrypt, ufw, fail2ban, unattended upgrades, daily backups
#
# Supported: Ubuntu 22.04 / 24.04, Debian 12. Run as root:
#   DOMAIN=park-share.ro ADMIN_EMAIL=you@gmail.com bash setup-vps.sh
#
# Optional env:
#   SUPPORT_FORWARD_TO  also send a copy of support@ mail to this address
#   SUPABASE_DB_URL     copy the current data from Supabase into the local DB
#                       (use the session pooler URL, port 5432)
#   BRANCH              git branch to deploy (default: main)
#
# Safe to run again: it skips what already exists and keeps generated secrets.
set -euo pipefail

#Config
DOMAIN="${DOMAIN:-park-share.ro}"
MAIL_HOST="${MAIL_HOST:-mail.$DOMAIN}"
ADMIN_EMAIL="${ADMIN_EMAIL:-}"
SUPPORT_FORWARD_TO="${SUPPORT_FORWARD_TO:-}"
SUPABASE_DB_URL="${SUPABASE_DB_URL:-}"
BRANCH="${BRANCH:-main}"
REPO_APP="${REPO_APP:-https://github.com/andr3eee1/ParkShare.git}"
REPO_LANDING="${REPO_LANDING:-https://github.com/andr3eee1/ParkShare-landing.git}"

APP_USER=parkshare
BASE=/opt/parkshare
WEB_ROOT="/var/www/$DOMAIN"
ACME_ROOT=/var/www/letsencrypt
SECRETS=/etc/parkshare/secrets.env
DB_NAME=parkshare
DB_USER=parkshare
API_PORT=8745

log(){ printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn(){ printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die(){ printf '\033[1;31m[x] %s\033[0m\n' "$*"; exit 1; }
ask(){ local a; read -r -p "$1 [y/N] " a </dev/tty || true; [[ "$a" =~ ^[Yy]$ ]]; }
rand(){ openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "${1:-32}"; }

[[ $EUID -eq 0 ]] || die "Run as root (sudo -i)."
[[ -n "$ADMIN_EMAIL" ]] || die "Set ADMIN_EMAIL (used for Let's Encrypt and server alerts)."
. /etc/os-release
case "$ID:$VERSION_ID" in
  ubuntu:22.04|ubuntu:24.04|debian:12) ;;
  *) die "Unsupported OS: $PRETTY_NAME" ;;
esac
export DEBIAN_FRONTEND=noninteractive

#Secrets survive re-runs
mkdir -p /etc/parkshare && chmod 700 /etc/parkshare
touch "$SECRETS" && chmod 600 "$SECRETS"
# shellcheck disable=SC1090
. "$SECRETS"
keep(){ local k=$1 v=$2; if ! grep -q "^$k=" "$SECRETS"; then echo "$k='$v'" >>"$SECRETS"; fi; }
keep DB_PASS "$(rand 32)"
keep JWT_SECRET "$(rand 64)"
keep MAIL_PASS_SUPPORT "$(rand 20)"
keep MAIL_PASS_NOREPLY "$(rand 20)"
# shellcheck disable=SC1090
. "$SECRETS"

#1. Old project
log "Old services on this VPS"
ss -tlnp | awk 'NR>1{print "  listening:",$4,$6}' || true
systemctl list-units --type=service --state=running --no-legend | awk '{print "  service:",$1}' \
  | grep -vE 'systemd|ssh|cron|dbus|getty|networkd|resolved|rsyslog|polkit|udisks|unattended|snapd|qemu|chrony|ntp|multipathd|irqbalance|fwupd|apache2|postgresql|postfix|dovecot|opendkim|fail2ban|parkshare' || true
command -v docker >/dev/null && docker ps --format '  docker: {{.Names}} ({{.Image}})' || true

if systemctl is-active --quiet nginx; then
  ask "nginx is running (old project?). Stop and disable it so Apache can use 80/443?" \
    && { systemctl disable --now nginx; } || die "Ports 80/443 are needed. Stop nginx first."
fi
for svc in caddy traefik lighttpd httpd; do
  if systemctl is-active --quiet "$svc"; then
    ask "$svc is running (old project?). Stop and disable it so Apache can use 80/443?" \
      && { systemctl disable --now "$svc"; } || die "Ports 80/443 are needed. Stop $svc first."
  fi
done
if command -v docker >/dev/null && [[ -n "$(docker ps -q)" ]]; then
  if ask "Stop all running Docker containers and turn off their auto-restart? (data is kept)"; then
    docker ps -q | xargs docker update --restart=no >/dev/null
    docker ps -q | xargs docker stop >/dev/null
  fi
fi
for u in $(ls /home) root; do
  if su - "$u" -c 'command -v pm2' >/dev/null 2>&1; then
    if ask "pm2 found for user $u. Stop its processes and remove the boot hook?"; then
      su - "$u" -c 'pm2 kill' || true
      pm2 unstartup systemd -u "$u" >/dev/null 2>&1 || true
    fi
  fi
done
warn "Old files are not deleted. Remove them yourself once the new setup works."

#2. Base system
log "Base packages"
apt-get update -q
apt-get install -yq curl ca-certificates gnupg git rsync openssl ufw fail2ban \
  unattended-upgrades apache2 certbot dnsutils jq lsb-release
dpkg-reconfigure -f noninteractive unattended-upgrades

PUBLIC_IP=$(curl -4fsS https://api.ipify.org || true)
log "Public IPv4: ${PUBLIC_IP:-unknown}"
for h in "$DOMAIN" "$MAIL_HOST"; do
  r=$(dig @1.1.1.1 +short A "$h" | tail -n1)
  [[ "$r" == "$PUBLIC_IP" ]] || warn "$h resolves to '${r:-nothing}', not $PUBLIC_IP. Fix DNS before the certificate step."
done
WWW=""
[[ "$(dig @1.1.1.1 +short A "www.$DOMAIN" | tail -n1)" == "$PUBLIC_IP" ]] && WWW="www.$DOMAIN"

hostnamectl set-hostname "$MAIL_HOST"
grep -q "$MAIL_HOST" /etc/hosts || echo "127.0.1.1 $MAIL_HOST ${MAIL_HOST%%.*}" >>/etc/hosts

# Builds (Expo export) need ~2 GB of memory
if [[ $(free -m | awk '/Mem:/{print $2}') -lt 3000 && ! -f /swapfile ]]; then
  log "Adding 2 GB swap"
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

#3. Node 20
if ! node -v 2>/dev/null | grep -q '^v20'; then
  log "Node.js 20"
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -yq nodejs
fi

#4. PostgreSQL 17
log "PostgreSQL 17"
if ! command -v /usr/lib/postgresql/17/bin/postgres >/dev/null; then
  apt-get install -yq postgresql-common
  /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
  apt-get install -yq postgresql-17
fi
systemctl enable --now postgresql
PGCONF=/etc/postgresql/17/main/postgresql.conf
sed -i "s/^#\?listen_addresses.*/listen_addresses = 'localhost'/" "$PGCONF"
systemctl restart postgresql
# Another (older) cluster may already own 5432: always talk to the 17 one
PG_PORT=$(pg_lsclusters -h | awk '$1=="17" && $2=="main"{print $3}')
[[ -n "$PG_PORT" ]] || die "PostgreSQL 17 cluster 17/main not found (pg_lsclusters)."
[[ "$PG_PORT" == 5432 ]] || warn "PostgreSQL 17 runs on port $PG_PORT (another cluster has 5432). Using $PG_PORT."
pg(){ su - postgres -c "psql -p $PG_PORT $*"; }
pg "-tAc \"SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'\"" | grep -q 1 \
  || pg "-c \"CREATE ROLE $DB_USER LOGIN PASSWORD '$DB_PASS'\""
pg "-c \"ALTER ROLE $DB_USER PASSWORD '$DB_PASS'\"" >/dev/null
pg "-tAc \"SELECT 1 FROM pg_database WHERE datname='$DB_NAME'\"" | grep -q 1 \
  || su - postgres -c "createdb -p $PG_PORT -O $DB_USER $DB_NAME"
DATABASE_URL="postgresql://$DB_USER:$DB_PASS@127.0.0.1:$PG_PORT/$DB_NAME?schema=public"

#5. Apache + certificates
log "Apache"
a2enmod -q proxy proxy_http headers rewrite ssl expires deflate >/dev/null
mkdir -p "$WEB_ROOT/platform" "$ACME_ROOT"
chmod 755 "$WEB_ROOT" "$WEB_ROOT/platform" "$ACME_ROOT"
for f in /etc/apache2/sites-enabled/*.conf; do
  [[ -e "$f" ]] || continue
  s=$(basename "$f")
  [[ "$s" == parkshare*.conf ]] || a2dissite -q "${s%.conf}"
done
cat >/etc/apache2/sites-available/parkshare-http.conf <<EOF
<VirtualHost *:80>
  ServerName $DOMAIN
  ServerAlias $WWW $MAIL_HOST
  Alias /.well-known/acme-challenge/ $ACME_ROOT/.well-known/acme-challenge/
  <Directory $ACME_ROOT>
    Require all granted
  </Directory>
  RewriteEngine On
  RewriteCond %{REQUEST_URI} !^/\.well-known/acme-challenge/
  RewriteRule ^ https://$DOMAIN%{REQUEST_URI} [R=301,L]
</VirtualHost>
EOF
a2ensite -q parkshare-http
systemctl reload apache2 || systemctl restart apache2

log "Let's Encrypt"
CERT_ARGS=(-d "$DOMAIN"); [[ -n "$WWW" ]] && CERT_ARGS+=(-d "$WWW")
certbot certonly --webroot -w "$ACME_ROOT" --cert-name "$DOMAIN" "${CERT_ARGS[@]}" \
  --agree-tos -m "$ADMIN_EMAIL" -n --keep-until-expiring --expand
certbot certonly --webroot -w "$ACME_ROOT" --cert-name "$MAIL_HOST" -d "$MAIL_HOST" \
  --agree-tos -m "$ADMIN_EMAIL" -n --keep-until-expiring
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload apache2 postfix dovecot 2>/dev/null || true\n' \
  >/etc/letsencrypt/renewal-hooks/deploy/parkshare.sh
chmod +x /etc/letsencrypt/renewal-hooks/deploy/parkshare.sh

cat >/etc/apache2/sites-available/parkshare.conf <<EOF
<VirtualHost *:443>
  ServerName $DOMAIN
  ServerAlias $WWW
  DocumentRoot $WEB_ROOT

  SSLEngine on
  SSLCertificateFile /etc/letsencrypt/live/$DOMAIN/fullchain.pem
  SSLCertificateKeyFile /etc/letsencrypt/live/$DOMAIN/privkey.pem

  RewriteEngine On
  RewriteCond %{HTTP_HOST} ^www\. [NC]
  RewriteRule ^ https://$DOMAIN%{REQUEST_URI} [R=301,L]

  Header always set Strict-Transport-Security "max-age=31536000"
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "strict-origin-when-cross-origin"
  Header always set X-Frame-Options "SAMEORIGIN"

  # Backend API
  ProxyPreserveHost On
  ProxyRequests Off
  ProxyPass        /api/ http://127.0.0.1:$API_PORT/ timeout=60
  ProxyPassReverse /api/ http://127.0.0.1:$API_PORT/
  RequestHeader set X-Forwarded-Proto "https"
  LimitRequestBody 12582912

  <Directory $WEB_ROOT>
    Options -Indexes
    AllowOverride FileInfo Indexes
    Require all granted
  </Directory>
  # Expo web app is a single-page app: unknown paths go to its index.html
  <Directory $WEB_ROOT/platform>
    FallbackResource /platform/index.html
  </Directory>

  ErrorLog \${APACHE_LOG_DIR}/parkshare-error.log
  CustomLog \${APACHE_LOG_DIR}/parkshare-access.log combined
</VirtualHost>
EOF
# mail.$DOMAIN on 443: a redirect to the main site, unless setup-webmail.sh
# has put Roundcube there (then leave its file alone)
MAIL_SITE=/etc/apache2/sites-available/parkshare-mail.conf
if ! grep -qs 'setup-webmail.sh' "$MAIL_SITE"; then
  cat >"$MAIL_SITE" <<EOF
<VirtualHost *:443>
  ServerName $MAIL_HOST
  DocumentRoot $ACME_ROOT
  SSLEngine on
  SSLCertificateFile /etc/letsencrypt/live/$MAIL_HOST/fullchain.pem
  SSLCertificateKeyFile /etc/letsencrypt/live/$MAIL_HOST/privkey.pem
  Redirect 301 / https://$DOMAIN/
</VirtualHost>
EOF
fi
a2ensite -q parkshare parkshare-mail
apache2ctl configtest && systemctl reload apache2

#6. Mail server
log "Mail: Postfix + Dovecot + OpenDKIM"
echo "postfix postfix/main_mailer_type select Internet Site" | debconf-set-selections
echo "postfix postfix/mailname string $DOMAIN" | debconf-set-selections
apt-get install -yq postfix dovecot-core dovecot-imapd dovecot-lmtpd opendkim opendkim-tools
echo "$DOMAIN" >/etc/mailname

# Virtual mailboxes live in /var/mail/vhosts/<domain>/<user>, owned by vmail
id vmail >/dev/null 2>&1 || useradd -r -u 5000 -U -d /var/mail/vhosts -s /usr/sbin/nologin vmail
mkdir -p "/var/mail/vhosts/$DOMAIN" && chown -R vmail:vmail /var/mail/vhosts

MAIL_CERT=/etc/letsencrypt/live/$MAIL_HOST
postconf -e \
  "myhostname = $MAIL_HOST" \
  "mydomain = $DOMAIN" \
  "myorigin = \$mydomain" \
  "mydestination = localhost" \
  "inet_interfaces = all" \
  "inet_protocols = ipv4" \
  "mynetworks = 127.0.0.0/8" \
  "virtual_mailbox_domains = $DOMAIN" \
  "virtual_mailbox_maps = hash:/etc/postfix/vmailbox" \
  "virtual_alias_maps = hash:/etc/postfix/virtual" \
  "virtual_transport = lmtp:unix:private/dovecot-lmtp" \
  "smtpd_tls_cert_file = $MAIL_CERT/fullchain.pem" \
  "smtpd_tls_key_file = $MAIL_CERT/privkey.pem" \
  "smtpd_tls_security_level = may" \
  "smtpd_tls_auth_only = yes" \
  "smtp_tls_security_level = may" \
  "smtpd_sasl_type = dovecot" \
  "smtpd_sasl_path = private/auth" \
  "smtpd_helo_required = yes" \
  "smtpd_recipient_restrictions = permit_mynetworks, permit_sasl_authenticated, reject_unauth_destination, reject_unknown_recipient_domain" \
  "message_size_limit = 26214400" \
  "milter_default_action = accept" \
  "milter_protocol = 6" \
  "smtpd_milters = inet:127.0.0.1:8891" \
  "non_smtpd_milters = inet:127.0.0.1:8891"

# Submission (587) for phone / desktop mail clients
postconf -M submission/inet="submission inet n - y - - smtpd"
postconf -P "submission/inet/syslog_name=postfix/submission" \
  "submission/inet/smtpd_tls_security_level=encrypt" \
  "submission/inet/smtpd_sasl_auth_enable=yes" \
  "submission/inet/smtpd_client_restrictions=permit_sasl_authenticated,reject" \
  "submission/inet/smtpd_recipient_restrictions=permit_sasl_authenticated,reject"

SUPPORT_TARGETS="support@$DOMAIN"
[[ -n "$SUPPORT_FORWARD_TO" ]] && SUPPORT_TARGETS="support@$DOMAIN, $SUPPORT_FORWARD_TO"
cat >/etc/postfix/virtual <<EOF
support@$DOMAIN     $SUPPORT_TARGETS
postmaster@$DOMAIN  support@$DOMAIN
abuse@$DOMAIN       support@$DOMAIN
dmarc@$DOMAIN       support@$DOMAIN
hello@$DOMAIN       support@$DOMAIN
contact@$DOMAIN     support@$DOMAIN
EOF
postmap /etc/postfix/virtual
# Only real mailboxes are accepted (no catch-all, no backscatter)
printf 'support@%s OK\nnoreply@%s OK\n' "$DOMAIN" "$DOMAIN" >/etc/postfix/vmailbox
postmap /etc/postfix/vmailbox
grep -q "^root:" /etc/aliases && sed -i "s|^root:.*|root: support@$DOMAIN|" /etc/aliases \
  || echo "root: support@$DOMAIN" >>/etc/aliases
newaliases

# Dovecot
dovecot_hash(){ doveadm pw -s SHA512-CRYPT -p "$1"; }
cat >/etc/dovecot/users <<EOF
support@$DOMAIN:$(dovecot_hash "$MAIL_PASS_SUPPORT")::::::
noreply@$DOMAIN:$(dovecot_hash "$MAIL_PASS_NOREPLY")::::::
EOF
chown root:dovecot /etc/dovecot/users && chmod 640 /etc/dovecot/users
cat >/etc/dovecot/local.conf <<EOF
protocols = imap lmtp
mail_location = maildir:/var/mail/vhosts/%d/%n
mail_uid = vmail
mail_gid = vmail
first_valid_uid = 5000
disable_plaintext_auth = yes
auth_mechanisms = plain login
ssl = required
ssl_cert = <$MAIL_CERT/fullchain.pem
ssl_key = <$MAIL_CERT/privkey.pem
ssl_min_protocol = TLSv1.2

passdb {
  driver = passwd-file
  args = scheme=SHA512-CRYPT username_format=%u /etc/dovecot/users
}
userdb {
  driver = static
  args = uid=vmail gid=vmail home=/var/mail/vhosts/%d/%n
}

service imap-login {
  inet_listener imap {
    port = 0
  }
}
service lmtp {
  unix_listener /var/spool/postfix/private/dovecot-lmtp {
    mode = 0600
    user = postfix
    group = postfix
  }
}
service auth {
  unix_listener /var/spool/postfix/private/auth {
    mode = 0660
    user = postfix
    group = postfix
  }
}
protocol lmtp {
  postmaster_address = postmaster@$DOMAIN
}
namespace inbox {
  inbox = yes
  mailbox Sent {
    special_use = \\Sent
    auto = subscribe
  }
  mailbox Trash {
    special_use = \\Trash
    auto = subscribe
  }
  mailbox Junk {
    special_use = \\Junk
    auto = subscribe
  }
}
EOF
# Distro default auth would also accept system users: switch it off
sed -i 's/^!include auth-system.conf.ext/#!include auth-system.conf.ext/' /etc/dovecot/conf.d/10-auth.conf

# OpenDKIM
DKIM_DIR=/etc/opendkim/keys/$DOMAIN
mkdir -p "$DKIM_DIR"
[[ -f "$DKIM_DIR/mail.private" ]] || opendkim-genkey -b 2048 -d "$DOMAIN" -D "$DKIM_DIR" -s mail -v
chown -R opendkim:opendkim /etc/opendkim && chmod 700 "$DKIM_DIR"
cat >/etc/opendkim.conf <<EOF
Syslog          yes
UMask           007
Mode            sv
Canonicalization relaxed/simple
OversignHeaders From
Domain          $DOMAIN
Selector        mail
KeyFile         $DKIM_DIR/mail.private
InternalHosts   127.0.0.1, ::1, localhost
Socket          inet:8891@127.0.0.1
PidFile         /run/opendkim/opendkim.pid
UserID          opendkim
TrustAnchorFile /usr/share/dns/root.key
EOF
systemctl enable --now opendkim dovecot postfix
systemctl restart opendkim dovecot postfix

#7. App user and code
log "App user and code"
id "$APP_USER" >/dev/null 2>&1 || useradd -r -m -d "$BASE" -s /bin/bash "$APP_USER"
mkdir -p "$BASE" && chown "$APP_USER:$APP_USER" "$BASE"
chown -R "$APP_USER:$APP_USER" "$WEB_ROOT"
as_app(){ su - "$APP_USER" -c "$*"; }
[[ -d $BASE/app/.git ]] || as_app "git clone -b $BRANCH $REPO_APP $BASE/app"
[[ -d $BASE/landing/.git ]] || as_app "git clone $REPO_LANDING $BASE/landing"

ENV_FILE=$BASE/app/backend/.env
cat >"$ENV_FILE" <<EOF
# Generated by deploy/setup-vps.sh. Secrets also in $SECRETS (root only).
DATABASE_URL="$DATABASE_URL"
JWT_SECRET="$JWT_SECRET"
PORT=$API_PORT
TRUST_PROXY=1

# Own mail server (local Postfix signs with DKIM)
SMTP_HOST=127.0.0.1
SMTP_PORT=25
FROM_EMAIL="ParkShare <noreply@$DOMAIN>"
API_BASE_URL="https://$DOMAIN/api"
APP_URL="https://$DOMAIN/platform"
LOGO_URL="https://$DOMAIN/api/assets/logo-mark.png"

SUPPORT_EMAIL="support@$DOMAIN"
SUPPORT_PHONE=""
SUPPORT_HOURS="Luni – Vineri, 09:00 – 17:00"
SUPPORT_FORWARD_TO="support@$DOMAIN"
EOF
chown "$APP_USER:$APP_USER" "$ENV_FILE" && chmod 600 "$ENV_FILE"

#8. Data
log "Database schema / data"
as_app "cd $BASE/app/backend && npm ci --no-audit --no-fund && npx prisma generate"
HAS_TABLES=$(pg "-d $DB_NAME -tAc \"SELECT count(*) FROM information_schema.tables WHERE table_schema='public'\"")
if [[ "$HAS_TABLES" == "0" ]]; then
  if [[ -n "$SUPABASE_DB_URL" ]]; then
    log "Copying data from Supabase"
    # Prisma-only options (connection_limit, pgbouncer, ...) break libpq: drop the query string
    SRC_URL="${SUPABASE_DB_URL%%\?*}"
    # The local DB already has a public schema: drop that one statement.
    # One transaction, so a failure leaves the DB empty and a re-run tries again.
    /usr/lib/postgresql/17/bin/pg_dump "$SRC_URL" -n public --no-owner --no-privileges \
      | sed '/^CREATE SCHEMA public;$/d' \
      | PGPASSWORD="$DB_PASS" /usr/lib/postgresql/17/bin/psql -h 127.0.0.1 -p "$PG_PORT" -U "$DB_USER" -d "$DB_NAME" \
          -v ON_ERROR_STOP=1 -q --single-transaction
  else
    as_app "cd $BASE/app/backend && set -a && . ./.env && set +a && npx prisma db push --skip-generate"
  fi
else
  log "Database already has tables, leaving it as is"
fi

#9. Backend service
log "systemd service parkshare-api"
cat >/etc/systemd/system/parkshare-api.service <<EOF
[Unit]
Description=ParkShare API
After=network.target postgresql.service postfix.service
Wants=postgresql.service

[Service]
User=$APP_USER
WorkingDirectory=$BASE/app/backend
ExecStart=/usr/bin/npm start
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=full
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
cat >/etc/sudoers.d/parkshare <<EOF
$APP_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart parkshare-api
EOF
chmod 440 /etc/sudoers.d/parkshare
systemctl daemon-reload
systemctl enable parkshare-api

#10. Build and publish everything
log "Build and deploy (backend, web app, landing)"
install -m 755 -o "$APP_USER" "$BASE/app/deploy/deploy.sh" "$BASE/deploy.sh"
as_app "DOMAIN=$DOMAIN $BASE/deploy.sh"

#11. Firewall and fail2ban
log "Firewall"
ufw allow OpenSSH >/dev/null
for p in 80 443 25 587 993; do ufw allow "$p/tcp" >/dev/null; done
ufw --force enable
cat >/etc/fail2ban/jail.d/parkshare.local <<EOF
[sshd]
enabled = true
[postfix]
enabled = true
mode = aggressive
[dovecot]
enabled = true
EOF
systemctl enable --now fail2ban && systemctl restart fail2ban

#12. Daily backups (keep 14 days)
log "Daily backups in /var/backups/parkshare"
mkdir -p /var/backups/parkshare && chmod 700 /var/backups/parkshare
cat >/etc/cron.daily/parkshare-backup <<EOF
#!/bin/sh
set -e
D=/var/backups/parkshare; T=\$(date +%F)
su - postgres -c "pg_dump -p $PG_PORT -Fc $DB_NAME" >"\$D/db-\$T.dump"
tar -czf "\$D/files-\$T.tar.gz" -C / opt/parkshare/app/backend/uploads var/mail/vhosts etc/opendkim etc/parkshare 2>/dev/null || true
find "\$D" -type f -mtime +14 -delete
EOF
chmod 755 /etc/cron.daily/parkshare-backup

#13. Checks and DNS
log "Checks"
sleep 3
curl -fsS "http://127.0.0.1:$API_PORT/health" && echo || warn "API health check failed: journalctl -u parkshare-api -e"
if timeout 6 bash -c '</dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null; then
  echo "Outbound port 25: open"
else
  warn "Outbound port 25 is BLOCKED by your VPS provider. Ask them to unblock it, or mail will not leave the server."
fi

# Join the quoted chunks of mail.txt exactly (no whitespace may end up inside the key)
DKIM_TXT=$(grep -o '"[^"]*"' "$DKIM_DIR/mail.txt" | tr -d '"\n')
cat <<EOF

================================================================
 DONE. Add / change these DNS records for $DOMAIN:
----------------------------------------------------------------
 A      $DOMAIN                $PUBLIC_IP
 A      $MAIL_HOST             $PUBLIC_IP
 MX     $DOMAIN                10 $MAIL_HOST
 TXT    $DOMAIN                v=spf1 mx a -all
 TXT    mail._domainkey.$DOMAIN
        $DKIM_TXT
 TXT    _dmarc.$DOMAIN         v=DMARC1; p=quarantine; rua=mailto:dmarc@$DOMAIN
----------------------------------------------------------------
 Remove the old Resend records (Resend MX, include:...resend in SPF,
 resend._domainkey) once the new ones are in.

 Reverse DNS (PTR): in your VPS provider's panel set
        $PUBLIC_IP  ->  $MAIL_HOST
 Without it Gmail/Outlook will reject or spam the mail.

 Mailboxes (IMAP $MAIL_HOST:993 SSL, SMTP $MAIL_HOST:587 STARTTLS):
   support@$DOMAIN   $MAIL_PASS_SUPPORT
   noreply@$DOMAIN   $MAIL_PASS_NOREPLY
 All secrets: $SECRETS
 Webmail (Roundcube on https://$MAIL_HOST):  bash setup-webmail.sh

 Test deliverability: send a mail to the address shown on
 https://www.mail-tester.com from support@$DOMAIN.
 Update later:  sudo -u $APP_USER $BASE/deploy.sh
================================================================
EOF
