# ComfyUI-LoraManager

ComfyUI 自定义节点：LoRA 管理器。在一个节点内管理、筛选、分组与加载本地 LoRA，支持封面预览与 Civitai 资料补齐。

## 功能

- **真实文件夹树**：左侧按目录展示本地 LoRA，支持搜索、多标签 AND 筛选
- **封面卡片**：中间带封面卡片，右侧独立详情栏；悬停预览按图片原始比例完整显示
- **三件套检测**：同名 `.txt` 简介 / 同名封面图片 / `.info.json`
- **Civitai 集成**：按 SHA256 哈希查原链接；补齐资料检测触发词，只写 TXT、不下载封面
- **节点内分组**：分组、整组开关、组收藏、组改名与删除；组收藏与界面双向同步
- **已选 / 收藏组视图**：左侧「已选 LoRA」「收藏组」一键加入节点
- **权重交互**：节点内权重支持长按左右拖动、鼠标滚轮调整（Shift 加速 / Alt 精细），也可直接输入
- **node 2.0 毛玻璃风格** UI

## 安装

将整个 `ComfyUI-LoraManager` 文件夹复制到 ComfyUI 的 `custom_nodes/` 目录下：

```
ComfyUI/custom_nodes/ComfyUI-LoraManager/
├── __init__.py
├── nodes.py
├── server.py
├── lora_core.py
├── pyproject.toml
└── web/
    ├── lora_manager.js
    └── lora_manager.css
```

重启 ComfyUI，在节点搜索框输入「LoRA 管理器」或「LoraManager」即可找到节点。

无需额外安装 pip 依赖，仅使用 ComfyUI 自带的 `aiohttp` / `comfy` / `folder_paths`。

## 数据存放

插件资料保存在 ComfyUI 的 `user` 目录下，首次启动自动扫描生成：

- `user/lora_manager/library.json` — LoRA 资料、触发词、收藏、标签
- `user/lora_manager/groups.json` — 分组收藏状态

## 卸载

直接删除 `custom_nodes/ComfyUI-LoraManager` 文件夹即可；如需清空资料，再删除 `user/lora_manager`。

详细安装说明见同目录中文说明文件。
