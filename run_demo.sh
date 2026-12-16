#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
export PORT="${PORT:-8000}"
py=python3
command -v python3 >/dev/null || py=python
base="http://127.0.0.1:$PORT"
pids=()
cleanup() {
  trap - EXIT INT TERM
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM
"$py" -u server.py &
server=$!
pids+=("$server")
"$py" - "$base" <<'PY'
import sys, time, urllib.request
for _ in range(100):
    try:
        urllib.request.urlopen(sys.argv[1]+"/", timeout=1).close()
        break
    except OSError:
        time.sleep(.1)
else:
    sys.exit("Server did not start")
PY
kill -0 "$server"
common=(run --demo-owner --server "$base" --radio-dir phone_os_radio)
"$py" -u agent.py "${common[@]}" --hardware-id AEGIS-DEMO-001 --name "Demo phone" --data-dir phone_os &
pids+=("$!")
"$py" -u agent.py "${common[@]}" --hardware-id AEGIS-HELPER-001 --name "Relay phone" --model "Aegis Mini" --seed 73 --speed .25 --battery 76 --data-dir phone_os_helper --relay-for AEGIS-DEMO-001 &
pids+=("$!")
echo "$base · demo@aegis.os / demo1234"
while true; do
  for pid in "${pids[@]}"; do kill -0 "$pid" || exit 1; done
  sleep 1
done
