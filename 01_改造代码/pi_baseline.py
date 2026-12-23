"""Custom pi agent: install Node 22 + pi WITHOUT hitting github.com.

Harbor's built-in Pi agent installs nvm from raw.githubusercontent.com, which
hangs under this network (intermittent DNS pollution of github.com). This
subclass installs Node 22 from nodejs.org (reachable) and pi from the npm
registry (reachable), then writes a ~/.nvm/nvm.sh shim that only exports the
Node path — so the inherited run()/get_version_command() code paths (which
source ~/.nvm/nvm.sh) keep working unchanged.

Usage:
    PYTHONPATH=/mnt/c/.../scripts harbor run \
      --agent "pi_baseline:PiBaseline" ...
"""

import shlex
from typing import override

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment

_NODE_VERSION = "v22.23.5"


class PiBaseline(Pi):
    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl",))
        version_spec = f"@{self._version}" if self._version else "@latest"
        package_name = self._package_name()

        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                'mkdir -p /tmp/node22 "$HOME/.nvm"; '
                'arch=$(uname -m); case "$arch" in '
                "  x86_64) narch=x64;; aarch64|arm64) narch=arm64;; "
                '  *) echo "unsupported arch $arch" >&2; exit 1;; esac; '
                f"curl -fsSL https://nodejs.org/dist/{_NODE_VERSION}/"
                f"node-{_NODE_VERSION}-linux-$narch.tar.gz "
                "| tar -xz -C /tmp/node22 --strip-components=1; "
                'printf \'export PATH="/tmp/node22/bin:$PATH"\\n\' > "$HOME/.nvm/nvm.sh"; '
                '. "$HOME/.nvm/nvm.sh"; '
                f"npm install -g --ignore-scripts {package_name}{version_spec} && "
                "pi --version"
            ),
        )

