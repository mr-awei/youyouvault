# 优优图库 TuKu

[![版本](https://img.shields.io/badge/version-1.11.5-2563eb.svg)](https://github.com/mr-awei/youyouvault/releases/latest)
[![平台](https://img.shields.io/badge/platform-Windows%2010%2F11-5b6472.svg)](#2-系统要求与安装)
[![Electron](https://img.shields.io/badge/Electron-44-47848f.svg)](#7-架构与数据)
[![Node](https://img.shields.io/badge/Node-%E2%89%A522.5-339933.svg)](#8-开发命令)
[![许可](https://img.shields.io/badge/license-All%20Rights%20Reserved-c81e1e.svg)](LICENSE)

**本地优先的图片 / 素材管理器，也是一套可落地的电商产品图条码整理工作流。**

它解决两件事：

1. **条码分文件夹 / OMS 工作流（专业版）**：把一次拍摄的产品图与送货单条码照整批导入，自动识别主 SKU、按条码分组，到 OMS 补全完整编码 / 产品名 / 运营，再依次完成建文件夹、1:1 构图、白平衡、图片编号、入库、上传 OMS 和生成工作日报 Excel。
2. **本地图库**：把散落在硬盘里的图片、RAW、PSD、视频、音频、PDF、Office、ePub、3D 模型收进一个可搜索、可筛选、可非破坏编辑的本地库；原图不搬不改名，索引、标签、评分、笔记、缩略图与版本备份全部留在本机。

> 仓库镜像：[GitHub](https://github.com/mr-awei/youyouvault)（正式 Releases / 自动更新）与 [Gitee](https://gitee.com/mr-awei/youyouvault)（代码与热更镜像）。
>
> - 产品介绍页：[`docs/产品介绍.html`](docs/产品介绍.html)（[English](docs/产品介绍.en.html)）
> - 授权签发 / 停用 / 排查：[`docs/授权管理.md`](docs/授权管理.md)
> - 版本更新记录：见 [Releases](https://github.com/mr-awei/youyouvault/releases)
> - 应用内教程：运行后按 `F1`，随安装包发布，不依赖网络

---

## 目录

| | | |
| --- | --- | --- |
| [1 项目全貌](#1-项目全貌) | [2 系统要求与安装](#2-系统要求与安装) | [3 快速上手](#3-快速上手) |
| [4 条码分文件夹与 OMS 工作流](#4-条码分文件夹与-oms-工作流) | [5 图库与其他功能](#5-图库与其他功能) | [6 快捷键](#6-快捷键) |
| [7 架构与数据](#7-架构与数据) | [8 开发命令](#8-开发命令) | [9 验证与质量](#9-验证与质量) |
| [10 打包、更新与发布](#10-打包更新与发布) | [11 开放接口、MCP 与插件](#11-开放接口mcp-与插件) | [12 授权与专业版](#12-授权与专业版) |
| [13 常见问题与边界](#13-常见问题与边界) | [许可](#许可) | |

---

## 1 项目全貌

### 1.1 当前实现

| 模块 | 技术 / 位置 | 现状 |
| --- | --- | --- |
| 桌面壳 | `electron/`，Electron 44 | 单实例窗口、托盘、全局快捷键、截图入库、开机自启、自动更新、签名热更、完整性自检、本地崩溃转储 |
| 本地服务 | `server/`，Express 5（`utilityProcess`） | 33 个路由模块；随机本地端口；本地令牌鉴权；SSE 推送；服务崩溃自动退避重启 |
| 前端 | `web/`，React 18 + TypeScript + Vite 6 | 13 个页面文件、14 个顶层视图；按需加载；条码流程切页保活 |
| 数据 | 每库一份 `gallery.db`（`node:sqlite`，WAL）+ 全局 `global.db` | 库跟着素材目录走；索引、标签、向量、缩略图、版本都在 `.tuku` 下 |
| 图像与媒体 | `sharp`、`libheif-js`、`@webtoon/psd`、`jpegtran-bin`、`media-probe` 等 | 无损裁剪 / 旋转、HEIC / PSD / RAW 预览、视频音频探测、缩略图队列 |
| AI / OCR | `@huggingface/transformers`、`onnxruntime-node`、Windows 系统 OCR、`@zxing/library` | CLIP 语义检索、DINOv2 相似图、本地零样本打标、OCR、超分、条码解码 |
| 外部对接 | `ali-oss`、OMS HTTP API、`xlsx-js-style` | OMS 登录与 SKU 查询、产品图上传 OSS、工作日报 xlsx |
| 授权 | Ed25519 离线验签 + 停用清单 | OMS 手机号与授权码绑定；免费 / 7 天试用 / 专业版；本地授权管理工具 |
| 发布 | electron-builder NSIS + GitHub Actions | 正式 tag 发布安装包；`main` 出 rolling 预发布；`hotfix.yml` 出签名热更包 |

### 1.2 和普通看图软件的区别

| 维度 | 优优图库 | 常见看图 / 相册工具 |
| --- | --- | --- |
| 条码分文件夹 | 10 步流水线，扫描分组 → OMS 补全 → 建夹 → 构图 → 白平衡 → 编号 → 入库 → 上传 → 日报 | 无 |
| 原图位置 | 保留在原路径，库数据放素材目录 `.tuku` | 常要求导入 / 搬家 |
| 组织 | 多层文件夹 + 标签 + 堆叠 + 清单 + 智能文件夹 + 保存筛选 | 文件夹或相册为主 |
| 检索 | 文件名 / 标签 / OCR / 颜色 / CLIP 语义 / DINOv2 相似 / 混合排序 | 文件名 + 少量 AI |
| 编辑 | 裁切、调色、标注、擦除、非破坏操作链、版本历史、AI 超分 | 基础滤镜 |
| 扩展 | 本地 `/api/v1`、5 个 MCP 工具、插件子进程 | 通常无 |
| 离线 | 浏览、整理、编辑、条码分组、入库可用；OMS 与云端 AI 需要联网 | 视产品而定 |

**不做的范围**：在线图床、实时多人协同、行级云合并、云相册托管。同步只做「同步文件夹快照」。macOS / Linux 可启动并使用图库，但 Windows 专属能力（系统 OCR、部分硬件加速、托盘细节）会降级。

---

## 2 系统要求与安装

### 2.1 系统要求

| 项 | 要求 |
| --- | --- |
| 系统 | Windows 10 / 11 x64（主平台） |
| 内存 | 浏览 / 整理 4 GB 起；本地 AI 建议 16 GB 以上 |
| 磁盘 | 安装包约 130 MB；缩略图 / 预览缓存另计（通常为素材总量的 3%–8%） |
| 显卡 | 可选；超分 / 推理优先 GPU，不可用自动回落 CPU |
| 源码运行 | Node.js ≥ 22.5（依赖内置 `node:sqlite`） |

### 2.2 下载与校验

从 [Releases](https://github.com/mr-awei/youyouvault/releases/latest) 下载 `TuKu-Setup-<版本>.exe`。每个 Release 都附带 `SHA256SUMS.txt` 与说明里的 SHA256：

```powershell
certutil -hashfile .\TuKu-Setup-1.11.5.exe SHA256
```

哈希一致再安装；不一致说明下载不完整或被替换。Release 同时附带 `TuKu-Setup-<版本>.exe.blockmap` 与 `latest.yml`，供客户端增量更新使用。

### 2.3 安装与首次启动

- 按当前用户安装，**不需要管理员权限**；安装目录可选
- 快捷方式 / 卸载项显示名「**优优图库**」；`appId=com.youyou.tuku.visual`，数据目录 `%APPDATA%\youyoutuku`，可与旧版图库并存
- 卸载默认保留数据（`deleteAppDataOnUninstall=false`）
- 首次启动选择素材目录建库，库数据写到该目录的 `.tuku/lib_<ascii>_<时间戳>/`，原文件不动
- 把图片 / 视频拖到程序 exe 上，或右键「打开方式」选择本程序，可带文件进库（当前**不注册**系统文件关联）
- 更新在后台检查与下载，下载完成后提示「立即安装并重启 / 下次打开时安装」
- 只改 `server/**`、`shared/**`、`web/**` 的补丁可走签名热更，不必重新安装
- AI 模型按需下载（语义检索、超分运行库等），不下载不影响其余功能

> **未签名说明**：本软件没有购买 Windows 代码签名证书，360 / 火绒 / Defender 可能提示「未知发布者 / 可疑程序」。只从本仓库 Releases 下载并核对 SHA256；被拦截时选择「仍要运行 / 允许本次操作」，安装目录加入信任列表。若文件被隔离，去 **设置 → 数据与维护 → 维护工具 → 软件完整性** 点「立即校验」，按提示用已签名增量补丁补回。

### 2.4 绿色 / 便携运行

检测到 `PORTABLE_EXECUTABLE_DIR`（解包目录直接运行）时，用户数据写到 exe 同目录的 `youyoutukuData`，不写 `%APPDATA%`。官方发布仍以 NSIS 安装包为准。

---

## 3 快速上手

### 3.1 走一遍条码分文件夹流程

1. 左侧进入「条码分文件夹」，在「源目录」选当天拍摄目录，点「开始识别」。
2. 第 2 步「查询完整编码」：先登录 OMS（右上角头像），自动用 5 位主 SKU 查完整编码 / 产品名 / 运营。
3. 第 3 步「核对编码」：补齐缺编码 / 缺产品图的组；漏识别的条码图可勾选后「识别为条码并拆分」，或在未分组里重识别。
4. 第 4 步「创建文件夹」：选输出根目录与日期，建好后自动进入构图。
5. 第 5–7 步依次完成 1:1 构图、白平衡、图片编号（直接在外层产品图缩略图上点选 1~5）。
6. 第 8–10 步入库、上传 OMS、生成工作日报 Excel。
7. 每一步都可点上方步骤条回看；切到其他页面流程不退出、进度不丢。快捷键：`Alt+←` / `Alt+→` 切步，`Alt+1`…`Alt+0` 跳步。

### 3.2 只把图库当素材管理器用

| 步骤 | 动作 |
| --- | --- |
| 建库 | 选素材目录；原文件不搬不改名 |
| 找图 | 顶部搜索支持关键词、`tag:`、`color:`、`rating:>=4`、`folder:`、`kind:video`、`is:favorite` 等；可叠加筛选与语义搜索 |
| 整理 | 勾选多张 → 底部批量条；拖到左侧文件夹归档；拖标签到卡片打标；`F` 快速分类 |
| 编辑 | 单击进大图，`←` `→` 翻页，`1`~`5` 打星；默认非破坏操作链，确认后写回原图并自动备份版本 |
| 找功能 | `Ctrl+K` 命令面板；`F1` 打开应用内教程；`Ctrl+Shift+S` 截图入库（桌面端） |

---

## 4 条码分文件夹与 OMS 工作流

这是当前项目投入最多、最贴合实际生产使用的核心流程。页面切到其他视图时不会卸载，后台任务、分组、勾选与进度都保留；**流程不会因为按 `Esc` 或切换页面而退出**，只有右上角重置按钮或退出 / 重启软件才清空当前会话。

### 4.1 十步流程

| 步 | 名称 | 关键行为 |
| --- | --- | --- |
| 1 | 识别主 SKU | 选源目录 → 扫描条码照与产品图，按拍摄顺序自动分组；可随时停止 |
| 2 | 查询完整编码 | 5 位主 SKU → OMS 取完整编码 / 产品名 / 运营（只取「待拍摄」）；可单组重试或手动「重新查询 OMS」 |
| 3 | 核对编码 | 缺编码 / 没产品图会拦住继续；可改编码、产品名、跳过此组、调整分组、识别为条码并拆分 |
| 4 | 创建文件夹 | 按「输出根目录 / 日期 / 编码」复制；可选日期下一级分类；支持整批或单组建夹 |
| 5 | 1:1 构图 | eBay 方形校验；可跳批量裁切台；默认只检查 eBay 文件夹 |
| 6 | 白平衡 | 按文件夹分区，大图精调；每个夹点一次中性灰定色温色调 |
| 7 | 图片编号 | 直接在**外层产品图缩略图**上按点击顺序选前五张，数字角标 1~5 就是最终 `1.jpg`…`5.jpg`；非 eBay 按拍摄顺序自动编号 |
| 8 | 入库 | 把输出文件夹登记进当前图库，层级跟随磁盘目录，并把产品名 / 运营 / 完整编码 / 主 SKU 写成标签；**输出目录在当前库内时不等这一步**：某组拿到完整编码 + 产品名 + 运营名就自动静默登记（库监听只登记路径、不带这些信息），已登记的图只合并标签、不重复解码；编号改名会同步更新图库记录路径；本步只显示登记状态 |
| 9 | 上传 OMS | 按 5 位主 SKU 核对名称后传 OSS；名称不一致返回 409，停下等待确认或一键改成后台名称；后台已有同名文件也不跳过，整夹继续上传，由 OMS 服务端处理重名 |
| 10 | 生成 Excel | 生成工作日报 xlsx；可复制成可直接粘贴进 Excel 的表格，也可另存文件夹截图 PNG |

### 4.2 扫描、OCR 与分组

- **条码候选**：先按黄色像素占比筛选（阈值 **8%**，欠曝图先做亮度增益）；整张黄纸占比 **≥35%** 视为强黄面单。
- **面单识别**：按 `0° / 90° / 180° / 270°` 四方向做 Windows OCR；常规档读不出字时会补跑灰度 + 自动对比 + 锐化增强档。实测纯黄底或略斜的清晰面单常规档可能返回空 / 噪声，但增强档可完整读出主 SKU 与编码。
- **条码解码兜底**：增强 OCR 仍未拿到编码，或强黄面单 OCR 全空时，用 `@zxing/library` 解码一维码；解码结果中的 PO 号只作候选展示，不直接当 SKU。
- **编码识别**：识别 4~6 位主 SKU、送货单字样、完整编码；能分出 `46858`、`46858-Y01A0001-QA05` 等主 SKU 与完整编码关系。
- **自动分组**：按文件拍摄顺序，以条码照为组起点，后面的产品图归入该组，直到下一张条码照。
- **未分组**：首个条码之前的图片单独列入「未分组」，可一键并入第 1 组，也可在核对步骤勾选为条码并拆分。
- **漏识别补救**：在核对步骤勾选已分组产品图或未分组图片，点「识别为条码并拆分」：读出新编码后单独成组，它后面的图片归入新组，未分组里排在它前面的图片继续留在未分组。
- **分组变更保护**：手动移入其它组、新建组、拆组都会作废已建文件夹，提示回第 4 步重建，避免入库 / 上传拿旧目录去对新分组。

### 4.3 建夹、构图、白平衡与编号

- **整批完成才算完成**：第 4 步要求整批建好；单组建夹不会建完 1 组就跳步，剩余组也不会被漏掉。
- **日期与命名**：拍摄日期默认跟 EXIF；用户手动改过日期（含重选同一天）后以用户为准。日期文件夹名可从输出根目录同级目录学习 `YYYYMMDD` / `YYYY-MM-DD` / `YYYY_MM_DD` / `YYYY.MM.DD` / `YYYY年MM月DD日`，已手填的名字不会被覆盖。
- **重跑与旧文件**：重跑创建文件夹会把夹内不属于本次分组的文件移到 `<日期目录>/.stale/<编码>-<时间戳>`，可找回但编号 / 裁切要重做；改过日期 / 根目录重建会另建一批，旧文件夹不自动删除。
- **编码漂移提示**：建夹后改编码会出现横幅，点一下回第 4 步重建。
- **保留画质**：1:1 构图、白平衡、编号链路不做二次有损压缩，不降低 DPI；裁切和白平衡只写回真正需要改的文件。
- **1:1 构图台**：裁切 / 扩图 / 补色合成一步；选框拖出原图即向外扩图，由边缘像素连续延伸；条码、胶带等穿帮可用画笔 / 套索盖掉，支持批量。
- **白平衡**：按文件夹独立保存参数；大图走本地预览缓存（按修改时间失效），当前张加载后预取前后两张；写回后缩略图缓存带版本号立即刷新。
- **图片编号**：删除冗余的独立选择面板，直接在外层缩略图按点击顺序选择；每产品最多 5 张，角标 1~5 对应最终文件名；eBay 需选满，非 eBay 不选则按拍摄顺序自动编号。
- **参与范围**：1:1 / 编号 / 入库 / 上传均支持「全选 / 只选 eBay / 只选非 eBay / 全不选」。

### 4.4 OMS 对接、上传与工作日报

- **登录与自动同步**：手机号 + 密码登录 OMS；授权手机号必须与登录账号一致才启用专业版。**先打开流程再登录**时，登录状态由未登录变为已登录后会自动重查现有分组的完整编码 / 产品名 / 运营，无需重扫。
- **SKU 查询**：服务端按主 SKU 查视觉拍摄清单（`POST /wms/qc/qcBillDetail/printList`，body `{ pageNum:1, pageSize:50, mainSkuId }`），无结果时回退设计流程（`POST /oms-admin/visual/designProcess/list`，只取 `shootStatus='1'` 待拍摄）；并发 6，整批解析不再按 50 个 SKU 截断。
- **缓存**：待拍摄结果缓存 120 秒；手动「重新查询 OMS」强制跳过短缓存，保证后台刚补的数据能立刻返回。
- **上传 OSS**：`ali-oss` + STS 临时凭证；对象键 `visualDesignProcess/images/<日期>/<SKU>/<MD5>.<ext>`；回写 `designOss` / `addOssRecordBatch`。**本地不设 10 MB 上传上限**，与浏览器上传保持一致。
- **同名文件继续上传**：客户端不再按后台已有文件名过滤或跳过；遇到服务器端同名文件时仍上传整夹图片，重名由 OMS 服务端自动处理，界面也不再显示「跳过 N 张已存在」。
- **名称核对**：后台产品名与本地不一致返回 409 `name_mismatch`，支持行内修改或一键采用后台名称重试。
- **只上传改动过**：现成文件夹流程默认只上传本次改动过的文件夹；全新条码流程默认全传。
- **工作日报**：xlsx 为 A–L 共 12 列；运营列（C）按 SKU 设计单发起人写入，查不到留空；**M 列保留为表外空白列，不写单元格、列宽或边框**；L 列为文件夹截图，图片不重新编码，只按合并区尺寸设置显示大小；末尾保留空行。

### 4.5 现成文件夹流程

已整理好的父文件夹可直接选入，从编号 / 入库 / 上传 / 报表任意一步开始；多级嵌套时末级文件夹名作为 SKU，中间层带入图库层级。

### 4.6 界面与交互细节

- 十步流程条常驻吸顶；扫描摘要与手动调整工具只在「识别 / 查询 / 核对 / 建夹」吸顶，进构图步骤后自动收起，已选张数常驻流程条。
- 切页后流程状态保留（页面仅隐藏不卸载），不会因误点其他导航丢失分组与进度。
- 桌面端快捷键：`Alt+←` / `Alt+→` 上一步 / 下一步；`Alt+1`…`Alt+9`、`Alt+0` 直跳十步。

---

## 5 图库与其他功能

### 5.1 界面结构

共 **14 个顶层视图**（13 个页面文件，「收藏」复用图库页）：

| 分组 | 视图 | 说明 |
| --- | --- | --- |
| 侧栏常驻 | 仪表盘 | 总量、体积、来源 / 分辨率分布、入库趋势、最近入库、最高画质 |
| | 图库 | 瀑布流 / 网格 / 文件夹分组三种展示 |
| | 条码分文件夹 | 10 步向导（专业版） |
| | 时间线 | 年 / 月 / 日浏览，可补齐拍摄时间（专业版） |
| | 无限画布 | 情绪板 / 分镜 / SWOT 等模板，导出 PNG / PDF（专业版） |
| 侧栏「更多」 | 收藏 | 图库页加 `is:favorite` 筛选 |
| | 清单 | 手工集合，不影响图片本身 |
| 顶栏工具箱 | 整理 | MD5 / pHash / 同名异格式 / CLIP 相似重复裁决（专业版） |
| | 智能检索 | 语义 / 按图 / 按色等检索 |
| | 标签·智能夹 | 标签云与规则型智能文件夹 |
| | 画质增强 | 按标准批量超分（专业版） |
| | AI 知识库 | 从删除原因等反馈学习打分规则 |
| 待整理 | 收件箱 / 未分类 / 无标签 / 未评分 | 侧栏带数量角标 |
| 其他 | 教程 / 设置 | `F1` 教程；14 个设置分区 |

外壳：左侧栏（库切换、待整理计数、保存筛选、标签、文件夹树）、顶栏（工具箱、分享、导出、教程、主题、头像菜单）、底部状态栏（服务状态、统计、导入进度、打开目录）。

三种网格：瀑布流、等高裁切网格、按文件夹分组；虚拟滚动 + 触底加载；缩略图五档预设 + 无级滑块；卡片角标覆盖未看、色标、星级、堆叠、格式、时长、重复、标注、AI 低分；右键菜单与可自定义批量条。

### 5.2 浏览、搜索、标签与多库

- **搜索语法**：`tag:` / `color:` / `rating:>=4` / `folder:` / `kind:video` / `is:favorite` / `is:unseen`，可与关键词混写。
- **检索方式**：SQLite 全文与结构化查询、CLIP 语义检索（小库分桶 / 大库 HNSW）、向量 + 关键词 RRF 混合、CLIP + DINOv2 相似图（模型未就绪退回 pHash）、MMCQ + OKLab 单色 / 2–3 色组合、LLM 解析查询。
- **筛选与排序**：标签、收藏、横竖、已看、星级、类型、待整理、来源、分辨率档、12 段色相 + 黑白灰、精确色号与容差；11 种排序；保存筛选器可存 / 改 / 覆盖 / 删除；可批量标记已看。
- **文件夹**：多层树、拖动排序、重命名 / 删除、批量新建、拖素材归类、封面与外观（emoji + 主题色）、夹标签继承。
- **标签**：树形分组、颜色 / 层级 / 排序 / 同义词；别名只影响搜索，不改写原标签。
- **多资源库**：一个素材目录 = 一个库；创建 / 切换 / 重命名 / 删除；切库后文件夹树、保存筛选、URL 状态重建。
- **隐私空间**：单文件夹密码锁、整库密码锁（锁定后业务接口返回 423）。两者都是访问控制，不是磁盘加密。

### 5.3 整理、堆叠、清单与查重

- **待整理四入口**：收件箱、未归文件夹、无标签、无评分。
- **堆叠**：多选建组、拖入组主、重设组主、移出、并入其它堆叠、解散；网格里「一组一条」带 ×N。
- **清单**：手工集合，改名 / 描述 / 删除 / 加入 / 移出。
- **笔记与评论**：每张多条文本笔记；视频 / 音频笔记可钉时间点；图片评论独立计数。
- **区域标注**：矩形 / 箭头 / 高亮 / 文字 / 马赛克 / 画笔，撤销重做。
- **整理页**：扫描范围「全库 / 当前筛选 / 仅选中」；MD5 完全重复、pHash 相似、同名异格式、CLIP 深度相似；二选一裁决与并排对比；补算主色 / 主体哈希 / AI 打标与跳过列表。
- **维护工具**：重建缺失缩略图、按 EXIF 修方向、清孤立缩略图、压缩数据库、重扫目录、补算音视频信息、清幽灵文件夹、清孤儿关联、XMP 导入、失败队列重试、库健康检查与修复。

### 5.4 编辑与非破坏流程

- **大图灯箱**：翻页、缩放、打星、详情、底部缩略图条、幻灯片；预热前后张与高清图。
- **裁切与调色**：单张裁切（比例 / 尺寸 / 自动焦点）、全屏批量裁切台；曝光 / 曲线 / 直方图 / 自动色调 / 预设；全屏调色台带色轮 / 色板。
- **标注与擦除**：图形标注层；局部内容感知扩散式擦除修复（非生成式重绘）。
- **焦点 / 主体**：自动焦点与显著性主体检测，供裁切与增强使用。
- **非破坏编辑**：默认只记操作链 `edit_ops`（单图最多 50 步），浏览 / 预览 / 下载 / 导出按链渲染；确认「应用到底片」才写回原图；可清空操作链。
- **版本历史**：覆盖写回前自动备份原文件，恢复前再备份当前版本，可回滚。
- **素材工具箱**：检查器、OCR、版本历史、多区域裁切、修复 5 个页签。
- **批量工具**：批量裁切、批量白平衡、批量改信息、批量重命名（模板 token）、批量 OCR（仅 Windows）、批量调色。

### 5.5 画质增强

- 标准：480p / 720p / 1080p / 2K / 4K / 5K / 8K / 自定义；低于阈值自动收录。
- 自动档：识别照片 / 动漫 / 产品 / 截图 / 文档 / 暗光 / 噪点后选模型与锐化强度；照片走 Real-ESRGAN 4×，动漫走 anime 6B，截图文档走插值。
- 模型：内置插值、ONNX Real-ESRGAN 三档、Real-ESRGAN / Real-CUGAN（ncnn + Vulkan）、Swin2SR、社区 ESRGAN 模型；可接线上增强服务。
- 设备优先 GPU，不可用回落 CPU；模型支持逐个安装 / 校验 / 删除 / 批量安装 / 取消。

### 5.6 导入与截图

- **本地导入**：拖入 / 粘贴 / 目录扫描；MD5 内容去重、命名模板、断点续传、冲突识别、失败可续。
- **目录监听**：递归监听，自动排除回收站 / 缩略图 / `.tuku` / `.library` / Office 锁文件，深度 1–16。
- **网页上传**：浏览器端 `POST /api/import/upload`，单请求上限 50 MB。
- **旧库合并**：检测旧版单库时自动合并（含备份）。
- **命令行导入**：`npm run import`。
- **截图入库**：桌面端 `Ctrl+Shift+S`（占用时回退 `Ctrl+Alt+S`、`Ctrl+Shift+F8`），全屏选区后直接落库并还原窗口状态；托盘与界面按钮同样可触发。

### 5.7 媒体查看、导出与分享

| 类型 / 能力 | 说明 |
| --- | --- |
| 视频 / 音频 / GIF | 播放、时长、当前帧作封面、裁剪区间导出 GIF / WebM |
| PDF / Office / ePub | 页数 / 逐页预览；Word / Excel / PPT 预览；ePub 目录与内页 |
| PSD / RAW / 设计稿 / 3D / 字体 | PSD 合成预览、RAW 内嵌预览、设计稿缩略图、3D 预览、字体 FontFace 预览 |
| 单图导出 | 尺寸 / 格式 / 质量可选（JPEG / PNG / WebP / AVIF） |
| 批量导出 | ZIP ≤500 张可统一转码；Eagle 包；JSON / CSV；ASE / PNG 色板 |
| 静态 HTML 画廊 | 按文件夹或选中项，≤500 张，图片内嵌 480px / q72 base64 |
| 原生拖拽 | 拖到资源管理器 / 微信 / PS 落成真实文件 |
| 只读分享 / 局域网投送（专业版） | 独立 LAN 服务监听 0.0.0.0，令牌 `data/.lan-token`；有效期 / 密码 / 禁下载；手机扫码浏览或上传 |

### 5.8 备份、同步、回收站与诊断

- **备份 / 恢复**：SQLite `VACUUM INTO` + 清单，可设自动备份目录；恢复支持路径重映射。
- **数据迁移**：JSON / CSV 导出导入；Eagle 包导入。
- **同步文件夹快照**：只同步 `gallery.db` 与 `library.json`，原图不进快照，不做行级合并，冲突让用户选边。
- **回收站**：删除进回收站，可恢复；可记删除原因写入知识库；支持永久删除 / 仅取消链接。
- **诊断**：日志（5 MB 轮转、保留 7 天）、本地 minidump（7 天清理）、诊断包（密钥打码）。

### 5.9 AI 知识库、时间线、画布与批处理

- **AI 知识库**：规则权重 / 启停 / 删除 / 休眠；从删除原因等反馈学习；`/api/kb/rescore` 重算。
- **时间线（专业版）**：年 / 月 / 日三级导航，按天分页无限滚动；缺失拍摄时间可后台批量补齐。
- **无限画布（专业版）**：多画板；图库 / 文件夹导入；便签、形状、链接 / iframe、箭头；模板（情绪板、角色、竞品、分镜、旅程、SWOT、看板）；PNG / PDF 导出。
- **夜间批处理（专业版）**：时间窗调度，导入进行中让路；当前任务为语义索引。
- **任务与撤销**：后台任务可见进度、停止 / 重试；最近操作可逐条撤销（`/api/ops/undo-last`）。

### 5.10 设置、教程与语言

设置共 **14 个分区 / 6 组**：通用、教程、标签与别名、数据与维护、AI 接入、画质增强、快捷键（9 个可改键动作）、网络、插件、手机投送、任务与撤销、下载中心、授权、关于软件。右上角「保存设置」在有改动时高亮提示。

`F1` 打开应用内教程，支持分类与全文加权搜索。界面支持简体中文 / English；条码流程、整理页等仍有部分中文硬编码，切英文时可能中英混排。

---

## 6 快捷键

**可改键（设置 → 快捷键，改完立即生效并跨窗口同步）**

| 动作 | 默认键 |
| --- | --- |
| 命令面板 | `Ctrl+K` |
| 筛选器面板 | `Alt+F` |
| 聚焦搜索框 | `Ctrl+F`（备用 `/`） |
| 快速预览 | `Space` |
| 全选（含筛选结果全部） | `Ctrl+A` |
| 删除选中 | `Delete`（备用 `Backspace`） |
| 撤销编辑 | `Ctrl+Z`（重做 `Ctrl+Shift+Z` / `Ctrl+Y`） |
| 新建窗口 | `Ctrl+N`（仅桌面端） |
| 快捷键帮助 | `?` |

**固定键**

| 键 | 作用 |
| --- | --- |
| `F1` | 打开使用教程（输入框内也生效） |
| `F` | 快速分类 |
| `Esc` | 清空选择 / 关闭浮层；**不会退出条码流程** |
| `Ctrl+Shift+S` | 截图并入库（桌面端，含候选回退） |

**局部键**

- 大图灯箱：`←` `→` 翻页 · `Space` 视频播放 / 静态图退出 · `+` `-` 缩放 · `0` 复位 · `1`~`5` 打星 · `I` 详情 · `Esc` 逐层退出
- 标注：`R` 矩形 · `A` 箭头 · `H` 高亮 · `T` 文字 · `M` 马赛克 · `B` 画笔 · `Ctrl+Z` / `Ctrl+Shift+Z` · `Delete` · `Esc`
- 批量裁切台：`Shift` 扩展 · `Ctrl+滚轮` 缩放 · `Space` 平移 · `Alt` 临时吸管 · `1`–`4` 切工具 · `[` `]` · `F` 补边
- 调色台：`I` 信息 · `Ctrl+U` · `Ctrl+Shift+R` · `E` · `Space` · `Tab` · `↑` `↓` · `Ctrl+1`–`Ctrl+9` · `Ctrl+Z` / `Ctrl+Y`
- 条码分文件夹：`Alt+←` / `Alt+→` 切步 · `Alt+1`…`Alt+0` 跳步
- 无限画布：`Esc` · `Delete` · `Ctrl+A` · `Space` 平移

---

## 7 架构与数据

### 7.1 架构与关键设计

```mermaid
flowchart TB
    subgraph UI[前端 · web/src]
        W[React 18 + TypeScript + Vite<br/>仪表盘 / 图库 / 条码流程 / 设置 / 教程]
    end
    subgraph DESK[桌面层 · electron]
        M[主进程<br/>窗口 / 托盘 / 快捷键 / 截图 / 更新 / 热更 / 完整性]
        P[preload.cjs<br/>contextBridge 白名单]
    end
    subgraph SRV[本地服务 · server]
        S[Express 5<br/>33 个路由模块]
        Q[队列<br/>缩略图 / 预览 / 媒体探测]
        A[AI 编排<br/>CLIP / DINOv2 / OCR / 超分 / LLM]
        O[OMS / OSS / 工作报表]
    end
    DB[(每库 gallery.db<br/>node:sqlite WAL)]
    GD[(global.db<br/>库注册 / 全局设置)]
    FS[素材目录 .tuku<br/>thumbs / versions / library.json]
    UI <-->|HTTP + SSE| S
    M <-->|IPC| P
    P <-->|HTTP 127.0.0.1:随机端口| S
    S --> DB
    S --> GD
    S --> Q
    S --> A
    S --> O
    DB --> FS
```

- **本地优先**：库索引、缩略图、笔记、版本与撤销数据都在素材目录 `.tuku` 下；原图始终在原路径。
- **服务独立运行**：本地服务跑在 Electron `utilityProcess`，崩溃自动退避重启 / 换端口；心跳 20 秒，8 秒无响应判卡死并重启；120 秒最多重启 3 次后进入离线态并可「立即重启服务」。
- **原生崩溃降级**：判定显卡问题时自动以 `TUKU_FORCE_CPU=1` 重启。
- **SSE 推送**：任务进度、库变化、条码流程、画布统一走 `/api/events`。
- **条码流程保活**：前端切换视图时仅隐藏条码页，不卸载组件；后台扫描 / 建夹 / 编号 / 上传继续执行。
- **可观测**：失败必须有提示或日志；桌面崩溃写本地 minidump；诊断包汇总日志 / 环境 / 崩溃清单。
- **安全**：IPC 校验调用方来源（精确 origin 含端口）；打开目录 / 定位文件走路径白名单；令牌比较用 `timingSafeEqual`；渲染进程 `contextIsolation` + 沙箱，导航与开新窗有白名单；打包版忽略开发态测试开关。

### 7.2 数据与目录

```
<素材文件夹>/.tuku/lib_<ascii>_<时间戳>/
    gallery.db        # 该库全部业务表（node:sqlite，WAL）
    thumbs/           # 缩略图（按 id % 256 分桶）
    library.json      # 同步 / 备份用快照元数据
    versions/         # 编辑版本备份

%APPDATA%/youyoutuku/   （绿色版为 exe 同目录/youyoutukuData）
    data/             # global.db、models/、.api-token、api-tokens.json、.lan-token、oms-account.json 等
    storage/          # images/、thumbs/、trash/（默认素材目录）
    logs/             # app-YYYY-MM-DD.log（5 MB 轮转，保留 7 天）
    hotfix/           # 热更 current / pending / previous / broken-*
    CrashReports/     # 本地 minidump（7 天自动清理）
```

库目录名强制 ASCII：Windows 中文路径下 `node:sqlite` 会泄漏句柄。

**主要数据表**：`images`（含 phash / taken_at / viewed_at）、`folders`（物化路径 + 磁盘锚点 + 隐私锁）、`image_folders`、`item_tags`、`tag_meta` / `tag_alias`、`trash`、`edit_history`、`edit_ops`、`jobs` / `op_log`、`ai_desc` / `clip_vec` / `dino_vec` / `image_quality` / `image_ocr`、`image_annotations` / `image_comments` / `image_notes`、`playlists` / `smart_folders` / `saved_filters` / `actions`、`feedback` / `kb_rules`、`schema_migrations` / `schema_flags`。

**常用环境变量**：

| 变量 | 作用 |
| --- | --- |
| `PORT` / `TUKU_PORT` | 开发态服务端口（默认 3001）；桌面端随机端口 |
| `TUKU_USER_DATA` | 用户数据根目录 |
| `TUKU_DEFAULT_STORAGE_DIR` | 首次运行的默认素材目录 |
| `TUKU_MODEL_DIR` | AI 模型缓存目录（默认 `data/models`） |
| `TUKU_CLIP` / `TUKU_DINO` | 设为 `off` 禁用 CLIP / DINOv2（不下载、不建模） |
| `TUKU_FORCE_CPU` | 强制 CPU 推理，禁用 GPU / DML |
| `TUKU_THUMB_WIDTH` / `TUKU_THUMB_QUALITY` | 缩略图长边 / JPEG 质量（默认 640 / 82） |
| `TUKU_UNDO_MAX_BYTES` | 撤销备份磁盘上限（默认 2 GiB） |
| `TUKU_STRICT_LICENSE` / `TUKU_TRIAL_DISABLE` / `TUKU_OMS_LOGIN_DISABLE` | 仅未打包开发 / 冒烟：按正式规则限制 / 关试用 / 跳过 OMS 登录绑定；打包版忽略 |
| `TUKU_API_SCOPE_TOKENS` | `/api/v1` 附加 scope 令牌（JSON） |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | 出网代理（诊断包会收集） |

---

## 8 开发命令

```bash
npm install            # Node >= 22.5（依赖 node:sqlite）
npm run dev            # 本地服务 + Vite + Electron 一起起
npm run dev:web        # 只起服务 + 前端，浏览器访问
npm run desktop        # 构建前端后跑 Electron
npm run build          # 只构建前端（dist/web）
npm run start          # 只跑本地服务
```

| 命令 | 作用 |
| --- | --- |
| `npm run typecheck` | 生成 DTO 类型 + 4 份 tsconfig 全量类型检查 |
| `npm run lint` | ESLint + 零依赖语法 / `@ts-check` 闸门 |
| `npm run unit` | 全部 `test/**/*.test.mjs`（`node --test`，当前 630 项） |
| `npm run smoke` | 真起服务跑接口冒烟（临时用户目录 + 一次性授权密钥，当前 119 项） |
| `npm run bench:quick` | 2 万行快速基准（p50 / p95 门槛） |
| `npm run bench` | 百万级基准（真 SQLite + 真 HTTP，超门槛即失败） |
| `npm run verify` | lint → typecheck → unit → smoke → bench:quick → verify:manual → doc-stats |
| `npm test` | 等同 `verify` |
| `npm run dist` | 构建前端 → 完整性清单 → electron-builder → SHA256 → Release 说明 |
| `npm run dist:secure` | 压缩 / 轻量混淆授权模块后再打包，结束自动还原源码 |
| `npm run dist:dir` | 只出解包目录，不生成安装包 |
| `npm run obfuscate:restore` | 打包中断、源码停在混淆状态时还原 |
| `npm run checksums` / `npm run notes` | 单独重算 `SHA256SUMS.txt` / 重生成 Release 说明 |
| `npm run mcp` | 启动 stdio MCP 服务 |
| `npm run import` | 命令行导入本地目录 |
| `npm run gen:dto` | 从服务端 `toDTO` 重新生成前端 DTO 类型 |
| `npm run pin-models` | 把本地模型 sha256 固化进 `server/model-pins.json` |
| `npm run license:admin[:app\|:dist]` | 授权管理工具（网页 / 窗口 / 打包） |

---

## 9 验证与质量

`npm run verify` 是发版前硬门槛，CI 与本地跑同一套：

| 环节 | 覆盖 |
| --- | --- |
| `lint` | ESLint + 全量 `node --check` + 强制 `// @ts-check`（当前 255 个文件 0 错误） |
| `typecheck` | 渲染层 / 主进程 / lib / server 四套 tsconfig + DTO 漂移检查 |
| `unit` | 纯函数、数据库迁移、授权、同步决策、路径安全、更新策略、打包清单、条码分组 / OMS 等（当前 630 项） |
| `smoke` | 真起服务：健康检查、401 / 带 token 200、首页 CSP、SSE、设置脱敏、免费 402 → 激活 → 放行（当前 119 项） |
| `bench:quick` | 关键接口 p50 / p95 门槛（2 万行，当前 15 项） |
| `verify:manual` | 检查 `scripts/manual` 下 8 个需真实数据 / 浏览器 / 模型的脚本登记齐全且语法通过 |
| `doc-stats` | 把上述结果汇总进 `docs/.verify-stats.json` |

CI（`.github/workflows`）：

- `build.yml`：push `main` / tag `v*` / PR / 手动。先跑 `verify`，再 `dist:secure`（最多 3 次重试，第 2 次起切国内镜像）；tag 构建正式 Release，`main` 更新固定 tag `rolling` 的预发布（客户端自动更新不会命中预发布）。
- `hotfix.yml`：手动触发，填 notes → 打热更包 → 上传 `hotfix` 预发布，可选同步 Gitee。
- `nightly.yml`：每天 UTC 18:00 跑百万行基准，产物保留 30 天。

---

## 10 打包、更新与发布

### 10.1 产物

| 文件 | 说明 |
| --- | --- |
| `release-build/TuKu-Setup-<version>.exe` | Windows 安装包（NSIS，x64，按用户安装） |
| `release-build/TuKu-Setup-<version>.exe.blockmap` | 增量更新 blockmap |
| `release-build/latest.yml` | electron-updater 更新清单 |
| `release-build/SHA256SUMS.txt` | 当前版本安装包、blockmap、`latest.yml` 的 SHA256 |
| `release-build/release-body.md` | Release 说明（版本、构建提交与时间、哈希、安装步骤、未签名说明、更新摘要） |
| `release-build/license-admin/` | 授权管理工具（单独打包） |
| `release-build/hotfix/` | 热更包与签名清单 |

`gen-checksums` 只收**当前版本**文件；发版前清掉 `release-build/` 旧安装包及 `win-unpacked/`、`builder-debug.yml` 等构建中间产物。

### 10.2 安全打包

`npm run dist:secure`：

1. 用 esbuild 压缩 `electron/`、`server/`、`shared/` 下的 JS / MJS（`.cjs` 原样保留并逐字节自检）；
2. 对 `server/lib/license.js` 与 `license-core.js` 做轻量混淆（标识符重命名 + 字符串数组打散 + 低阈值控制流扁平化）；
3. 跑 `npm run dist -- --publish never`（`vite build` → `gen-integrity` → electron-builder → `gen-checksums` → `release-notes`）；
4. 无论成功失败从 `.obfuscate-backup/<时间戳>/` 自动还原源码。

打包清单 `build.files` 必须包含 `electron/**/*`、`server/**/*`、`shared/**/*`、`plugins/**/*`、`dist/web/**/*`；`test/package-files.test.mjs` 会扫描跨目录相对 import，漏目录直接单测失败。

### 10.3 发版步骤

```bash
# 1 升版本（同步 package.json 与 package-lock.json；文档同步改写）
npm version 1.11.5 --no-git-tag-version
# 2 全量验证
npm run verify
# 3 提交
git add -A && git commit -m "release: v1.11.5"
git push origin main
git push gitee main
# 4 打 tag 并只推这一个 tag（CI 自动构建、生成 SHA256、发 Release）
git tag v1.11.5
git push origin v1.11.5
```

- tag 必须为 `v` + 版本号，且与 `package.json` 一致；`latest.yml`、安装包名、Release 说明都从 `package.json` 取版本。
- 不要用 `git push --tags`，避免误触发其他正式发布。
- 构建失败会推 `ci-logs` 分支并上传日志；修复后需前移 tag：`git push -f origin refs/tags/v1.11.x`。
- `workflow_dispatch` 只出 `rolling` 预发布，不能代替正式 tag。
- 发布后核对：CI `success`、`/releases/latest` 指向新 tag、Assets 含 exe / blockmap / `latest.yml` / `SHA256SUMS.txt`、本地 exe 哈希与清单一致。

### 10.4 热更

改 `server/**`、`shared/**`、前端产物或静态资源时，可用签名热更包叠加运行：

```bash
npm run build
node scripts/make-hotfix.mjs --notes "修复说明"
# 或走 CI：Actions → hotfix → Run workflow（notes 必填）
```

| 能热更 | 不能热更（必须发安装包） |
| --- | --- |
| `server/**`（接口、导出、AI 调度） | `electron/**`（主进程、preload、窗口） |
| `shared/**`（前后端共用纯逻辑） | `package.json`、原生模块（`*.node`）、插件二进制依赖 |
| `web/**`（前端产物） | 需要新数据库迁移的改动 |
| 文案、样式、图标等静态资源 | 授权公钥 / 授权逻辑 |

热更清单由 Ed25519 签名，`seq` 严格递增、`shellVersion` 必须等于当前应用版本、`schemaVersion` 必须与数据库迁移版本一致；包内只允许 `server|shared|web|plugins/`，禁止 `.node` / `.dll` / `.exe` / `package.json`。默认「下次启动换入」，可改「立即应用」；启动看门狗发现连续两次未成功销账会自动隔离坏包并退回内置版本。

### 10.5 完整性自检与更新加固

- `scripts/gen-integrity.mjs` 在打包前生成 `electron/integrity-manifest.json`（已 gitignore），记录 `server/**`、`shared/**`、`dist/web/**` 每文件大小与 SHA256；启动 30 秒后首次、之后每 6 小时核对。
- 热更叠加层未改动的文件逐项回落 `app.asar` 内置版本，不误报缺失；缺失 / 损坏优先用已签名热更补齐，补不上才提示重装安装包，后台不执行 exe。
- 更新安装前 `ServerHost.stop()` 优雅停服 3 秒超时后强杀进程树，再等最多 2 秒确认退出，避免 NSIS 覆盖文件时占用。
- 热更换入失败会还原旧 `current`，启动时清理脏状态；`gen-checksums` 按完整版本号匹配，避免 `1.11.1` 误收 `1.11.10`。

---

## 11 开放接口、MCP 与插件

### 11.1 授权接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/license` | 当前状态；`?refresh=1` 重新探测硬件并强制刷新停用清单 |
| `POST` | `/api/license/activate` | body `{ "key": "TUKU1..." }` |
| `POST` | `/api/license/deactivate` | 删除本机授权文件（不影响手里的激活码） |

### 11.2 稳定 API `/api/v1`

11 个端点：`GET /api/v1`（能力）、`/status`、`/whoami`、`/images`、`/images/:id`、`/images/:id/file`、`GET|PUT /images/:id/tags`、`POST /ingest`、`GET|POST /search`、`/audit`、`/openapi.json`。

- `Authorization: Bearer <token>`，`read` / `write` / `ingest` 三级 scope（write 隐含 read + ingest）
- 自带 OpenAPI 3.0 文档：`GET /api/v1/openapi.json`
- 每分钟限流 120 次；审计日志只记录令牌哈希前 8 位（保留 500 条）
- 附加令牌写在 `data/api-tokens.json`，或由 `TUKU_API_SCOPE_TOKENS` 注入
- 主 `/api/*` 本地令牌每次启动重新生成；`?token=` 仅允许 GET，写操作必须走 header

### 11.3 文档自省

`GET /api/docs`（JSON / HTML 结构化路由清单）与 `GET /api/docs.md`（Markdown）从实际注册路由反推，避免手写文档过期。

### 11.4 MCP 与插件

`npm run mcp` 启动零依赖 stdio MCP 服务（JSON-RPC 2.0），提供 5 个只读工具：`search_images`、`list_favorites`、`list_smart_folders`、`apply_smart_folder`、`get_library_stats`。

插件位置：内置 `plugins/`（4 个示例，随包只读）+ `<数据目录>/plugins`（用户插件）。结构为 `plugin.json` + `index.js`，导出 `run({ image, args, permissions, action, log })`；权限白名单 `image:read` / `image:write` / `log` / `net` / `fs:read`，回写只允许 `tags` / `note` / `rating` / `favorite`；独立子进程执行并拦截未声明的 `fs` / `child_process` / `net`；单次 5 秒、参数 ≤16 KB、输出 ≤128 KB。这是能力白名单，不是 OS 级沙箱。

---

## 12 授权与专业版

> 新签发授权码统一为「**一个授权码 = 一个手机号 + 一台设备码**」；同一设备多人使用各有一张授权码。

### 12.1 免费版与专业版

免费版开放基础图库能力：浏览、搜索、筛选、文件夹、标签、堆叠、笔记、查看、回收站、维护工具、备份恢复、插件清单。

专业版能力由服务端 `requirePro` 闸门控制（免费版返回 402），共 8 项：

| 能力 | key | 覆盖范围 |
| --- | --- | --- |
| 局域网投送与只读分享 | `lan` | `/api/lan/*` |
| 插件脚本执行 | `plugins` | `/api/plugins/:id/run`（清单与启停开放） |
| AI 夜间批处理 | `night-batch` | `/api/night-batch/*` |
| 条码分文件夹与产品图上传 | `barcode` | `/api/barcode/*`、OMS 解析与产品图 |
| 时间线 | `timeline` | `/api/timeline/*` |
| 无限画布 | `canvas` | 前端画布 |
| 调色 / 裁切 / 修图 | `edit` | crop / adjust / inpaint / rotate / edits / focus / annotations |
| 批量编辑 / 导出 / 增强 / 动作 | `batch` | 批量元数据、重命名、OCR、`/api/enhance`、`/api/export`、`/api/tidy`、动作执行 |

### 12.2 试用、激活与降级

- **7 天全功能试用**：从首次启动起算，到期自动退回免费版，不锁软件
- **激活**：右上角头像 → 登录 OMS 账号 → 设置 → 授权粘贴激活码；授权手机号必须与登录 OMS 账号一致才开启 Pro
- **自动降级**：OMS 登录过期 / 退出 → 立即退回免费版；重新登录自动恢复，无需重启
- **远程停用**：启动时、之后每 30 分钟、激活 / 取消授权后拉取签名停用清单；只有明确命中停用记录才锁定数据接口，网络失败只退回免费版并说明原因
- **设备码**：`TK2-` 开头 24 位十六进制（6 组），含硬件漂移容忍规则
- **开发环境**：未打包默认 Pro；要按正式规则测免费版：`TUKU_STRICT_LICENSE=1 TUKU_TRIAL_DISABLE=1 npm run dev`

### 12.3 授权管理工具

```bash
npm run license:admin        # 浏览器版（仅 127.0.0.1，启动打印带 token 地址）
npm run license:admin:app    # Electron 窗口版
npm run license:admin:dist   # 打包 exe
```

产物在 `release-build/license-admin/TuKu-LicenseAdmin-<版本>.exe`。支持单个 / 批量签发、批量取消 / 恢复、按手机号停用、导入旧激活码、写入并发布停用清单、明暗主题。完整步骤与排查见 [`docs/授权管理.md`](docs/授权管理.md)。

---

## 13 常见问题与边界

**Q：条码清晰却漏识别 / 分错组？**
先确认使用的是包含增强 OCR 与未分组重识别修复的版本。核对步骤可勾选已分组产品图或「未分组」图片点「识别为条码并拆分」；仍读不出的可手动改编码或跳过。点「重新查询 OMS」会跳过 120 秒短缓存；先开流程再登录会自动补查。

**Q：先打开流程再登录，为什么之前查不到完整 SKU？**
旧版本查询接口使用了 GET 会被 OMS 当成单据 ID 报 `Long / printList` 类型错误；当前版本已改为 POST 并支持登录后自动补查与整批不截断。

**Q：图片编号为什么找不到「选择前五张」按钮？**
该独立面板已删除。进入第 7 步后直接在外层产品图缩略图上点击选择，左上角数字角标 1~5 即最终文件名；eBay 需选满前五张。

**Q：工作日报为什么 M 列是空的？**
报表只生成 A–L 列，M 列是表外留白，不写数据、不设列宽、不加边框；L 列放文件夹截图，M 列保持干净。

**Q：上传为什么没有 10 MB 限制？**
本地上传与浏览器上传已对齐，不再设本地 10 MB 限制；仍受 OSS / STS 与网络条件约束。

**Q：服务器端已有同名文件会跳过吗？**
不会。客户端已移除同名过滤，继续上传整夹，重名交给 OMS 服务端处理；结果行只报实际上传张数与失败项。

**Q：图片在资源管理器改名 / 移位后库里红了？**
设置 → 数据与维护 → 维护工具 →「重扫缺失 / 修复失配」，按大小、时间、哈希重关联；不要重新导入，会丢标签评分。

**Q：条码流程切到别的页面会丢进度吗？**
不会。条码页只隐藏不卸载，进度与分组保留；`Esc` 只清选择 / 关浮层，不退出流程。只有右上角重置按钮或重启软件会结束当前流程。

**Q：换电脑 / 换硬盘后库还在吗？**
库数据在素材目录 `.tuku` 下，连同素材一起拷走即可；只拷 `.tuku` 不拷原图会全部显示缺失。

**Q：热更和安装包有什么区别？**
热更只换 `server/**`、`shared/**`、`web/**` 与静态资源，下次启动生效；主进程、原生模块、数据库迁移必须发安装包。

**Q：同步文件夹会把原图传到云上吗？**
不会。快照只含 `gallery.db` 与 `library.json`，原图不进快照，也不做行级合并。

**Q：OCR 为什么在 macOS / Linux 不可用？**
OCR 走 Windows 系统引擎（离线）；其它平台接口返回不可用。

**边界说明**

1. **无 Windows 代码签名**：可能被安全软件提示未知发布者；核对 Release SHA256 是唯一可靠自证方式。
2. **离线授权无法绝对防破解**：混淆只提高逆向成本；边界是私钥不入包、验签在本地、停用清单签名、打包版忽略测试开关。
3. **停用依赖联网**：完全离线且从未联网的机器无法感知新停用；联网失败只退回免费版，不锁软件。
4. **热更不替换壳**：`electron/**`、`package.json`、原生模块、授权公钥都不在热更范围。
5. **同步不是协同**：只做快照发布 / 拉取，不做行级合并与实时同步。
6. **跨平台为降级支持**：Windows 主平台；macOS / Linux 可启动使用图库，OCR、部分硬件加速、托盘细节会缺失。
7. **插件不是 OS 沙箱**：独立进程 + 能力白名单，只能防误用，防不住恶意代码本身。
8. **百万级指单机库规模**：单用户、本地磁盘，不是多人共享素材服务器。
9. **密码锁不是磁盘加密**：文件夹锁与整库锁都是访问控制，磁盘数据库 / 缩略图 / 原图仍是明文。
10. **部分界面尚未英文化**：切 English 时条码流程、整理页等可能中英混排。
11. **视频裁剪 / GIF 导出在浏览器端完成**：依赖 `MediaRecorder`，格式与码率受浏览器能力限制，不经过服务端转码。
12. **OMS / OSS / 线上 AI 依赖网络与账号**：离线时这些功能不可用，但不影响本地图库与条码扫描分组。

---

## 许可

[All Rights Reserved](LICENSE)。授权签发与停用规则见 [`docs/授权管理.md`](docs/授权管理.md)。