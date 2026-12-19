#!/usr/bin/env bash
# ParkShare: Roundcube webmail on https://mail.park-share.ro
#
#   Roundcube (distro package, security updates via unattended-upgrades)
#   -> IMAP  : local Dovecot, ssl://$MAIL_HOST:993
#   -> SMTP  : local Postfix submission, tls://$MAIL_HOST:587
#   PHP-FPM pool of its own, only used by the mail vhost. Own SQLite DB
#   (not the parkshare Postgres DB). fail2ban jail for its logins and a
#   daily backup of its config and DB.
#
# Run as root AFTER setup-vps.sh (needs its mailboxes and certificate):
#   DOMAIN=park-share.ro bash setup-webmail.sh
#
# Safe to run again: files are only rewritten (and services only reloaded)
# when their content changes. The last line says what changed.
set -euo pipefail

DOMAIN="${DOMAIN:-park-share.ro}"
MAIL_HOST="${MAIL_HOST:-mail.$DOMAIN}"
SECRETS=/etc/parkshare/secrets.env
CERT=/etc/letsencrypt/live/$MAIL_HOST
SITE=/etc/apache2/sites-available/parkshare-mail.conf
SITE_MAIN=/etc/apache2/sites-available/parkshare.conf
RC_CONF=/etc/roundcube/config.inc.php
RC_LOCAL=/etc/roundcube/parkshare.inc.php
RC_LOG_DIR=/var/log/roundcube
JAIL=/etc/fail2ban/jail.d/parkshare-webmail.local
BACKUP_CRON=/etc/cron.daily/parkshare-webmail-backup
BACKUP_DIR=/var/backups/parkshare
# Attachments are base64 (+37%): keep them under Postfix's 25 MB message limit
UPLOAD_MAX=18M

log(){ printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn(){ printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die(){ printf '\033[1;31m[x] %s\033[0m\n' "$*"; exit 1; }
rand(){ openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c "${1:-32}"; }

# Write stdin to $1 only if the content differs. Records what changed.
CHANGED=()
put(){
  local f=$1 mode=${2:-644} owner=${3:-root:root} tmp
  tmp=$(mktemp)
  cat >"$tmp"
  if [[ -f "$f" ]] && cmp -s "$tmp" "$f"; then
    rm -f "$tmp"
  else
    install -D -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$tmp" "$f"
    rm -f "$tmp"
    CHANGED+=("$f")
  fi
}
changed(){ local f; for f in "${CHANGED[@]}"; do [[ "$f" == "$1" ]] && return 0; done; return 1; }

[[ $EUID -eq 0 ]] || die "Run as root (sudo -i)."
. /etc/os-release
case "$ID:$VERSION_ID" in
  ubuntu:22.04|ubuntu:24.04|debian:12) ;;
  *) die "Unsupported OS: $PRETTY_NAME" ;;
esac
[[ -f "$SECRETS" ]] || die "$SECRETS not found: run setup-vps.sh first."
[[ -f "$CERT/fullchain.pem" ]] || die "No certificate for $MAIL_HOST: run setup-vps.sh first."
systemctl is-active --quiet dovecot && systemctl is-active --quiet postfix \
  || die "Dovecot / Postfix are not running: run setup-vps.sh first."
export DEBIAN_FRONTEND=noninteractive

# Secrets survive re-runs (same file and format as setup-vps.sh)
grep -q '^ROUNDCUBE_DES_KEY=' "$SECRETS" || echo "ROUNDCUBE_DES_KEY='$(rand 24)'" >>"$SECRETS"
# shellcheck disable=SC1090
. "$SECRETS"

#1. Packages
log "Packages: PHP-FPM + Roundcube (SQLite)"
# Capture first: "| grep -q" would close the pipe early and, with pipefail, fail on a match
has_roundcube(){ local p; p=$(apt-cache policy roundcube-core 2>/dev/null); [[ "$p" == *"Candidate: "[0-9]* ]]; }
apt-get update -q
# On Ubuntu, Roundcube lives in "universe", which some VPS images leave off
if ! has_roundcube && [[ "$ID" == ubuntu ]]; then
  log "Enabling the Ubuntu universe repository"
  command -v add-apt-repository >/dev/null || apt-get install -yq software-properties-common
  add-apt-repository -y universe
  apt-get update -q
