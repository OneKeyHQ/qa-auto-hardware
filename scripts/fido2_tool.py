#!/usr/bin/env python3
"""
CTAP2 / FIDO2 / U2F USB HID CLI helper for qa-auto-hardware / onekey-cli-qa.

Communicates directly with OneKey Pro 2 / Neo FIDO USB HID interface (Usage Page 0xF1D0)
without browser modal interference, returning clean JSON on stdout.
"""

import argparse
import hashlib
import json
import os
import sys
import threading
import time
from typing import Any, Dict, List, Optional

from fido2.ctap import CtapError
from fido2.ctap1 import Ctap1
from fido2.ctap2 import Ctap2
from fido2.hid import CtapHidDevice


def find_device(vid: Optional[int] = None, pid: Optional[int] = None) -> CtapHidDevice:
    devices = list(CtapHidDevice.list_devices())
    if not devices:
        raise RuntimeError("未检测到支持 FIDO/CTAP 的 USB HID 设备（请确认设备已解锁并开启安全密钥）")
    if vid is not None or pid is not None:
        for d in devices:
            if (vid is None or d.descriptor.vid == vid) and (pid is None or d.descriptor.pid == pid):
                return d
    # Prefer OneKey VID 0x1209 (4617)
    for d in devices:
        if d.descriptor.vid == 0x1209:
            return d
    return devices[0]


