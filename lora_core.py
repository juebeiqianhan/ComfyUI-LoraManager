"""Core library for the LoRA Manager custom node.

Scans configured LoRA roots, reads WebUI-style sidecars (same-name image / TXT),
stores user metadata (tags, triggers, favorite, Civitai cache) in
``<user_dir>/lora_manager/library.json`` and talks to Civitai by file hash.
"""
from __future__ import annotations

import base64
import hashlib
import html as html_lib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

import folder_paths


IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif")
EXTRA_MODEL_EXTS = {".safetensors", ".ckpt", ".pt", ".pth", ".sft"}
CIVITAI_API_HOSTS = ("civitai.red", "civitai.com")
META_VERSION = 1
MAX_TXT_READ = 120_000
MAX_IMAGE_BYTES = 40 * 1024 * 1024

_LOCK = threading.RLock()
_HASH_CACHE: dict[tuple[str, int, int], str] = {}
_HOST_ORDER = list(CIVITAI_API_HOSTS)


# ---------------------------------------------------------------------------
# paths & store
# ---------------------------------------------------------------------------

def user_library_dir() -> Path:
    return Path(folder_paths.get_user_directory()) / "lora_manager"


def _store_path() -> Path:
    return user_library_dir() / "library.json"


def _empty_store() -> dict:
    return {"version": META_VERSION, "items": {}}


def _read_store() -> dict:
    path = _store_path()
    if not path.is_file():
        return _empty_store()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _empty_store()
    if not isinstance(data, dict) or not isinstance(data.get("items"), dict):
        return _empty_store()
    return data


def _write_store(data: dict) -> None:
    directory = user_library_dir()
    directory.mkdir(parents=True, exist_ok=True)
    tmp = directory / f"library.{os.getpid()}.{threading.get_ident()}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, _store_path())


def lora_roots() -> list[Path]:
    roots: list[Path] = []
    for raw in folder_paths.get_folder_paths("loras"):
        try:
            path = Path(raw).resolve()
        except OSError:
            continue
        if path.is_dir() and path not in roots:
            roots.append(path)
    return roots


def _model_exts() -> set[str]:
    try:
        exts = folder_paths.folder_names_and_paths["loras"][1]
        found = {str(e).lower() for e in exts if str(e).startswith(".")}
    except Exception:
        found = set()
    return found | EXTRA_MODEL_EXTS


def item_id(root: Path | str, relative: str) -> str:
    return hashlib.sha1(f"{root}|{relative}".encode("utf-8")).hexdigest()[:16]


def _new_record(root: Path, relative: str) -> dict:
    return {
        "root": str(root),
        "path": relative,
        "tags": [],
        "triggers": [],
        "favorite": False,
        "manual_url": "",
        "sha256": "",
        "civitai": None,
    }


def _normalize_tags(value) -> list[str]:
    if isinstance(value, str):
        value = re.split(r"[,，]", value)
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for tag in value:
        if not isinstance(tag, str):
            continue
        tag = " ".join(tag.split()).strip()
        if not tag:
            continue
        tag = tag[:64]
        if tag not in out:
            out.append(tag)
        if len(out) >= 200:
            break
    return out


def _normalize_triggers(value) -> list[dict]:
    if not isinstance(value, list):
        return []
    out: list[dict] = []
    for entry in value:
        if isinstance(entry, str):
            entry = {"note": "", "expr": entry}
        if not isinstance(entry, dict):
            continue
        expr = " ".join(str(entry.get("expr") or "").split()).strip()[:4000]
        note = " ".join(str(entry.get("note") or "").split()).strip()[:300]
        if not expr:
            continue
        out.append({"note": note, "expr": expr})
        if len(out) >= 500:
            break
    return out


def _clean_metadata(body: dict) -> dict:
    clean: dict = {}
    if "tags" in body:
        clean["tags"] = _normalize_tags(body.get("tags"))
    if "triggers" in body:
        clean["triggers"] = _normalize_triggers(body.get("triggers"))
    if "favorite" in body:
        if not isinstance(body.get("favorite"), bool):
            raise ValueError("收藏状态无效")
        clean["favorite"] = body["favorite"]
    if "manual_url" in body:
        url = str(body.get("manual_url") or "").strip()
        if len(url) > 600:
            raise ValueError("链接过长")
        if url and not re.match(r"^https?://", url, re.I):
            raise ValueError("链接需以 http:// 或 https:// 开头")
        clean["manual_url"] = url
    return clean


