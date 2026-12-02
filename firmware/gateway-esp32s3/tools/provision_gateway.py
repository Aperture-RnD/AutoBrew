#!/usr/bin/env python3
"""
provision_gateway.py - builds the AutoBrew gateway's encrypted NVS images from git-ignored
files. Run it with ESP-IDF's Python (an activated IDF shell: `python`), on any OS.

Outputs (in --out, default secrets/gateway-nvs/<gatewayId>/, git-ignored):
  nvs_keys.bin      NVS XTS-AES keys -> flash at 0x24000 (`nvs_keys` partition). Reused on
                    re-runs so the runtime NVS (Wi-Fi credentials, bonds) stays readable;
                    --rotate-keys makes new ones (then erase the `nvs` partition too).
  gw_cfg.bin        encrypted NVS image -> flash at 0x25000 (`gw_cfg` partition) holding:
                    gw_id, mqtt_uri, client_crt, client_key, ca_crt, prov_salt, prov_verif
  wifi-prov-pop.txt proof-of-possession for BLE Wi-Fi provisioning (security2 / SRP6a,
                    username "wifiprov"). The device stores only the SRP salt + verifier.

Security rules (CLAUDE.md §1.1): inputs are read from paths at runtime and never embedded,
printed or logged; only paths, sizes and the gateway ID are printed. Inside the repository the
output must live under secrets/ (git-ignored); the script refuses anything else.

Local Mosquitto (dev CA from `npm run devca -- --gateway <gw> --lan-ip <ip>`):
  python firmware/gateway-esp32s3/tools/provision_gateway.py --gateway-id gw-51a000000001 \
      --endpoint mqtts://192.168.1.50:8883
AWS IoT Core (phase 3 Thing cert, Amazon Root CA 1, ATS endpoint in a file):
  python firmware/gateway-esp32s3/tools/provision_gateway.py --gateway-id gw-a1b2c3d4e5f6 \
      --cert secrets/aws/gw-a1b2c3d4e5f6/certificate.pem.crt \
      --key secrets/aws/gw-a1b2c3d4e5f6/private.pem.key \
      --ca secrets/aws/AmazonRootCA1.pem --endpoint-file secrets/aws/iot-endpoint.txt
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import re
import secrets
import subprocess
import sys
from pathlib import Path

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$")
HOST_RE = re.compile(r"^[A-Za-z0-9.-]{1,253}$")
GW_CFG_SIZE = 0x6000
NVS_KEYS_OFFSET = 0x24000
GW_CFG_OFFSET = 0x25000
SRP_USERNAME = "wifiprov"
# Must match the static buffers in main/gw_config.c (PEM + NUL).
LIMITS = {"client_crt": 4095, "client_key": 3071, "ca_crt": 4095}

REPO = Path(__file__).resolve().parents[3]


def fail(msg: str) -> "NoReturn":  # type: ignore[name-defined]
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


def check_out_dir(out: Path) -> Path:
    """Inside the repo, only secrets/ (git-ignored) is acceptable."""
    out = out.resolve()
    try:
        rel = out.relative_to(REPO)
    except ValueError:
        return out  # outside the repository: never tracked
    if not rel.parts or rel.parts[0] != "secrets":
        fail(f"refusing to write inside the repository outside secrets/: {out}")
    r = subprocess.run(["git", "-C", str(REPO), "check-ignore", "-q", str(out / "gw_cfg.bin")], check=False)
    if r.returncode != 0:
        fail(f"{out} is not git-ignored; refusing to write secrets there")
    return out


def check_pem(name: str, path: Path) -> None:
    """Validates a PEM file by structure and size only; its contents are never printed."""
    if not path.is_file():
        fail(f"{name}: file not found: {path}")
    data = path.read_bytes()
    if len(data) > LIMITS[name]:
        fail(f"{name}: {len(data)} bytes exceeds the firmware limit of {LIMITS[name]}")
    if not data.startswith(b"-----BEGIN ") or b"\0" in data:
        fail(f"{name}: not a PEM file: {path}")
    if name == "client_key" and b"ENCRYPTED" in data:
        fail("client_key: encrypted PEM keys are not supported by the firmware")
    print(f"  {name:<11} {path} ({len(data)} bytes)")


def check_endpoint(uri: str) -> str:
    m = re.fullmatch(r"mqtts://([^:/\s]+):(\d{1,5})", uri)
    if not m or not HOST_RE.fullmatch(m.group(1)) or not 0 < int(m.group(2)) < 65536:
        fail("endpoint must look like mqtts://<host>:<port> (TLS only)")
    if len(uri) >= 160:
        fail("endpoint too long")
    return uri


def load_srp6a():
    idf = os.environ.get("IDF_PATH")
    if not idf:
        fail("IDF_PATH is not set: run this from an activated ESP-IDF shell")
    esp_prov = Path(idf) / "tools" / "esp_prov"
    sys.path.insert(0, str(esp_prov))  # srp6a.py imports esp_prov's `utils` package
    path = esp_prov / "security" / "srp6a.py"
    spec = importlib.util.spec_from_file_location("ab_srp6a", path)
    if spec is None or spec.loader is None:
        fail(f"cannot load {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write_private(path: Path, data: bytes) -> None:
    path.write_bytes(data)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--gateway-id", required=True, help="= MQTT client ID = cert CN = IoT Thing name")
    ap.add_argument("--cert", type=Path, help="client certificate (default: secrets/devca/gateways/<gw>/client.crt)")
    ap.add_argument("--key", type=Path, help="client private key (default: secrets/devca/gateways/<gw>/client.key)")
    ap.add_argument("--ca", type=Path, help="pinned broker CA (default: secrets/devca/gateways/<gw>/ca.crt)")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--endpoint", help="mqtts://host:port")
    g.add_argument("--endpoint-file", type=Path, help="file containing mqtts://host:port")
    ap.add_argument("--out", type=Path, help="output directory (default: secrets/gateway-nvs/<gw>)")
    ap.add_argument("--rotate-keys", action="store_true", help="generate new NVS keys")
    ap.add_argument("--rotate-pop", action="store_true", help="generate a new provisioning PoP")
    args = ap.parse_args()

    gw = args.gateway_id
    if not ID_RE.fullmatch(gw):
        fail("gateway id must match ^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$")
    devca = REPO / "secrets" / "devca" / "gateways" / gw
    files = {
        "client_crt": (args.cert or devca / "client.crt").resolve(),
        "client_key": (args.key or devca / "client.key").resolve(),
        "ca_crt": (args.ca or devca / "ca.crt").resolve(),
    }
    endpoint = args.endpoint
    if args.endpoint_file is not None:
        endpoint = args.endpoint_file.read_text(encoding="utf-8").strip()
    endpoint = check_endpoint(endpoint)
    out = check_out_dir(args.out or REPO / "secrets" / "gateway-nvs" / gw)
    out.mkdir(parents=True, exist_ok=True)

    print(f"Gateway {gw}")
    for name, path in files.items():
        check_pem(name, path)

    py = sys.executable
    keys = out / "nvs_keys.bin"
    if args.rotate_keys or not keys.is_file():
        # Argument list without a shell, our own interpreter, and the operator's own paths:
        # nothing here can be read as a command.
        # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-tainted-env-args.dangerous-subprocess-use-tainted-env-args
        r = subprocess.run([py, "-m", "esp_idf_nvs_partition_gen", "generate-key", "--keyfile", "nvs_keys.bin",
                            "--outdir", str(out)], check=False, capture_output=True, text=True)
        generated = out / "keys" / "nvs_keys.bin"
        if r.returncode != 0 or not generated.is_file():
            fail("NVS key generation failed")
        generated.replace(keys)
        try:
            (out / "keys").rmdir()
        except OSError:
            pass
        print(f"  generated new NVS keys: {keys}")
    else:
        print(f"  reusing NVS keys: {keys}")

    pop_file = out / "wifi-prov-pop.txt"
    if args.rotate_pop or not pop_file.is_file():
        write_private(pop_file, (secrets.token_urlsafe(12) + "\n").encode())
    pop = pop_file.read_text(encoding="utf-8").strip()
    srp = load_srp6a()
    salt, verifier = srp.generate_salt_and_verifier(SRP_USERNAME, pop, len_s=16)
    del pop
    write_private(out / "prov_salt.bin", salt)
    write_private(out / "prov_verifier.bin", verifier)

    csv = out / "gw_cfg.csv"
    lines = [
        "key,type,encoding,value",
        "ab_cfg,namespace,,",
        f"gw_id,data,string,{gw}",
        f"mqtt_uri,data,string,{endpoint}",
        f"client_crt,file,binary,{files['client_crt']}",
        f"client_key,file,binary,{files['client_key']}",
        f"ca_crt,file,binary,{files['ca_crt']}",
        f"prov_salt,file,binary,{out / 'prov_salt.bin'}",
        f"prov_verif,file,binary,{out / 'prov_verifier.bin'}",
    ]
    write_private(csv, ("\n".join(lines) + "\n").encode())
    image = out / "gw_cfg.bin"
    # Argument list without a shell, our own interpreter, and the operator's own paths:
    # nothing here can be read as a command.
    # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-tainted-env-args.dangerous-subprocess-use-tainted-env-args
    r = subprocess.run([py, "-m", "esp_idf_nvs_partition_gen", "encrypt", str(csv), "gw_cfg.bin", hex(GW_CFG_SIZE),
                        "--inputkey", str(keys), "--outdir", str(out)], check=False, capture_output=True, text=True)
    csv.unlink(missing_ok=True)  # it names the secret files; no need to keep it
    if r.returncode != 0 or not image.is_file():
        fail("NVS image generation failed (nvs_partition_gen exit %d)" % r.returncode)
    print(f"  wrote {image} ({image.stat().st_size} bytes)")
    print(f"  provisioning PoP is in {pop_file} (username '{SRP_USERNAME}')")
    print("\nFlash the provisioning data (after `idf.py -p COMx flash`), replacing COMx:")
    print(f"  python -m esptool --chip esp32s3 -p COMx write_flash {hex(NVS_KEYS_OFFSET)} \"{keys}\" "
          f"{hex(GW_CFG_OFFSET)} \"{image}\"")


if __name__ == "__main__":
    main()
