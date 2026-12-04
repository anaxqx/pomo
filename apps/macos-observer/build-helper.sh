#!/bin/sh
# Builds the display-state helper. Run once per machine; the observer reports
# display_state="unknown" until it exists, which is the honest degradation.
set -e
cd "$(dirname "$0")/helper"
swiftc -O -o display-state display-state.swift
echo "built: $(pwd)/display-state -> $(./display-state)"
