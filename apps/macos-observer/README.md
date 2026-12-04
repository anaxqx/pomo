# Optional macOS device observer

The collector runs when launched explicitly. Enable the candidate's observer
server in live mode and configure the same separate `POMO_OBSERVER_TOKEN`
for the server and collector. The default collector endpoint is
`http://127.0.0.1:4427/observer/ingest`; `POMO_OBSERVER_ENDPOINT` can
override it.

```sh
node bin/cyberboss.js observer-server --live
```

In a separate terminal with the candidate-only token configured, run the
collector. The optional Swift helper reports main-display sleep status.

```sh
./apps/macos-observer/build-helper.sh
node apps/macos-observer/observer.js --once
```

The collector sends the existing coarse signals for idle time, screen lock,
display state, audio activity, power, battery and remote-session presence.
An optional network map resolves the gateway locally to a semantic label.
The transmitted device ID is random and the default label is `mac`.
Use `POMO_OBSERVER_DEVICE_ID` for a custom label.
Identity and pending snapshots are kept in the candidate's ignored
`.state/device-observer/` directory by default. Use `--once --print` for
a local dry run without sending a snapshot.
