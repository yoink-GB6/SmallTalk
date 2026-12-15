// 按键震动反馈（2026-12-15）：几个关键动作在手机上轻轻震一下（navigator.vibrate）。
//
// 【为什么单独放一个叶子模块】桌面长按、下拉刷新、拍一拍、发送键分散在好几个 ui 文件里，
// 谁都要能直接 import 它；而 src/ui/*.js 之间有故意保留的循环依赖，所以这里只依赖浏览器接口、不导入任何别的 ui 模块。
//
// 哪里有这个接口：安卓 Chrome 等有；iPhone Safari 没有 vibrate，电脑浏览器一般也没有（Via 等 WebView 未核对）。
// 没有时 hapticsSupported() 为假：设置里那一行不出现，haptic() 什么都不做。
//
// 开关：localStorage['smalltalk.haptics']，默认开 = 不存键；关掉写 '0'，再打开就删掉键（和 smalltalk.showFloor 同一套规矩，默认值不落盘）。
// 设备上的偏好，不进备份（data-inventory.js LOCAL_STORAGE_PREFS 登记）。

export const HAPTICS_KEY = 'smalltalk.haptics';

// 各种震动的时长（毫秒；数组 = 震 / 停 / 震……交替）。想调手感只改这张表。
export const HAPTIC_MS = {
    tap: 8,             // 发送键、打开开关：很轻的一下
    lift: 12,           // 桌面长按拎起图标：稍重一点，告诉你「抓住了」
    reach: 10,          // 下拉刷新拉到位：「够了，可以松手」
    pat: [10, 40, 10],  // 拍一拍：两下，像真的拍了两下
};

/** 这个浏览器有没有震动接口 */
export function hapticsSupported() {
    try { return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'; } catch { return false; }
}

/** 开关现在是开还是关（没写 = 开） */
export function hapticsOn() {
    try { return localStorage.getItem(HAPTICS_KEY) !== '0'; } catch { return true; }
}

/** 改开关：关 = 写 '0'；开 = 删键（默认值不落盘）。存不了就只在这次页面里不生效，不抛错 */
export function setHaptics(on) {
    try { if (on) localStorage.removeItem(HAPTICS_KEY); else localStorage.setItem(HAPTICS_KEY, '0'); } catch { /* 存不了：按默认（开） */ }
}

/**
 * 震一下。不支持 / 关着 = 什么都不做；任何异常都吞掉——震动只是锦上添花，绝不能影响调用它的动作。
 * （注：浏览器要求页面先有过用户操作才让震，没有就静默返回 false，不是错误。）
 */
export function haptic(kind = 'tap') {
    try {
        if (!hapticsSupported() || !hapticsOn()) return;
        navigator.vibrate(HAPTIC_MS[kind] ?? HAPTIC_MS.tap);
    } catch { /* 忽略 */ }
}
