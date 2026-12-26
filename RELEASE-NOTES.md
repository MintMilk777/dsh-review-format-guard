## v0.1.4

DSH now gets a single decision even when a gateway splits the JSON across consecutive text blocks. The plugin accepts the result only if the entire response forms one valid verdict. A valid denial still ends the review.

Retries share a 180-second deadline by default. The plugin honors wait times for temporary HTTP 429 and 503 errors and stops when the gateway reports a missing model or channel.

Tested on Windows with DSH 0.3.0-rc.4 and 0.3.0-rc.5.

Enter `dsh-review-format-guard@0.1.4` in the DSH plugin manager or select the attached `dsh-review-format-guard-0.1.4.tgz`. [Install and uninstall](https://github.com/MintMilk777/dsh-review-format-guard/blob/v0.1.4/INSTALL.en.md)

---

部分中转服务会把一条审查结论拆成几段返回。现在插件会合并连续的正文块，只有整段内容恰好构成一个有效结论才会交给 DSH。收到有效拒绝后仍会立即结束审查。

所有尝试默认共用 180 秒。遇到临时限流或服务故障（HTTP 429、503）时，插件会按上游要求等待。网关明确提示模型或渠道不可用时，直接停止重试。

已在 Windows 上用 DSH 0.3.0-rc.4 和 0.3.0-rc.5 验证。

在 DSH 插件页面输入 `dsh-review-format-guard@0.1.4`，或选择附件 `dsh-review-format-guard-0.1.4.tgz`。[安装与卸载](https://github.com/MintMilk777/dsh-review-format-guard/blob/v0.1.4/INSTALL.md)
