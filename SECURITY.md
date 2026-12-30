# Security

Please report vulnerabilities privately through *Security*, *Report a vulnerability* on the GitHub page of this repository,
not in a public issue. Include the steps to reproduce, but no real tokens or messages. Only the current `main` branch is
supported.

Of particular interest:

- a way to send or change something in Slack without a confirmation,
- a way to get the token out: into output, logs, the audit log, or to an address other than Slack,
- content of a Slack message, or a chosen display name, that changes the target, the thread or the confirmation of a
  command, runs a command, or forges output of the tools,
- messages or the audit log being readable for other users of the same machine.

If your own token leaked: revoke it on the page of your app at <https://api.slack.com/apps> under *OAuth & Permissions*,
install the app again and put the new token into `.env`.

The limits of the design are described under "Security model" in the [README](README.md).