# ---------------------------------------------------------------------------
# sidecars & civitai summary helpers
# ---------------------------------------------------------------------------

class _HTMLText(HTMLParser):
    _BLOCKS = {"p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "blockquote", "pre", "ul", "ol"}
    _SKIP = {"script", "style"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self._SKIP:
            self._skip += 1
        elif tag == "br":
            self.parts.append("\n")
        elif tag == "li":
            self.parts.append("\n• ")
        elif tag in self._BLOCKS:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self._SKIP:
            if self._skip:
                self._skip -= 1
        elif tag in self._BLOCKS:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def html_to_text(value: str) -> str:
    value = str(value or "")
    if not value:
        return ""
    if "<" in value and ">" in value:
        parser = _HTMLText()
        try:
            parser.feed(value)
            parser.close()
            value = "".join(parser.parts)
        except Exception:
            value = re.sub(r"<[^>]+>", "", value)
    else:
        value = html_lib.unescape(value)
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    lines = [re.sub(r"[ \t\u00a0]+", " ", line).strip() for line in value.split("\n")]
    text = "\n".join(lines)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _pick_cover_url(images) -> str:
    if not isinstance(images, list):
        return ""
    fallback = ""
    for image in images:
        if not isinstance(image, dict):
            continue
        url = str(image.get("url") or "").strip()
        if not url:
            continue
        if not fallback:
            fallback = url
        if str(image.get("type") or "").lower() == "video":
            continue
        if image.get("nsfwLevel") in (None, 0, 1, 2, 4, 8, 16):
            return url
    return fallback


def summarize_civitai(data: dict, source: str = "hash") -> dict | None:
    """Normalize a Civitai by-hash version payload or a local .info.json payload."""
    if not isinstance(data, dict):
        return None
    model_obj = data.get("model") if isinstance(data.get("model"), dict) else {}
    version_obj = data.get("version") if isinstance(data.get("version"), dict) else {}
    raw_id = data.get("id")
    model_id = data.get("modelId") or raw_id
    if not model_id:
        return None
    if raw_id != model_id and raw_id is not None:
        # by-hash payload: id = model version id, name = version name
        version_id = raw_id
        version_name = str(data.get("name") or data.get("versionName") or "").strip()
        model_name = str(model_obj.get("name") or data.get("modelName") or "").strip()
        description = data.get("description") or data.get("versionDescription") or ""
    else:
        # .info.json style payload: id = model id, versionId = model version id
        version_id = data.get("versionId") or version_obj.get("id") or raw_id
        version_name = str(version_obj.get("name") or data.get("versionName") or "").strip()
        model_name = str(data.get("name") or model_obj.get("name") or "").strip()
        description = data.get("description") or version_obj.get("description") or ""
    base_model = str(data.get("baseModel") or version_obj.get("baseModel") or "").strip()
    creator = data.get("creator")
    if isinstance(creator, dict):
        creator = creator.get("username") or creator.get("name") or ""
    elif not isinstance(creator, str):
        creator = ""
    trained = data.get("trainedWords")
    if not isinstance(trained, list):
        trained = []
    trained_words: list[str] = []
    for word in trained:
        word = " ".join(str(word).split()).strip()
        if word and word not in trained_words:
            trained_words.append(word[:500])
        if len(trained_words) >= 200:
            break
    tags = data.get("tags")
    if not isinstance(tags, list):
        tags = []
    tags = [str(t).strip()[:64] for t in tags if str(t).strip()][:100]
    url = f"https://civitai.com/models/{model_id}"
    if version_id and str(version_id) != str(model_id):
        url += f"?modelVersionId={version_id}"
    images = data.get("images") or []
    image_urls = []
    for image in images:
        if isinstance(image, dict) and image.get("url"):
            image_urls.append(str(image["url"]))
        if len(image_urls) >= 12:
            break
    return {
        "url": url,
        "modelId": model_id,
        "versionId": version_id,
        "modelName": model_name[:300],
        "versionName": version_name[:200],
        "baseModel": base_model[:80],
        "creator": str(creator or "")[:120],
        "trainedWords": trained_words,
        "tags": tags,
        "coverUrl": _pick_cover_url(images),
        "imageUrls": image_urls,
        "descriptionText": html_to_text(str(description))[:MAX_TXT_READ],
        "source": source,
        "fetchedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


def public_civitai(civitai: dict | None) -> dict | None:
    if not civitai:
        return None
    out = {k: v for k, v in civitai.items() if k not in ("descriptionText", "imageUrls")}
    return out


def _read_json_file(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8-sig", errors="replace"))
    except (OSError, ValueError):
        return None


def _sidecar_map(folder: Path) -> dict[str, Path]:
    try:
        return {entry.name.lower(): entry for entry in folder.iterdir() if entry.is_file()}
    except OSError:
        return {}


def find_cover(model_path: Path, siblings: dict[str, Path] | None = None) -> Path | None:
    sib = siblings if siblings is not None else _sidecar_map(model_path.parent)
    stem = model_path.stem.lower()
    for ext in IMAGE_EXTS:
        found = sib.get(stem + ext)
        if found:
            return found
    for ext in IMAGE_EXTS:
        found = sib.get(stem + ".preview" + ext)
        if found:
            return found
    return None


def _read_text(path: Path, limit: int = MAX_TXT_READ) -> str:
    try:
        raw = path.read_bytes()
    except OSError:
        return ""
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "utf-16"):
        try:
            text = raw.decode(encoding)
            break
        except (UnicodeDecodeError, UnicodeError):
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    return text[:limit].replace("\x00", "").strip()


def _preferred_weight(model_path: Path, siblings: dict[str, Path]) -> str:
    sidecar = siblings.get(model_path.stem.lower() + ".json")
    if not sidecar:
        return ""
    data = _read_json_file(sidecar)
    if not isinstance(data, dict):
        return ""
    for key in ("preferred weight", "preferredWeight", "recommended weight", "weight"):
        value = data.get(key)
        if isinstance(value, (int, float)):
            return str(value)
        if isinstance(value, str) and value.strip():
            return value.strip()[:40]
    return ""


# ---------------------------------------------------------------------------
# scanning
# ---------------------------------------------------------------------------

def scan_library() -> dict:
    roots = lora_roots()
    exts = _model_exts()
    with _LOCK:
        store = _read_store()
        records: dict = store["items"]
        changed = False
        items: list[dict] = []
        directories: list[dict] = []
        root_entries: list[dict] = []

        for root in roots:
            root_entries.append({"root": str(root), "name": root.name})
            directories.append({"root": str(root), "path": "", "name": root.name})
            for current, dirnames, filenames in os.walk(root, onerror=lambda _e: None):
                dirnames.sort(key=lambda s: s.lower())
                current_path = Path(current)
                rel_dir = current_path.relative_to(root).as_posix()
                if rel_dir and rel_dir != ".":
                    directories.append({"root": str(root), "path": rel_dir, "name": current_path.name})
                siblings = _sidecar_map(current_path)
                for filename in sorted(filenames, key=lambda s: s.lower()):
                    ext = os.path.splitext(filename)[1].lower()
                    if ext not in exts:
                        continue
                    model_file = current_path / filename
                    if not model_file.is_file():
                        continue
                    relative = model_file.relative_to(root).as_posix()
                    key = item_id(root, relative)
                    record = records.get(key)
                    if record is None:
                        record = _new_record(root, relative)
                        records[key] = record
                        changed = True
                    else:
                        record["root"] = str(root)
                        record["path"] = relative
                    try:
                        stat = model_file.stat()
                        size, mtime = stat.st_size, int(stat.st_mtime)
                    except OSError:
                        size, mtime = 0, 0
                    cover = find_cover(model_file, siblings)
                    cover_version = 0
                    if cover is not None:
                        try:
                            cover_version = int(cover.stat().st_mtime)
                        except OSError:
                            cover_version = 0
                    txt_path = siblings.get(model_file.stem.lower() + ".txt")
                    description = _read_text(txt_path) if txt_path else ""
                    civitai = record.get("civitai")
                    if not (isinstance(civitai, dict) and civitai.get("url")):
                        civitai = None
                        info_path = siblings.get(model_file.stem.lower() + ".info.json")
                        if info_path:
                            info = _read_json_file(info_path)
                            if isinstance(info, dict):
                                civitai = summarize_civitai(info, source="info.json")
                    items.append({
                        "id": key,
                        "root": str(root),
                        "path": relative,
                        "name": filename,
                        "stem": model_file.stem,
                        "dir": "" if rel_dir == "." else rel_dir,
                        "ext": ext,
                        "size": size,
                        "mtime": mtime,
                        "has_model": True,
                        "has_image": cover is not None,
                        "image_name": cover.name if cover is not None else "",
                        "cover_kind": ("same" if cover is not None and cover.stem.lower() == model_file.stem.lower() else ("preview" if cover is not None else "")),
                        "coverVersion": cover_version,
                        "has_txt": bool(description),
                        "txt_name": txt_path.name if (txt_path and description) else "",
                        "description": description,
                        "recommendedWeight": _preferred_weight(model_file, siblings),
                        "tags": _normalize_tags(record.get("tags")),
                        "triggers": _normalize_triggers(record.get("triggers")),
                        "favorite": bool(record.get("favorite")),
                        "manual_url": str(record.get("manual_url") or ""),
                        "hash": str(record.get("sha256") or ""),
                        "civitai": public_civitai(civitai),
                    })

        if changed:
            _write_store(store)
        items.sort(key=lambda it: (it["path"].lower(), it["root"]))
        tag_set: set[str] = set()
        for item in items:
            tag_set.update(item["tags"])
        return {
            "items": items,
            "directories": directories,
            "roots": root_entries,
            "tags": sorted(tag_set, key=lambda s: s.lower()),
            "storage": str(user_library_dir()),
            "scannedAt": time.time(),
        }


# ---------------------------------------------------------------------------
# item lookup / metadata / cover
# ---------------------------------------------------------------------------

def _locate(item_key: str):
    """Return (root, path, record) for an existing item; raises ValueError/KeyError."""
    with _LOCK:
        store = _read_store()
        record = store["items"].get(item_key)
        if record is None:
            scan_library()
            store = _read_store()
            record = store["items"].get(item_key)
        if record is None:
            raise KeyError("找不到该 LoRA 记录，请刷新列表")
        root = None
        for candidate in lora_roots():
            if os.path.normcase(str(candidate)) == os.path.normcase(str(record.get("root", ""))):
                root = candidate
                break
        if root is None:
            raise ValueError("该 LoRA 所在根目录未配置或已移除")
        relative = str(record.get("path") or "")
        path = (root / relative).resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise FileNotFoundError("LoRA 文件不存在，请刷新列表")
        return root, path, record


def save_metadata(item_key: str, body: dict) -> dict:
    clean = _clean_metadata(body)
    with _LOCK:
        _, _, record = _locate(item_key)
        record.update(clean)
        store = _read_store()
        store["items"][item_key] = record
        _write_store(store)
    return clean


def _group_prefs_path() -> Path:
    return user_library_dir() / "groups.json"


def _read_group_prefs() -> dict:
    """Global favourite state for node groups: {groupName: {"favorite": bool}}."""
    path = _group_prefs_path()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict = {}
    for name, value in data.items():
        if isinstance(name, str) and name.strip():
            if isinstance(value, dict):
                out[name] = {"favorite": bool(value.get("favorite"))}
            else:
                out[name] = {"favorite": bool(value)}
    return out


def _write_group_prefs(data: dict) -> None:
    directory = user_library_dir()
    directory.mkdir(parents=True, exist_ok=True)
    tmp = directory / f"groups.{os.getpid()}.{threading.get_ident()}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, _group_prefs_path())


def get_group_prefs() -> dict:
    with _LOCK:
        return {"groups": _read_group_prefs()}


def set_group_favorite(name: str, favorite: bool) -> dict:
    name = " ".join(str(name).split()).strip()[:120]
    if not name:
        raise ValueError("分组名无效")
    if not isinstance(favorite, bool):
        raise ValueError("收藏状态无效")
    with _LOCK:
        data = _read_group_prefs()
        entry = data.get(name) or {}
        entry["favorite"] = favorite
        data[name] = entry
        _write_group_prefs(data)
    return {"name": name, "favorite": favorite, "groups": data}


def cover_file(item_key: str) -> Path:
    with _LOCK:
        _, path, _ = _locate(item_key)
    siblings = _sidecar_map(path.parent)
    cover = find_cover(path, siblings)
    if cover is None:
        raise FileNotFoundError("该 LoRA 没有同名封面图")
    return cover


def _image_ext_from_bytes(raw: bytes) -> str:
    """Detect a supported image extension from magic bytes; empty if unknown."""
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if raw.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
        return ".webp"
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return ".gif"
    if raw.startswith(b"BM"):
        return ".bmp"
    # AVIF / HEIC: ISO-BMFF 'ftyp' box with a compatible brand.
    if len(raw) >= 12 and raw[4:8] == b"ftyp":
        brand = raw[8:12]
        if brand in (b"avif", b"avis") or raw[16:20] in (b"avif", b"avis"):
            return ".avif"
    return ""


def save_cover(item_key: str, body: dict) -> dict:
    """Save a user-supplied image as the LoRA's same-name cover (overwrite allowed).

    Body: {"image": "<base64 or data:image/...;base64,...>"}. The image is written
    next to the model file using the model stem, replacing any existing cover so
    there is exactly one cover per LoRA.
    """
    raw_value = body.get("image") if isinstance(body, dict) else None
    if not isinstance(raw_value, str) or not raw_value.strip():
        raise ValueError("没有收到图片数据")
    data_url = raw_value.strip()
    if "," in data_url and data_url.lower().startswith("data:"):
        data_url = data_url.split(",", 1)[1]
    try:
        raw = base64.b64decode(data_url, validate=False)
    except Exception as error:  # noqa: BLE001
        raise ValueError("图片数据(base64)无效：" + str(error))
    if not raw:
        raise ValueError("图片数据为空")
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValueError("图片超过 40 MB，无法保存")
    ext = _image_ext_from_bytes(raw)
    if not ext:
        raise ValueError("不是支持的图片格式（png/jpg/webp/gif/bmp/avif）")

    with _LOCK:
        _, path, _ = _locate(item_key)
        siblings = _sidecar_map(path.parent)
        previous = find_cover(path, siblings)
        target = path.parent / (path.stem + ext)
        tmp = target.with_name(target.name + ".upload.part")
        tmp.write_bytes(raw)
        os.replace(tmp, target)
        # Remove an old cover that used a different name/ext so only one remains.
        if previous is not None and previous.resolve() != target.resolve():
            try:
                previous.unlink()
            except OSError:
                pass
    return {"ok": True, "image_name": target.name}


# ---------------------------------------------------------------------------
# hashing & Civitai
# ---------------------------------------------------------------------------

def sha256_file(path: Path) -> str:
    stat = path.stat()
    cache_key = (str(path), stat.st_size, stat.st_mtime_ns)
    cached = _HASH_CACHE.get(cache_key)
    if cached:
        return cached
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(4 * 1024 * 1024), b""):
            digest.update(chunk)
    value = digest.hexdigest().upper()
    _HASH_CACHE[cache_key] = value
    return value


def _fetch_by_hash(sha: str) -> tuple[dict | None, str]:
    """Return (payload, error). payload None + error '' means not found."""
    global _HOST_ORDER
    errors = []
    for host in list(_HOST_ORDER):
        url = f"https://{host}/api/v1/model-versions/by-hash/{sha}"
        request = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0 (ComfyUI-LoraManager)",
            "Accept": "application/json",
        })
        try:
            with urllib.request.urlopen(request, timeout=12) as response:
                data = json.loads(response.read().decode("utf-8", errors="replace"))
            if isinstance(data, dict):
                if _HOST_ORDER[0] != host:
                    _HOST_ORDER = [host] + [h for h in _HOST_ORDER if h != host]
                return data, ""
            errors.append(f"{host}: 响应格式异常")
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None, ""
            errors.append(f"{host}: HTTP {error.code}")
        except Exception as error:  # noqa: BLE001 - report network failures to the UI
            reason = getattr(error, "reason", None) or error
            errors.append(f"{host}: {type(reason).__name__} {str(reason)[:80]}")
    return None, "; ".join(errors) or "未知网络错误"


