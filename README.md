# DSH Review Format Guard

[中文](README-zh-CN.md) · [Install and uninstall](INSTALL.en.md) · [Troubleshooting](docs/TROUBLESHOOTING.en.md) · [Compatibility and tests](COMPATIBILITY.en.md)

A small plugin for DeepSeek Harness (DSH) that checks auto-review responses and retries malformed results.

Some third-party API gateways return prose, Markdown, tool-call markup, or incomplete JSON when DSH expects a review decision. This can stop a tool before it runs. The plugin handles a limited set of formatting problems and makes failed reviews easier to diagnose.

## Install

In the DSH plugin manager, enter **`dsh-review-format-guard@latest`**. For an offline install, select the `.tgz` file from [GitHub Releases](https://github.com/MintMilk777/dsh-review-format-guard/releases) without unpacking it.

For `dsh web`, run the following command.

```sh
dsh plugin --profile web add dsh-review-format-guard@latest --ignore-scripts
```

See the [installation guide](INSTALL.en.md) for Desktop, upgrades and removal.

Restart DSH if prompted, check that the plugin is enabled, and keep the conversation in **Auto review** mode. A simple first check is “Show the current working directory without changing any files.”

## What it does

- Recognizes supported native review requests across provider and model routes.
- Sends the original ordered review first. If formatting fails under a known policy, a retry can clarify which tool call is pending. The policy, history, roles and arguments stay intact.
- Checks the full response. It can remove a surrounding JSON code fence, whitespace or a leading byte-order mark. It joins consecutive text blocks only if they form one valid decision.
- Retries missing, malformed, or conflicting results within fixed limits. A valid denial is returned without retrying for an allow.
- Distinguishes stream failures such as missing conclusions, conflicting snapshots, unexpected action blocks, and missing finish events. Logs contain fixed error categories and timing, not raw conversations or replies.

The plugin uses DSH's standard plugin interface. DSH's authorization policy and permission settings remain in control.

## Waiting and failures

If the gateway reports that the model is missing or has no available channel, the plugin stops after that response. Other temporary service errors can still be retried.

All attempts share a 180-second deadline by default. Each attempt allows 120 seconds for the first meaningful content and 30 seconds between updates. If a gateway asks the client to wait after a temporary HTTP 429 or 503 error, the plugin respects that delay within the same deadline.

If a provider explicitly rejects the temperature parameter, a retry can omit it and use the provider's default. Cancellation, authentication failures, quota exhaustion, and other invalid requests end the review. See the [troubleshooting guide](docs/TROUBLESHOOTING.en.md) and [implementation notes](docs/TECHNICAL.en.md).

If no valid result is obtained, the review still fails. The plugin never extracts an approval from prose, reasoning, or tool-call markup.

## Compatibility

Tested on Windows with DSH **0.3.0-rc.4** and **0.3.0-rc.5**. The plugin recognizes both the ordered review format and the older four-section format. It checks the request at runtime and passes unrecognized requests through to DSH.

See [Compatibility](COMPATIBILITY.en.md) for the tested scope. Correct JSON does not guarantee a correct authorization judgment, and retries cannot restore an unavailable upstream model.

## Development and feedback

From the source checkout, run `npm test` with Node.js 22.19.0 or newer. No dependencies, API key, or DSH installation are needed for the offline suite. Optional host checks are described in [CONTRIBUTING.en.md](CONTRIBUTING.en.md).

Report reproducible problems in [Issues](https://github.com/MintMilk777/dsh-review-format-guard/issues), with credentials and private content removed.

Initiated and maintained by MintMilk777, with development and testing assistance from OpenAI Codex.

[MIT](LICENSE). The source test fixtures retain [DeepSeek's MIT notice](https://github.com/MintMilk777/dsh-review-format-guard/blob/main/fixtures/LICENSE.deepseek).
