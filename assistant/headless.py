"""Run the shared JS tools against the Python host over process-private pipes."""
import json
import os
import subprocess
from pathlib import Path


class HeadlessConsole:
    def __init__(self, options):
        try:
            from dsp408_controller.browser_host import BrowserHost
        except ImportError:
            raise ImportError("Install dsp408-controller-python in the MCP environment for standalone mode.") from None
        self.host = BrowserHost()
        self.allow_apply = options.enable_apply
        if options.tcp:
            self.target = {"transport": "tcp", "address": options.tcp, "port": options.dsp_port}
        else:
            self.target = {"transport": "simulation" if options.simulate else "usb", "id": options.simulate or options.usb}
        self.worker = None

    def start(self):
        description = self.host.connect(self.target)
        try:
            self.worker = subprocess.Popen(
                ["node", "--experimental-default-type=module", Path(__file__).with_name("standalone.mjs")],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8",
                env={k: v for k, v in os.environ.items() if k.upper() in {"PATH", "SYSTEMROOT", "TEMP", "TMP", "LANG"}},
            )
            self.send({"description": description, "enableApply": self.allow_apply})
        except BaseException:
            self.close()
            raise

    def send(self, value):
        self.worker.stdin.write(json.dumps(value, allow_nan=False) + "\n")
        self.worker.stdin.flush()

    def call(self, name, args):
        if self.worker is None:
            self.start()
        try:
            self.send({"name": name, "arguments": args})
            while True:
                line = self.worker.stdout.readline(262145)
                if not line.endswith("\n"):
                    raise OSError("The local DSP tool worker stopped.")
                message = json.loads(line)
                if "result" in message:
                    return message["result"]
                if "error" in message:
                    raise ValueError(message["error"])
                op = message["operation"]
                try:
                    if message["method"] == "read" and op in {
                        "status", "capabilities", "crossovers-json", "links-json", "fir-mode-json"
                    }:
                        result = self.host.read(op, message.get("query", {}))
                    elif message["method"] == "write" and op == "crossover" and self.allow_apply:
                        result = self.host.write(op, message["body"])
                    else:
                        raise ValueError("Unavailable standalone DSP operation.")
                    self.send({"result": result})
                except (ValueError, RuntimeError, OSError) as exc:
                    self.send({"error": str(exc)})
        except (BrokenPipeError, OSError):
            self.close()
            raise

    def close(self):
        if self.worker:
            self.worker.stdin.close()
            try:
                self.worker.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.worker.kill()
                self.worker.wait()
            self.worker.stdout.close()
            self.worker = None
        self.host.disconnect()
