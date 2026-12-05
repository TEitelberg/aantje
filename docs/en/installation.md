# Installation

The extension is called aantje-dev and its id is `teitelberg.aantje-dev`. Desktop VS Code installs it from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=teitelberg.aantje-dev); editors that use the [Open VSX Registry](https://open-vsx.org/extension/teitelberg/aantje-dev) (VSCodium, code-server) install it by id from there. The Visual Studio Marketplace does not allow the name aantje, which is why the extension carries `-dev`; the product, its settings (`aantje.*`), its commands and its view keep the name aantje. Each release also has one VSIX per platform, because the package contains the native DuckDB engine of that platform. Download it from the [releases page](https://github.com/TEitelberg/aantje/releases) to install from a file.

Versions up to 0.3.0 were published as `teitelberg.aantje`: see [Coming from teitelberg.aantje](#coming-from-teitelbergaantje).

## Platforms

| Package                                 | Runs on                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------- |
| `aantje-dev-win32-x64-<version>.vsix`   | Desktop VS Code on Windows x64                                            |
| `aantje-dev-win32-arm64-<version>.vsix` | Desktop VS Code on Windows on Arm                                         |
| `aantje-dev-linux-x64-<version>.vsix`   | Desktop VS Code on Linux x64 with glibc, and code-server on Linux x64     |
| `aantje-dev-linux-arm64-<version>.vsix` | Desktop VS Code on Linux arm64 with glibc, and code-server on Linux arm64 |

macOS and Alpine (musl) are not supported. The extension needs VS Code 1.140 or newer. The other requirements (DuckDB extensions, Jupyter) are in the [README](../../README.md#requirements).

Install the package of the platform that runs the **extension host**. In code-server or a remote window that is the server, not the computer with the browser. A registry hands out the package of the right platform by itself; only an installation from a file needs the right file.

## Install

Desktop VS Code: open the Extensions view, search for `aantje-dev` and choose **Install**, or use the command line:

```bash
code --install-extension teitelberg.aantje-dev
```

Editors that use Open VSX, by id:

```bash
codium --install-extension teitelberg.aantje-dev
code-server --install-extension teitelberg.aantje-dev
```

From a VSIX of your platform, for a machine that reaches no registry or to try a package:

```bash
code --install-extension aantje-dev-win32-x64-0.4.0.vsix
```

Or open the Extensions view, choose `...` (Views and More Actions), then **Install from VSIX...**, and select the file. Reload the window afterwards. Installing a newer VSIX over an older one updates it; `code --uninstall-extension teitelberg.aantje-dev` removes it.

code-server:

```bash
code-server --install-extension aantje-dev-linux-x64-0.4.0.vsix
```

Add `--extensions-dir <dir>` for a non-default extensions directory. Run the command as the user that runs code-server. Reload the browser tab afterwards. In a container the extension is gone when the container is re-created, so install it while you build the image.

VS Code does not compare the platform of a VSIX with the platform of the host. A package of the wrong platform installs without a message; the first DuckDB connection then reports "The native DuckDB engine could not be loaded on this platform". Remove the extension and install the right package.

## Coming from teitelberg.aantje

Up to version 0.3.0 the extension had the id `teitelberg.aantje`. Uninstall it, then install `teitelberg.aantje-dev`; with both installed, the two would register the same commands and views. For VS Code the new id is a different extension, so what it stores per extension does not carry over.

**What stays.** Every setting with the prefix `aantje.` lives in your `settings.json` under its own name, so the connections, the Iceberg targets, the folders of the templates and all other settings work as before. Your lakes, your files, notebooks and exports are not touched either.

**What does not carry over.** VS Code keeps the secret storage, the global state and the workspace state per extension id, and the new id starts with empty ones:

- Secret storage (aantje asks again, or you set them again):
  - the passwords of PostgreSQL connections and the tokens of Quack connections;
  - the sign-in values of the storage of a connection (keys, secrets, tokens of S3, Azure and OneLake);
  - the credentials that **Set S3 Credentials...** saved;
  - the secrets of Iceberg targets;
  - the passwords of Azure and AWS lakes whose creation had not finished.
- Global state:
  - the query history, the favourites, the commit messages and the MCP Query History of every connection;
  - the views that you trust (aantje asks before it resolves views again);
  - the record of the lakes that aantje created in Azure or AWS: **Delete Azure DuckLake...**, **Delete AWS DuckLake...** and **Allow My IP** are not offered for them any more, and **Finish Creating ... DuckLake...** no longer finds a creation that was still running; the resources stay in your cloud account, so delete or change them there;
  - the records of the Iceberg copies and of the syncs that failed, so a report shows no copy until the next sync writes it (the Iceberg tables stay where they are);
  - your own and imported SQL templates and the count of how often you used each template; **Export...** them as `.sql` files from the old extension first and import them again;
  - the key columns that you chose for Data Compare, the switch for the statistics of the columns of a grid, the number of days of Inactive Tables, and the ids that aantje remembers for connections without an `id`;
  - the one-time hint to add the MCP server to Claude Code.
- Workspace state: the filters of the explorer tree, per workspace.

Two more things belong to the id and are not aantje's data: the entry `aantje` in the configuration of Claude Code points to the bridge in the global storage folder of the old id, so run **aantje: Add MCP Server to Claude Code** again; and VS Code asks once more whether the extension may use your Microsoft account for the sign-in to Azure and OneLake.

## Settings are machine scope

Every setting of aantje has machine scope: a workspace or a folder cannot change it, so a repository you open cannot add a connection or redirect the S3 endpoint ([Security](security.md)). The settings are stored where the extension host runs:

- In desktop VS Code in the user settings (`settings.json`).
- In code-server in the machine settings `Machine/settings.json` inside the user data directory (`--user-data-dir`, by default `~/.local/share/code-server`).

The Add Connection wizard writes `aantje.connections` there. The password or Quack token is never part of it; it goes to the secret storage ([Connections](connections.md), [Security](security.md)).

## Preconfigure connections

An administrator can provide connections without a password by putting `aantje.connections` into the machine settings before the first start, for example while building an image:

```json
{
  "aantje.connections": [
    {
      "name": "Example Lakehouse",
      "kind": "postgres",
      "host": "postgres",
      "database": "ducklake",
      "user": "ducklake"
    }
  ],
  "aantje.s3.endpoint": "http://minio:9000"
}
```

The entry is valid without `id`, `port` and `ssl` (see [Connections](connections.md#settings-format) for the defaults). The first connect asks the user for the password and stores it in the secret storage. If you write the file from a start script, merge into it: keep an `aantje.connections` array that users already have, and keep the file on a volume if the container is re-created. The format of each entry is in the [README](../../README.md#connection-profiles).

## Offline use

DuckDB downloads the extensions `ducklake`, `postgres`, `sqlite` or `quack`, `httpfs` and, for an Azure lake, `azure` on first use. On a machine without internet access, copy them into a directory and set `aantje.duckdb.extensionDirectory` to it ([Data access](data-access.md#extension-directory-and-offline-use)). Browsing the tree needs no download, except for a Quack catalog, whose explorer needs the `quack` extension.
