# Pomo macOS menu-bar timer

From the candidate repository root, build and launch the original menu-bar
timer with the macOS Command Line Tools.

```sh
./apps/menubar-pet/build.sh
./apps/menubar-pet/menubar-pet
```

The menu bar timer defaults to `http://127.0.0.1:4426`. Set a different
candidate service address with `--url` or `POMO_TIME_MANAGER_URL`. The
timer reads the original server countdown payload and can pause, resume or
stop the active session in Pomo. Its third-party desktop bridge is optional.

Use `--check` to verify the connection without opening the menu bar item.
Use `--render /tmp/pomo-timer-render` to render the timer rings without
capturing the desktop.
