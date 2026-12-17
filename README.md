# GitHub Clone Tracker (VS Code Extension)

GitHub permanently deletes repository clone traffic after **14 days**. **GitHub Clone Tracker** automatically archives your daily clone counts locally inside VS Code so you can track lifetime clones across all of your repositories—with zero backend servers and zero Personal Access Tokens.

![GitHub Clone Tracker Dashboard - Overview](assets/dashboard1.png)

![GitHub Clone Tracker Dashboard - Repositories](assets/dashboard2.png)

## Features

* **All-Time Clone History:** Automatically merges GitHub's rolling 14-day traffic window into a permanent local JSON ledger on startup and every 6 hours.
* **One-Click GitHub Sign-In:** Uses VS Code's built-in GitHub authentication—no manual tokens or API keys to generate.
* **Tracks All Your Repos Automatically:** Monitors every public and private repository where you have push access (no need to keep every repo open).
* **Live Status Bar Counter:** Displays the all-time clone count for your currently open workspace repo, or your combined total across all repos.
* **Interactive Dashboard & CSV Export:** View daily clone bar charts per repo, search/filter repos, and export your full dataset to CSV anytime.
* **100% Local & Private:** Your clone history and GitHub session never leave your machine.

---

## How to Install

### Step 1: Download the Extension

Go to the [**Releases**](https://github.com/daksh1905/github-clone-tracker/releases/latest) page and download the latest `github-clone-tracker-1.0.0.vsix` file.

### Step 2: Install in VS Code

1. Open VS Code and open the **Extensions** panel (`Ctrl+Shift+X` on Windows/Linux or `Cmd+Shift+X` on macOS).
2. Click the **`...`** (Views and More Actions) menu at the top-right corner of the Extensions sidebar.
3. Select **Install from VSIX...** and pick the `.vsix` file you downloaded.

![Install from VSIX in VS Code](assets/install-vsix.png)

*(Alternative via terminal:)*

```bash
code --install-extension github-clone-tracker-1.0.0.vsix
```

### Step 3: Connect GitHub & Open the Dashboard

1. Look at the **bottom-right corner** of VS Code's Status Bar and click **Track Clones** (it displays your live clone count once synced).
2. When VS Code prompts you to sign in with GitHub, click **Allow**.
3. Your dashboard will open automatically and start archiving daily clone counts for all your repositories.

![Click Track Clones in the VS Code Status Bar](assets/status-bar.png)

---

## Commands

Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) to run:

| Command | Description |
| :--- | :--- |
| `Clone Tracker: Open Dashboard` | Opens the interactive stats dashboard and bar chart |
| `Clone Tracker: Sync Now` | Manually fetches the latest 14-day clone data from GitHub |
| `Clone Tracker: Export History to CSV` | Exports all stored daily records across all repos to a `.csv` file |

## Settings

Customize under **Settings → Extensions → GitHub Clone Tracker**:

* `githubCloneTracker.autoSyncHours` (default: `6`) — Background sync interval in hours.
* `githubCloneTracker.includePrivate` (default: `true`) — Include or exclude private repositories.
* `githubCloneTracker.repoFilter` (default: `[]`) — Optional list of specific `owner/repo` names to track instead of all repos.

## Notes & Limitations

* **Open VS Code at least once every 14 days:** Because tracking runs locally with no external server, opening VS Code at least once every two weeks ensures no rolling 14-day GitHub window is missed.
* **Permissions:** GitHub's Traffic API only exposes clone stats for repositories where you have write/push access.

## License

MIT License — see [LICENSE](LICENSE) for details.