def make_client_data_hash(challenge_bytes: bytes, origin: str, typ: str) -> bytes:
    client_data = json.dumps(
        {
            "type": typ,
            "challenge": challenge_bytes.hex(),
            "origin": origin,
            "crossOrigin": False,
        },
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(client_data).digest()


def format_ctap_error(exc: Exception) -> Dict[str, Any]:
    if isinstance(exc, CtapError):
        code = int(exc.code)
        try:
            name = CtapError.ERR(code).name
        except Exception:
            name = f"CTAP_ERR_0x{code:02X}"
        return {
            "ok": False,
            "errorCode": code,
            "errorHex": f"0x{code:02X}",
            "errorName": name,
            "error": str(exc),
        }
    return {
        "ok": False,
        "errorCode": -1,
        "errorHex": "",
        "errorName": type(exc).__name__,
        "error": str(exc),
    }


def cmd_info(args: argparse.Namespace) -> Dict[str, Any]:
    dev = find_device(args.vid, args.pid)
    try:
        ctap2 = Ctap2(dev)
        info = ctap2.get_info()
        return {
            "ok": True,
            "device": {
                "vid": dev.descriptor.vid,
                "pid": dev.descriptor.pid,
                "vidHex": f"0x{dev.descriptor.vid:04X}",
                "pidHex": f"0x{dev.descriptor.pid:04X}",
                "product": dev.descriptor.product_name,
                "serial": dev.descriptor.serial_number,
                "path": str(dev.descriptor.path),
            },
            "versions": list(info.versions),
            "extensions": list(info.extensions or []),
            "aaguid": info.aaguid.hex() if info.aaguid else "",
            "options": dict(info.options or {}),
            "maxMsgSize": info.max_msg_size,
            "maxCredsInList": info.max_creds_in_list,
        }
    finally:
        dev.close()


def cmd_register(args: argparse.Namespace) -> Dict[str, Any]:
    dev = find_device(args.vid, args.pid)
    cancel_event = threading.Event()
    timer = threading.Timer(args.timeout, cancel_event.set)
    started = time.monotonic()
    try:
        timer.start()
        ctap2 = Ctap2(dev)
        rp_id = args.rp_id
        rp_name = args.rp_name or rp_id
        user_name = args.user_name
        display_name = args.display_name or user_name
        user_id = (args.user_id or user_name).encode("utf-8")
        if len(user_id) > 64:
            user_id = hashlib.sha256(user_id).digest()

        challenge = os.urandom(32)
        origin = f"https://{rp_id}"
        cdh = make_client_data_hash(challenge, origin, "webauthn.create")

        options: Dict[str, Any] = {"rk": not args.non_resident}
        if args.uv:
            options["uv"] = True

        res = ctap2.make_credential(
            cdh,
            {"id": rp_id, "name": rp_name},
            {"id": user_id, "name": user_name, "displayName": display_name},
            [{"type": "public-key", "alg": -7}, {"type": "public-key", "alg": -257}],
            options=options,
            event=cancel_event,
        )
        elapsed_ms = int((time.monotonic() - started) * 1000)
        cred_data = res.auth_data.credential_data
        return {
            "ok": True,
            "rpId": rp_id,
            "rpName": rp_name,
            "userName": user_name,
            "displayName": display_name,
            "userIdHex": user_id.hex(),
            "resident": not args.non_resident,
            "fmt": res.fmt,
            "credId": cred_data.credential_id.hex() if cred_data else "",
            "aaguid": cred_data.aaguid.hex() if cred_data and cred_data.aaguid else "",
            "signCount": int(res.auth_data.counter),
            "flags": int(res.auth_data.flags),
            "elapsedMs": elapsed_ms,
        }
    except Exception as exc:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        out = format_ctap_error(exc)
        out["timedOut"] = cancel_event.is_set()
        out["elapsedMs"] = elapsed_ms
        return out
    finally:
        timer.cancel()
        dev.close()


def cmd_authenticate(args: argparse.Namespace) -> Dict[str, Any]:
    dev = find_device(args.vid, args.pid)
    cancel_event = threading.Event()
    timer = threading.Timer(args.timeout, cancel_event.set)
    started = time.monotonic()
    try:
        timer.start()
        ctap2 = Ctap2(dev)
        rp_id = args.rp_id
        challenge = os.urandom(32)
        origin = f"https://{rp_id}"
        cdh = make_client_data_hash(challenge, origin, "webauthn.get")

        allow_list: Optional[List[Dict[str, Any]]] = None
        if args.cred_id:
            allow_list = [{"type": "public-key", "id": bytes.fromhex(args.cred_id)}]

        options: Dict[str, Any] = {"up": True}
        if args.uv:
            options["uv"] = True

        res = ctap2.get_assertion(
            rp_id,
            cdh,
            allow_list=allow_list,
            options=options,
            event=cancel_event,
        )
        elapsed_ms = int((time.monotonic() - started) * 1000)
        cred_id = res.credential["id"].hex() if res.credential and "id" in res.credential else (args.cred_id or "")
        user = res.user or {}
        return {
            "ok": True,
            "rpId": rp_id,
            "credId": cred_id,
            "userName": user.get("name", ""),
            "displayName": user.get("displayName", ""),
            "signCount": int(res.auth_data.counter),
            "flags": int(res.auth_data.flags),
            "numberOfCredentials": res.number_of_credentials or 1,
            "signatureHex": res.signature.hex(),
            "elapsedMs": elapsed_ms,
        }
    except Exception as exc:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        out = format_ctap_error(exc)
        out["timedOut"] = cancel_event.is_set()
        out["elapsedMs"] = elapsed_ms
        return out
    finally:
        timer.cancel()
        dev.close()


def cmd_u2f_register(args: argparse.Namespace) -> Dict[str, Any]:
    dev = find_device(args.vid, args.pid)
    started = time.monotonic()
    deadline = started + args.timeout
    try:
        ctap1 = Ctap1(dev)
        app_param = hashlib.sha256(args.app_id.encode("utf-8")).digest()
        challenge_param = os.urandom(32)
        while time.monotonic() < deadline:
            try:
                reg = ctap1.register(challenge_param, app_param)
                elapsed_ms = int((time.monotonic() - started) * 1000)
                return {
                    "ok": True,
                    "appId": args.app_id,
                    "keyHandle": reg.key_handle.hex(),
                    "publicKey": reg.public_key.hex(),
                    "elapsedMs": elapsed_ms,
                }
            except Exception as exc:
                # 0x6985 = CONDITIONS_NOT_SATISFIED (waiting for user presence tap)
                if "6985" in str(exc) or getattr(exc, "code", None) == 0x6985:
                    time.sleep(0.25)
                    continue
                raise
        return {
            "ok": False,
            "errorCode": -2,
            "errorName": "TIMEOUT",
            "timedOut": True,
            "error": f"U2F register timed out after {args.timeout}s",
            "elapsedMs": int((time.monotonic() - started) * 1000),
        }
    except Exception as exc:
        out = format_ctap_error(exc)
        out["elapsedMs"] = int((time.monotonic() - started) * 1000)
        return out
    finally:
        dev.close()


def cmd_u2f_authenticate(args: argparse.Namespace) -> Dict[str, Any]:
    dev = find_device(args.vid, args.pid)
    started = time.monotonic()
    deadline = started + args.timeout
    try:
        ctap1 = Ctap1(dev)
        app_param = hashlib.sha256(args.app_id.encode("utf-8")).digest()
        challenge_param = os.urandom(32)
        key_handle = bytes.fromhex(args.key_handle)
        while time.monotonic() < deadline:
            try:
                sig = ctap1.authenticate(challenge_param, app_param, key_handle)
                elapsed_ms = int((time.monotonic() - started) * 1000)
                return {
                    "ok": True,
                    "appId": args.app_id,
                    "keyHandle": args.key_handle,
                    "userPresence": int(sig.user_presence),
                    "signCount": int(sig.counter),
                    "signatureHex": sig.signature.hex(),
                    "elapsedMs": elapsed_ms,
                }
            except Exception as exc:
                if "6985" in str(exc) or getattr(exc, "code", None) == 0x6985:
                    time.sleep(0.25)
                    continue
                raise
        return {
            "ok": False,
            "errorCode": -2,
            "errorName": "TIMEOUT",
            "timedOut": True,
            "error": f"U2F authenticate timed out after {args.timeout}s",
            "elapsedMs": int((time.monotonic() - started) * 1000),
        }
    except Exception as exc:
        out = format_ctap_error(exc)
        out["elapsedMs"] = int((time.monotonic() - started) * 1000)
        return out
    finally:
        dev.close()


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="OneKey FIDO2/CTAP2/U2F USB HID test helper")
    p.add_argument("--vid", type=lambda x: int(x, 0), default=None)
    p.add_argument("--pid", type=lambda x: int(x, 0), default=None)
    sub = p.add_subparsers(dest="command", required=True)

    sub.add_parser("info", help="Query CTAP2 getInfo")

    reg = sub.add_parser("register", help="CTAP2 makeCredential")
    reg.add_argument("--rp-id", default="webauthn.io")
    reg.add_argument("--rp-name", default=None)
    reg.add_argument("--user-id", default=None)
    reg.add_argument("--user-name", required=True)
    reg.add_argument("--display-name", default=None)
    reg.add_argument("--non-resident", action="store_true", default=False)
    reg.add_argument("--uv", action="store_true", default=False)
    reg.add_argument("--timeout", type=float, default=25.0)

    auth = sub.add_parser("authenticate", help="CTAP2 getAssertion")
    auth.add_argument("--rp-id", default="webauthn.io")
    auth.add_argument("--cred-id", default=None)
    auth.add_argument("--uv", action="store_true", default=False)
    auth.add_argument("--timeout", type=float, default=25.0)

    u2f_reg = sub.add_parser("u2f-register", help="CTAP1 U2F register")
    u2f_reg.add_argument("--app-id", default="https://webauthn.io")
    u2f_reg.add_argument("--timeout", type=float, default=25.0)

    u2f_auth = sub.add_parser("u2f-authenticate", help="CTAP1 U2F authenticate")
    u2f_auth.add_argument("--app-id", default="https://webauthn.io")
    u2f_auth.add_argument("--key-handle", required=True)
    u2f_auth.add_argument("--timeout", type=float, default=25.0)

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    handlers = {
        "info": cmd_info,
        "register": cmd_register,
        "authenticate": cmd_authenticate,
        "u2f-register": cmd_u2f_register,
        "u2f-authenticate": cmd_u2f_authenticate,
    }
    try:
        res = handlers[args.command](args)
    except Exception as exc:
        res = format_ctap_error(exc)
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
