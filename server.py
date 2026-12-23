"""HTTP routes for the LoRA Manager (mounted on ComfyUI's PromptServer)."""
from __future__ import annotations

import asyncio
import traceback

from aiohttp import web
from server import PromptServer

try:
    from . import lora_core
except ImportError:  # loaded as a top-level module
    import lora_core

routes = PromptServer.instance.routes


async def _json_route(request, callback):
    try:
        result = await asyncio.to_thread(callback)
        return web.json_response(result)
    except (KeyError, FileNotFoundError) as error:
        return web.json_response({"error": str(error).strip("'\"") or "未找到"}, status=404)
    except ValueError as error:
        return web.json_response({"error": str(error)}, status=400)
    except Exception as error:  # noqa: BLE001
        traceback.print_exc()
        return web.json_response({"error": f"服务器内部错误：{error}"}, status=500)


@routes.get("/lora_manager/library")
async def get_library(request):
    return await _json_route(request, lora_core.scan_library)


@routes.get("/lora_manager/groups")
async def get_groups(request):
    return await _json_route(request, lora_core.get_group_prefs)


@routes.post("/lora_manager/groups")
async def post_group_favorite(request):
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return web.json_response({"error": "请求数据格式无效"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "请求数据格式无效"}, status=400)
    return await _json_route(
        request,
        lambda: {"ok": True, "saved": lora_core.set_group_favorite(body.get("name"), body.get("favorite"))},
    )


@routes.post("/lora_manager/metadata/{item_id}")
async def post_metadata(request):
    item_key = request.match_info["item_id"]
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return web.json_response({"error": "请求数据格式无效"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "请求数据格式无效"}, status=400)
    return await _json_route(request, lambda: {"ok": True, "saved": lora_core.save_metadata(item_key, body)})


@routes.get("/lora_manager/cover/{item_id}")
async def get_cover(request):
    item_key = request.match_info["item_id"]
    try:
        path = await asyncio.to_thread(lora_core.cover_file, item_key)
    except (KeyError, FileNotFoundError):
        raise web.HTTPNotFound()
    except ValueError as error:
        raise web.HTTPBadRequest(text=str(error))
    return web.FileResponse(path, headers={"Cache-Control": "no-store"})


@routes.post("/lora_manager/cover/{item_id}")
async def post_cover(request):
    item_key = request.match_info["item_id"]
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return web.json_response({"error": "请求数据格式无效"}, status=400)
    if not isinstance(body, dict):
        return web.json_response({"error": "请求数据格式无效"}, status=400)
    return await _json_route(request, lambda: {"ok": True, "saved": lora_core.save_cover(item_key, body)})


@routes.post("/lora_manager/civitai/{item_id}")
async def lookup_civitai(request):
    item_key = request.match_info["item_id"]
    return await _json_route(request, lambda: lora_core.lookup_civitai(item_key))


@routes.post("/lora_manager/fill/{item_id}")
async def fill_civitai(request):
    item_key = request.match_info["item_id"]
    return await _json_route(request, lambda: lora_core.fill_civitai(item_key))