def lookup_civitai(item_key: str) -> dict:
    with _LOCK:
        _, path, record = _locate(item_key)
        stat = path.stat()
        if record.get("sha256") and record.get("sha256Size") == stat.st_size and record.get("sha256Mtime") == stat.st_mtime_ns:
            sha = str(record["sha256"])
        else:
            sha = None
    if sha is None:
        sha = sha256_file(path)
        with _LOCK:
            store = _read_store()
            rec = store["items"].get(item_key)
            if rec is not None:
                rec["sha256"] = sha
                rec["sha256Size"] = stat.st_size
                rec["sha256Mtime"] = stat.st_mtime_ns
                _write_store(store)
    payload, error = _fetch_by_hash(sha)
    if payload is not None:
        summary = summarize_civitai(payload, source="hash")
        if summary is None:
            return {"status": "error", "sha256": sha, "message": "C 站返回的数据无法解析"}
        with _LOCK:
            store = _read_store()
            rec = store["items"].get(item_key)
            if rec is not None:
                rec["civitai"] = summary
                rec["sha256"] = sha
                rec["sha256Size"] = stat.st_size
                rec["sha256Mtime"] = stat.st_mtime_ns
                _write_store(store)
        return {"status": "found", "sha256": sha, "civitai": public_civitai(summary)}
    if error == "":
        return {"status": "not_found", "sha256": sha}
    return {"status": "error", "sha256": sha, "message": error}


