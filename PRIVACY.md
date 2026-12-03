# Privacy Policy for BrowserAgent

## Introduction

[BrowserAgent](https://github.com/holny/browser-agent) is an open-source AI web automation extension for Chrome and Edge. This Privacy Policy explains how it handles your data.

## Open source

BrowserAgent is licensed under the Apache License 2.0. All source code is public in the repository, so you can check everything this policy says.

## What stays in your browser

- BrowserAgent runs entirely in your browser. There is no BrowserAgent server, and no account.
- Your conversations, attachments, saved shortcuts, custom instructions, site settings and other settings are stored locally in your browser.
- Your logins and cookies never leave your browser through BrowserAgent.
- The values of password, payment-card and one-time-code fields are hidden from the AI model.

## What is sent to the developers

**Nothing through telemetry in this build.** Analytics is disabled in the code, including in self-builds configured with a PostHog host and key.

## What is sent to the providers and agents you choose

To work, BrowserAgent sends data directly from your browser, and only to the endpoints you configure:

- **Your model provider** (for example Anthropic, OpenAI, Google, OpenRouter, or a local server): your messages, your attachments, the content of the tabs the agent works in, and, for vision models, screenshots of those tabs.
- **Your voice model provider** (OpenAI or Google), only if you turn on voice input: the audio of each recording. Recordings are not kept.
- **Your external agent service** (an OpenCode-compatible V1 or V2 service you connect): task text and messages exchanged with the service. Delegated SubAgents may also receive a bounded snapshot of the active page. A V2 service with client-MCP browser tools can receive browser snapshots, other tool results and screenshots. The service runs its own tools (files, shell) on its machine; what it does with your data is governed by its own policy and your configuration.

How these providers and services handle your data is governed by their own policies and configuration. A local agent service may send data to a remote model provider or elsewhere through its tools.

## API keys and service passwords

- You provide your own API keys and service passwords.
- Keys and passwords are stored locally in `chrome.storage.local`. Imported provider keys and service passwords are bound to their endpoints; manually configured provider keys are not.
- Model requests carry the configured provider key, and redirects are refused rather than followed. Error handling sanitizes credentials, but upstream output may still contain sensitive data.
- A person with access to your browser profile can read stored keys from local storage. Endpoint binding is not encryption against the machine's owner.

## Deletion

Everything BrowserAgent stores — conversations, settings, keys — can be deleted in Settings → Data, or by removing the extension.
