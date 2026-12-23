"""Harbor agent class for the *gated* pi-agent (assignment-2 treatment).

It is identical to the baseline ``PiNoGithub`` agent except that, before the
run starts, it installs ``verify_gate.ts`` into the global pi extension
directory and substitutes the ablation mode into the extension source.

Usage:
    PYTHONPATH=~/agent-eval harbor run \
      -a pi_gated:PiGated --ak version=1.6.0 ...
"""

import base64
import os
from pathlib import Path
from typing import override

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment

NODE_VERSION = "v22.23.5"
EXTENSION_FILENAME = "verify_gate.ts"


class PiGated(Pi):
    @override
    async def install(self, environment: BaseEnvironment) -> None:
        """Same node/npm install path as the baseline agent (nodejs.org, no github)."""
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
                f"curl -fsSL https://nodejs.org/dist/{NODE_VERSION}/"
                f"node-{NODE_VERSION}-linux-$narch.tar.gz "
                "| tar -xz -C /tmp/node22 --strip-components=1; "
                'printf \'export PATH="/tmp/node22/bin:$PATH"\\n\' > "$HOME/.nvm/nvm.sh"; '
                '. "$HOME/.nvm/nvm.sh"; '
                f"npm install -g --ignore-scripts {package_name}{version_spec} && "
                "pi --version"
            ),
        )

    @override
    async def run(self, instruction, environment: BaseEnvironment, context) -> None:
        mode = (os.environ.get("PI_GATE_MODE") or "full").strip()
        if mode not in {"full", "contract"}:
            raise ValueError(f"unsupported PI_GATE_MODE: {mode}")

        source = Path(__file__).with_name(EXTENSION_FILENAME).read_text(encoding="utf-8")
        source = source.replace('"__GATE_MODE__"', f'"{mode}"')
        payload = base64.b64encode(source.encode("utf-8")).decode("ascii")

        # Global extension directory: auto-discovered by pi in --print mode.
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                'mkdir -p "$HOME/.pi/agent/extensions"; '
                f'printf %s {payload} | base64 -d > '
                f'"$HOME/.pi/agent/extensions/{EXTENSION_FILENAME}"; '
                f'wc -c "$HOME/.pi/agent/extensions/{EXTENSION_FILENAME}"'
            ),
        )
        await super().run(instruction, environment, context)