# ---------------------------------------------------------------------------
# Civitai fill: write TXT + download cover + adopt trained words
# ---------------------------------------------------------------------------

def _trigger_lines(words) -> list[str]:
    lines: list[str] = []
    for word in words or []:
        for line in str(word).splitlines():
            line = " ".join(line.split()).strip()
            if line and line not in lines:
                lines.append(line)
    return lines


def _fetch_triggers_for_fill(path: Path, rec: dict, summary: dict | None):
    """Return (lines, fresh_summary, error).

    Cached Civitai summaries frequently lack ``trainedWords`` (only info.json
    from WebUI carries them). When an item has no triggers yet, "补齐资料"
    must actively fetch fresh data from Civitai by hash so triggers can be
    adopted even if a TXT description already exists.
    """
    lines = _trigger_lines((summary or {}).get("trainedWords") or [])
    if lines:
        return lines, None, ""
    sha = str(rec.get("sha256") or "")
    try:
        stat = path.stat()
    except OSError as error:
        return [], None, f"无法读取模型文件：{error}"
    if not (sha and rec.get("sha256Size") == stat.st_size and rec.get("sha256Mtime") == stat.st_mtime_ns):
        try:
            sha = sha256_file(path)
        except OSError as error:
            return [], None, f"无法计算哈希：{error}"
    payload, error = _fetch_by_hash(sha)
    if payload is None:
        return [], None, error or "C 站未找到该哈希"
    fresh = summarize_civitai(payload, source="hash")
    if fresh is None:
        return [], None, "C 站返回数据无法解析"
    return _trigger_lines(fresh.get("trainedWords") or []), fresh, ""