fi
has_roundcube || die "roundcube-core not found in apt ($PRETTY_NAME). Check: apt-cache policy roundcube-core"
# PHP-FPM first, so Roundcube's PHP dependency is met by it and not by
# mod_php (which would switch the whole Apache to the prefork MPM)
apt-get install -yq php-fpm php-intl php-mbstring php-gd sqlite3
# Database through dbconfig-common: SQLite, so schema upgrades follow package upgrades.
# No webserver auto-config: we serve it from our own vhost only.
debconf-set-selections <<EOF
roundcube-core roundcube/dbconfig-install boolean true
roundcube-core roundcube/database-type select sqlite3
roundcube-core roundcube/db/basepath string /var/lib/dbconfig-common/sqlite3/roundcube
roundcube-core roundcube/db/dbname string roundcube
roundcube-core roundcube/reconfigure-webserver multiselect
roundcube-core roundcube/restart-webserver boolean false
EOF
apt-get install -yq --no-install-recommends roundcube-core roundcube-sqlite3 dbconfig-sqlite3 roundcube-plugins

PHP_VER=$(find /etc/php -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -V | tail -n1)
[[ -d /etc/php/$PHP_VER/fpm ]] || die "PHP-FPM config for PHP $PHP_VER not found."
if compgen -G '/etc/apache2/mods-enabled/php*.load' >/dev/null; then
  warn "mod_php is enabled in Apache (not needed, webmail uses PHP-FPM). Consider: a2dismod php$PHP_VER && a2dismod mpm_prefork && a2enmod mpm_event"
fi
RC_DB=$(find /var/lib/dbconfig-common/sqlite3/roundcube -maxdepth 1 -type f -name 'roundcube*' 2>/dev/null | head -n1 || true)
[[ -n "$RC_DB" ]] || die "Roundcube SQLite DB not created. Check: dpkg-reconfigure roundcube-core"
# Debian >= 1.6 serves only public_html; older packages serve the whole tree
RC_ROOT=/var/lib/roundcube/public_html
[[ -d "$RC_ROOT" ]] || RC_ROOT=/var/lib/roundcube
[[ -f "$RC_ROOT/index.php" ]] || die "Roundcube web root not found under /var/lib/roundcube."

#2. Roundcube config: our settings in their own file, included last
log "Roundcube config"
# Both option names: Roundcube 1.6 (imap_host/smtp_host) and 1.5 (default_host/smtp_server)
put "$RC_LOCAL" 640 root:www-data <<EOF
<?php
// Written by deploy/setup-webmail.sh. Changes here are overwritten on its next run.
\$config['product_name'] = 'ParkShare Mail';
\$config['imap_host'] = 'ssl://$MAIL_HOST:993';
\$config['default_host'] = 'ssl://$MAIL_HOST';
\$config['default_port'] = 993;
\$config['smtp_host'] = 'tls://$MAIL_HOST:587';
\$config['smtp_server'] = 'tls://$MAIL_HOST';
\$config['smtp_port'] = 587;
\$config['smtp_user'] = '%u';
\$config['smtp_pass'] = '%p';
// "support" is enough on the login form
\$config['username_domain'] = '$DOMAIN';
\$config['mail_domain'] = '$DOMAIN';
// One identity per mailbox, its address cannot be changed
\$config['identities_level'] = 1;
\$config['des_key'] = '$ROUNDCUBE_DES_KEY';
\$config['force_https'] = true;
\$config['use_https'] = true;
\$config['session_lifetime'] = 30;
\$config['ip_check'] = true;
\$config['login_rate_limit'] = 3;
\$config['enable_installer'] = false;
\$config['support_url'] = '';
\$config['plugins'] = ['archive'];
\$config['skin'] = 'elastic';
\$config['language'] = 'ro_RO';
// fail2ban reads failed logins from errors.log
\$config['log_driver'] = 'file';
\$config['log_dir'] = '$RC_LOG_DIR/';
\$config['log_file_ext'] = '.log';
\$config['log_logins'] = true;
EOF
if ! grep -q 'parkshare.inc.php' "$RC_CONF"; then
  # A closing ?> would make the appended line plain text: drop it first
  sed -i '/^[[:space:]]*?>[[:space:]]*$/d' "$RC_CONF"
  printf "\n// ParkShare settings (deploy/setup-webmail.sh)\ninclude_once('%s');\n" "$RC_LOCAL" >>"$RC_CONF"
  CHANGED+=("$RC_CONF")
