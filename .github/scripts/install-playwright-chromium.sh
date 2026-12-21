#!/usr/bin/env bash
set -euo pipefail

# Playwright's Ubuntu packages come from the distro archives. The GitHub
# runner's Microsoft product feed can fail apt update before they install.
sudo rm -f /etc/apt/sources.list.d/microsoft-prod.{list,sources}
npx playwright install --with-deps chromium
