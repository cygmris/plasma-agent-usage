#!/bin/bash
# Runs the QML integration tests offscreen. Needs qml6 + Plasma5Support.
set -u
cd "$(dirname "$0")"
rc=0
for t in cache_isolation.qml; do
    dir=$(mktemp -d)
    QT_FORCE_STDERR_LOGGING=1 QT_LOGGING_RULES="qml.warning=true;js.warning=true;default.warning=true" \
        QT_QPA_PLATFORM=offscreen timeout 30 qml6 "$t" -- "$dir" 2>&1 | grep -E "PASS|FAIL|Error|error" || true
    [ "${PIPESTATUS[0]}" -eq 0 ] || rc=1
done
exit $rc
