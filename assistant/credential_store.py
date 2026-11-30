"""Per-user OS credential storage for the companion's OpenAI key."""

import json
import subprocess
import sys
from pathlib import Path
from contextlib import closing, contextmanager

_WORKER_TIMEOUT = 5
_SERVICE = "DSP408 Console Assistant"
_ACCOUNT = "OpenAI API key"
_SECRET_ATTRIBUTES = {"service": _SERVICE, "account": _ACCOUNT}
_UNAVAILABLE = "The operating system credential store could not be accessed."


class CredentialStoreError(Exception):
    """A credential operation could not be completed."""


class _NonInteractiveBus:
    """Pass bus operations through, dismissing any request to show native UI."""

    def __init__(self, bus):
        self.bus = bus

    def __getattr__(self, name):
        return getattr(self.bus, name)

    def send_and_get_reply(self, message):
        from jeepney import DBusAddress, HeaderFields, new_method_call

        fields = message.header.fields
        if (fields.get(HeaderFields.interface) == "org.freedesktop.Secret.Prompt"
                and fields.get(HeaderFields.member) == "Prompt"):
            prompt = DBusAddress(fields[HeaderFields.path], "org.freedesktop.secrets",
                                 "org.freedesktop.Secret.Prompt")
            self.bus.send(new_method_call(prompt, "Dismiss"))
            raise CredentialStoreError(_UNAVAILABLE)
        return self.bus.send_and_get_reply(message)


class _SecretService:
    def __init__(self, collection):
        self.collection = collection

    def _item(self):
        item = next(self.collection.search_items(_SECRET_ATTRIBUTES), None)
        if item is not None:
            item.ensure_not_locked()
        return item

    def has_key(self):
        return self._item() is not None

    def get(self):
        item = self._item()
        return item.get_secret().decode("utf-8") if item is not None else None

    def set(self, key):
        self.collection.create_item(
            f"{_SERVICE} – {_ACCOUNT}",
            _SECRET_ATTRIBUTES,
            key.encode("utf-8"),
            replace=True,
        )

    def delete(self):
        for item in self.collection.search_items(_SECRET_ATTRIBUTES):
            item.delete()


class _Keychain:
    def __init__(self, security):
        self.sec = security
        self._check(security.SecKeychainSetUserInteractionAllowed(False))
        status, keychain = security.SecKeychainCopyDefault(None)
        self._check(status)
        status, flags = security.SecKeychainGetStatus(keychain, None)
        self._check(status)
        if not flags & security.kSecUnlockStateStatus:
            raise CredentialStoreError(_UNAVAILABLE)
        self.identity = {
            security.kSecClass: security.kSecClassGenericPassword,
            security.kSecAttrService: _SERVICE,
            security.kSecAttrAccount: _ACCOUNT,
        }
        self.keychain = keychain
        self.query = {**self.identity, security.kSecMatchSearchList: [keychain]}

    def _check(self, status):
        if status != self.sec.errSecSuccess:
            raise CredentialStoreError(_UNAVAILABLE)

    def _find(self, field):
        status, result = self.sec.SecItemCopyMatching({**self.query, field: True}, None)
        if status == self.sec.errSecItemNotFound:
            return None
        self._check(status)
        return result

    def has_key(self):
        return self._find(self.sec.kSecReturnAttributes) is not None

    def get(self):
        data = self._find(self.sec.kSecReturnData)
        return bytes(data).decode("utf-8") if data is not None else None

    def set(self, key):
        values = {self.sec.kSecValueData: key.encode("utf-8")}
        entry = {**self.identity, self.sec.kSecUseKeychain: self.keychain, **values}
        status, _ = self.sec.SecItemAdd(entry, None)
        if status == self.sec.errSecDuplicateItem:
            status = self.sec.SecItemUpdate(self.query, values)
        self._check(status)

    def delete(self):
        status = self.sec.SecItemDelete(self.query)
        if status != self.sec.errSecItemNotFound:
            self._check(status)


