"""Create a GitHub Release for NexioSchedule-for-MiBand and upload the RPK assets.

用法：
    python tools/create_github_release.py                 # 默认发布 1.1.0
    python tools/create_github_release.py 1.2.0           # 指定版本
    python tools/create_github_release.py 1.2.0 --draft   # 先建草稿

说明：
    - 产物只在各工程自己的 dist/，脚本优先从 dist/ 取包；release/ 只是发版落点，
      与 dist/ 不一致时打警告并按 dist 上传，避免把旧包发出去；
    - 上传时改成便于识别的英文名；
    - Release 说明默认读 tools/release-body.md（存在时），否则用最小默认文案；
    - 凭据优先用 `gh auth token`，取不到再退回 `git credential fill`。
"""

import argparse
import hashlib
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

REPO = "Alittlejelly/NexioSchedule-for-MiBand"
REPO_ROOT = Path(__file__).resolve().parent.parent
WORKSPACE = REPO_ROOT.parent

# (工程目录, release/ 里的发版名, 上传后的资产名模板)
PROJECTS = [
    ("MI Band Pro", "Nexio 课程表（小米手环10Pro）.rpk", "NexioSchedule-MiBand-v{ver}-336x480-pro.rpk"),
    ("MI Band", "Nexio 课程表（小米手环 10、11）.rpk", "NexioSchedule-MiBand-v{ver}-212x520.rpk"),
]
BODY_FILE = REPO_ROOT / "tools" / "release-body.md"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def resolve_asset(project: str, release_name: str, ver: str) -> Path:
    """优先取工程 dist/ 里当前版本的包；dist 没有才退回 release/ 的手工拷贝。"""
    dist_dir = WORKSPACE / project / "dist"
    release_path = REPO_ROOT / "release" / release_name
    candidates = sorted(dist_dir.glob(f"com.haooz.chedule.release.{ver}*.rpk")) if dist_dir.is_dir() else []

    if candidates:
        src = candidates[-1]
        if release_path.is_file() and sha256(src) != sha256(release_path):
            print(f"警告：release/{release_name} 与 {project}/dist/{src.name} 不一致，按 dist 上传", file=sys.stderr)
        return src
    if release_path.is_file():
        print(f"警告：{project}/dist 里没有 {ver} 的包，退回 release/{release_name}", file=sys.stderr)
        return release_path
    raise SystemExit(
        f"找不到 rpk：{project}/dist/com.haooz.chedule.release.{ver}*.rpk 或 release/{release_name}\n"
        "请先在该工程里 `npm run release`"
    )


def github_token() -> str:
    """优先用 gh CLI 的 token，其次读 git credential helper。"""
    try:
        out = subprocess.run(
            ["gh", "auth", "token"], capture_output=True, check=True
        ).stdout.decode().strip()
        if out:
            return out
    except (OSError, subprocess.CalledProcessError):
        pass

    proc = subprocess.run(
        ["git", "credential", "fill"],
        input=b"protocol=https\nhost=github.com\n\n",
        capture_output=True,
        check=True,
    )
    for line in proc.stdout.decode().splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1]
    raise SystemExit("找不到 GitHub 凭据：请先 `gh auth login` 或配置 git credential helper")


def request(method: str, url: str, token: str, data=None, content_type=None):
    headers = {
        "Authorization": f"Bearer {token}",
        "User-Agent": "nexio-miband-release",
        "Accept": "application/vnd.github+json",
    }
    if content_type:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            body = resp.read()
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        err = e.read().decode(errors="replace")
        raise RuntimeError(f"HTTP {e.code} {method} {url}: {err}") from e


def api(method: str, path: str, token: str, payload=None):
    data = None
    ctype = None
    if payload is not None:
        data = json.dumps(payload).encode()
        ctype = "application/json"
    return request(method, f"https://api.github.com{path}", token, data=data, content_type=ctype)


def main() -> None:
    parser = argparse.ArgumentParser(description="发布 NexioSchedule-for-MiBand Release")
    parser.add_argument("version", nargs="?", default="1.1.0", help="版本号，例如 1.1.0")
    parser.add_argument("--draft", action="store_true", help="建为草稿，不立即公开")
    args = parser.parse_args()

    ver = args.version.lstrip("v")
    tag = f"v{ver}"
    body = BODY_FILE.read_text(encoding="utf-8") if BODY_FILE.is_file() else f"NexioSchedule MiBand v{ver}"

    sources = [(project, resolve_asset(project, release_name, ver), name_tpl)
               for project, release_name, name_tpl in PROJECTS]

    token = github_token()

    try:
        rel = api("GET", f"/repos/{REPO}/releases/tags/{tag}", token)
        print(f"release 已存在 id={rel['id']} {rel['html_url']}")
    except RuntimeError as e:
        if "404" not in str(e):
            raise
        rel = api(
            "POST",
            f"/repos/{REPO}/releases",
            token,
            payload={
                "tag_name": tag,
                "name": f"NexioSchedule MiBand v{ver}",
                "body": body,
                "draft": args.draft,
                "prerelease": False,
            },
        )
        print(f"已创建 release id={rel['id']} {rel['html_url']}")

    upload_url = rel["upload_url"].split("{", 1)[0]
    for project, src, name_tpl in sources:
        name = name_tpl.format(ver=ver)
        data = src.read_bytes()
        asset = request(
            "POST", f"{upload_url}?name={name}", token, data=data,
            content_type="application/octet-stream",
        )
        print(f"已上传 {asset.get('name')}（取自 {src.relative_to(WORKSPACE)}）-> {asset.get('browser_download_url')}")

    print(f"完成：https://github.com/{REPO}/releases/tag/{tag}")


if __name__ == "__main__":
    sys.exit(main())
