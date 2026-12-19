#!/bin/sh
# adb for the Node (XENON_ADB) that refuses to clear the probe while $ISO_STATE/refuse-clear exists,
# and takes 20 s over it while slow-clear does, so that a cable can be pulled meanwhile.
case "$*" in
  *"pm clear"*iso.probe.base*)
    [ -e "$ISO_STATE/slow-clear" ] && sleep 20
    [ -e "$ISO_STATE/refuse-clear" ] && { echo "Failed"; exit 1; } ;;
esac
exec adb "$@"
