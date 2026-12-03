"""Pair the exact generated extension files and scanned OCI archive from this CI build."""

import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile


output = Path(os.environ["RUNNER_TEMP"]) / "roman-release"
extension = Path("extensions/vx-roman-ai-assistant")
files = {}
with (output / "storefront.tar.gz").open("wb") as raw:
    with gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w|") as archive:
            for path in sorted(extension.rglob("*")):
                if path.is_symlink() or not (path.is_dir() or path.is_file()):
                    raise ValueError(f"Unsupported extension entry: {path}")
                if path.is_dir():
                    continue
                data = path.read_bytes()
                info = tarfile.TarInfo(path.as_posix())
                info.size = len(data)
                archive.addfile(info, io.BytesIO(data))
                files[path.relative_to(extension).as_posix()] = hashlib.sha256(data).hexdigest()

required = {
    "shopify.extension.toml",
    "blocks/roman-assistant.liquid",
    "assets/roman-assistant-loader.bundle.js",
    "assets/roman-assistant.bundle.js",
    "assets/roman-assistant.css",
}
if missing := required.difference(files):
    raise ValueError(f"Missing required storefront files: {sorted(missing)}")


def version(*args):
    return subprocess.check_output(args, text=True).strip()


with (output / "storefront.tar.gz").open("rb") as archive:
    archive_hash = hashlib.file_digest(archive, "sha256").hexdigest()
digest = version("skopeo", "inspect", "--format", "{{.Digest}}", f"oci-archive:{output}/admin.oci.tar")
manifest = {
    "sourceCommit": os.environ["GITHUB_SHA"],
    "ciRunId": os.environ["GITHUB_RUN_ID"],
    "ciRunAttempt": os.environ["GITHUB_RUN_ATTEMPT"],
    "imageDigest": digest,
    "schemaRevision": max(p.parent.name for p in Path("prisma/migrations").glob("*/migration.sql")),
    "storefrontSha256": archive_hash,
    "storefrontFiles": files,
    "node": version("node", "--version"),
    "npm": version("npm", "--version"),
    "buildx": version("docker", "buildx", "version"),
}
(output / "release.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
    summary.write(f"Release image `{digest}` for `{manifest['sourceCommit']}`.\n\n")
    summary.write(f"Storefront archive SHA-256 `{archive_hash}`.\n")
