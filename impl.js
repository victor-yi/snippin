import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Cairo from 'gi://cairo';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot_stage_to_content');
Gio._promisify(Shell.Screenshot, 'composite_to_stream');

const TMP_DIR = GLib.build_filenamev([GLib.get_tmp_dir(), 'snippin']);
const COLORS = [
    ['红', '#ff453a'], ['橙', '#ff9f0a'], ['黄', '#ffd60a'],
    ['绿', '#30d158'], ['蓝', '#0a84ff'], ['白', '#ffffff'], ['黑', '#000000'],
];
const LINE_WIDTHS = [2, 3, 5, 8];
const TOOL_LABELS = {select: '选择', rect: '矩形', ellipse: '椭圆', arrow: '箭头', mosaic: '马赛克', text: '文字'};
const TOOL_KEYS = {v: 'select', r: 'rect', e: 'ellipse', a: 'arrow', m: 'mosaic', t: 'text'};
const TEXT_SIZE = 16;
const MIN_SIZE = 6;
const EDGE = 8;

function setSourceColor(cr, hex) {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    cr.setSourceRGB(r, g, b);
}

function utf8Bytes(str) {
    return new GLib.Bytes(new TextEncoder().encode(str));
}

function concatChunks(chunks) {
    let total = 0;
    for (const b of chunks)
        total += b.get_size();
    const out = new Uint8Array(total);
    let offset = 0;
    for (const b of chunks) {
        const data = b.get_data();
        out.set(data, offset);
        offset += data.length;
    }
    return out;
}

export class SnipPinImpl {
    constructor(extension) {
        this._ext = extension;
    }

