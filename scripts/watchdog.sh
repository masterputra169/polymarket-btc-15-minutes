#!/bin/bash
set -u

ENV_FILE="/opt/polybtc15/bot/.env"
TOKEN=$(grep -m1 '^TELEGRAM_BOT_TOKEN=' "$ENV_FILE" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d '\r')
CHAT=$(grep -m1 '^TELEGRAM_CHAT_ID=' "$ENV_FILE" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d '\r')
DASH=$(grep -m1 '^DASHBOARD_URL=' "$ENV_FILE" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d '\r')
if [ -z "$DASH" ]; then
  DASH=$(cat /opt/polybtc15/.tunnel-url 2>/dev/null || true)
fi

BOTS=(
  "polybtc15-bot|BTC|/opt/polybtc15/bot/data/ptb_health.jsonl"
  "polyeth15-bot|ETH|/opt/polybtc15/bot/data-eth/ptb_health.jsonl"
  "polysol15-bot|SOL|/opt/polybtc15/bot/data-sol/ptb_health.jsonl"
)

for entry in "${BOTS[@]}"; do
  IFS='|' read -r svc asset file <<< "$entry"
  systemctl is-enabled --quiet "$svc" 2>/dev/null || continue

  CODE=0
  node --env-file="$ENV_FILE" /opt/polybtc15/bot/scripts/botLiveness.mts --file "$file" >"/tmp/polybot-liveness-${asset}.json" 2>/dev/null || CODE=$?
  if [ "$CODE" != "0" ]; then
    logger -t polybot-watchdog "$svc ($asset) liveness exit $CODE — restarting"
    if [ -n "$TOKEN" ] && [ -n "$CHAT" ]; then
      LINK="$DASH"
      if [ -n "$LINK" ] && [ "$asset" != "BTC" ]; then
        case "$LINK" in
          *\?*) LINK="${LINK}&market=${asset}" ;;
          *)    LINK="${LINK}?market=${asset}" ;;
        esac
      fi
      MSG="🚨 <b>${asset}15m watchdog</b>%0A🧠 $svc liveness exit $CODE at $(date -u +%FT%TZ)%0A♻️ Restarting bot now."
      [ -n "$LINK" ] && MSG="$MSG%0A%0A🌐 <a href='$LINK'>Dashboard (${asset})</a>"
      curl -s -m 10 -X POST "https://api.telegram.org/bot$TOKEN/sendMessage" -d chat_id="$CHAT" -d parse_mode=HTML --data-urlencode text="$(echo -e "$MSG" | sed 's/%0A/\n/g')" >/dev/null 2>&1 || true
    fi
    systemctl restart "$svc"
  fi
done
