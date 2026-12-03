# Security Policy

## Reporting a Vulnerability

If you find a security vulnerability, please **do not** disclose it in public issues, pull requests or discussions.

Report it through a [GitHub Security Advisory](https://github.com/holny/browser-agent/security/advisories/new), so it can be fixed before it is made public.

## Scope

- The extension and its browser-control layer, including permission enforcement and credential handling.
- The V1/V2 external agent clients (authentication, event parsing, model import).
- Packaging and build scripts.

The external agent services themselves and your model providers are out of scope; report issues in those projects to their maintainers.

## What we treat as security issues

- Credentials sent to a destination other than their bound endpoint, or echoed in any user-visible error.
- Permission bypass: a consequential browser action dispatched without the required approval.
- Page content escaping its untrusted boundary and reaching the model as instructions outside the marked page-content envelope.
