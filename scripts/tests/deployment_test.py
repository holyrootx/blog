"""Offline deployment contract tests. All privileged commands target temporary files."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from io import BytesIO, StringIO
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

SCRIPTS = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("smoke", SCRIPTS / "check-deployment.py")
SMOKE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SMOKE)


class SmokeTest(unittest.TestCase):
    INDEX = b'''<html><head><link rel="stylesheet" href="/assets/app.css">
<link rel="modulepreload" href="/assets/vendor.js"></head>
<body><script type="module" src="/assets/app.js"></script></body></html>'''

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.index = Path(self.temp.name) / "index.html"
        self.index.write_bytes(self.INDEX)

    def tearDown(self):
        self.temp.cleanup()

    def responses(self, revision="current", database_ok=True, script_type="application/javascript"):
        marker = [] if revision is None else [(json.dumps({"revision": revision}).encode(), "application/json")]
        return [
            (json.dumps({"success": True, "data": {"status": "ok"}}).encode(), "application/json"),
            (json.dumps({"success": database_ok, "data": {"items": []}}).encode(), "application/json"),
            (self.INDEX, "text/html"),
            (b"window.ready = true", script_type),
            *marker,
            (json.dumps({"success": True, "data": {"items": []}}).encode(), "application/json"),
            (b"Not found", "text/html"),
            (self.INDEX, "text/html"),
        ]

    def test_matching_release_passes(self):
        with patch.object(SMOKE, "fetch", side_effect=self.responses()):
            SMOKE.verify("http://backend", "https://public", "current", self.index)

    def run_cli(self, *revision_args, marker, fails=False):
        argv = ["check-deployment.py", "--backend", "http://backend", "--public", "https://public",
                "--index-file", str(self.index), "--attempts", "1", *revision_args]
        with (patch("sys.argv", argv), patch("sys.stdout", new_callable=StringIO) as stdout,
              patch.object(SMOKE, "fetch", side_effect=self.responses(revision=marker)) as fetch):
            if fails:
                with self.assertRaisesRegex(SystemExit, "Deployment smoke checks did not pass"):
                    SMOKE.main()
            else:
                SMOKE.main()
        urls = [call.args[0].partition("?")[0] for call in fetch.call_args_list]
        return stdout.getvalue(), [url for url in urls if urlsplit(url).path == "/deployment.json"]

    def test_cli_without_revision_reports_skipped_and_does_not_fetch_marker(self):
        output, markers = self.run_cli(marker=None)
        self.assertEqual(markers, [])
        self.assertEqual(output.splitlines(), ["Deployment smoke checks passed.",
                                               "Public revision not checked (no expected revision supplied)."])

    def test_cli_matching_revision_reports_match(self):
        output, markers = self.run_cli("--revision", "current", marker="current")
        self.assertEqual(markers, ["https://public/deployment.json"])
        self.assertEqual(output.splitlines(), ["Deployment smoke checks passed.", "Public revision matched."])

    def test_cli_revision_mismatch_fails_without_success_message(self):
        output, markers = self.run_cli("--revision", "current", marker="old", fails=True)
        self.assertEqual(markers, ["https://public/deployment.json"])
        self.assertNotIn("passed", output.lower())
        self.assertNotIn("matched", output.lower())

    def test_requests_identify_checker_and_bypass_cache(self):
        with patch.object(SMOKE, "urlopen") as opener:
            response = opener.return_value
            response.__enter__.return_value = response
            response.getcode.return_value = 200
            response.geturl.return_value = "https://public/"
            response.read.return_value = b"ok"
            response.headers = {"Content-Type": "text/plain"}
            SMOKE.fetch("https://public/")
        request = opener.call_args.args[0]
        self.assertEqual("jsjlog-deployment-check/1.0 (+https://github.com/holyrootx/blog)",
                         request.get_header("User-agent"))
        self.assertEqual("no-cache", request.get_header("Cache-control"))
        self.assertEqual(5, opener.call_args.kwargs["timeout"])

    def test_html_requires_no_store_but_static_assets_do_not(self):
        with patch.object(SMOKE, "urlopen") as opener:
            response = opener.return_value
            response.__enter__.return_value = response
            response.getcode.return_value = 200
            response.geturl.return_value = "https://public/"
            response.read.return_value = self.INDEX
            for cache in ("", "public, max-age=3600", "no-cache"):
                response.headers = {"Content-Type": "text/html", "Cache-Control": cache}
                with self.subTest(cache=cache), self.assertRaisesRegex(ValueError, "no-store"):
                    SMOKE.fetch("https://public/", require_no_store=True)
            response.headers["Cache-Control"] = "private, no-store"
            SMOKE.fetch("https://public/", require_no_store=True)
            response.headers = {"Content-Type": "application/javascript"}
            SMOKE.fetch("https://public/")

    def test_root_and_callback_require_cache_control_and_match_application_assets(self):
        with patch.object(SMOKE, "fetch", side_effect=self.responses()) as fetch:
            SMOKE.verify("http://backend", "https://public", "current", self.index)
        for call in (fetch.call_args_list[2], fetch.call_args_list[-1]):
            self.assertTrue(call.kwargs["require_no_store"])
        self.assertIn("/oauth/callback?result=success&_cb=", fetch.call_args.args[0])
        for body, kind in [(self.INDEX.replace(b"app.js", b"stale.js"), "text/html"),
                           (self.INDEX, "application/json")]:
            responses = self.responses()
            responses[-1] = (body, kind)
            with patch.object(SMOKE, "fetch", side_effect=responses), self.assertRaises(ValueError):
                SMOKE.verify("http://backend", "https://public", "current", self.index)

    def verify_html(self, html, expected=True):
        responses = self.responses()
        responses[2] = (html, "text/html")
        with patch.object(SMOKE, "fetch", side_effect=responses) as fetch:
            SMOKE.verify("http://backend", "https://public", "current", self.index if expected else None)
        return fetch

    def test_cloudflare_beacon_before_app_script_is_allowed(self):
        beacon = b'<script defer src="https://static.cloudflareinsights.com/beacon.min.js/x"></script>'
        fetch = self.verify_html(self.INDEX.replace(b"<head>", b"<head>" + beacon))
        self.assertEqual("https://public/assets/app.js", fetch.call_args_list[3].args[0])

    def test_precheck_without_index_ignores_external_first_script(self):
        beacon = b'<script src="https://static.cloudflareinsights.com/beacon.min.js"></script>'
        fetch = self.verify_html(beacon + self.INDEX, expected=False)
        self.assertEqual("https://public/assets/app.js", fetch.call_args_list[3].args[0])

    def test_equivalent_relative_and_absolute_asset_urls_match(self):
        html = self.INDEX.replace(b'/assets/app.js', b'https://PUBLIC:443/assets/app.js#ignored')
        html = html.replace(b'/assets/app.css', b'./assets/app.css')
        self.verify_html(html)

    def test_changed_css_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "asset references"):
            self.verify_html(self.INDEX.replace(b'app.css', b'old.css'))

    def test_missing_modulepreload_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "asset references"):
            self.verify_html(self.INDEX.replace(b'<link rel="modulepreload" href="/assets/vendor.js">', b''))

    def test_unexpected_same_origin_script_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "unexpected"):
            self.verify_html(self.INDEX + b'<script src="/assets/stale.js"></script>')

    def test_changed_base_cannot_redirect_relative_app_assets(self):
        self.index.write_bytes(self.INDEX.replace(b'/assets/', b'assets/'))
        html = self.index.read_bytes().replace(b'<head>', b'<head><base href="https://other.example/">')
        with self.assertRaisesRegex(ValueError, "asset references"):
            self.verify_html(html)

    def test_original_external_app_asset_must_remain(self):
        self.index.write_bytes(self.INDEX + b'<script src="https://cdn.example/app.js"></script>')
        with self.assertRaisesRegex(ValueError, "asset references"):
            self.verify_html(self.INDEX)

    def test_html_whitespace_changes_do_not_change_asset_contract(self):
        self.verify_html(self.INDEX.replace(b'<body>', b'<body>\n  '))

    def test_healthy_process_with_failed_database_is_rejected(self):
        with patch.object(SMOKE, "fetch", side_effect=self.responses(database_ok=False)):
            with self.assertRaisesRegex(ValueError, "Database"):
                SMOKE.verify("http://backend", "https://public", "current")

    def test_stale_frontend_revision_is_rejected(self):
        with patch.object(SMOKE, "fetch", side_effect=self.responses(revision="old")):
            with self.assertRaisesRegex(ValueError, "revision"):
                SMOKE.verify("http://backend", "https://public", "current")

    def test_spa_fallback_for_missing_script_is_rejected(self):
        with patch.object(SMOKE, "fetch", side_effect=self.responses(script_type="text/html")):
            with self.assertRaisesRegex(ValueError, "script"):
                SMOKE.verify("http://backend", "https://public", "current")

    def test_stale_html_is_rejected_even_when_revision_marker_is_current(self):
        with self.assertRaisesRegex(ValueError, "HTML"):
            self.verify_html(self.INDEX.replace(b'app.js', b'old-build.js'))


class PublicRoutesTest(unittest.TestCase):
    URL = "https://public/posts/7"
    POST = {"id": 7, "title": "한글 & <제목>"}
    HTML = ('''<html><head><title>한글 &amp; &lt;제목&gt; · 블로그</title>
<link rel="canonical" href="https://public/posts/7">
<meta name="description" content="공개 글 설명"><meta name="robots" content="index,follow">
<meta property="og:type" content="article"><meta property="og:title" content="한글 &amp; &lt;제목&gt;">
<meta property="og:url" content="https://public/posts/7">
<script type="application/ld+json">''' + json.dumps({"@type": "BlogPosting", "url": URL,
"headline": POST["title"]}) + "</script></head></html>").encode()

    def responses(self, items=None, html=None, content_type="text/html"):
        items = [self.POST] if items is None else items
        responses = [(json.dumps({"success": True, "data": {"items": items}}).encode(), "application/json")]
        if items:
            responses.append((self.HTML if html is None else html, content_type))
        return responses + [(b"not found", "text/html")]

    def check(self, responses):
        with patch.object(SMOKE, "fetch", side_effect=responses) as fetch:
            SMOKE.check_public_routes("https://public", "nonce")
        return fetch

    def test_public_post_metadata_and_expected_404(self):
        fetch = self.check(self.responses())
        self.assertEqual("https://public/api/v1/blog/posts?size=1&deployment_check=nonce", fetch.call_args_list[0].args[0])
        self.assertEqual(self.URL + "?deployment_check=nonce", fetch.call_args_list[1].args[0])
        self.assertEqual({"expected_status": 404}, fetch.call_args_list[2].kwargs)

    def test_empty_blog_still_checks_public_list_and_404(self):
        fetch = self.check(self.responses(items=[]))
        self.assertEqual(2, fetch.call_count)

    def test_internal_health_does_not_hide_public_api_failure(self):
        responses = SmokeTest().responses()
        for bad in [(b"<html>SPA</html>", "text/html"),
                    (b'{"success":false,"data":{"items":[]}}', "application/json"),
                    (b'{"success":true,"data":{}}', "application/json"),
                    (b"broken JSON", "application/json"),
                    HTTPError("https://public/api/v1/blog/posts", 502, "Bad Gateway", {}, BytesIO())]:
            with self.subTest(bad=type(bad).__name__), patch.object(SMOKE, "fetch", side_effect=responses[:5] + [bad]):
                with self.assertRaises((ValueError, HTTPError)):
                    SMOKE.verify("http://backend", "https://public", "current")

    def test_public_post_rejects_spa_wrong_metadata_and_content_type(self):
        for html in [SmokeTest.INDEX,
                     self.HTML.replace(b'/posts/7', b'/posts/8'),
                     self.HTML.replace(b'rel="canonical"', b'rel="alternate"'),
                     self.HTML.replace(b'index,follow', b'noindex,follow'),
                     self.HTML.replace(b'og:title', b'wrong:title'),
                     self.HTML.replace(b'BlogPosting', b'WebSite'),
                     self.HTML.replace(b'"@type"', b'BROKEN_JSON'),
                     self.HTML.replace(b'name="description"', b'name="other"')]:
            with self.subTest(html=html[:60]), self.assertRaises(ValueError):
                self.check(self.responses(html=html))
        with self.assertRaisesRegex(ValueError, "HTML"):
            self.check(self.responses(content_type="application/json"))

    def test_post_id_cannot_inject_a_route(self):
        for value in ["../admin", -1, 0, True]:
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "invalid post"):
                self.check(self.responses(items=[{**self.POST, "id": value}]))

    def test_real_fetch_accepts_only_expected_status_without_redirect(self):
        url = "https://public/missing"
        with patch.object(SMOKE, "urlopen", side_effect=HTTPError(url, 404, "Not Found", {"Content-Type": "text/html"}, BytesIO(b"missing"))):
            self.assertEqual((b"missing", "text/html"), SMOKE.fetch(url, expected_status=404))
        with patch.object(SMOKE, "urlopen", side_effect=HTTPError(url, 503, "Unavailable", {}, BytesIO())):
            with self.assertRaises(HTTPError):
                SMOKE.fetch(url, expected_status=404)
        with patch.object(SMOKE, "urlopen") as opener:
            response = opener.return_value
            response.__enter__.return_value = response
            response.getcode.return_value = 200
            response.geturl.return_value = url
            with self.assertRaises(ValueError):
                SMOKE.fetch(url, expected_status=404)
            response.getcode.return_value = 404
            response.geturl.return_value = "https://public/redirected"
            with self.assertRaises(ValueError):
                SMOKE.fetch(url, expected_status=404)
            self.assertEqual("GET", opener.call_args.args[0].get_method())


class PublicHttpContractTest(unittest.TestCase):
    def test_real_http_status_content_type_and_proxy_failures(self):
        faults = {}
        methods = []
        index = SmokeTest.INDEX.replace(b"<head>", b'<head><script src="/theme-init.js"></script>')
        origin = None

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                methods.append(self.command)
                path = urlsplit(self.path).path
                if path == "/api/health":
                    status, kind, body = 200, "application/json", b'{"success":true,"data":{"status":"ok"}}'
                elif path == "/api/v1/blog/posts":
                    status, kind, body = 200, "application/json", json.dumps({"success": True, "data": {"items": [PublicRoutesTest.POST]}}).encode()
                elif path == "/posts/7":
                    status, kind, body = 200, "text/html", PublicRoutesTest.HTML.replace(b"https://public", origin.encode())
                elif path in ("/", "/oauth/callback"):
                    status, kind, body = 200, "text/html", index
                elif path in ("/theme-init.js", "/assets/app.js"):
                    status, kind, body = 200, "application/javascript", b"window.ready = true"
                else:
                    status, kind, body = 404, "text/html", b"not found"
                status, kind, body = faults.get(path if path != "/api/v1/blog/posts" or "deployment_check=" in self.path else "internal-list", (status, kind, body))
                if path.startswith("/__deployment-not-found-") and "404" in faults:
                    status, kind, body = faults["404"]
                self.send_response(status)
                self.send_header("Content-Type", kind)
                if kind == "text/html":
                    self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            origin = f"http://127.0.0.1:{server.server_port}"
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                SMOKE.verify(origin, origin)
                for path, result in [
                    ("/assets/app.js", (404, "text/html", b"not found")),
                    ("/assets/app.js", (200, "text/html", index)),
                    ("/assets/app.js", (200, "text/javascript", b"")),
                    ("/api/v1/blog/posts", (502, "text/html", b"proxy failed")),
                    ("/api/v1/blog/posts", (200, "text/html", SmokeTest.INDEX)),
                    ("/posts/7", (200, "text/html", SmokeTest.INDEX)),
                    ("404", (200, "text/html", SmokeTest.INDEX)),
                    ("404", (503, "text/html", b"unavailable")),
                ]:
                    faults.clear()
                    faults[path] = result
                    with self.subTest(path=path, status=result[0]), self.assertRaises((HTTPError, ValueError)):
                        SMOKE.verify(origin, origin)
                self.assertEqual({"GET"}, set(methods))
            finally:
                server.shutdown()
                thread.join(timeout=5)


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.app = self.root / "app"
        self.web = self.root / "www"
        self.release_id = "a" * 40 + "-1-1"
        self.release = self.app / "releases" / self.release_id
        for directory in [self.app / "backend", self.web, self.release / "frontend", self.release / "scripts", self.root / "bin"]:
            directory.mkdir(parents=True, exist_ok=True)
        (self.app / "backend/app.jar").write_text("old")
        (self.web / "index.html").write_text("old frontend")
        (self.web / "deployment.json").write_text('{"revision":"old"}')
        (self.release / "app.jar").write_text("new")
        (self.release / "frontend/index.html").write_text("new frontend")
        (self.release / "frontend/deployment.json").write_text(json.dumps({"revision": self.release_id}))
        (self.release / "scripts/check-deployment.py").write_text('''import json, os, pathlib, sys
current = (pathlib.Path(os.environ["BLOG_APP_ROOT"]) / "backend/app.jar").read_text()
args = sys.argv[1:]
index = pathlib.Path(args[args.index("--index-file") + 1])
assert index.read_text() == (pathlib.Path(os.environ["BLOG_WEB_ROOT"]) / "index.html").read_text()
with open(os.environ["CHECK_LOG"], "a") as log:
    log.write(json.dumps(args) + "\\n")
if os.environ.get("FAIL_CHECK") == "1" and current == "new":
    sys.exit(1)
if os.environ.get("FAIL_PRECHECK") == "1":
    sys.exit(1)
''')
        lines = [f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(self.release)}" for path in self.release.rglob("*") if path.is_file()]
        (self.release / "SHA256SUMS").write_text("\n".join(lines) + "\n")
        fake = self.root / "bin/fake"
        fake.write_text('''#!/usr/bin/env python3
import hashlib, os, pathlib, shutil, sys
command = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
if command == "sudo":
    os.execvp(args[1], args[1:])
elif command == "rsync":
    source, target = map(pathlib.Path, args[-2:])
    if "--delete" in args and target.exists():
        shutil.rmtree(target)
    shutil.copytree(source, target, dirs_exist_ok=True)
elif command == "sha256sum":
    for line in pathlib.Path(args[-1]).read_text().splitlines():
        expected, name = line.split("  ", 1)
        if hashlib.sha256(pathlib.Path(name).read_bytes()).hexdigest() != expected:
            sys.exit(1)
elif command == "systemctl":
    current = (pathlib.Path(os.environ["BLOG_APP_ROOT"]) / "backend/app.jar").read_text()
    if os.environ.get("FAIL_RESTART") == "1" and current == "new":
        sys.exit(1)
# flock is deliberately a no-op; actual OS locking needs the Linux server.
''')
        fake.chmod(0o755)
        for command in ["sudo", "rsync", "sha256sum", "systemctl", "flock"]:
            (fake.parent / command).symlink_to(fake)
        self.check_log = self.root / "checks.jsonl"
        self.env = {**os.environ, "PATH": f"{fake.parent}:{os.environ['PATH']}", "BLOG_APP_ROOT": str(self.app), "BLOG_WEB_ROOT": str(self.web), "PUBLIC_BASE_URL": "https://test.invalid", "CHECK_LOG": str(self.check_log)}

    def tearDown(self):
        self.temp.cleanup()

    def run_deployment(self, **env):
        return subprocess.run(["bash", str(SCRIPTS / "deploy-release.sh"), self.release_id], env={**self.env, **env}, text=True, capture_output=True)

    def assert_restored(self):
        self.assertEqual("old", (self.app / "backend/app.jar").read_text())
        self.assertEqual("old frontend", (self.web / "index.html").read_text())
        self.assertEqual("ROLLED_BACK", (self.release / "status").read_text().strip())

    def test_success_retains_previous_files(self):
        result = self.run_deployment()
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual("new", (self.app / "backend/app.jar").read_text())
        self.assertEqual("new frontend", (self.web / "index.html").read_text())
        self.assertEqual("old", (self.release / "rollback/app.jar").read_text())
        self.assertEqual("ACTIVE", (self.release / "status").read_text().strip())
        checks = [json.loads(line) for line in self.check_log.read_text().splitlines()]
        self.assertIn(str(self.web / "index.html"), checks[0])
        self.assertIn(str(self.release / "frontend/index.html"), checks[1])

    def test_failed_readiness_restores_both_artifacts_and_fails_job(self):
        result = self.run_deployment(FAIL_CHECK="1")
        self.assertNotEqual(0, result.returncode)
        self.assert_restored()
        last_check = json.loads(self.check_log.read_text().splitlines()[-1])
        self.assertIn(str(self.release / "rollback/frontend/index.html"), last_check)
        self.assertEqual("old", last_check[last_check.index("--revision") + 1])

    def test_rollback_without_previous_revision_still_checks_index(self):
        (self.web / "deployment.json").unlink()
        result = self.run_deployment(FAIL_CHECK="1")
        self.assertNotEqual(0, result.returncode)
        self.assert_restored()
        last_check = json.loads(self.check_log.read_text().splitlines()[-1])
        self.assertIn(str(self.release / "rollback/frontend/index.html"), last_check)
        self.assertNotIn("--revision", last_check)

    def check_unverifiable_snapshot(self, marker):
        (self.web / "deployment.json").write_text(marker)
        result = self.run_deployment(FAIL_CHECK="1")
        self.assertEqual(1, result.returncode)
        self.assertEqual("old", (self.app / "backend/app.jar").read_text())
        self.assertEqual("old frontend", (self.web / "index.html").read_text())
        self.assertEqual(marker, (self.web / "deployment.json").read_text())
        self.assertEqual("ROLLBACK_FAILED", (self.release / "status").read_text().strip())
        self.assertIn("snapshot revision", result.stderr)
        last_check = json.loads(self.check_log.read_text().splitlines()[-1])
        self.assertIn(str(self.release / "rollback/frontend/index.html"), last_check)
        self.assertNotIn("--revision", last_check)

    def test_recovery_with_unreadable_json_keeps_files_but_cannot_verify_revision(self):
        self.check_unverifiable_snapshot("{")

    def test_recovery_with_non_string_revision_requires_attention(self):
        self.check_unverifiable_snapshot('{"revision": null}')

    def test_recovery_with_empty_revision_requires_attention(self):
        self.check_unverifiable_snapshot('{"revision": "  "}')

    def test_failed_precheck_stops_before_backup_or_mutation(self):
        result = self.run_deployment(FAIL_PRECHECK="1")
        self.assertNotEqual(0, result.returncode)
        self.assertEqual("old", (self.app / "backend/app.jar").read_text())
        self.assertEqual("old frontend", (self.web / "index.html").read_text())
        self.assertFalse((self.release / "rollback").exists())

    def test_failed_restart_restores_both_artifacts(self):
        result = self.run_deployment(FAIL_RESTART="1")
        self.assertNotEqual(0, result.returncode)
        self.assert_restored()

    def test_bad_checksum_stops_before_mutation(self):
        (self.release / "app.jar").write_text("corrupted")
        result = self.run_deployment()
        self.assertNotEqual(0, result.returncode)
        self.assertEqual("old", (self.app / "backend/app.jar").read_text())
        self.assertFalse((self.release / "rollback").exists())


if __name__ == "__main__":
    unittest.main()
