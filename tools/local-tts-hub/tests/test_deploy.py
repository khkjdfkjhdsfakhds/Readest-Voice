"""Deployment script & secret-hygiene tests for tools/local-tts-hub."""

from __future__ import annotations

import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from helpers import HUB_ROOT, http_request, make_test_wav_bytes


def _free_local_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class TestDeployScriptAndHygiene(unittest.TestCase):
    def test_deploy_syncs_code_preserves_user_data_and_runs_standalone(self) -> None:
        deploy_script = HUB_ROOT / "deploy.sh"
        self.assertTrue(deploy_script.is_file(), "tools/local-tts-hub/deploy.sh must exist")

        with tempfile.TemporaryDirectory() as tmp_name:
            target = Path(tmp_name)
            # Pre-populate user state that deploy.sh MUST preserve untouched
            (target / "hf_cache" / "models--voxcpm2").mkdir(parents=True)
            hf_marker = target / "hf_cache" / "models--voxcpm2" / "weights.bin"
            hf_marker.write_bytes(b"MODEL_WEIGHTS_KEEP")

            (target / "voices").mkdir(parents=True)
            voice_wav = target / "voices" / "voxcpm2_girl_sweet.wav"
            voice_txt = target / "voices" / "voxcpm2_girl_sweet.txt"
            wav_bytes = make_test_wav_bytes(0.2, 48000)
            voice_wav.write_bytes(wav_bytes)
            voice_txt.write_text("保留用户音色样本。", encoding="utf-8")

            (target / ".venv" / "bin").mkdir(parents=True)
            venv_marker = target / ".venv" / "bin" / "marker"
            venv_marker.write_text("KEEP_VENV", encoding="utf-8")

            creds = target / "credentials.json"
            creds_payload = '{"minimax":{"apiKey":"placeholder-user-file","baseUrl":"https://api.minimax.cn"}}'
            creds.write_text(creds_payload, encoding="utf-8")

            log_file = target / "server.log"
            log_file.write_text("existing log line\n", encoding="utf-8")

            # Add a stale module inside hub/ to ensure clean sync of hub/
            (target / "hub").mkdir(parents=True)
            stale_file = target / "hub" / "stale_removed.py"
            stale_file.write_text("# stale\n", encoding="utf-8")

            proc = subprocess.run(
                ["bash", str(deploy_script), "--target", str(target)],
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, f"deploy.sh failed:\nstdout={proc.stdout}\nstderr={proc.stderr}")

            # Code synced cleanly
            deployed_server = target / "server.py"
            self.assertTrue(deployed_server.is_file())
            self.assertTrue(os.access(deployed_server, os.X_OK), "Deployed server.py must be executable")
            self.assertTrue((target / "hub" / "manager.py").is_file())
            self.assertTrue((target / "hub" / "catalog.py").is_file())
            self.assertTrue((target / "hub" / "minimax.py").is_file())
            self.assertTrue((target / "hub" / "audio.py").is_file())
            self.assertFalse(stale_file.exists(), "Stale files in hub/ must be cleaned up on deploy")
            self.assertFalse((target / "tests").exists(), "tests/ must not be copied into runtime target")

            # User data preserved untouched
            self.assertEqual(hf_marker.read_bytes(), b"MODEL_WEIGHTS_KEEP")
            self.assertEqual(voice_wav.read_bytes(), wav_bytes)
            self.assertEqual(voice_txt.read_text(encoding="utf-8"), "保留用户音色样本。")
            self.assertEqual(venv_marker.read_text(encoding="utf-8"), "KEEP_VENV")
            self.assertEqual(creds.read_text(encoding="utf-8"), creds_payload)
            self.assertEqual(log_file.read_text(encoding="utf-8"), "existing log line\n")

            # Launch deployed standalone server.py on an ephemeral port and verify live HTTP responses
            port = _free_local_port()
            env = dict(os.environ)
            env["KOODO_TTS_BASE_DIR"] = str(target)
            env["KOODO_TTS_PORT"] = str(port)
            env["KOODO_TTS_IDLE_SECONDS"] = "60"
            env["HF_HUB_CACHE"] = str(target / "hf_cache")
            srv_proc = subprocess.Popen(
                [sys.executable, "-u", str(deployed_server)],
                cwd=str(target),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                base_url = f"http://127.0.0.1:{port}"
                deadline = time.monotonic() + 8.0
                ready = False
                while time.monotonic() < deadline:
                    if srv_proc.poll() is not None:
                        out, err = srv_proc.communicate(timeout=2)
                        self.fail(f"Deployed server exited prematurely ({srv_proc.returncode}):\n{out}\n{err}")
                    try:
                        status, _, raw = http_request(base_url, "GET", "/health", timeout=1.0)
                        if status == 200 and json.loads(raw.decode("utf-8")).get("ok"):
                            ready = True
                            break
                    except Exception:
                        time.sleep(0.1)
                self.assertTrue(ready, "Deployed server.py did not become healthy in time")

                s_vox, _, r_vox = http_request(base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
                self.assertEqual(s_vox, 200)
                vox_voices = json.loads(r_vox.decode("utf-8"))["voices"]
                self.assertEqual(vox_voices[0]["id"], "voxcpm2_girl_sweet")
                self.assertEqual(vox_voices[0]["name"], "清甜少女音")

                s_qwen, _, r_qwen = http_request(base_url, "GET", "/engines/qwen3/v1/audio/voices")
                self.assertEqual(s_qwen, 200)
                self.assertEqual(len(json.loads(r_qwen.decode("utf-8"))["voices"]), 5)
            finally:
                srv_proc.send_signal(signal.SIGTERM)
                try:
                    srv_proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    srv_proc.kill()
                    srv_proc.wait(timeout=2.0)
                if srv_proc.stdout is not None:
                    srv_proc.stdout.close()
                if srv_proc.stderr is not None:
                    srv_proc.stderr.close()

    def test_no_hardcoded_api_keys_in_hub_sources(self) -> None:
        secret_patterns = [
            re.compile(r"sk-cp-[A-Za-z0-9_-]{12,}"),
            re.compile(r"sk-[A-Za-z0-9_-]{20,}"),
            re.compile(r"\bAQ\.[A-Za-z0-9_-]{16,}"),
        ]
        for path in HUB_ROOT.rglob("*"):
            if not path.is_file():
                continue
            rel = path.relative_to(HUB_ROOT)
            if rel.parts[0] in ("tests", "__pycache__") or path.suffix in (".pyc", ".wav"):
                continue
            content = path.read_text(encoding="utf-8", errors="ignore")
            for pat in secret_patterns:
                m = pat.search(content)
                self.assertIsNone(m, f"Potential hardcoded secret found in {rel}")


if __name__ == "__main__":
    unittest.main()
