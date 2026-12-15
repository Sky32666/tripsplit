#!/bin/bash
# 开云管家：问你 Gemini API key（输入时看不到），先跟 Google 确认能用，再直接存进 Supabase 的 secret。
# 不会把 key 存到任何文件，也不会显示出来。
python3 - <<'PY'
import subprocess, json, base64, urllib.request, urllib.error, getpass
REF = "zfjcylsrldnxxawxjvec"
tok = subprocess.run(["security", "find-generic-password", "-s", "Supabase CLI", "-a", "supabase", "-w"], capture_output=True, text=True).stdout.strip()
if tok.startswith("go-keyring-base64:"): tok = base64.b64decode(tok[18:]).decode()
if not tok: raise SystemExit("找不到 Supabase 登录，请先运行: npx supabase login")
key = getpass.getpass("粘贴 Gemini API key（看不到是正常的）: ").strip()
if len(key) < 20: raise SystemExit("key 太短，请再检查")
try:
    urllib.request.urlopen(urllib.request.Request("https://generativelanguage.googleapis.com/v1beta/models", headers={"x-goog-api-key": key}), timeout=20)
except urllib.error.HTTPError as e:
    raise SystemExit(f"Google 说这个 key 不能用（{e.code}），请再检查")
r = urllib.request.Request(f"https://api.supabase.com/v1/projects/{REF}/secrets", data=json.dumps([{"name": "GEMINI_KEY", "value": key}]).encode(),
    headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json"}, method="POST")
urllib.request.urlopen(r, timeout=30)
print("✓ 云管家已开通（key 已存进 Supabase）")
PY