def _download_cover(url: str, dest_dir: Path, stem: str) -> Path:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("图片地址无效")
    attempts = [url]
    proxy_template = os.environ.get("LORA_MANAGER_IMAGE_PROXY", "").strip()
    if proxy_template:
        if "{url}" in proxy_template:
            attempts.insert(0, proxy_template.replace("{url}", urllib.parse.quote(url, safe="")))
        else:
            attempts.insert(0, proxy_template.rstrip("/") + "/" + url)
    if parsed.netloc.endswith("civitai.com"):
        attempts.append("https://images.weserv.nl/?url=" + urllib.parse.quote(parsed.netloc + parsed.path + ("?" + parsed.query if parsed.query else ""), safe=""))
    last_error = ""
    for attempt_url in attempts:
        request = urllib.request.Request(attempt_url, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
            "Accept": "image/avif,image/webp,image/*,*/*;q=0.8",
            "Referer": "https://civitai.com/",
        })
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                content_type = (response.headers.get("Content-Type") or "").lower()
                if not content_type.startswith("image/"):
                    last_error = f"非图片响应（{content_type or '未知类型'}）"
                    continue
                raw = response.read(MAX_IMAGE_BYTES + 1)
                if len(raw) > MAX_IMAGE_BYTES:
                    last_error = "图片超过 40 MB"
                    continue
            if "png" in content_type:
                ext = ".png"
            elif "webp" in content_type:
                ext = ".webp"
            elif "gif" in content_type:
                ext = ".gif"
            elif "jpeg" in content_type or "jpg" in content_type:
                ext = ".jpg"
            else:
                ext = ".png"
            target = dest_dir / (stem + ext)
            tmp = target.with_name(target.name + ".part")
            tmp.write_bytes(raw)
            os.replace(tmp, target)
            return target
        except urllib.error.HTTPError as error:
            last_error = f"HTTP {error.code}"
        except Exception as error:  # noqa: BLE001
            reason = getattr(error, "reason", None) or error
            last_error = f"{type(reason).__name__}: {str(reason)[:100]}"
    raise RuntimeError(last_error or "网络不可达")


