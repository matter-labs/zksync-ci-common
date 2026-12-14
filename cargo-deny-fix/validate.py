"""Checks every file changed in the working tree against HEAD before a cargo-deny fix is published.

Run from the repository root. Exits non-zero if a change is not one of:
- `Cargo.lock`: crates.io packages added or moved to another version;
- `Cargo.toml`: the version requirement of an existing dependency;
- `deny.workspace.toml`: entries added to the ignore, clarify and exceptions lists.
"""

import os
import subprocess
import sys
import tomllib

CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index"
DEPENDENCY_TABLES = {"dependencies", "dev-dependencies", "build-dependencies"}
EXCEPTION_LISTS = {("advisories", "ignore"), ("licenses", "clarify"), ("licenses", "exceptions")}


def check_lockfile(old, new):
    def other_keys(lock):
        return {key: value for key, value in lock.items() if key != "package"}

    def identity(package):
        return package["name"], package["version"], package.get("source"), package.get("checksum")

    if other_keys(old) != other_keys(new):
        return "only [[package]] entries may change"
    known = {identity(package) for package in old.get("package", [])}
    for package in new.get("package", []):
        if identity(package) in known:
            continue
        if package.get("source") != CRATES_IO or "checksum" not in package:
            return f"{package['name']} {package['version']} is new or changed and not a crates.io package"
    return None


def check_manifest(old, new):
    def without_versions(node, dependencies=False):
        if isinstance(node, list):
            return [without_versions(item) for item in node]
        if not isinstance(node, dict):
            return node
        if dependencies:
            return {
                name: {key: value for key, value in spec.items() if key != "version"} if isinstance(spec, dict) else {}
                for name, spec in node.items()
            }
        return {key: without_versions(value, key in DEPENDENCY_TABLES) for key, value in node.items()}

    if without_versions(old) != without_versions(new):
        return "only the version requirement of an existing dependency may change"
    return None


def check_exceptions(old, new):
    def other_keys(config):
        tables = {
            table: {key: value for key, value in content.items() if (table, key) not in EXCEPTION_LISTS}
            for table, content in config.items()
        }
        return {table: content for table, content in tables.items() if content}

    for table, key in sorted(EXCEPTION_LISTS):
        kept = new.get(table, {}).get(key, [])
        if any(entry not in kept for entry in old.get(table, {}).get(key, [])):
            return f"{table}.{key}: existing entries may not be removed or changed"
    if other_keys(old) != other_keys(new):
        return "only the ignore, clarify and exceptions lists may change"
    return None


CHECKS = {"Cargo.lock": check_lockfile, "Cargo.toml": check_manifest, "deny.workspace.toml": check_exceptions}


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def check_file(status, path):
    check = CHECKS.get(os.path.basename(path))
    if check is None:
        return "this file may not change"
    if status != " M":
        return "only tracked files may be modified"
    try:
        old = tomllib.loads(git("show", f"HEAD:{path}"))
        with open(path, "rb") as file:
            new = tomllib.load(file)
    except tomllib.TOMLDecodeError as error:
        return f"invalid TOML: {error}"
    return check(old, new)


def main():
    failed = False
    for entry in filter(None, git("status", "--porcelain=v1", "-z").split("\0")):
        path = entry[3:]
        error = check_file(entry[:2], path)
        if error:
            print(f"::error file={path}::{error}")
            failed = True
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
