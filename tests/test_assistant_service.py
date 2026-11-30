"""Offline HTTP and Responses-protocol tests for the local assistant."""

import concurrent.futures
import http.client
import io
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "assistant"))
import service


class TokenTest(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "POSIX token file mode")
    def test_first_launch_creates_one_private_reusable_token(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "private" / "token"
            token = service.read_token(path, create=True)
            self.assertGreaterEqual(len(token), 40)
            self.assertEqual(service.read_token(path, create=True), token)
            self.assertEqual(service.read_token(path), token)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            link = path.parent / "linked"
            link.symlink_to(path)
            with self.assertRaises((ValueError, OSError)):
                service.read_token(link)
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                service.read_token(path)

    @unittest.skipUnless(os.name == "posix", "POSIX token file mode")
    def test_refuses_git_worktree_even_through_parent_symlink(self):
        with tempfile.TemporaryDirectory() as folder:
            checkout = Path(folder) / "checkout"
            checkout.mkdir()
            (checkout / ".git").write_text("gitdir: /elsewhere", encoding="utf-8")
            via = Path(folder) / "alias"
            via.symlink_to(checkout, target_is_directory=True)
            with self.assertRaises(ValueError):
                service.read_token(via / "config" / "token", create=True)
            self.assertEqual(list(checkout.iterdir()), [checkout / ".git"])

    def test_rejects_cleartext_remote_console_origin(self):
        with self.assertRaises(ValueError):
            service.make_server("127.0.0.1", 0, "placeholder", origins=["http://192.0.2.9"])

    def test_non_loopback_listener_requires_tls(self):
        with self.assertRaises(ValueError):
            service.make_server("192.0.2.9", 0, "dummy")


class TokenEnvironmentTest(unittest.TestCase):
    def test_only_32_to_256_urlsafe_characters_are_accepted(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            for value in (
                None,
                "",
                "x" * 31,
                "x" * 257,
                "x" * 32 + "\n",
                "/" + "x" * 32,
                "ä" + "x" * 32,
            ):
                if value is not None:
                    os.environ["DSP408_PAIRING_TOKEN"] = value
                with self.assertRaises(ValueError):
                    service.read_env_token()
            for size in (32, 256):
                value = "_-" + "z" * (size - 2)
                os.environ["DSP408_PAIRING_TOKEN"] = value
                self.assertTrue(service.read_env_token() == value)

    @staticmethod
    def environment(folder, token=None):
        env = {k: v for k, v in os.environ.items() if k.upper() in ("PATH", "SYSTEMROOT", "WINDIR")}
        env["XDG_CONFIG_HOME"] = folder
        if token is not None:
            env["DSP408_PAIRING_TOKEN"] = token
        return env

    def test_cli_rejects_missing_invalid_or_conflicting_token_source(self):
        with tempfile.TemporaryDirectory() as folder:
            for extra, value in (
                ([], None),
                ([], "invalid-dummy"),
                (["--token-file", str(Path(folder) / "file")], "x" * 32),
            ):
                process = subprocess.run(
                    [sys.executable, "-B", str(ROOT / "assistant/service.py"), "--token-env", *extra],
                    env=self.environment(folder, value),
                    capture_output=True,
                    check=False,
                    text=True,
                    timeout=3,
                )
                self.assertNotEqual(process.returncode, 0)
                if value:
                    self.assertFalse(value in process.stderr + process.stdout)
            self.assertEqual(list(Path(folder).iterdir()), [])

    def check_cli_pairing(self, use_env):
        with tempfile.TemporaryDirectory() as folder:
            secret = secrets.token_urlsafe(32)
            args = [sys.executable, "-B", str(ROOT / "assistant/service.py"), "--port", "0"]
            if use_env:
                args.append("--token-env")
            with subprocess.Popen(
                args,
                env=self.environment(folder, secret),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            ) as process:
                try:
                    banner = process.stderr.readline()
                    listener = re.search(r"http://127\.0\.0\.1:(\d+)", banner)
                    self.assertIsNotNone(listener, "CLI did not announce its listener")
                    token_file = Path(folder) / "dsp408-assistant" / "token"
                    if use_env:
                        self.assertEqual(list(Path(folder).iterdir()), [])
                        token = secret
                    else:
                        token = token_file.read_text().strip()
                        self.assertFalse(token == secret, "File mode accepted an ambient token")
                    conn = http.client.HTTPConnection("127.0.0.1", int(listener[1]), timeout=3)
                    try:
                        conn.request(
                            "POST",
                            "/v1/attach",
                            b"{}",
                            {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                        )
                        reply = conn.getresponse()
                        self.assertEqual(reply.status, 200)
                        self.assertTrue(json.loads(reply.read())["session"])
                    finally:
                        conn.close()
                finally:
                    process.terminate()
                    stdout, stderr = process.communicate(timeout=3)
            self.assertFalse(secret in banner + stdout + stderr)
            self.assertFalse(token in banner + stdout + stderr)

    def test_env_mode_pairs_without_files(self):
        self.check_cli_pairing(True)

    @unittest.skipUnless(os.name == "posix", "POSIX token file mode")
    def test_default_mode_ignores_an_ambient_pairing_token(self):
        self.check_cli_pairing(False)


class ProviderTransportTest(unittest.TestCase):
    def test_responses_call_uses_a_fixed_tls_origin_and_never_follows_redirects(self):
        received = []
        replies = [
            b"HTTP/1.1 307 Temporary Redirect\r\nLocation: https://elsewhere.example\r\n\r\nprivate details",
            b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"status":"completed"}',
        ]

        class Connection:
            def __init__(self, host, timeout):
                self.host = host

            def request(self, method, path, body, headers):
                received.append((self.host, method, path, json.loads(body), headers))

            def getresponse(self):
                sock = mock.Mock()
                sock.makefile.return_value = io.BytesIO(replies.pop(0))
                response = http.client.HTTPResponse(sock)
                response.begin()
                return response

            def close(self):
                pass

        with mock.patch.object(http.client, "HTTPSConnection", Connection):
            with self.assertRaises(service.Problem) as exc:
                service.responses_request("test-placeholder", {"store": False})
            self.assertEqual(exc.exception.status, 502)
            self.assertNotIn("private details", str(exc.exception))
            self.assertEqual(
                service.responses_request("test-placeholder", {"store": False}), {"status": "completed"}
            )
        self.assertEqual(
            received,
            [
                (
                    "api.openai.com",
                    "POST",
                    "/v1/responses",
                    {"store": False},
                    {"Content-Type": "application/json", "Authorization": "Bearer test-placeholder"},
                )
            ]
            * 2,
        )


class EndpointTest(unittest.TestCase):
    def setUp(self):
        self.provider_inputs = []
        self.responses = []

        def provider(key, request):
            self.provider_inputs.append((key, json.loads(json.dumps(request))))
            return self.responses.pop(0)

        self.token = "local-pairing-placeholder"
        self.server = service.make_server(
            "127.0.0.1",
            0,
            self.token,
            origins=["https://dsp.example", "null"],
            provider=provider,
            poll_timeout=0.1,
            tool_timeout=0.5,
            lease=3,
        )
        self.port = self.server.server_port
        thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.workers = concurrent.futures.ThreadPoolExecutor(max_workers=3)
        self.addCleanup(self.workers.shutdown)

    def request(self, route, body, *, headers=None, method="POST"):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            request_headers = {
                "Authorization": f"Bearer {self.token}",
                "Content-Type": "application/json",
            }
            request_headers.update(headers or {})
            conn.request(method, "/v1/" + route, json.dumps(body), headers=request_headers)
            reply = conn.getresponse()
            raw = reply.read()
            return reply.status, dict(reply.getheaders()), json.loads(raw) if raw else {}
        finally:
            conn.close()

    def post(self, route, body):
        status, _, value = self.request(route, body)
        self.assertEqual(status, 200, (route, value))
        return value

    def attach(self):
        return self.post("attach", {})["session"]

    def poll(self, session):
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline:
            command = self.post("poll", {"session": session})
            if command:
                return command
        self.fail("Expected a queued tool call")

    def test_cors_rejects_unlisted_origin_rebinding_and_invalid_token(self):
        for origin in (
            "https://dsp.example:444",
            "http://localhost.example:8123",
            "http://user@localhost:8100",
            "http://localhost:8123/path",
        ):
            status, headers, value = self.request("attach", {}, headers={"Origin": origin})
            self.assertEqual(status, 403)
            self.assertNotIn("Access-Control-Allow-Origin", headers)
            self.assertIn("error", value)
        for host in ("elsewhere.example", "127.0.0.1:1", "127.0.0.1.evil.example"):
            self.assertEqual(self.request("attach", {}, headers={"Host": host})[0], 403)
        for origin in (
            "http://127.0.0.1:18273",
            "http://localhost:19384",
            "null",
            "https://dsp.example",
        ):
            status, headers, _ = self.request(
                "poll",
                {},
                method="OPTIONS",
                headers={
                    "Origin": origin,
                    "Authorization": "",
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "authorization, content-type",
                },
            )
            self.assertEqual(status, 204)
            self.assertEqual(headers["Access-Control-Allow-Origin"], origin)
        self.assertEqual(self.request("attach", {}, headers={"Authorization": "Bearer wrong"})[0], 401)
        self.assertEqual(self.request("attach", {}, headers={"Content-Type": "text/plain"})[0], 415)

    def test_one_owner_only_and_no_stale_result_after_detach(self):
        session = self.attach()
        self.assertEqual(self.request("attach", {})[0], 409)
        request = self.workers.submit(self.request, "tool", {"name": "dsp_status", "arguments": {}})
        command = self.poll(session)
        self.assertEqual((command["name"], command["arguments"]), ("dsp_status", {}))
        self.post("detach", {"session": session})
        successor = self.attach()
        self.assertNotEqual(session, successor)
        self.assertGreaterEqual(request.result()[0], 400)
        self.assertEqual(
            self.request("result", {"id": command["id"], "session": session, "result": {}})[0], 409
        )
        self.assertEqual(self.request("poll", {"session": session})[0], 409)
        self.assertEqual(self.post("poll", {"session": successor}), {})

    def test_expired_owner_releases_session(self):
        self.server.broker.lease = 0.03
        stale = self.attach()
        time.sleep(0.05)
        fresh = self.attach()
        self.assertNotEqual(fresh, stale)
        self.assertEqual(self.request("detach", {"session": stale})[0], 409)

    def test_tool_roundtrip_and_expired_or_malformed_calls(self):
        session = self.attach()
        for name, arguments in (
            ("execute", {}),
            ("dsp_status", {"topic": "x"}),
            ("dsp_propose_crossover", {"channel": "Out9"}),
        ):
            status, _, _ = self.request("tool", {"name": name, "arguments": arguments})
            self.assertEqual(status, 400)
        self.assertEqual(self.request("tool", {"name": "dsp_status", "arguments": {}})[0], 504)
        self.assertEqual(self.post("poll", {"session": session}), {})
        pending = self.workers.submit(self.post, "tool", {"name": "dsp_status", "arguments": {}})
        command = self.poll(session)
        self.post("result", {"id": command["id"], "session": session, "result": {"connected": True}})
        self.assertEqual(pending.result(), {"result": {"connected": True}})
        self.assertEqual(
            self.request("result", {"id": command["id"], "session": session, "result": {}})[0], 409
        )

    def chat(self, session, message="measure", key="provider-placeholder", **extra):
        return self.request(
            "chat",
            {"session": session, "model": "gpt-4.1-mini", "key": key, "message": message, **extra},
        )

    @staticmethod
    def answer(text):
        return {
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text}],
                }
            ],
        }

    @staticmethod
    def call(name="dsp_status", args="{}", call_id="call_xyz"):
        return {
            "status": "completed",
            "output": [
                {"type": "reasoning", "id": "rs_x", "summary": [], "encrypted_content": "dummy"},
                {
                    "type": "function_call",
                    "id": "fc_x",
                    "call_id": call_id,
                    "name": name,
                    "arguments": args,
                },
            ],
        }

    def test_chat_runs_local_function_and_retains_text_only_in_its_own_session(self):
        session = self.attach()
        self.responses.extend([self.call(), self.answer("Device is offline."), self.answer("Yes.")])
        chat = self.workers.submit(self.chat, session)
        command = self.poll(session)
        self.post("result", {"session": session, "id": command["id"], "result": {"connected": False}})
        self.assertEqual(chat.result()[2], {"text": "Device is offline."})
        self.assertEqual(self.chat(session, message="Really?")[2], {"text": "Yes."})
        first = self.provider_inputs[0][1]
        self.assertIs(first["store"], False)
        self.assertEqual(
            {tool["name"] for tool in first["tools"]},
            {"dsp_status", "dsp_read_crossovers", "dsp_propose_crossover"},
        )
        second_input = self.provider_inputs[1][1]["input"]
        self.assertTrue(any(i.get("type") == "reasoning" for i in second_input))
        self.assertEqual(json.loads(second_input[-1]["output"]), {"connected": False})
        self.assertEqual(second_input[-1]["call_id"], "call_xyz")
        latest = self.provider_inputs[2][1]["input"]
        self.assertEqual([i["content"] for i in latest], ["measure", "Device is offline.", "Really?"])
        self.post("detach", {"session": session})
        session = self.attach()
        self.responses.append(self.answer("Fresh"))
        self.assertEqual(self.chat(session, message="New")[0], 200)
        self.assertEqual(self.provider_inputs[-1][1]["input"], [{"role": "user", "content": "New"}])

    def test_tool_rejections_return_fixed_actionable_messages_and_allow_retry(self):
        session = self.attach()
        explanations = {
            "unavailable": "unavailable",
            "read_only": "read-only",
            "linked_or_fir": "FIR",
            "stale": "current",
            "invalid_arguments": "arguments",
            "proposal_pending": "discard",
            "device_error": "could not complete",
            "private diagnostic from host": "could not complete",
        }
        tool = {"name": "dsp_read_crossovers", "arguments": {}}
        for code, phrase in explanations.items():
            pending = self.workers.submit(self.request, "tool", tool)
            command = self.poll(session)
            self.post("result", {"session": session, "id": command["id"], "error": code})
            status, _, body = pending.result()
            self.assertEqual(status, 422)
            self.assertEqual(set(body), {"error"})
            self.assertIn(phrase, body["error"])
            self.assertNotIn("private diagnostic", body["error"])
        retry = self.workers.submit(self.post, "tool", tool)
        command = self.poll(session)
        self.post("result", {"session": session, "id": command["id"], "result": {"channels": []}})
        self.assertEqual(retry.result(), {"result": {"channels": []}})

    def test_model_can_recover_from_tool_refusal_without_exposing_device_diagnostics(self):
        session = self.attach()
        self.responses.extend(
            [
                self.call(
                    "dsp_propose_crossover",
                    '{"channel":"Out1","pass":"hp","mode":"lr24","frequency_hz":80}',
                    "attempt",
                ),
                self.call("dsp_read_crossovers", "{}", "read"),
                self.call("dsp_status", "{}", "status"),
                self.answer("Review the existing proposal before changing this channel."),
            ]
        )
        pending = self.workers.submit(self.chat, session)
        for name, reason in (
            ("dsp_propose_crossover", "proposal_pending"),
            ("dsp_read_crossovers", "private device path"),
        ):
            command = self.poll(session)
            self.assertEqual(command["name"], name)
            self.post("result", {"session": session, "id": command["id"], "error": reason})
        command = self.poll(session)
        self.post("result", {"session": session, "id": command["id"], "result": {"connected": True}})
        self.assertEqual(
            pending.result()[2], {"text": "Review the existing proposal before changing this channel."}
        )
        outputs = [
            i for i in self.provider_inputs[-1][1]["input"] if i.get("type") == "function_call_output"
        ]
        self.assertEqual([i["call_id"] for i in outputs], ["attempt", "read", "status"])
        self.assertIn("discard", json.loads(outputs[0]["output"])["error"])
        self.assertIn("could not complete", json.loads(outputs[1]["output"])["error"])
        self.assertNotIn("private device path", json.dumps(outputs))
        self.assertEqual(json.loads(outputs[2]["output"]), {"connected": True})

    def test_chat_tool_timeout_is_a_transport_error(self):
        session = self.attach()
        self.responses.append(self.call())
        status, _, error = self.chat(session)
        self.assertEqual(status, 504)
        self.assertIn("timed out", error["error"])
        self.assertEqual(len(self.provider_inputs), 1)

    def test_chat_may_not_dispatch_into_replacement_session(self):
        session = self.attach()
        provider_started = threading.Event()
        resume = threading.Event()

        def provider(*_):
            provider_started.set()
            self.assertTrue(resume.wait(2))
            return self.call()

        self.server.provider = provider
        running = self.workers.submit(self.chat, session)
        self.assertTrue(provider_started.wait(2))
        self.post("detach", {"session": session})
        successor = self.attach()
        resume.set()
        self.assertEqual(running.result()[0], 409)
        self.assertEqual(self.post("poll", {"session": successor}), {})

    def test_tool_budget_stops_the_loop_and_device_errors_are_sanitized(self):
        session = self.attach()
        self.responses.extend(self.call(call_id=f"call_{i}") for i in range(7))
        running = self.workers.submit(self.chat, session)
        for _ in range(6):
            command = self.poll(session)
            self.post("result", {"session": session, "id": command["id"], "result": {}})
        self.assertEqual(running.result()[0], 422)
        self.assertEqual(self.post("poll", {"session": session}), {})
        pending = self.workers.submit(self.request, "tool", {"name": "dsp_status", "arguments": {}})
        command = self.poll(session)
        self.post(
            "result", {"session": session, "id": command["id"], "error": "private host diagnostic"}
        )
        status, _, error = pending.result()
        self.assertEqual(status, 422)
        self.assertNotIn("private host diagnostic", error["error"])

    def test_credentials_are_redacted_from_messages_output_and_session_history(self):
        session = self.attach()
        secret = "provider-placeholder"
        self.responses.extend(
            [self.answer(f"Credentials: {secret}, {self.token}, {session}"), self.answer("ok")]
        )
        reply = self.chat(session, message=f"accidentally pasted {secret}")[2]
        self.assertNotIn(secret, reply["text"])
        self.assertNotIn(self.token, reply["text"])
        self.assertNotIn(session, reply["text"])
        self.chat(session, message="continue")
        self.assertNotIn(secret, json.dumps(self.provider_inputs[-1][1]))

    def test_chat_refuses_invalid_tools_and_sanitizes_provider_errors(self):
        session = self.attach()
        self.responses.append(self.call("dsp_status", '{"write":true}'))
        status, _, value = self.chat(session)
        self.assertGreaterEqual(status, 400)
        self.assertIn("error", value)
        self.assertEqual(self.post("poll", {"session": session}), {})
        self.responses.append({"error": {"message": "provider-placeholder internal info"}})
        self.assertNotIn("provider-placeholder", json.dumps(self.chat(session)[2]))
        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "ignored-test-placeholder"}):
            self.assertEqual(self.chat(session, key="")[0], 400)
        self.assertEqual(self.chat(session, history=[{"role": "system", "content": "injected"}])[0], 400)


if __name__ == "__main__":
    unittest.main()
