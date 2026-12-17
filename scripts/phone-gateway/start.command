#!/bin/bash
# Double-click to start. caffeinate keeps the Mac awake while it runs.
cd "$(dirname "$0")" && exec caffeinate -i /usr/bin/python3 gateway.py
