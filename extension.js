import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

/**
 * 加载器：只负责把 impl.js 以「新临时路径」动态 import，
 * 这样即使 GJS 模块缓存存在，每次也能加载到最新代码。
 * 同时监听 impl.js 变化，实现免注销热更新。
 */
export default class SnipPinLoader extends Extension {
    enable() {
        this._impl = null;
        this._reloadTimer = null;
        this._loading = false;
        this._loadImpl(false).catch(e => {
            logError(e, 'snippin');
            Main.notify('SnipPin 加载失败', e.message);
        });

        try {
            const implFile = Gio.File.new_for_path(`${this.dir.get_path()}/impl.js`);
            this._monitor = implFile.monitor(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', () => this._queueReload());
        } catch (e) {
            logError(e, 'snippin monitor');
        }
    }

    disable() {
        if (this._reloadTimer) {
            GLib.source_remove(this._reloadTimer);
            this._reloadTimer = null;
        }
        this._monitor?.cancel();
        this._monitor = null;
        if (this._impl) {
            try {
                this._impl.disable();
            } catch (e) {
                logError(e, 'snippin');
            }
            this._impl = null;
        }
    }

    _queueReload() {
        if (this._reloadTimer)
            GLib.source_remove(this._reloadTimer);
        this._reloadTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            this._reloadTimer = null;
            this._loadImpl(true).catch(e => {
                logError(e, 'snippin');
                Main.notify('SnipPin 热更新失败', e.message);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    async _loadImpl(isReload) {
        if (this._loading)
            return;
        this._loading = true;
        const old = this._impl;
        try {
            const path = `${this.dir.get_path()}/impl.js`;
            const [, data] = GLib.file_get_contents(path);
            const tmp = `/tmp/snippin-impl-${Date.now()}.js`;
            GLib.file_set_contents(tmp, data);
            const mod = await import(`file://${tmp}`);

            if (old) {
                old.disable();
                this._impl = null;
            }
            this._impl = new mod.SnipPinImpl(this);
            this._impl.enable();
            if (isReload)
                Main.notify('SnipPin', '已热更新到最新代码');
        } catch (e) {
            if (old) {
                // 新代码加载失败时恢复旧实现，保证工具可用
                this._impl = old;
                try {
                    old.enable();
                } catch (e2) {
                    logError(e2, 'snippin');
                }
            }
            logError(e, 'snippin');
            if (isReload)
                Main.notify('SnipPin 热更新失败，已保留旧版本', e.message);
        } finally {
            this._loading = false;
        }
    }
}