def fill_civitai(item_key: str) -> dict:
    """Fill missing TXT description and triggers from Civitai info.

    Cover images are intentionally NOT downloaded here: Civitai image hosts are
    often unreachable and the user prefers to add covers manually.
    """
    with _LOCK:
        _, path, record = _locate(item_key)
        summary = record.get("civitai") if isinstance(record.get("civitai"), dict) else None
        if not (summary and summary.get("url")):
            summary = None
    if summary is None:
        info_path = _sidecar_map(path.parent).get(path.stem.lower() + ".info.json")
        if info_path:
            info = _read_json_file(info_path)
            if isinstance(info, dict):
                summary = summarize_civitai(info, source="info.json")
    if summary is None:
        result = lookup_civitai(item_key)
        if result.get("status") == "not_found":
            raise ValueError("C 站未找到该 LoRA 的哈希（可能是自炼或未公开模型），无法自动补齐")
        if result.get("status") != "found":
            raise ValueError("查询 C 站失败：" + str(result.get("message") or "网络错误"))
        with _LOCK:
            _, path, record = _locate(item_key)
            summary = record.get("civitai") or summary

    report = {
        "description": "none",
        "cover": "skipped",
        "triggers": "none",
        "triggersAdded": 0,
        "coverError": "",
    }
    siblings = _sidecar_map(path.parent)
    # 1) description -> same-name TXT (never overwrite existing non-empty TXT)
    description = str(summary.get("descriptionText") or "").strip()
    existing_txt = siblings.get(path.stem.lower() + ".txt")
    existing_content = _read_text(existing_txt) if existing_txt else ""
    if description:
        if existing_content.strip():
            report["description"] = "kept"
        else:
            target_txt = existing_txt or (path.parent / (path.stem + ".txt"))
            try:
                target_txt.write_text(description + "\n", encoding="utf-8")
                report["description"] = "written"
            except OSError as error:
                report["description"] = "failed"
                report["descriptionError"] = str(error)
    # 2) cover -> intentionally skipped. Users add covers manually via the
    #    "更换封面" upload entry; Civitai image hosts are frequently unreachable.
    # 3) triggers -> detect first: if the item has none, fetch from Civitai and adopt.
    #    Users asked that filling always attempt triggers regardless of whether
    #    a TXT description already exists.
    with _LOCK:
        _, path, rec_now = _locate(item_key)
        stored_triggers = _normalize_triggers(rec_now.get("triggers"))
    if stored_triggers:
        with _LOCK:
            store = _read_store()
            rec = store["items"].get(item_key) or rec_now
            rec["civitai"] = summary
            store["items"][item_key] = rec
            _write_store(store)
        report["triggers"] = "kept"
        report["triggersKept"] = len(stored_triggers)
        return {"ok": True, "report": report}

    lines, fresh_summary, trig_error = _fetch_triggers_for_fill(path, rec_now, summary)
    with _LOCK:
        store = _read_store()
        rec = store["items"].get(item_key) or rec_now
        # Persist the freshest Civitai info (now including trainedWords).
        if fresh_summary is not None:
            rec["civitai"] = fresh_summary
        else:
            rec["civitai"] = summary
        if lines:
            rec["triggers"] = [{"note": "", "expr": line} for line in lines]
            report["triggers"] = "adopted"
            report["triggersAdded"] = len(lines)
        else:
            report["triggers"] = "none"
            report["triggersError"] = trig_error
        store["items"][item_key] = rec
        _write_store(store)
    return {"ok": True, "report": report}
