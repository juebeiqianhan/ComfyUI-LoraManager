"""ComfyUI node: LoRA 管理器 (LoRA Manager)."""
from __future__ import annotations

import json
import math
from pathlib import Path

import comfy.sd
import comfy.utils
import folder_paths

try:
    from . import lora_core
except ImportError:  # loaded as a top-level module
    import lora_core


DEFAULT_GROUP = "未分组"


def _parse_list(raw, label: str) -> list:
    if raw is None:
        return []
    if isinstance(raw, list):
        return raw
    try:
        data = json.loads(raw or "[]")
    except (TypeError, ValueError) as error:
        raise ValueError(f"{label} 数据格式无效") from error
    if not isinstance(data, list):
        raise ValueError(f"{label} 数据格式无效")
    return data


class LoraManager:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"model": ("MODEL",)},
            "optional": {
                "loras": ("STRING", {"default": "[]", "multiline": True}),
                "groups": ("STRING", {"default": "[]", "multiline": True}),
                "mode": ("STRING", {"default": "multi"}),
            },
        }

    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("MODEL",)
    FUNCTION = "load"
    CATEGORY = "LoRA/管理器"
    DESCRIPTION = "LoRA 管理器加载器：画布节点内分组与整组开关，点「打开管理器」选 LoRA；支持单/多模式与本地三件套资料。"

    @classmethod
    def IS_CHANGED(cls, loras="[]", groups="[]", mode="multi", **kwargs):
        if loras is None or groups is None or mode is None:
            return float("nan")
        try:
            fingerprint = []
            for path, strength in cls._active_loras(loras, groups, mode):
                info = path.stat()
                fingerprint.append((str(path), strength, info.st_size, info.st_mtime_ns, info.st_ino))
            return tuple(fingerprint)
        except (ValueError, OSError):
            return float("nan")

    @staticmethod
    def _active_loras(loras, groups, mode):
        selections = _parse_list(loras, "LoRA 列表")
        group_list = _parse_list(groups, "分组列表")
        disabled_groups = set()
        for group in group_list:
            if isinstance(group, dict) and group.get("enabled") is False:
                disabled_groups.add(str(group.get("name") or ""))
        selected_mode = str(mode or "multi").strip().lower()
        if selected_mode not in ("single", "multi"):
            selected_mode = "multi"

        roots = lora_core.lora_roots()
        allowed_exts = lora_core._model_exts()
        found: list[tuple[Path, float]] = []
        seen: set[str] = set()
        for entry in selections:
            if not isinstance(entry, dict):
                continue
            if entry.get("enabled") is False:
                continue
            group_name = str(entry.get("group") or DEFAULT_GROUP)
            if group_name in disabled_groups:
                continue
            relative = str(entry.get("path") or "")
            if not relative:
                raise ValueError("LoRA 记录缺少文件路径，请打开管理器重新选择")
            rel_path = Path(relative)
            if rel_path.is_absolute() or ":" in relative or "\\" in relative or ".." in rel_path.parts:
                raise ValueError("LoRA 路径不合法，请打开管理器重新选择")
            configured_root = str(entry.get("root") or "")
            candidates = []
            if configured_root:
                for root in roots:
                    if root.as_posix().lower() == Path(configured_root).as_posix().lower():
                        candidates.append(root)
                        break
                if not candidates:
                    raise ValueError(f"LoRA 所属根目录未配置，请重新选择：{relative}")
            else:
                candidates = list(roots)
            match_path = None
            for root in candidates:
                candidate = (root / relative).resolve()
                if candidate.is_relative_to(root) and candidate.is_file() and candidate.suffix.lower() in allowed_exts:
                    match_path = candidate
                    break
            if match_path is None:
                raise ValueError(f"LoRA 文件不存在或格式不支持：{relative}")
            key = str(match_path).lower()
            if key in seen:
                continue
            seen.add(key)
            try:
                strength = float(entry.get("strength_model", 1.0))
            except (TypeError, ValueError) as error:
                raise ValueError(f"LoRA 强度无效：{relative}") from error
            if not math.isfinite(strength):
                raise ValueError("LoRA 强度必须是有限数字")
            found.append((match_path, strength))
            if selected_mode == "single":
                break
        return found

    def load(self, model, loras="[]", groups="[]", mode="multi", **kwargs):
        for path, strength in self._active_loras(loras, groups, mode):
            if strength == 0:
                continue
            weights = comfy.utils.load_torch_file(str(path), safe_load=True)
            model, _ = comfy.sd.load_lora_for_models(model, None, weights, strength, 0)
        return (model,)


NODE_CLASS_MAPPINGS = {"LoraManager": LoraManager}
NODE_DISPLAY_NAME_MAPPINGS = {"LoraManager": "LoRA 管理器"}
