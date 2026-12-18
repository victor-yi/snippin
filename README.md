# SnipPin

GNOME Wayland 原生截图 / 钉屏 / 标注 / OCR 工具。以 GNOME Shell 扩展形式运行在合成器进程内，直接调用 `Shell.Screenshot` 接口取屏，**不经过 xdg-desktop-portal**，热键到画面冻结为毫秒级，没有独立进程。

## 功能

- **截图**：全屏冻结；悬停窗口高亮（尺寸 + 标题），单击选中窗口，拖拽自由框选；选区可拖动移动、八向调整大小并自动重截；支持多显示器与 HiDPI（按缩放系数输出物理像素）。
- **标注**：矩形、椭圆、箭头、马赛克、文字；7 种颜色、4 档线宽，支持撤销。
- **输出**：复制到剪贴板（Enter 或双击选区）、钉屏、保存 PNG、OCR 识别文字。
- **钉屏**：合成器层永远置顶，可拖动、缩放、调透明度，支持 `Ctrl+C` 复制 / `Ctrl+S` 保存带标注的最终图，`Esc` / 双击 / 右键关闭。
- **OCR**：tesseract（`chi_sim+eng`，无中文包退回 `eng`），`--psm 6` 失败自动换 `--psm 11`，结果进剪贴板。
- **热更新**：`extension.js` 为加载器，`impl.js` 为实现，文件监听自动热重载，改代码无需注销。

## 环境要求

- GNOME Shell 50（Wayland 实测；其它版本未验证）
- 截图/标注/钉屏所需库均随 GNOME 自带（gjs、St、Cairo、PangoCairo）
- OCR 可选依赖：`sudo apt install tesseract-ocr tesseract-ocr-chi-sim`

## 安装

```bash
git clone https://github.com/victor-yi/snippin.git
cd snippin
./install.sh          # 默认热键 F1，也可 ./install.sh F2
```

然后**注销重新登录一次**（GNOME 只在启动时发现新扩展）。之后升级只需 `git pull && ./install.sh`，会自动热重载，无需再重登。

## 使用

### 截图界面

| 操作 | 效果 |
| --- | --- |
| `F1` | 开始截图，冻结全屏 |
| 悬停窗口 / 单击 | 选中整个窗口 |
| 拖拽 | 自由框选 |
| `v` / `r` / `e` / `a` / `m` / `t` | 选择(默认) / 矩形 / 椭圆 / 箭头 / 马赛克 / 文字 |
| 选区内部拖动 | 移动选区 |
| 选区边缘、四角拖动 | 调整选区大小 |
| `Ctrl+Z` | 撤销上一标注 |
| `Enter` 或双击选区 | 复制并退出 |
| `Ctrl+T` | 钉屏 |
| `Ctrl+S` | 保存到 `~/Pictures/SnipPin-时间戳.png` |
| `o` | OCR，结果进剪贴板 |
| `Esc` | 取消 |

### 钉屏（贴图）

注：工具栏不再单独提供「选择」按钮，未选择标注工具时即为选区移动/调整模式（按 `v` 可切回）；工具条与选区左缘对齐。

先点一下目标贴图激活：

| 操作 | 效果 |
| --- | --- |
| 左键拖动 | 移动 |
| 滚轮 | 缩放 |
| `Ctrl+滚轮` | 调透明度 |
| `Ctrl+C` | 复制图像（含标注） |
| `Ctrl+S` | 保存图像（含标注） |
| `Esc` / 双击 / 右键 | 关闭贴图 |

### 修改热键

```bash
gsettings --schemadir ~/.local/share/gnome-shell/extensions/snippin@victoryi/schemas \
  set org.gnome.shell.extensions.snippin trigger "['F2']"
```

## 卸载

```bash
./uninstall.sh
```

## 开发

- `extension.js`：加载器，负责以新临时路径动态 import `impl.js` 并监听其变化，实现免注销热更新。
- `impl.js`：全部功能实现，含 `SNIPPIN_SELFTEST=1` 环境变量开启的端到端自测。
- 自测示例（在独立 headless gnome-shell 中运行，不影响当前会话）：

```bash
SNIPPIN_SELFTEST=1 XDG_CONFIG_HOME=/tmp/snippin-test \
  dbus-run-session -- bash -c 'gnome-shell --headless --virtual-monitor 1600x1000 & sleep 12; gnome-extensions enable snippin@victoryi'
# 结果写入 /tmp/snippin-selftest.log，SELFTEST PASS 为通过
```

## 限制

- 仅支持 GNOME（Wayland 实测），不支持 KDE / wlroots。
- 不支持滚动长截图、窗口元素级检测、放大镜取色。
- 贴图不持久化，注销后消失。

## License

GPL-3.0-or-later