fi
mkdir -p "$RC_LOG_DIR"
[[ -f "$RC_LOG_DIR/errors.log" ]] || install -m 640 -o www-data -g adm /dev/null "$RC_LOG_DIR/errors.log"
chown www-data:adm "$RC_LOG_DIR"

#3. PHP-FPM pool, only for Roundcube
log "PHP-FPM pool (PHP $PHP_VER)"
put "/etc/php/$PHP_VER/fpm/pool.d/roundcube.conf" <<EOF
; Written by deploy/setup-webmail.sh
[roundcube]
user = www-data
group = www-data
listen = /run/php/roundcube.sock
listen.owner = www-data
listen.group = www-data
listen.mode = 0660
pm = ondemand
pm.max_children = 10
pm.process_idle_timeout = 60s
php_admin_value[upload_max_filesize] = $UPLOAD_MAX
php_admin_value[post_max_size] = $UPLOAD_MAX
php_admin_value[memory_limit] = 128M
php_admin_flag[display_errors] = off
php_admin_flag[log_errors] = on
EOF
systemctl enable --now "php$PHP_VER-fpm" >/dev/null
changed "/etc/php/$PHP_VER/fpm/pool.d/roundcube.conf" && systemctl restart "php$PHP_VER-fpm"

#4. Apache: mail.$DOMAIN serves Roundcube instead of the redirect
log "Apache vhost $MAIL_HOST"
a2enmod -q proxy_fcgi setenvif headers rewrite ssl >/dev/null
# The package's global conf adds /roundcube to EVERY site: keep it off
[[ -e /etc/apache2/conf-enabled/roundcube.conf ]] && { a2disconf -q roundcube; CHANGED+=(a2disconf-roundcube); }
# Servers set up before the mail vhost moved to its own file: drop the old redirect block
if grep -q "^[[:space:]]*ServerName $MAIL_HOST\$" "$SITE_MAIN" 2>/dev/null; then
  STRIPPED=$(awk -v h="$MAIL_HOST" '
    /^<VirtualHost/ { buf = $0; inblk = 1; keep = 1; next }
    inblk {
      buf = buf ORS $0
      if ($1 == "ServerName" && $2 == h) keep = 0
      if (/^<\/VirtualHost>/) { if (keep) print buf; inblk = 0 }
      next
    }
    { print }' "$SITE_MAIN")
  put "$SITE_MAIN" <<<"$STRIPPED"
fi
put "$SITE" <<EOF
# Written by deploy/setup-webmail.sh (Roundcube). setup-vps.sh leaves this file alone.
<VirtualHost *:443>
  ServerName $MAIL_HOST
  DocumentRoot $RC_ROOT

  SSLEngine on
  SSLCertificateFile $CERT/fullchain.pem
  SSLCertificateKeyFile $CERT/privkey.pem

  Header always set Strict-Transport-Security "max-age=31536000"
  Header always set X-Content-Type-Options "nosniff"
  Header always set Referrer-Policy "same-origin"
  Header always set X-Robots-Tag "noindex, nofollow"

  DirectoryIndex index.php
  <FilesMatch "\.php\$">
    SetHandler "proxy:unix:/run/php/roundcube.sock|fcgi://localhost"
  </FilesMatch>
  LimitRequestBody 20971520

  <Directory /var/lib/roundcube>
    Options -Indexes +FollowSymLinks
    AllowOverride None
    Require all granted
  </Directory>
  <Directory /usr/share/roundcube>
    Options -Indexes +FollowSymLinks
    AllowOverride None
    Require all granted
  </Directory>

  # Nothing but the app itself: no installer, config, logs, sources or docs
  RedirectMatch 404 ^/(installer|config|temp|logs|bin|SQL|vendor|tests)(/|\$)
  RedirectMatch 404 ^/program/(include|lib|localization|steps)(/|\$)
  RedirectMatch 404 ^/plugins/[^/]+/(config\.inc\.php|.*\.sh|localization)(\$|/)
  RedirectMatch 404 /(README|INSTALL|LICENSE|CHANGELOG|UPGRADING|SECURITY)[^/]*\$
  RedirectMatch 404 /(composer\.[^/]+|\.ht[^/]*|\.git.*)\$

  ErrorLog \${APACHE_LOG_DIR}/webmail-error.log
  CustomLog \${APACHE_LOG_DIR}/webmail-access.log combined
</VirtualHost>
EOF
a2ensite -q parkshare-mail
apache2ctl configtest && systemctl reload apache2

#5. fail2ban: ban IPs with wrong webmail passwords
# (Dovecot only sees 127.0.0.1 for webmail logins, so its own jail cannot)
log "fail2ban jail roundcube-auth"
put "$JAIL" <<EOF
# Written by deploy/setup-webmail.sh
[roundcube-auth]
enabled  = true
port     = http,https
filter   = roundcube-auth
logpath  = $RC_LOG_DIR/errors.log
backend  = auto
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
changed "$JAIL" && systemctl reload fail2ban

#6. Daily backup of config + DB (kept 14 days, next to the other backups)
log "Daily webmail backup in $BACKUP_DIR"
mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
put "$BACKUP_CRON" 755 <<EOF
#!/bin/sh
# Written by deploy/setup-webmail.sh
set -e
D=$BACKUP_DIR; T=\$(date +%F)
umask 077
sqlite3 "$RC_DB" ".backup '\$D/webmail-db-\$T.sqlite'"
tar -czf "\$D/webmail-config-\$T.tar.gz" -C / etc/roundcube \
  etc/php/$PHP_VER/fpm/pool.d/roundcube.conf etc/apache2/sites-available/parkshare-mail.conf \
  etc/fail2ban/jail.d/parkshare-webmail.local
find "\$D" -type f -name 'webmail-*' -mtime +14 -delete
EOF

#7. Checks
log "Checks"
PAGE=$(curl -fsS --resolve "$MAIL_HOST:443:127.0.0.1" "https://$MAIL_HOST/" || true)
if grep -q 'rcmloginuser' <<<"$PAGE"; then echo "Login page: OK"; else warn "Login page not shown: tail /var/log/apache2/webmail-error.log $RC_LOG_DIR/errors.log"; fi
CODE=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$MAIL_HOST:443:127.0.0.1" "https://$MAIL_HOST/installer/")
[[ "$CODE" == 404 ]] && echo "Installer: not reachable (404)" || warn "/installer/ answered $CODE, expected 404"
CODE=$(curl -s -o /dev/null -w '%{http_code}' --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/roundcube/")
[[ "$CODE" != 200 ]] && echo "Main site /roundcube: not served ($CODE)" || warn "https://$DOMAIN/roundcube/ serves Roundcube: a2disconf roundcube"
fail2ban-client status roundcube-auth | sed -n 's/^.*\(Currently banned\|Total failed\)/  \1/p' || warn "fail2ban jail roundcube-auth is not running"

cat <<EOF

================================================================
 Webmail: https://$MAIL_HOST
   user: support    password: $MAIL_PASS_SUPPORT
   user: noreply    password: $MAIL_PASS_NOREPLY
 (passwords are also in $SECRETS)
----------------------------------------------------------------
EOF
if (( ${#CHANGED[@]} )); then
  printf ' Changed this run:\n'; printf '   %s\n' "${CHANGED[@]}"
else
  echo " Nothing changed this run."
fi
echo "================================================================"
