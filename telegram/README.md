# Telegram transport for DerpMessenger

The main application and its launch commands are in [the project README](../README.md). This package provides the Telegram transport, synchronization engine, account adapter, fixtures and upstream regression tests.

From the project root:

```sh
vp run build:telegram
vp run test:telegram-server
vp run test:telegram
```

Inspect a saved diagnostic archive with `vp -C telegram run tvbug report.tvbug`. The command checks its ZIP structure, size limits, checksums, manifest, replay data and privacy constraints. [Upstream revision and test coverage](UPSTREAM.md)
