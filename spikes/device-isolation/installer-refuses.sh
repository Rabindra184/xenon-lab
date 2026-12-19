#!/bin/sh
# ideviceinstaller for the Node that refuses to remove the probe while $ISO_STATE/refuse-remove exists.
case "$*" in
  *uninstall*xenonisoprobe*) [ -e "$ISO_STATE/refuse-remove" ] && { echo "ERROR: refused for the test" >&2; exit 1; } ;;
esac
exec ideviceinstaller "$@"
