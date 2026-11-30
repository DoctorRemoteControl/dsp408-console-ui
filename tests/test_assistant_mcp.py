"""Use an actual MCP client and a native DSP simulator without a browser."""
import asyncio
import json
import sys
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "assistant" / "mcp_stdio.py"


class StdioTests(unittest.IsolatedAsyncioTestCase):
    async def test_headless_simulator_uses_the_shared_tools(self):
        command = StdioServerParameters(command=sys.executable, args=[str(SERVER), "--simulate", "4x4MINI V010"])
        async with stdio_client(command) as streams, ClientSession(*streams) as session:
            await session.initialize()
            catalogue = json.loads((ROOT / "web" / "assistant-tools.json").read_text())
            advertised = await session.list_tools()
            self.assertEqual({t.name: t.inputSchema for t in advertised.tools},
                             {t["name"]: t["inputSchema"] for t in catalogue})
            status = await session.call_tool("dsp_status", {})
            self.assertFalse(status.isError, status.content)
            self.assertEqual(status.structuredContent["firmware"], "4x4MINI V010")
            filters = await session.call_tool("dsp_read_crossovers", {})
            self.assertFalse(filters.isError, filters.content)
            self.assertIn("Out1", filters.content[0].text)
            invalid = await session.call_tool("dsp_propose_crossover", {"channel": "Out1"})
            self.assertTrue(invalid.isError)
            forbidden = await session.call_tool("dsp_apply_crossover", {"proposal_id": "unknown"})
            self.assertTrue(forbidden.isError)

    async def test_stdio_and_service_dispatch_to_the_paired_console(self):
        sys.path.insert(0, str(ROOT / "assistant"))
        self.addCleanup(sys.path.remove, str(ROOT / "assistant"))
        import service

        with TemporaryDirectory() as directory:
            path = Path(directory) / "token"
            token = service.read_token(path, create=True)
            with service.make_server("127.0.0.1", 0, token) as companion:
                thread = threading.Thread(target=companion.serve_forever, kwargs={"poll_interval": 0.02})
                thread.start()
                try:
                    owner = companion.broker.attach()["session"]
                    port = companion.server_port
                    for flags, env in [(["--token-file", str(path)], None),
                                       (["--token-env"], {"DSP408_PAIRING_TOKEN": token})]:
                        command = StdioServerParameters(command=sys.executable, env=env, args=[
                            str(SERVER), "--companion", f"http://127.0.0.1:{port}", *flags])
                        async with stdio_client(command) as streams, ClientSession(*streams) as session:
                            await session.initialize()
                            request = asyncio.create_task(session.call_tool("dsp_status", {}))
                            job = await asyncio.to_thread(companion.broker.poll, owner)
                            self.assertEqual(job["name"], "dsp_status")
                            result = {"firmware": "DSP408 V0104", "channels": [{"id": "Out1", "name": "Sub"}]}
                            companion.broker.result({"session": owner, "id": job["id"], "result": result})
                            response = await request
                            self.assertFalse(response.isError, response.content)
                            self.assertEqual(response.structuredContent, result)
                finally:
                    companion.shutdown()
                    thread.join()

    async def test_paired_mode_offline_still_advertises_tools_and_reports_unavailable(self):
        with TemporaryDirectory() as directory:
            command = StdioServerParameters(command=sys.executable, args=[
                str(SERVER), "--token-file", str(Path(directory) / "missing")])
            async with stdio_client(command) as streams, ClientSession(*streams) as session:
                await session.initialize()
                self.assertGreater(len((await session.list_tools()).tools), 0)
                reply = await session.call_tool("dsp_status", {})
                self.assertTrue(reply.isError)
                self.assertFalse((Path(directory) / "missing").exists())
