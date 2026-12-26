# Compatibility and tests

[中文](COMPATIBILITY.md) · [Home](README.md)

Version 0.1.4 passed host checks on Windows with DSH 0.3.0-rc.4 and 0.3.0-rc.5. It supports ordered review messages and the older four-section format. Installation has no DSH version restriction. Unrecognized requests pass through to DSH unchanged.

## What we tested

- 213 offline tests cover request recognition, strict JSON validation, streaming, valid denials, retries, cancellation and resource limits.
- 22 host checks use the DSH request renderer, plugin framework and decision parser to verify loading, unloading, retries and verdict handling.
- Simulated gateway tests covered unavailable channels, temporary outages and rate limits. A confirmed missing channel stopped after one request. Temporary failures could retry after the requested delay within the review deadline.

## DSH 0.4.0-alpha.1 (for reference only)

All eight checks passed in isolation using the official review components with simulated tool requests and model replies. Both native tools and PTC inner calls triggered review. Retries kept the selected review model, both for a dedicated model and for the shared auxiliary model. Valid denials passed through unchanged. Repeated format errors, an unavailable channel and provider cancellation never resulted in approval.

## Limits

A review needs a complete verdict. An HTTP 200 response can still end in a stream error. Heartbeats alone provide no decision to recover.

Format validation cannot tell whether a model made the right decision. The plugin preserves valid denials, uses the selected model and leaves DSH permissions unchanged. These checks cannot guarantee every provider, model or plugin combination will work.

[Install and uninstall](INSTALL.en.md) · [Troubleshooting](docs/TROUBLESHOOTING.en.md) · [Contributing](CONTRIBUTING.en.md)
