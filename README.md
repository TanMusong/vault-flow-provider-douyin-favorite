# Douyin Favorites Download

[简体中文](README_ZH.md) | English

Convert Douyin favorites into a download task flow — the Douyin data-source provider for [Vault Flow](https://github.com/TanMusong/vault-flow).

## What is this

Periodically fetches the Douyin "My Favorites" list and describes every item as a download request for the Vault Flow core to fetch and archive; successfully downloaded items are automatically unfavorited. Videos and image notes are supported, with filenames built as `desc_awemeId`.

The core handles transfer, concurrency, retries, download records and preview; this package only collects and describes.

## Install

- **Web UI (recommended)**: open the Vault Flow "Providers" page and install/update "Douyin Favorites Download".
- **Manual**: download `provider.zip` from [Releases](https://github.com/TanMusong/vault-flow-provider-douyin-favorite/releases) and import it on the Providers page.

## Login & configuration

| Field | Description |
|-------|-------------|
| Cookie | Paste Douyin web cookies, or use the QR button to log in by scanning with the Douyin app |
| Task Name | Used as the `{task}` variable in the download path |
| Download Path Template | Storage path relative to the download directory; variables: `{type}/{task}/{id}/{author}/{author_id}` |

Login state lives in the task's browser context (`BrowserContext`), never in config. When it expires the task is marked "login expired" and its schedule pauses until the user logs in again.

## Development

```bash
npm ci
npm run build
```

Implements the `VaultProvider` interface from `@vault-flow/provider-api`;
see [vault-flow-provider-api](https://github.com/TanMusong/vault-flow-provider-api) for the API reference.

## License

MIT
