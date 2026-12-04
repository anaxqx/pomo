#!/bin/sh
# Builds the menu bar timer. Run once per machine; the binary is per-architecture
# and deliberately not committed.
set -e
cd "$(dirname "$0")"
swiftc -O -framework Cocoa -o menubar-pet PetMenuBar.swift
echo "built: $(pwd)/menubar-pet"
echo "verify drawing: ./menubar-pet --render /tmp/pomo-timer-render"
echo "verify server:  ./menubar-pet --check"
