#!/bin/bash
# 开 Google 登录：问你 Google 的 Client ID 和 Client Secret（输入时看不到 secret），直接设到 Supabase。
# 不会把 secret 存到任何文件，也不会显示出来。
python3 - <<'EOF'
import subprocess, json, base64, urllib.request, getpass
REF = "zfjcylsrldnxxawxjvec"
SITE = "https://sky32666.github.io/tripsplit/"
tok = subprocess.run(["security", "find-generic-password", "-s", "Supabase CLI", "-a", "supabase", "-w"], capture_output=True, text=True).stdout.strip()
if tok.startswith("go-keyring-base64:"): tok = base64.b64decode(tok[18:]).decode()
if not tok: raise SystemExit("找不到 Supabase 登录，请先运行: npx supabase login")
cid = input("粘贴 Google Client ID: ").strip()
sec = getpass.getpass("粘贴 Google Client Secret（看不到是正常的）: ").strip()
if not cid.endswith(".apps.googleusercontent.com") or not sec: raise SystemExit("Client ID 或 Secret 不对，请再检查")
H = {"Authorization": "Bearer " + tok, "Content-Type": "application/json"}
url = f"https://api.supabase.com/v1/projects/{REF}/config/auth"
cur = json.load(urllib.request.urlopen(urllib.request.Request(url, headers=H)))
allow = [x for x in (cur.get("uri_allow_list") or "").split(",") if x]
for u in (SITE, "https://sky32666.github.io/tripsplit/**"):
    if u not in allow: allow.append(u)
body = {"external_google_enabled": True, "external_google_client_id": cid, "external_google_secret": sec,
        "uri_allow_list": ",".join(allow)}
if not cur.get("site_url") or "localhost" in cur.get("site_url", ""): body["site_url"] = SITE
r = urllib.request.Request(url, data=json.dumps(body).encode(), headers=H, method="PATCH")
c = json.load(urllib.request.urlopen(r))
print("✓ Google 登录已开启" if c.get("external_google_enabled") else "✗ 没有开成功")
EOF
