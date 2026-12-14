import tomllib
import unittest

from validate import check_exceptions, check_lockfile, check_manifest

REGISTRY = 'source = "registry+https://github.com/rust-lang/crates.io-index"'
LOCK = f"""
version = 4
[[package]]
name = "anyhow"
version = "1.0.102"
{REGISTRY}
checksum = "aa"
[[package]]
name = "private"
version = "0.1.0"
source = "git+https://github.com/matter-labs/private?tag=v1#1111"
[[package]]
name = "member"
version = "0.1.0"
dependencies = ["anyhow"]
"""
MANIFEST = """
[package]
name = "member"
version = "0.1.0"
[dependencies]
anyhow = "1.0.102"
tokio = { version = "1.52", features = ["rt"] }
private = { git = "https://github.com/matter-labs/private", tag = "v1" }
[workspace.dependencies]
url = "2.5.8"
[target.'cfg(unix)'.dependencies]
rustix = "1.1.4"
"""
EXCEPTIONS = """
[advisories]
ignore = ["RUSTSEC-2026-0001"]
"""


class ValidateTest(unittest.TestCase):
    def assert_change(self, check, old, changes, accepted):
        new = old
        for before, after in changes:
            self.assertIn(before, new)
            new = new.replace(before, after)
        error = check(tomllib.loads(old), tomllib.loads(new))
        self.assertEqual(error is None, accepted, error)

    def test_lockfile(self):
        new_package = f'[[package]]\nname = "new"\nversion = "1.0.0"\n{REGISTRY}\nchecksum = "cc"\n'
        for changes, accepted in [
            ([('version = "1.0.102"', 'version = "1.0.103"'), ('"aa"', '"bb"')], True),
            ([("version = 4", f"version = 4\n{new_package}")], True),
            ([("#1111", "#2222")], False),
            ([("matter-labs/private", "someone/private")], False),
            ([(REGISTRY, 'source = "git+https://github.com/someone/anyhow#1111"')], False),
            ([(REGISTRY, 'source = "registry+https://example.com/index"')], False),
            ([('checksum = "aa"\n', ""), ('version = "1.0.102"', 'version = "1.0.103"')], False),
            ([('name = "member"\nversion = "0.1.0"', 'name = "member"\nversion = "0.2.0"')], False),
            ([("version = 4", 'version = 4\n[[patch.unused]]\nname = "x"\nversion = "1.0.0"')], False),
        ]:
            self.assert_change(check_lockfile, LOCK, changes, accepted)

    def test_manifest(self):
        for changes, accepted in [
            ([('anyhow = "1.0.102"', 'anyhow = "1.0.103"')], True),
            ([('version = "1.52"', 'version = "1.53.3"')], True),
            ([('url = "2.5.8"', 'url = "2.5.9"'), ('rustix = "1.1.4"', 'rustix = { version = "1.1.6" }')], True),
            ([('tag = "v1"', 'tag = "v2"')], False),
            ([("matter-labs/private", "someone/private")], False),
            ([('anyhow = "1.0.102"', 'anyhow = { git = "https://github.com/someone/anyhow" }')], False),
            ([('features = ["rt"]', 'features = ["full"]')], False),
            ([("[workspace.dependencies]", 'evil = "1"\n[workspace.dependencies]')], False),
            ([("[dependencies]", 'build = "build.rs"\n[dependencies]')], False),
            ([("[workspace.dependencies]", '[patch.crates-io]\nanyhow = { path = "x" }\n[workspace.dependencies]')], False),
        ]:
            self.assert_change(check_manifest, MANIFEST, changes, accepted)

    def test_exceptions(self):
        clarify = '[[licenses.clarify]]\ncrate = "ring"\nexpression = "ISC"\nlicense-files = []\n'
        exception = '[[licenses.exceptions]]\ncrate = "ring"\nallow = ["OpenSSL"]\n'
        for changes, accepted in [
            ([('["RUSTSEC-2026-0001"]', '["RUSTSEC-2026-0001", "RUSTSEC-2026-0002"]')], True),
            ([("[advisories]", f"{clarify}{exception}[advisories]")], True),
            ([('["RUSTSEC-2026-0001"]', '["RUSTSEC-2026-0002"]')], False),
            ([('["RUSTSEC-2026-0001"]', "[]")], False),
            ([("[advisories]", '[advisories]\nunmaintained = "none"')], False),
            ([("[advisories]", '[licenses]\nallow = ["GPL-3.0"]\n[advisories]')], False),
            ([("[advisories]", '[sources]\nunknown-git = "allow"\n[advisories]')], False),
        ]:
            self.assert_change(check_exceptions, EXCEPTIONS, changes, accepted)


if __name__ == "__main__":
    unittest.main()