    enable() {
        this._settings = this._ext.getSettings();
        this._pins = [];
        this._session = null;
        this._pinTipShown = false;
        GLib.mkdir_with_parents(TMP_DIR, 0o755);

        this._onTrigger = () => {
            log('[snippin] trigger');
            if (this._session)
                return;
            this._startCapture().catch(e => {
                logError(e, 'snippin');
                Main.notify('SnipPin 启动失败', e.message);
                this._closeSession();
            });
        };
        this._registerHotkey();
        this._settings.connect('changed::trigger', () => this._registerHotkey());
        log('[snippin] enabled');

        if (GLib.getenv('SNIPPIN_SELFTEST') === '1') {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4000, () => {
                this._selfTest().catch(e => logError(e, 'snippin-selftest'));
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    disable() {
        Main.wm.removeKeybinding('trigger');
        this._closeSession();
        for (const pin of this._pins)
            pin.destroy();
        this._pins = [];
        this._settings = null;
        log('[snippin] disabled');
    }

    /* -------------------- 截图会话 -------------------- */

    _registerHotkey() {
        Main.wm.removeKeybinding('trigger');
        Main.wm.addKeybinding(
            'trigger',
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.ALL,
            this._onTrigger);
    }

    _collectWindows() {
        const ws = global.workspace_manager.get_active_workspace();
        const metas = [];
        for (const actor of global.get_window_actors()) {
            const w = actor.metaWindow;
            if (!w || !actor.visible || w.is_override_redirect() || !w.located_on_workspace(ws))
                continue;
            const type = w.get_window_type();
            if (![Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.UTILITY].includes(type))
                continue;
            metas.push(w);
        }
        try {
            return global.display.sort_windows_by_stacking(metas).reverse().map(w => {
                const r = w.get_frame_rect();
                return {x: r.x, y: r.y, w: r.width, h: r.height, title: w.get_title() || ''};
            }).filter(r => r.w >= 10 && r.h >= 10);
        } catch (e) {
            return [];
        }
    }

    _windowAt(x, y) {
        const s = this._session;
        if (!s || !s.windows)
            return null;
        for (const r of s.windows) {
            if (x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h)
                return r;
        }
        return null;
    }

    async _startCapture() {
        const shooter = new Shell.Screenshot();
        const [content, scale] = await shooter.screenshot_stage_to_content();

        const s = this._session = {
            mode: 'select',
            content,
            texture: content.get_texture(),
            scale,
            stageW: global.stage.width,
            stageH: global.stage.height,
            sel: null,
            dragStart: null,
            freeDrag: false,
            clickedWindow: null,
            hover: null,
            tool: 'select',
            colorIdx: 0,
            widthIdx: 1,
            annotations: [],
            drawing: null,
            adjust: null,
            grab: null,
            drawGrab: null,
            entry: null,
            canvas: null,
            toolbar: null,
            modal: false,
        };
        s.windows = this._collectWindows();

        s.root = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: s.stageW,
            height: s.stageH,
        });
        s.frozen = new St.Widget({content, width: s.stageW, height: s.stageH});
        s.root.add_child(s.frozen);

        s.shades = [];
        for (let i = 0; i < 4; i++) {
            const shade = new St.Widget({style: 'background-color: rgba(0, 0, 0, 0.45);'});
            s.root.add_child(shade);
            s.shades.push(shade);
        }

        s.border = new St.Widget({
            style: 'border: 1px solid #4a9eff; background-color: rgba(74, 158, 255, 0.05);',
            visible: false,
        });
        s.root.add_child(s.border);

        s.sizeLabel = new St.Label({
            style: 'background-color: rgba(0,0,0,0.8); color: #fff; font-size: 12px; padding: 2px 6px; border-radius: 3px;',
            visible: false,
        });
        s.root.add_child(s.sizeLabel);

        s.root.connect('button-press-event', (a, e) => this._onPress(e));
        s.root.connect('button-release-event', (a, e) => this._onRelease(e));
        s.root.connect('motion-event', (a, e) => this._onMotion(e));
        s.root.connect('key-press-event', (a, e) => this._onKey(e));

        this._paintShadesAndBorder(null);

        for (const pin of this._pins)
            pin.hide();

        Main.uiGroup.add_child(s.root);
        s.root.set_cursor_type(Clutter.CursorType.CROSSHAIR);
        try {
            Main.pushModal(s.root, {actionMode: Shell.ActionMode.POPUP});
            s.modal = true;
        } catch (e) {
            logError(e, 'snippin pushModal');
        }
        s.root.grab_key_focus();
    }

    _paintShadesAndBorder(rect) {
        const s = this._session;
        if (!s)
            return;
        if (!rect) {
            s.shades[0].set_position(0, 0);
            s.shades[0].set_size(s.stageW, s.stageH);
            for (let i = 1; i < 4; i++)
                s.shades[i].set_size(0, 0);
            s.border.hide();
            return;
        }
        const {x, y, w, h} = rect;
        s.shades[0].set_position(0, 0);
        s.shades[0].set_size(s.stageW, Math.max(0, y));
        s.shades[1].set_position(0, y + h);
        s.shades[1].set_size(s.stageW, Math.max(0, s.stageH - y - h));
        s.shades[2].set_position(0, y);
        s.shades[2].set_size(Math.max(0, x), h);
        s.shades[3].set_position(x + w, y);
        s.shades[3].set_size(Math.max(0, s.stageW - x - w), h);
        s.border.set_position(x, y);
        s.border.set_size(w, h);
        s.border.show();
    }

    _updateSizeLabel(rect, text) {
        const s = this._session;
        if (!rect || !text) {
            s.sizeLabel.hide();
            return;
        }
        s.sizeLabel.set_text(text);
        const lx = Math.max(0, Math.min(rect.x, s.stageW - 120));
        const ly = rect.y + rect.h + 30 < s.stageH ? rect.y + rect.h + 8 : Math.max(0, rect.y - 26);
        s.sizeLabel.set_position(lx, ly);
        s.sizeLabel.show();
    }

    _updateSelection() {
        const s = this._session;
        this._paintShadesAndBorder(s.sel);
        if (s.sel && s.sel.w > 0)
            this._updateSizeLabel(s.sel, `${s.sel.w} × ${s.sel.h}`);
        else
            this._updateSizeLabel(null, null);
    }

    _updateHover(x, y) {
        const s = this._session;
        const h = this._windowAt(x, y);
        s.hover = h;
        this._paintShadesAndBorder(h);
        if (h) {
            const title = h.title ? ` · ${h.title.slice(0, 24)}` : '';
            this._updateSizeLabel(h, `${h.w} × ${h.h}${title}`);
        } else {
            this._updateSizeLabel(null, null);
        }
    }

    _onPress(event) {
        const s = this._session;
        if (!s || s.mode !== 'select')
            return Clutter.EVENT_PROPAGATE;
        const button = event.get_button();
        if (button === Clutter.BUTTON_SECONDARY) {
            this._closeSession();
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        s.dragStart = {x, y};
        s.freeDrag = false;
        s.clickedWindow = s.hover;
        s.sel = null;
        s.grab = global.stage.grab(s.root);
        return Clutter.EVENT_STOP;
    }

    _onMotion(event) {
        const s = this._session;
        if (!s || s.mode !== 'select')
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        if (!s.grab) {
            this._updateHover(x, y);
            return Clutter.EVENT_PROPAGATE;
        }
        if (!s.freeDrag && s.dragStart) {
            const dist = Math.hypot(x - s.dragStart.x, y - s.dragStart.y);
            if (dist > 4) {
                s.freeDrag = true;
                s.hover = null;
                s.sel = {x: s.dragStart.x, y: s.dragStart.y, w: 0, h: 0};
            }
        }
        if (s.freeDrag) {
            const sx = s.dragStart.x;
            const sy = s.dragStart.y;
            s.sel = {
                x: Math.round(Math.min(sx, x)),
                y: Math.round(Math.min(sy, y)),
                w: Math.round(Math.abs(x - sx)),
                h: Math.round(Math.abs(y - sy)),
            };
            this._updateSelection();
        }
        return Clutter.EVENT_STOP;
    }

    _onRelease(event) {
        const s = this._session;
        if (!s || s.mode !== 'select' || !s.grab)
            return Clutter.EVENT_PROPAGATE;
        s.grab.dismiss();
        s.grab = null;
        if (s.freeDrag) {
            if (s.sel && s.sel.w >= MIN_SIZE && s.sel.h >= MIN_SIZE)
                this._openEditor();
            else
                this._updateHover(...event.get_coords());
        } else if (s.clickedWindow) {
            const r = s.clickedWindow;
            s.sel = {x: r.x, y: r.y, w: r.w, h: r.h};
            this._updateSelection();
            this._openEditor();
        }
        return Clutter.EVENT_STOP;
    }

    _openEditor() {
        this._enterEditor().catch(e => {
            logError(e, 'snippin');
            Main.notify('SnipPin 截图失败', e.message);
            this._closeSession();
        });
    }

    /* -------------------- 选区截取 -------------------- */

    async _recaptureBase() {
        const s = this._session;
        if (!s)
            return;
        const sel = s.sel;
        const scale = s.scale;
        const stream = Gio.MemoryOutputStream.new_resizable();
        // 注意：composite_to_stream 需要物理像素坐标，逻辑坐标必须乘 scale
        const pixbuf = await Shell.Screenshot.composite_to_stream(
            s.texture,
            Math.round(sel.x * scale),
            Math.round(sel.y * scale),
            Math.round(sel.w * scale),
            Math.round(sel.h * scale),
            scale, null, 0, 0, 1, stream);
        stream.close(null);
        if (!this._session)
            return;
        s.baseBytes = stream.steal_as_bytes();
        s.pixW = pixbuf.get_width();
        s.pixH = pixbuf.get_height();
        s.k = s.pixW / sel.w;
        s.basePath = GLib.build_filenamev([TMP_DIR, `base-${Date.now()}.png`]);
        GLib.file_set_contents(s.basePath, s.baseBytes.get_data());
        s.baseSurface = Cairo.ImageSurface.createFromPNG(s.basePath);
    }

    async _enterEditor() {
        const s = this._session;
        if (!s)
            return;
        s.mode = 'edit';
        s.tool = 'select';
        s.root.set_cursor_type(Clutter.CursorType.INHERIT);
        s.sizeLabel.hide();

        await this._recaptureBase();
        if (!this._session)
            return;

        const sel = s.sel;
        s.canvas = new St.DrawingArea({reactive: true});
        s.canvas.set_position(sel.x, sel.y);
        s.canvas.set_size(sel.w, sel.h);
        s.canvas.set_cursor_type(Clutter.CursorType.MOVE);
        s.root.add_child(s.canvas);
        s.canvas.connect('repaint', area => this._repaintCanvas(area));
        s.canvas.connect('button-press-event', (a, e) => this._onDrawPress(e));
        s.canvas.connect('button-release-event', (a, e) => this._onDrawRelease(e));
        s.canvas.connect('motion-event', (a, e) => this._onDrawMotion(e));

        this._buildToolbar();
    }

    _layoutEditor() {
        const s = this._session;
        const sel = s.sel;
        this._paintShadesAndBorder(sel);
        if (s.canvas) {
            s.canvas.set_position(sel.x, sel.y);
            s.canvas.set_size(sel.w, sel.h);
            s.canvas.queue_repaint();
        }
        this._positionToolbar();
        for (const a of s.annotations) {
            if (a.kind === 'text' && a.label)
                a.label.set_position(sel.x + a.x / s.k, sel.y + a.y / s.k);
        }
    }

    _regionPoint(event) {
        const s = this._session;
        const [x, y] = event.get_coords();
        return [(x - s.sel.x) * s.k, (y - s.sel.y) * s.k];
    }

    _onDrawPress(event) {
        const s = this._session;
        if (!s || s.mode !== 'edit' || event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        if (s.entry)
            this._cancelEntry();
        const [x, y] = event.get_coords();
        const now = event.get_time();

        // 双击选区：直接复制并退出（Snipaste 习惯）
        if (s.lastDrawPress && now - s.lastDrawPress.time < 350 &&
            Math.abs(x - s.lastDrawPress.x) <= EDGE &&
            Math.abs(y - s.lastDrawPress.y) <= EDGE) {
            s.lastDrawPress = null;
            this._output('copy');
            return Clutter.EVENT_STOP;
        }
        s.lastDrawPress = {time: now, x, y};

        if (s.tool === 'text') {
            this._createTextEntry(x, y);
            return Clutter.EVENT_STOP;
        }

        if (s.tool === 'select') {
            const sel = s.sel;
            const lx = x - sel.x;
            const ly = y - sel.y;
            if (lx < -EDGE || ly < -EDGE || lx > sel.w + EDGE || ly > sel.h + EDGE)
                return Clutter.EVENT_PROPAGATE;
            const edges = {
                left: lx <= EDGE,
                right: lx >= sel.w - EDGE,
                top: ly <= EDGE,
                bottom: ly >= sel.h - EDGE,
            };
            const anyEdge = edges.left || edges.right || edges.top || edges.bottom;
            s.adjust = {
                type: anyEdge ? 'resize' : 'move',
                edges,
                startX: x,
                startY: y,
                orig: {...sel},
            };
            s.drawGrab = global.stage.grab(s.canvas);
            return Clutter.EVENT_STOP;
        }

        const [px, py] = this._regionPoint(event);
        s.drawing = {
            type: s.tool,
            x1: px, y1: py, x2: px, y2: py,
            color: COLORS[s.colorIdx][1],
            width: LINE_WIDTHS[s.widthIdx] * s.k,
        };
        s.drawGrab = global.stage.grab(s.canvas);
        s.canvas.queue_repaint();
        return Clutter.EVENT_STOP;
    }

    _onDrawMotion(event) {
        const s = this._session;
        if (!s)
            return Clutter.EVENT_PROPAGATE;
        if (s.adjust && s.drawGrab) {
            this._adjustRegion(event);
            return Clutter.EVENT_STOP;
        }
        if (s.drawing && s.drawGrab) {
            const [px, py] = this._regionPoint(event);
            s.drawing.x2 = px;
            s.drawing.y2 = py;
            s.canvas.queue_repaint();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _adjustRegion(event) {
        const s = this._session;
        const a = s.adjust;
        const o = a.orig;
        const [x, y] = event.get_coords();
        const dx = x - a.startX;
        const dy = y - a.startY;
        let sel;
        if (a.type === 'move') {
            const nx = Math.max(0, Math.min(o.x + dx, s.stageW - o.w));
            const ny = Math.max(0, Math.min(o.y + dy, s.stageH - o.h));
            sel = {x: Math.round(nx), y: Math.round(ny), w: o.w, h: o.h};
        } else {
            let x1 = o.x;
            let y1 = o.y;
            let x2 = o.x + o.w;
            let y2 = o.y + o.h;
            if (a.edges.left)
                x1 = Math.min(o.x + dx, x2 - MIN_SIZE);
            if (a.edges.right)
                x2 = Math.max(o.x + o.w + dx, x1 + MIN_SIZE);
            if (a.edges.top)
                y1 = Math.min(o.y + dy, y2 - MIN_SIZE);
            if (a.edges.bottom)
                y2 = Math.max(o.y + o.h + dy, y1 + MIN_SIZE);
            x1 = Math.max(0, x1);
            y1 = Math.max(0, y1);
            x2 = Math.min(s.stageW, x2);
            y2 = Math.min(s.stageH, y2);
            sel = {
                x: Math.round(x1),
                y: Math.round(y1),
                w: Math.round(x2 - x1),
                h: Math.round(y2 - y1),
            };
        }
        if (sel.w < MIN_SIZE || sel.h < MIN_SIZE)
            return;
        s.sel = sel;
        this._layoutEditor();
    }

    _onDrawRelease(event) {
        const s = this._session;
        if (!s)
            return Clutter.EVENT_PROPAGATE;
        if (s.drawGrab) {
            s.drawGrab.dismiss();
            s.drawGrab = null;
        }
        if (s.adjust) {
            s.adjust = null;
            this._recaptureBase().catch(e => logError(e, 'snippin'));
            return Clutter.EVENT_STOP;
        }
        if (s.drawing) {
            s.annotations.push({kind: 'shape', shape: s.drawing});
            s.drawing = null;
            s.canvas.queue_repaint();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _repaintCanvas(area) {
        const s = this._session;
        if (!s)
            return;
        const cr = area.get_context();
        cr.save();
        cr.scale(1 / s.k, 1 / s.k);
        for (const a of s.annotations) {
            if (a.kind !== 'shape')
                continue;
            if (a.shape.type === 'mosaic')
                this._applyMosaic(cr, s.baseSurface, a.shape);
            else
                this._strokeShape(cr, a.shape);
        }
        if (s.drawing) {
            if (s.drawing.type === 'mosaic')
                this._applyMosaic(cr, s.baseSurface, s.drawing);
            else
                this._strokeShape(cr, s.drawing);
        }
        cr.restore();
    }

    _strokeShape(cr, sh) {
        if (sh.type === 'mosaic')
            return;
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        setSourceColor(cr, sh.color);
        cr.setLineWidth(sh.width);

        const x = Math.min(sh.x1, sh.x2);
        const y = Math.min(sh.y1, sh.y2);
        const w = Math.abs(sh.x2 - sh.x1);
        const h = Math.abs(sh.y2 - sh.y1);

        if (sh.type === 'rect') {
            cr.rectangle(x, y, w, h);
            cr.stroke();
        } else if (sh.type === 'ellipse') {
            const cx = (sh.x1 + sh.x2) / 2;
            const cy = (sh.y1 + sh.y2) / 2;
            const rx = w / 2;
            const ry = h / 2;
            if (rx < 0.5 || ry < 0.5)
                return;
            cr.save();
            cr.translate(cx, cy);
            cr.scale(rx, ry);
            cr.arc(0, 0, 1, 0, 2 * Math.PI);
            cr.restore();
            setSourceColor(cr, sh.color);
            cr.setLineWidth(sh.width);
            cr.stroke();
        } else if (sh.type === 'arrow') {
            const {x1, y1, x2, y2} = sh;
            const angle = Math.atan2(y2 - y1, x2 - x1);
            const head = Math.max(12, sh.width * 4);
            cr.moveTo(x1, y1);
            cr.lineTo(x2, y2);
            cr.stroke();
            cr.moveTo(x2, y2);
            cr.lineTo(x2 - head * Math.cos(angle - Math.PI / 7),
                y2 - head * Math.sin(angle - Math.PI / 7));
            cr.moveTo(x2, y2);
            cr.lineTo(x2 - head * Math.cos(angle + Math.PI / 7),
                y2 - head * Math.sin(angle + Math.PI / 7));
            cr.stroke();
        }
    }

    /* -------------------- 马赛克 -------------------- */

    // 把 surface 中 (x, y, w, h) 区域像素化：先缩小再用最近邻放大
    _pixelatePatch(surface, x, y, w, h, block) {
        const sw = Math.max(1, Math.round(w / block));
        const sh = Math.max(1, Math.round(h / block));
        const small = new Cairo.ImageSurface(Cairo.Format.ARGB32, sw, sh);
        const scr = new Cairo.Context(small);
        scr.scale(1 / block, 1 / block);
        scr.setSourceSurface(surface, -x, -y);
        scr.getSource().setFilter(Cairo.Filter.NEAREST);
        scr.paint();

        const patch = new Cairo.ImageSurface(Cairo.Format.ARGB32, Math.round(w), Math.round(h));
        const pcr = new Cairo.Context(patch);
        pcr.scale(block, block);
        pcr.setSourceSurface(small, 0, 0);
        pcr.getSource().setFilter(Cairo.Filter.NEAREST);
        pcr.paint();
        return patch;
    }

    _applyMosaic(cr, surface, sh) {
        if (!surface)
            return;
        const iw = surface.getWidth();
        const ih = surface.getHeight();
        const x = Math.min(sh.x1, sh.x2);
        const y = Math.min(sh.y1, sh.y2);
        const w = Math.abs(sh.x2 - sh.x1);
        const h = Math.abs(sh.y2 - sh.y1);

        // 越界部分裁剪到图像范围内
        const cx = Math.max(0, Math.min(x, iw - 1));
        const cy = Math.max(0, Math.min(y, ih - 1));
        const cw = Math.min(w, iw - cx);
        const ch = Math.min(h, ih - cy);
        if (cw < 2 || ch < 2)
            return;

        const block = Math.max(6, Math.round(12 * this._session.k));
        const patch = this._pixelatePatch(surface, cx, cy, cw, ch, block);
        cr.save();
        cr.rectangle(cx, cy, cw, ch);
        cr.clip();
        cr.setSourceSurface(patch, cx, cy);
        cr.paint();
        cr.restore();
    }

    /* -------------------- 文字标注 -------------------- */

    _createTextEntry(stageX, stageY) {
        const s = this._session;
        if (!s)
            return;
        this._cancelEntry();
        const entry = new St.Entry({
            hint_text: '回车确认，Esc 取消',
            style: 'background-color: #ffffff; color: #111111; padding: 3px 8px;' +
                `border-radius: 4px; font-size: ${TEXT_SIZE}px; border: 1px solid #4a9eff; min-width: 240px;`,
            reactive: true,
            can_focus: true,
        });
        entry.set_position(stageX, stageY);
        s.root.add_child(entry);
        s.entry = entry;
        entry.grab_key_focus();
        entry.clutter_text.connect('activate', () => this._commitEntry());
        entry.clutter_text.connect('key-press-event', (t, e) => {
            if (e.get_key_symbol() === Clutter.KEY_Escape) {
                this._cancelEntry();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _commitEntry() {
        const s = this._session;
        if (!s || !s.entry)
            return;
        const text = s.entry.get_text().trim();
        const ex = s.entry.x;
        const ey = s.entry.y;
        const color = COLORS[s.colorIdx][1];
        s.entry.destroy();
        s.entry = null;
        if (text) {
            const label = new St.Label({
                text,
                style: `color: ${color}; font-size: ${TEXT_SIZE}px; font-weight: bold;` +
                    'text-shadow: 0 1px 2px rgba(0,0,0,0.6);',
            });
            label.set_position(ex, ey);
            s.root.add_child(label);
            s.annotations.push({
                kind: 'text',
                text,
                x: (ex - s.sel.x) * s.k,
                y: (ey - s.sel.y) * s.k,
                size: TEXT_SIZE * s.k,
                color,
                label,
            });
        }
        s.root.grab_key_focus();
    }

    _cancelEntry() {
        const s = this._session;
        if (!s || !s.entry)
            return;
        s.entry.destroy();
        s.entry = null;
        s.root.grab_key_focus();
    }

    /* -------------------- 工具栏 -------------------- */

    _buildToolbar() {
        const s = this._session;
        s.toolButtons = {};
        const row = new St.BoxLayout({style: 'spacing: 6px;'});
        const mk = (label, cb, refresh = true) => {
            const b = new St.Button({
                label,
                style: 'color: #eeeeee; background-color: rgba(255,255,255,0.08);' +
                    'border-radius: 6px; padding: 4px 9px; font-size: 13px;',
            });
            b.connect('clicked', () => {
                try {
                    cb();
                } catch (e) {
                    logError(e, 'snippin');
                }
                if (refresh)
                    this._refreshToolbar();
                if (this._session)
                    this._session.root.grab_key_focus();
            });
            row.add_child(b);
            return b;
        };

        for (const tool of Object.keys(TOOL_LABELS)) {
            // 「选择」是默认状态，不单独占一个按钮；按 v 可随时切回
            if (tool === 'select')
                continue;
            s.toolButtons[tool] = mk(TOOL_LABELS[tool], () => {
                s.tool = tool;
                if (s.canvas) {
                    s.canvas.set_cursor_type(tool === 'select'
                        ? Clutter.CursorType.MOVE : Clutter.CursorType.INHERIT);
                }
            });
        }
        s.colorButton = mk('', () => {
            s.colorIdx = (s.colorIdx + 1) % COLORS.length;
        });
        s.widthButton = mk('', () => {
            s.widthIdx = (s.widthIdx + 1) % LINE_WIDTHS.length;
        });
        mk('撤销', () => this._undo());
        mk('复制', () => this._output('copy'), false);
        mk('钉屏', () => this._output('pin'), false);
        mk('保存', () => this._output('save'), false);
        mk('OCR', () => this._output('ocr'), false);
        mk('取消', () => this._closeSession(), false);

        s.toolbar = new St.BoxLayout({
            vertical: true,
            style: 'background-color: rgba(24,25,30,0.97); border-radius: 10px;' +
                'padding: 8px; border: 1px solid rgba(255,255,255,0.12);',
        });
        s.toolbar.add_child(row);
        s.toolbar.add_child(new St.Label({
            text: 'v选择 r矩形 e椭圆 a箭头 m马赛克 t文字 · Enter/双击复制 · Ctrl+T钉屏 · Ctrl+S保存 · o OCR · Ctrl+Z撤销 · Esc取消',
            style: 'color: #9a9a9a; font-size: 11px; padding-top: 4px;',
        }));
        s.root.add_child(s.toolbar);
        this._positionToolbar();
        this._refreshToolbar();
    }

    _positionToolbar() {
        const s = this._session;
        if (!s || !s.toolbar)
            return;
        const [, tw, , th] = s.toolbar.get_preferred_size();
        const sel = s.sel;
        let tx = sel.x;
        let ty = sel.y + sel.h + 10;
        if (ty + th > s.stageH)
            ty = sel.y - th - 10;
        if (ty < 0)
            ty = Math.max(0, sel.y + sel.h - th - 10);
        tx = Math.max(0, Math.min(tx, Math.max(0, s.stageW - tw)));
        s.toolbar.set_position(tx, ty);
    }

    _refreshToolbar() {
        const s = this._session;
        if (!s || !s.toolbar)
            return;
        for (const [tool, btn] of Object.entries(s.toolButtons)) {
            const active = s.tool === tool;
            btn.style = `color: ${active ? '#ffffff' : '#cccccc'};` +
                `background-color: ${active ? '#2f6fd0' : 'rgba(255,255,255,0.08)'};` +
                'border-radius: 6px; padding: 4px 9px; font-size: 13px;';
        }
        s.colorButton.label = `颜色:${COLORS[s.colorIdx][0]}`;
        s.widthButton.label = `线宽:${LINE_WIDTHS[s.widthIdx]}`;
    }

    _undo() {
        const s = this._session;
        if (!s || s.mode !== 'edit')
            return;
        const a = s.annotations.pop();
        if (!a)
            return;
        if (a.kind === 'text' && a.label)
            a.label.destroy();
        if (s.canvas)
            s.canvas.queue_repaint();
    }

    /* -------------------- 键盘 -------------------- */

    _onKey(event) {
        const s = this._session;
        if (!s)
            return Clutter.EVENT_PROPAGATE;
        try {
            const sym = event.get_key_symbol();
            if (s.entry) {
                if (sym === Clutter.KEY_Escape) {
                    this._cancelEntry();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            }
            if (sym === Clutter.KEY_Escape) {
                this._closeSession();
                return Clutter.EVENT_STOP;
            }
            if (s.mode !== 'edit')
                return Clutter.EVENT_PROPAGATE;

            const ctrl = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
            if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter ||
                sym === Clutter.KEY_ISO_Enter) {
                this._output('copy');
                return Clutter.EVENT_STOP;
            }
            const ch = String.fromCharCode(sym).toLowerCase();
            if (ctrl) {
                if (ch === 'c') {
                    this._output('copy');
                    return Clutter.EVENT_STOP;
                }
                if (ch === 't') {
                    this._output('pin');
                    return Clutter.EVENT_STOP;
                }
                if (ch === 's') {
                    this._output('save');
                    return Clutter.EVENT_STOP;
                }
                if (ch === 'z') {
                    this._undo();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            }
            if (ch === 'o') {
                this._output('ocr');
                return Clutter.EVENT_STOP;
            }
            if (TOOL_KEYS[ch]) {
                s.tool = TOOL_KEYS[ch];
                if (s.canvas) {
                    s.canvas.set_cursor_type(s.tool === 'select'
                        ? Clutter.CursorType.MOVE : Clutter.CursorType.INHERIT);
                }
                this._refreshToolbar();
                return Clutter.EVENT_STOP;
            }
        } catch (e) {
            logError(e, 'snippin');
        }
        return Clutter.EVENT_PROPAGATE;
    }

    /* -------------------- 输出 -------------------- */

    _output(kind) {
        const s = this._session;
        if (!s || s.mode !== 'edit')
            return;
        try {
            if (s.entry)
                this._commitEntry();

            if (kind === 'pin') {
                let imagePath = s.basePath;
                if (s.annotations.length > 0) {
                    imagePath = GLib.build_filenamev([TMP_DIR, `out-${Date.now()}.png`]);
                    this._renderComposite(imagePath);
                }
                this._createPinFromSession(imagePath);
                this._closeSession();
                return;
            }

            let outPath = s.basePath;
            let bytes = s.baseBytes;
            if (s.annotations.length > 0) {
                outPath = GLib.build_filenamev([TMP_DIR, `out-${Date.now()}.png`]);
                this._renderComposite(outPath);
                const [, data] = GLib.file_get_contents(outPath);
                bytes = new GLib.Bytes(data);
            }

            if (kind === 'copy') {
                St.Clipboard.get_default().set_content(
                    St.ClipboardType.CLIPBOARD, 'image/png', bytes);
                Main.notify('SnipPin', '已复制到剪贴板');
                this._closeSession();
            } else if (kind === 'save') {
                const dir = GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']);
                GLib.mkdir_with_parents(dir, 0o755);
                const name = `SnipPin-${GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S')}.png`;
                const dest = GLib.build_filenamev([dir, name]);
                GLib.file_set_contents(dest, bytes.get_data());
                Main.notify('SnipPin 已保存', dest);
                this._closeSession();
            } else if (kind === 'ocr') {
                this._runOcr(outPath);
                this._closeSession();
            }
        } catch (e) {
            logError(e, 'snippin');
            Main.notify('SnipPin 操作失败', e.message);
        }
    }

    _renderComposite(outPath) {
        const s = this._session;
        const surface = Cairo.ImageSurface.createFromPNG(s.basePath);
        const cr = new Cairo.Context(surface);
        for (const a of s.annotations) {
            if (a.kind === 'shape' && a.shape.type === 'mosaic')
                this._applyMosaic(cr, surface, a.shape);
        }
        for (const a of s.annotations) {
            if (a.kind === 'shape') {
                this._strokeShape(cr, a.shape);
            } else if (a.kind === 'text') {
                setSourceColor(cr, a.color);
                const layout = PangoCairo.create_layout(cr);
                layout.set_text(a.text, -1);
                layout.set_font_description(
                    Pango.FontDescription.from_string(`Sans Bold ${Math.round(a.size)}px`));
                cr.moveTo(a.x, a.y);
                PangoCairo.show_layout(cr, layout);
            }
        }
        surface.writeToPNG(outPath);
    }

    /* -------------------- 钉屏 -------------------- */

    _createPinFromSession(imagePath) {
        const s = this._session;
        const sel = s.sel;

        const pin = new St.Widget({reactive: true, can_focus: true});
        pin._imagePath = imagePath;
        pin.set_position(sel.x, sel.y);
        pin.set_size(sel.w, sel.h);
        pin.set_clip(0, 0, sel.w, sel.h);
        pin.set_pivot_point(0.5, 0.5);

        const base = new Clutter.Actor({
            content: s.content,
            x: -sel.x,
            y: -sel.y,
            width: s.stageW,
            height: s.stageH,
        });
        pin.add_child(base);

        if (s.canvas) {
            s.root.remove_child(s.canvas);
            s.canvas.reactive = false;
            s.canvas.set_position(0, 0);
            pin.add_child(s.canvas);
            s.canvas = null;
        }
        for (const a of s.annotations) {
            if (a.kind !== 'text' || !a.label)
                continue;
            s.root.remove_child(a.label);
            a.label.reactive = false;
            a.label.set_position(a.x / s.k, a.y / s.k);
            pin.add_child(a.label);
            a.label = null;
        }

        const frame = new St.Widget({style: 'border: 1px solid rgba(0,0,0,0.35);'});
        frame.set_size(sel.w, sel.h);
        pin.add_child(frame);

        const state = {grab: null, startX: 0, startY: 0, px: 0, py: 0, lastPress: 0};
        pin.connect('button-press-event', (actor, event) => {
            const button = event.get_button();
            if (button === Clutter.BUTTON_SECONDARY) {
                this._removePin(pin);
                return Clutter.EVENT_STOP;
            }
            if (button === Clutter.BUTTON_PRIMARY) {
                pin.grab_key_focus();
                const now = event.get_time();
                if (state.lastPress && now - state.lastPress < 300) {
                    this._removePin(pin);
                    return Clutter.EVENT_STOP;
                }
                state.lastPress = now;
                const [x, y] = event.get_coords();
                state.startX = pin.x;
                state.startY = pin.y;
                state.px = x;
                state.py = y;
                state.grab = global.stage.grab(pin);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        pin.connect('motion-event', (actor, event) => {
            if (!state.grab)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords();
            pin.set_position(
                Math.round(state.startX + x - state.px),
                Math.round(state.startY + y - state.py));
            return Clutter.EVENT_STOP;
        });
        pin.connect('button-release-event', () => {
            if (state.grab) {
                state.grab.dismiss();
                state.grab = null;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        pin.connect('scroll-event', (actor, event) => {
            const dir = event.get_scroll_direction();
            const up = dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT;
            const down = dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT;
            if (!up && !down)
                return Clutter.EVENT_PROPAGATE;
            const ctrl = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
            if (ctrl) {
                pin.opacity = Math.max(30, Math.min(255, pin.opacity + (up ? 25 : -25)));
                return Clutter.EVENT_STOP;
            }
            let scale = pin.scale_x * (up ? 1.1 : 1 / 1.1);
            scale = Math.max(0.1, Math.min(10, scale));
            pin.set_scale(scale, scale);
            return Clutter.EVENT_STOP;
        });

        pin.connect('key-press-event', (actor, event) => this._onPinKey(pin, event));

        Main.uiGroup.add_child(pin);
        pin.grab_key_focus();
        this._pins.push(pin);
        log(`[snippin] pin created, pins=${this._pins.length}`);
        if (!this._pinTipShown) {
            Main.notify('SnipPin 钉屏操作', '拖动移动，滚轮缩放，Ctrl+滚轮透明度，Ctrl+C 复制，Ctrl+S 保存，Esc/双击/右键关闭');
            this._pinTipShown = true;
        }
    }

    _onPinKey(pin, event) {
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            this._removePin(pin);
            return Clutter.EVENT_STOP;
        }
        const ctrl = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const ch = String.fromCharCode(event.get_key_symbol()).toLowerCase();
        if (ctrl && ch === 'c') {
            this._copyPin(pin);
            return Clutter.EVENT_STOP;
        }
        if (ctrl && ch === 's') {
            this._savePin(pin);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _savePin(pin) {
        try {
            const dir = GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']);
            GLib.mkdir_with_parents(dir, 0o755);
            const dest = GLib.build_filenamev([dir,
                `SnipPin-${GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S')}.png`]);
            const [, data] = GLib.file_get_contents(pin._imagePath);
            GLib.file_set_contents(dest, data);
            Main.notify('SnipPin 已保存', dest);
            log(`[snippin] pin saved: ${dest}`);
            return true;
        } catch (e) {
            logError(e, 'snippin');
            Main.notify('SnipPin 保存失败', e.message);
            return false;
        }
    }

    _copyPin(pin) {
        try {
            const [, data] = GLib.file_get_contents(pin._imagePath);
            St.Clipboard.get_default().set_content(
                St.ClipboardType.CLIPBOARD, 'image/png', new GLib.Bytes(data));
            Main.notify('SnipPin', '已复制钉图到剪贴板');
            log('[snippin] pin copied');
            return true;
        } catch (e) {
            logError(e, 'snippin');
            Main.notify('SnipPin 复制失败', e.message);
            return false;
        }
    }

    _removePin(pin) {
        this._pins = this._pins.filter(p => p !== pin);
        try {
            if (global.stage.get_key_focus() === pin)
                global.stage.set_key_focus(null);
        } catch (e) { /* 忽略 */ }
        pin.destroy();
    }

    /* -------------------- OCR -------------------- */

    _ocrLangs() {
        const candidates = [
            '/usr/share/tesseract-ocr/5/tessdata/chi_sim.traineddata',
            '/usr/share/tesseract-ocr/4.0/tessdata/chi_sim.traineddata',
            '/usr/share/tessdata/chi_sim.traineddata',
        ];
        for (const p of candidates) {
            if (Gio.File.new_for_path(p).query_exists(null))
                return 'chi_sim+eng';
        }
        return 'eng';
    }

    _runOcr(path) {
        if (!GLib.find_program_in_path('tesseract')) {
            Main.notify('SnipPin OCR',
                '未安装 tesseract，请先执行：sudo apt install tesseract-ocr tesseract-ocr-chi-sim');
            return;
        }
        Main.notify('SnipPin OCR', '识别中…');
        this._ocrTry(path, ['6', '11'], text => {
            if (!text) {
                Main.notify('SnipPin OCR', '未识别到文字');
                return;
            }
            St.Clipboard.get_default().set_content(
                St.ClipboardType.CLIPBOARD, 'text/plain;charset=utf-8', utf8Bytes(text));
            Main.notify('SnipPin OCR 已复制到剪贴板',
                text.length > 200 ? `${text.slice(0, 200)}…` : text);
        });
    }

    _ocrTry(path, psms, done) {
        if (psms.length === 0) {
            done('');
            return;
        }
        const psm = psms[0];
        const langs = this._ocrLangs();
        log(`[snippin-ocr] spawn: tesseract ${path} stdout -l ${langs} --psm ${psm}`);
        let proc;
        try {
            proc = Gio.Subprocess.new(
                ['tesseract', path, 'stdout', '-l', langs, '--psm', psm],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            log(`[snippin-ocr] spawn error: ${e.message}`);
            this._ocrTry(path, psms.slice(1), done);
            return;
        }

        // communicate_utf8_async 在本环境会返回 null 输出，改为手动异步读管道
        const stream = proc.get_stdout_pipe();
        const chunks = [];
        const finish = () => {
            proc.wait_check_async(null, (p, res) => {
                let ok = false;
                try {
                    ok = p.wait_check_finish(res);
                } catch (e) {
                    ok = false;
                }
                const text = new TextDecoder().decode(concatChunks(chunks)).trim();
                log(`[snippin-ocr] psm ${psm} ok=${ok} len=${text.length}`);
                if (ok && text)
                    done(text);
                else
                    this._ocrTry(path, psms.slice(1), done);
            });
        };
        const readMore = () => {
            stream.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, null, (s, res) => {
                let bytes;
                try {
                    bytes = s.read_bytes_finish(res);
                } catch (e) {
                    finish();
                    return;
                }
                if (bytes.get_size() > 0) {
                    chunks.push(bytes);
                    readMore();
                } else {
                    finish();
                }
            });
        };
        readMore();
    }

    /* -------------------- 自测（SNIPPIN_SELFTEST=1 时启用） -------------------- */

    async _selfTest() {
        const lines = [];
        const say = msg => {
            lines.push(msg);
            log(`[snippin-test] ${msg}`);
            GLib.file_set_contents('/tmp/snippin-selftest.log', `${lines.join('\n')}\n`);
        };
        const sleep = ms => new Promise(resolve => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
        let fakeTime = 0;
        const ev = (x, y) => ({
            get_coords: () => [x, y],
            get_button: () => Clutter.BUTTON_PRIMARY,
            get_time: () => {
                fakeTime += 1000;
                return fakeTime;
            },
        });
        const evT = (x, y, t) => ({
            get_coords: () => [x, y],
            get_button: () => Clutter.BUTTON_PRIMARY,
            get_time: () => t,
        });
        const waitFor = async (cond, what) => {
            for (let i = 0; i < 60; i++) {
                if (cond())
                    return;
                await sleep(250);
            }
            throw new Error(`等待超时: ${what}`);
        };
        const newestSaved = () => {
            const dir = Gio.File.new_for_path(
                GLib.build_filenamev([GLib.get_home_dir(), 'Pictures']));
            let latest = null;
            try {
                const iter = dir.enumerate_children('standard::name,standard::size,time::modified', 0, null);
                let info;
                while ((info = iter.next_file(null)) !== null) {
                    const name = info.get_name();
                    if (!name.startsWith('SnipPin-'))
                        continue;
                    if (!latest || info.get_modification_date_time().to_unix() >= latest.mtime) {
                        latest = {
                            name,
                            size: info.get_size(),
                            mtime: info.get_modification_date_time().to_unix(),
                        };
                    }
                }
            } catch (e) { /* 目录不存在 */ }
            return latest;
        };

        try {
            say('selftest start');
            await this._startCapture();
            say(`capture ok, stage=${global.stage.width}x${global.stage.height}, scale=${this._session.scale}`);

            this._onPress(ev(100, 100));
            this._onMotion(ev(600, 420));
            this._onRelease(ev(600, 420));
            await waitFor(() => this._session?.baseBytes && this._session?.canvas && this._session?.toolbar, '编辑器就绪');

            let s = this._session;
            say(`editor ready: region=${s.sel.w}x${s.sel.h}, pix=${s.pixW}x${s.pixH}, k=${s.k}`);

            // 选择工具：移动选区
            let prevPath = s.basePath;
            this._onDrawPress(ev(300, 260));
            this._onDrawMotion(ev(380, 300));
            this._onDrawRelease(ev(380, 300));
            await waitFor(() => this._session?.basePath && this._session.basePath !== prevPath, '移动后重截');
            if (s.sel.x !== 180 || s.sel.y !== 140 || s.sel.w !== 500 || s.sel.h !== 320)
                throw new Error(`移动选区结果错误: ${JSON.stringify(s.sel)}`);
            say(`move ok: ${JSON.stringify(s.sel)}`);

            // 选择工具：右下角调整大小
            prevPath = s.basePath;
            const rx = s.sel.x + s.sel.w - 2;
            const ry = s.sel.y + s.sel.h - 2;
            this._onDrawPress(ev(rx, ry));
            this._onDrawMotion(ev(rx + 40, ry + 30));
            this._onDrawRelease(ev(rx + 40, ry + 30));
            await waitFor(() => this._session?.basePath && this._session.basePath !== prevPath, '调整后重截');
            if (s.sel.w !== 540 || s.sel.h !== 350)
                throw new Error(`调整选区结果错误: ${JSON.stringify(s.sel)}`);
            say(`resize ok: ${JSON.stringify(s.sel)}`);

            const R = s.sel;
            s.tool = 'rect';
            this._onDrawPress(ev(R.x + 50, R.y + 50));
            this._onDrawMotion(ev(R.x + 200, R.y + 160));
            this._onDrawRelease(ev(R.x + 200, R.y + 160));
            s.tool = 'ellipse';
            this._onDrawPress(ev(R.x + 230, R.y + 50));
            this._onDrawMotion(ev(R.x + 430, R.y + 160));
            this._onDrawRelease(ev(R.x + 430, R.y + 160));
            s.tool = 'arrow';
            this._onDrawPress(ev(R.x + 60, R.y + 230));
            this._onDrawMotion(ev(R.x + 300, R.y + 200));
            this._onDrawRelease(ev(R.x + 300, R.y + 200));
            s.tool = 'mosaic';
            this._onDrawPress(ev(R.x + 320, R.y + 180));
            this._onDrawMotion(ev(R.x + 470, R.y + 260));
            this._onDrawRelease(ev(R.x + 470, R.y + 260));
            say(`shapes=${s.annotations.length}`);

            this._createTextEntry(R.x + 80, R.y + 250);
            s.entry.set_text('自测中文 ABC123');
            this._commitEntry();
            say(`annotations=${s.annotations.length}`);

            const before = newestSaved();
            this._output('save');
            await sleep(400);
            const after = newestSaved();
            if (!after || (before && after.name === before.name && after.mtime === before.mtime))
                throw new Error('保存文件未生成');
            say(`saved: ${after.name} (${after.size} bytes)`);
            if (this._session)
                throw new Error('保存后会话未关闭');

            // 双击选区：复制并退出
            await this._startCapture();
            this._onPress(ev(140, 140));
            this._onMotion(ev(560, 400));
            this._onRelease(ev(560, 400));
            await waitFor(() => this._session?.baseBytes && this._session?.canvas && this._session?.toolbar, '双击用编辑器就绪');
            this._onDrawPress(evT(300, 260, 1000));
            this._onDrawRelease(evT(300, 260, 1000));
            this._onDrawPress(evT(300, 260, 1200));
            if (this._session)
                throw new Error('双击未复制并退出');
            say('double click copy ok');

            await this._startCapture();
            this._onPress(ev(120, 120));
            this._onMotion(ev(500, 360));
            this._onRelease(ev(500, 360));
            await waitFor(() => this._session?.baseBytes && this._session?.canvas && this._session?.toolbar, '第二次编辑器就绪');
            const ps = this._session;
            ps.tool = 'rect';
            this._onDrawPress(ev(180, 180));
            this._onDrawMotion(ev(300, 260));
            this._onDrawRelease(ev(300, 260));
            this._output('pin');
            say(`pins=${this._pins.length}, mapped=${this._pins[0]?.mapped}`);
            if (this._pins.length !== 1)
                throw new Error('钉屏未创建');
            const pin = this._pins[0];
            if (!pin.can_focus)
                throw new Error('贴图不可聚焦');
            if (!pin._imagePath || !Gio.File.new_for_path(pin._imagePath).query_exists(null))
                throw new Error('钉图图像文件不存在');
            const handled = this._onPinKey(pin, {
                get_key_symbol: () => Clutter.KEY_c,
                get_state: () => Clutter.ModifierType.CONTROL_MASK,
            });
            if (handled !== Clutter.EVENT_STOP)
                throw new Error('Ctrl+C 未被贴图处理');
            if (!this._copyPin(pin))
                throw new Error('钉图复制失败');
            say('pin copy ok');

            const beforePinSave = newestSaved();
            this._onPinKey(pin, {
                get_key_symbol: () => Clutter.KEY_s,
                get_state: () => Clutter.ModifierType.CONTROL_MASK,
            });
            const afterPinSave = newestSaved();
            if (!afterPinSave || (beforePinSave && afterPinSave.name === beforePinSave.name))
                throw new Error('钉图保存未生成新文件');
            const pinImgSize = Gio.File.new_for_path(pin._imagePath)
                .query_info('standard::size', 0, null).get_size();
            if (afterPinSave.size !== pinImgSize)
                throw new Error('保存内容与钉图不一致');
            say(`pin save ok (${afterPinSave.name})`);
            this._onPinKey(pin, {get_key_symbol: () => Clutter.KEY_Escape});
            if (this._pins.length !== 0)
                throw new Error('Esc 未关闭贴图');
            say('esc close ok');

            const ocrSample = '/tmp/snippin/base-1796702060386.png';
            if (Gio.File.new_for_path(ocrSample).query_exists(null)) {
                await new Promise(resolve => {
                    this._ocrTry(ocrSample, ['6'], text => {
                        say(`ocr len=${text.length} preview=${text.slice(0, 30)}`);
                        resolve();
                    });
                });
            } else {
                say('ocr sample 不存在，跳过');
            }
            say('SELFTEST PASS');
        } catch (e) {
            say(`SELFTEST FAIL: ${e.message}\n${e.stack}`);
        } finally {
            GLib.file_set_contents('/tmp/snippin-selftest.done', 'done');
        }
    }

    /* -------------------- 收尾 -------------------- */

    _closeSession() {
        const s = this._session;
        this._session = null;
        if (s) {
            try {
                if (s.grab)
                    s.grab.dismiss();
            } catch (e) { /* 忽略 */ }
            try {
                if (s.drawGrab)
                    s.drawGrab.dismiss();
            } catch (e) { /* 忽略 */ }
            if (s.modal) {
                try {
                    Main.popModal(s.root);
                } catch (e) { /* 忽略 */ }
            }
            try {
                if (s.root)
                    s.root.destroy();
            } catch (e) { /* 忽略 */ }
        }
        for (const pin of this._pins)
            pin.show();
    }
}

