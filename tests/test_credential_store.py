"""Exercise the companion's OS credential adapter using only synthetic vaults."""

import ctypes
import sys
import tempfile
import time
import traceback
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assistant"))
import credential_store
from credential_store import CredentialStore, CredentialStoreError


class CredentialStoreTest(unittest.TestCase):
    def use_platform(self, platform, modules):
        self.enterContext(mock.patch.object(sys, "platform", platform))
        self.enterContext(mock.patch.dict(sys.modules, modules))
        self.enterContext(mock.patch.object(credential_store, "_request", credential_store._native_operation))
        return CredentialStore()

    def linux(self):
        api = mock.Mock()
        store = self.use_platform("linux", {"secretstorage": api})
        collection = api.get_collection_by_alias.return_value
        collection.collection_path = "/mock/test-vault"
        return store, api, collection

    def test_missing_optional_dependency_fails_closed(self):
        store = self.use_platform("linux", {"secretstorage": None})
        with self.assertRaises(CredentialStoreError):
            store.has_key()
        for operation in (
            store.get,
            store.has_key,
            store.delete,
            lambda: store.set("synthetic"),
        ):
            with self.assertRaises(CredentialStoreError):
                operation()

    def test_linux_status_uses_metadata_and_rotates_one_entry(self):
        store, api, collection = self.linux()
        item = mock.Mock()
        records = {}

        def write(label, attributes, secret, replace):
            self.assertTrue(replace)
            self.assertIsInstance(secret, bytes)
            records[tuple(sorted(attributes.items()))] = item
            item.get_secret.return_value = secret

        collection.create_item.side_effect = write
        collection.search_items.side_effect = lambda attrs: iter(
            [records[tuple(sorted(attrs.items()))]]
            if tuple(sorted(attrs.items())) in records
            else []
        )
        item.delete.side_effect = records.clear
        api.dbus_init.assert_not_called()
        self.assertFalse(store.has_key())
        self.assertIsNone(store.get())
        store.set("first-synthetic")
        store.set("second-synthetic")
        self.assertTrue(store.has_key())
        item.get_secret.assert_not_called()
        self.assertEqual(store.get(), "second-synthetic")
        store.delete()
        store.delete()
        self.assertFalse(store.has_key())
        self.assertEqual(
            api.dbus_init.call_count, api.dbus_init.return_value.close.call_count
        )

    def test_locked_collection_recovers_without_leaking_backend_diagnostics(self):
        store, _, collection = self.linux()
        collection.ensure_not_locked.side_effect = RuntimeError(
            "synthetic-private-material"
        )
        with self.assertRaises(CredentialStoreError):
            store.has_key()
        for operation in (
            store.get,
            store.has_key,
            store.delete,
            lambda: store.set("synthetic"),
        ):
            try:
                operation()
            except CredentialStoreError as exc:
                self.assertNotIn(
                    "synthetic-private-material",
                    "".join(traceback.format_exception(exc)),
                )
            else:
                self.fail("a locked collection must fail")
        collection.ensure_not_locked.side_effect = None
        collection.search_items.return_value = iter(())
        self.assertFalse(store.has_key())
        collection.unlock.assert_not_called()

    def test_backend_write_exception_never_exposes_its_arguments(self):
        store, _, collection = self.linux()
        key = "private-test-value"
        collection.create_item.side_effect = ValueError(key)
        try:
            store.set(key)
        except CredentialStoreError as exc:
            self.assertNotIn(key, "".join(traceback.format_exception(exc)))
        else:
            self.fail("a failed native write must be reported")

    def test_linux_dismisses_native_prompts_before_display(self):
        store, api, collection = self.linux()
        fields = SimpleNamespace(interface="interface", member="member", path="path")
        jeepney = mock.Mock(HeaderFields=fields)
        self.enterContext(mock.patch.dict(sys.modules, {"jeepney": jeepney}))
        path = "/org/freedesktop/secrets/prompt/test"
        prompt = SimpleNamespace(header=SimpleNamespace(fields={
            "member": "Prompt", "interface": "org.freedesktop.Secret.Prompt", "path": path
        }))

        def needs_prompt(*args, **kwargs):
            bus = api.get_collection_by_alias.call_args.args[0]
            bus.send_and_get_reply(prompt)

        collection.create_item.side_effect = needs_prompt
        item = mock.Mock()
        item.delete.side_effect = needs_prompt
        collection.search_items.side_effect = lambda attributes: iter([item])
        native = api.dbus_init.return_value
        for operation in (lambda: store.set("synthetic"), store.delete):
            with self.assertRaises(CredentialStoreError):
                operation()
            jeepney.DBusAddress.assert_called_with(path, "org.freedesktop.secrets", "org.freedesktop.Secret.Prompt")
            jeepney.new_method_call.assert_called_with(jeepney.DBusAddress.return_value, "Dismiss")
            native.send.assert_called_with(jeepney.new_method_call.return_value)
            native.send_and_get_reply.assert_not_called()

    def test_unresponsive_native_worker_is_terminated(self):
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "unresponsive.py"
            script.write_text("import time\ntime.sleep(30)\n", encoding="utf-8")
            with mock.patch.object(credential_store, "__file__", str(script)), mock.patch.object(
                credential_store, "_WORKER_TIMEOUT", 0.2, create=True
            ):
                started = time.monotonic()
                with self.assertRaises(CredentialStoreError):
                    CredentialStore().get()
                elapsed = time.monotonic() - started
                self.assertGreaterEqual(elapsed, 0.15)
                self.assertLess(elapsed, 3)

    def test_windows_writes_local_persistence_and_only_treats_not_found_as_absent(self):
        class WindowsError(Exception):
            def __init__(self, code):
                self.winerror = code

        win = mock.Mock(CRED_TYPE_GENERIC=1, CRED_PERSIST_LOCAL_MACHINE=2)
        windows = SimpleNamespace(
            win32cred=win, pywintypes=SimpleNamespace(error=WindowsError)
        )
        store = self.use_platform("win32", {"win32ctypes.pywin32": windows})
        dll = self.enterContext(mock.patch.object(ctypes, "windll", create=True))

        def session_types(count, supported):
            supported[1] = 3
            return True

        dll.advapi32.CredGetSessionTypes.side_effect = session_types
        win.CredRead.side_effect = WindowsError(1168)
        self.assertFalse(store.has_key())
        store.set("synthetic-win")
        record, _ = win.CredWrite.call_args.args
        self.assertEqual(record["Persist"], 2)
        self.assertEqual(record["CredentialBlob"], "synthetic-win")
        win.CredRead.side_effect = None
        win.CredRead.return_value = {
            "CredentialBlob": "synthetic-win".encode("utf-16-le")
        }
        self.assertEqual(store.get(), "synthetic-win")
        win.CredDelete.side_effect = WindowsError(1168)
        store.delete()
        win.CredDelete.side_effect = WindowsError(5)
        with self.assertRaises(CredentialStoreError):
            store.delete()
        dll.advapi32.CredGetSessionTypes.side_effect = lambda count, supported: False
        with self.assertRaises(CredentialStoreError):
            store.has_key()

    def test_macos_metadata_rotation_and_missing_entry_use_os_status(self):
        sec = mock.Mock(
            errSecSuccess=0,
            errSecItemNotFound=-25300,
            errSecDuplicateItem=-25299,
            kSecUnlockStateStatus=1,
        )
        for name in (
            "kSecClass",
            "kSecClassGenericPassword",
            "kSecAttrAccount",
            "kSecAttrService",
            "kSecMatchSearchList",
            "kSecUseKeychain",
            "kSecReturnData",
            "kSecReturnAttributes",
            "kSecValueData",
        ):
            setattr(sec, name, name)
        store = self.use_platform("darwin", {"Security": sec})
        sec.SecKeychainSetUserInteractionAllowed.return_value = 0
        sec.SecKeychainCopyDefault.return_value = (0, "test-keychain")
        sec.SecKeychainGetStatus.return_value = (0, 1)
        sec.SecItemCopyMatching.return_value = (-25300, None)
        self.assertFalse(store.has_key())
        sec.SecKeychainSetUserInteractionAllowed.assert_called_with(False)
        metadata = sec.SecItemCopyMatching.call_args.args[0]
        self.assertTrue(metadata[sec.kSecReturnAttributes])
        self.assertNotIn(sec.kSecReturnData, metadata)
        sec.SecItemAdd.return_value = (-25299, None)
        sec.SecItemUpdate.return_value = 0
        store.set("synthetic-mac")
        self.assertEqual(
            sec.SecItemUpdate.call_args.args[1][sec.kSecValueData], b"synthetic-mac"
        )
        sec.SecItemDelete.assert_not_called()
        sec.SecItemCopyMatching.return_value = (0, b"synthetic-mac")
        self.assertEqual(store.get(), "synthetic-mac")
        sec.SecItemDelete.return_value = -25300
        store.delete()
        sec.SecItemDelete.return_value = -25293
        with self.assertRaises(CredentialStoreError):
            store.delete()
        sec.SecKeychainGetStatus.return_value = (0, 0)
        with self.assertRaises(CredentialStoreError):
            store.has_key()
        sec.SecKeychainSetUserInteractionAllowed.return_value = -50
        sec.SecKeychainCopyDefault.reset_mock()
        with self.assertRaises(CredentialStoreError):
            store.has_key()
        sec.SecKeychainCopyDefault.assert_not_called()


if __name__ == "__main__":
    unittest.main()