class _WindowsVault:
    target = f"{_SERVICE}/{_ACCOUNT}"

    def __init__(self, win32cred, pywintypes):
        import ctypes

        self.api = win32cred
        self.error = pywintypes.error
        persistence = (ctypes.c_ulong * (win32cred.CRED_TYPE_GENERIC + 1))()
        if not ctypes.windll.advapi32.CredGetSessionTypes(
            len(persistence), persistence
        ):
            raise CredentialStoreError(_UNAVAILABLE)
        if (
            persistence[win32cred.CRED_TYPE_GENERIC]
            < win32cred.CRED_PERSIST_LOCAL_MACHINE
        ):
            raise CredentialStoreError(_UNAVAILABLE)

    def _existing(self, operation):
        try:
            return operation(self.target, self.api.CRED_TYPE_GENERIC)
        except self.error as exc:
            if exc.winerror != 1168:  # ERROR_NOT_FOUND
                raise
            return None

    def has_key(self):
        # CredRead returns the whole record. Do not decode or retain its blob for status.
        return self._existing(self.api.CredRead) is not None

    def get(self):
        record = self._existing(self.api.CredRead)
        return (
            record["CredentialBlob"].decode("utf-16-le") if record is not None else None
        )

    def set(self, key):
        self.api.CredWrite(
            {
                "TargetName": self.target,
                "Type": self.api.CRED_TYPE_GENERIC,
                "UserName": _ACCOUNT,
                "CredentialBlob": key,
                "Persist": self.api.CRED_PERSIST_LOCAL_MACHINE,
            },
            0,
        )

    def delete(self):
        self._existing(self.api.CredDelete)


@contextmanager
def _native_store():
    # Import only the platform's native API. Never dispatch to user-configured plugins.
    try:
        if sys.platform == "linux":
            import secretstorage

            with closing(secretstorage.dbus_init()) as bus:
                collection = secretstorage.get_collection_by_alias(_NonInteractiveBus(bus), "default")
                collection.ensure_not_locked()
                yield _SecretService(collection)
                return
        if sys.platform == "darwin":
            import Security

            yield _Keychain(Security)
            return
        if sys.platform == "win32":
            from win32ctypes.pywin32 import pywintypes, win32cred

            yield _WindowsVault(win32cred, pywintypes)
            return
    except Exception:  # noqa: BLE001 - redact all native errors, including bridge errors
        # Native error messages may contain arguments. Do not propagate their details.
        raise CredentialStoreError(_UNAVAILABLE) from None
    raise CredentialStoreError(_UNAVAILABLE)


def _native_operation(action, key=None):
    with _native_store() as store:
        if action == "has_key":
            return store.has_key()
        if action == "get":
            return store.get()
        if action == "set" and isinstance(key, str):
            return store.set(key)
        if action == "delete":
            return store.delete()
        raise CredentialStoreError(_UNAVAILABLE)


def _request(action, key=None):
    # A stalled native vault must release the companion’s session locks. The
    # helper exchanges secret material only over anonymous parent/child pipes.
    try:
        result = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve())],
            input=json.dumps([action, key]).encode("ascii"),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=_WORKER_TIMEOUT, check=True,
        )
        return json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise CredentialStoreError(_UNAVAILABLE) from None


class CredentialStore:
    """Reopen the OS vault on demand so a later unlock is honored."""

    def has_key(self) -> bool:
        return _request("has_key")

    def get(self) -> str | None:
        return _request("get")

    def set(self, key: str) -> None:
        _request("set", key)

    def delete(self) -> None:
        _request("delete")


if __name__ == "__main__":
    try:
        action, key = json.load(sys.stdin.buffer)
        sys.stdout.buffer.write(json.dumps(_native_operation(action, key)).encode("ascii"))
    except Exception:  # noqa: BLE001 - errors from native APIs can include arguments
        sys.exit(1)
