#!/usr/bin/env bash
# Compatibility entry point for old schedules. No log, lock or source request.
printf '%s\n' 'FRED copy refresh is retired. Remove this schedule.' >&2
exit 2
